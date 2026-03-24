"""
hype.py
-------
FastAPI router for the Hype Sentiment Engine.

Endpoints:
  GET  /api/hype/score/{mint}    — cached HypeResult (null if not yet computed)
  POST /api/hype/analyze         — trigger async analysis, returns result when done
  POST /api/hype/outcome         — record real-world outcome for a token
  GET  /api/hype/dev/{pubkey}    — dev wallet reputation card
  GET  /api/hype/feed/status     — pump feed health (Helius + pumpportal status)
  WS   /api/hype/feed            — WebSocket: pushes new TokenEvent + HypeResult to frontend
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Optional

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from ..services import hype_service, hype_dev, hype_velocity
from ..services.pump_feed import get_status as feed_status, subscribe as feed_subscribe

router = APIRouter(prefix="/api/hype", tags=["hype"])
logger = logging.getLogger("hype_router")


# ── Request schemas ───────────────────────────────────────────────────────────

class AnalyzeRequest(BaseModel):
    mint:        str
    name:        str        = ""
    symbol:      str        = ""
    description: str        = ""
    image_url:   str        = ""
    website:     str        = ""
    telegram:    str        = ""
    dev_pubkey:  str        = ""
    created_ts:  int        = 0   # unix ms


class OutcomeRequest(BaseModel):
    mint:        str
    outcome:     str        # 'rugged' | 'collapsed' | 'held' | 'pumped'
    dev_pubkey:  str        = ""
    description: str        = ""


class TradeEvent(BaseModel):
    mint:           str
    trader_pubkey:  str     = ""
    v_sol_in_curve: float   = 0.0  # current lamports in bonding curve (0 for graduated tokens)
    ts_ms:          int     = 0


# ── Endpoints ─────────────────────────────────────────────────────────────────

@router.get("/score/{mint}")
async def get_score(mint: str) -> dict:
    """Return cached HypeResult for a token. Returns {} if not yet computed."""
    result = hype_service.get_cached_result(mint)
    return result or {}


@router.post("/analyze")
async def analyze_token(req: AnalyzeRequest) -> dict:
    """
    Trigger full hype analysis pipeline for a token.
    Runs all 4 dimensions in parallel + optional Ollama enrichment.
    Returns the completed HypeResult synchronously (typically < 1s).
    """
    result = await hype_service.analyze(
        mint          = req.mint,
        name          = req.name,
        symbol        = req.symbol,
        description   = req.description,
        image_url     = req.image_url,
        website       = req.website,
        telegram      = req.telegram,
        dev_pubkey    = req.dev_pubkey,
        created_ts_ms = req.created_ts or 0,
    )
    return result


@router.post("/outcome")
async def record_outcome(req: OutcomeRequest) -> dict:
    """
    Record a confirmed outcome for a token.
    Updates dev reputation, rug template library, and image hash DB.
    """
    valid = {"rugged", "collapsed", "held", "pumped"}
    if req.outcome not in valid:
        return {"ok": False, "error": f"outcome must be one of {valid}"}

    hype_service.record_outcome(
        mint        = req.mint,
        outcome     = req.outcome,
        dev_pubkey  = req.dev_pubkey,
        description = req.description,
    )
    return {"ok": True, "mint": req.mint, "outcome": req.outcome}


@router.get("/dev/{pubkey}")
async def get_dev_card(pubkey: str) -> dict:
    """Return dev wallet reputation card. Returns {} if not yet seen."""
    card = hype_dev.get_dev_card(pubkey)
    return card or {}


@router.post("/trade")
async def ingest_trade(ev: TradeEvent) -> dict:
    """
    Ingest a single trade event for velocity tracking.
    Called fire-and-forget from the frontend trade WS handler.
    Updates in-memory VelocityState — no I/O, responds immediately.
    """
    hype_velocity.record_trade(
        mint           = ev.mint,
        trader_pubkey  = ev.trader_pubkey,
        v_sol_in_curve = ev.v_sol_in_curve,
        ts_ms          = ev.ts_ms or None,
    )
    return {"ok": True}


@router.get("/feed/status")
async def get_feed_status() -> dict:
    """Return health status of the dual token feed (Helius + pumpportal)."""
    return feed_status()


# ── WebSocket feed ────────────────────────────────────────────────────────────

@router.websocket("/feed")
async def hype_feed_ws(websocket: WebSocket) -> None:
    """
    WebSocket endpoint that pushes new token events to the frontend.
    Each message is a JSON object:
      {
        "event": "new_token",
        "token": { mint, name, symbol, dev_pubkey, created_ts, ... },
        "hype":  { hype_score, hype_grade, flags, ... }   (may be null if analysis pending)
      }

    The frontend can replace its direct pumpportal.fun WS connection with this
    more reliable backend-proxied feed.
    """
    await websocket.accept()
    queue = feed_subscribe()
    logger.info("WS client connected to /api/hype/feed")

    try:
        while True:
            # Wait for a new TokenEvent from the feed (with timeout for heartbeat)
            try:
                event = await asyncio.wait_for(queue.get(), timeout=20.0)
            except asyncio.TimeoutError:
                # Send heartbeat ping
                await websocket.send_text(json.dumps({"event": "ping"}))
                continue

            # Run hype analysis asynchronously so we don't stall the WS reader
            # Send the token immediately, then update with hype score when ready
            token_data = {
                "mint":              event.mint,
                "name":              event.name,
                "symbol":            event.symbol,
                "dev_pubkey":        event.dev_pubkey,
                "uri":               event.uri,
                "created_ts":        event.created_ts,
                "source":            event.source,
                "initial_buy":       event.initial_buy_sol,
                "market_cap_sol":    event.market_cap_sol,
                "v_sol_in_curve":    event.v_sol_in_curve,
                "v_tokens_in_curve": event.v_tokens_in_curve,
            }

            # Push token immediately (frontend can render stub)
            await websocket.send_text(json.dumps({
                "event": "new_token",
                "token": token_data,
                "hype":  None,
            }))

            # Schedule hype analysis — push result when ready
            asyncio.create_task(
                _analyze_and_push(websocket, event, token_data)
            )

    except WebSocketDisconnect:
        logger.info("WS client disconnected from /api/hype/feed")
    except Exception as exc:
        logger.warning("WS /api/hype/feed error: %s", exc)


async def _analyze_and_push(websocket: WebSocket, event: object, token_data: dict) -> None:
    """Run hype analysis and push the scored result back to the WS client."""
    try:
        from ..services.pump_feed import TokenEvent
        if not isinstance(event, TokenEvent):
            return

        # Extract metadata from raw pumpportal data if available
        raw = event.raw or {}
        hype = await hype_service.analyze(
            mint          = event.mint,
            name          = event.name or raw.get("name", ""),
            symbol        = event.symbol or raw.get("symbol", ""),
            description   = raw.get("description", ""),
            image_url     = raw.get("image", ""),
            website       = raw.get("website", ""),
            telegram      = raw.get("telegram", ""),
            dev_pubkey    = event.dev_pubkey,
            created_ts_ms = event.created_ts,
        )
        await websocket.send_text(json.dumps({
            "event": "hype_scored",
            "token": token_data,
            "hype":  hype,
        }))
    except Exception as exc:
        logger.debug("_analyze_and_push error: %s", exc)
