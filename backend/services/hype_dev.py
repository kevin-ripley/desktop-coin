"""
hype_dev.py
-----------
Dev wallet reputation scorer.

On first encounter of a dev pubkey:
  1. Helius RPC getBalance → SOL balance
  2. Helius Enhanced TX API → last 100 transactions, filter for pump.fun
     Create instructions to count prior launches and graduated tokens
  3. Estimate wallet age from first transaction timestamp
  4. Persist to dev_wallets + dev_tokens in SQLite

On repeat encounter (same dev, new token):
  - Read from SQLite instantly — zero API calls
  - This is the compounding advantage: after 1 week, most active devs are cached

Scoring (0–10, clamped):
  +4   ≥1 previous token graduated to Raydium
  +2   SOL balance > 5 SOL
  +2   2–5 prior launches (experienced but not spray-and-pray)
   0   0 prior launches (unknown/fresh wallet — neutral)
  -4   All previous tokens outcome = "rugged" (from our outcome DB)
  -6   Wallet age < 7 days
  -10  Wallet age < 1 day (overrides all positives — hard floor score = 0)
  -2   > 10 launches with mixed outcomes (spray-and-pray pattern)
"""

from __future__ import annotations

import logging
import os
import time
from typing import Optional

import httpx
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..db.database import SessionLocal
from ..db.hype_models import DevWallet, DevToken

logger = logging.getLogger("hype_dev")

# ── Constants ─────────────────────────────────────────────────────────────────

PUMPFUN_PROGRAM   = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P"
HELIUS_KEY        = os.environ.get("VITE_HELIUS_API_KEY", "")
HELIUS_RPC_URL    = f"https://mainnet.helius-rpc.com/?api-key={HELIUS_KEY}"
HELIUS_TX_URL     = f"https://api.helius.xyz/v0/addresses/{{pubkey}}/transactions?api-key={HELIUS_KEY}&limit=100"
LAMPORTS_PER_SOL  = 1_000_000_000

# How long to trust a cached dev wallet record before refreshing (24h)
CACHE_TTL_MS      = 86_400_000


# ── Helius helpers ────────────────────────────────────────────────────────────

async def _get_sol_balance(pubkey: str) -> float:
    """Return SOL balance for a wallet via Helius RPC getBalance."""
    if not HELIUS_KEY:
        return 0.0
    try:
        async with httpx.AsyncClient(timeout=6.0) as client:
            resp = await client.post(HELIUS_RPC_URL, json={
                "jsonrpc": "2.0", "id": 1,
                "method": "getBalance",
                "params": [pubkey],
            })
            resp.raise_for_status()
            lamports = resp.json().get("result", {}).get("value", 0)
            return lamports / LAMPORTS_PER_SOL
    except Exception as exc:
        logger.debug("getBalance %s failed: %s", pubkey[:8], exc)
        return 0.0


async def _get_tx_history(pubkey: str) -> list[dict]:
    """Fetch last 100 enhanced transactions for a wallet from Helius."""
    if not HELIUS_KEY:
        return []
    try:
        url = HELIUS_TX_URL.format(pubkey=pubkey)
        async with httpx.AsyncClient(timeout=8.0) as client:
            resp = await client.get(url)
            if resp.status_code != 200:
                return []
            return resp.json()
    except Exception as exc:
        logger.debug("TX history %s failed: %s", pubkey[:8], exc)
        return []


def _parse_launch_history(txs: list[dict]) -> tuple[int, int, float]:
    """
    Scan transaction history for pump.fun Create instructions.
    Returns (launch_count, graduated_count, wallet_age_days).
    graduated_count = txs where accountData shows a Raydium pool was involved.
    wallet_age_days derived from the oldest transaction timestamp.
    """
    launch_count = 0
    graduated_count = 0
    oldest_ts: Optional[int] = None

    for tx in txs:
        ts = tx.get("timestamp")  # unix seconds in Helius Enhanced TX
        if ts:
            if oldest_ts is None or ts < oldest_ts:
                oldest_ts = ts

        # Check if this is a pump.fun Create (token launch)
        instructions = tx.get("instructions") or []
        for ix in instructions:
            program_id = ix.get("programId", "")
            if program_id == PUMPFUN_PROGRAM:
                data = ix.get("data", "")
                # pump.fun Create instruction starts with specific discriminator
                # We detect it heuristically: has accounts for mint + bonding curve
                accounts = ix.get("accounts") or []
                if len(accounts) >= 6:   # Create has many accounts
                    launch_count += 1
                    break

        # Detect graduation: presence of Raydium program in the same tx
        all_programs = [
            ix.get("programId", "")
            for ix in instructions
        ]
        # Raydium AMM V4 program ID
        if "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8" in all_programs:
            graduated_count += 1

    wallet_age_days = -1.0
    if oldest_ts:
        age_s = time.time() - oldest_ts
        wallet_age_days = age_s / 86_400

    return launch_count, graduated_count, wallet_age_days


# ── Scoring ───────────────────────────────────────────────────────────────────

def _score_dev_wallet(wallet: DevWallet) -> float:
    """
    Compute a reputation score (0–10) from a DevWallet record.
    Returns a float clamped to [0, 10].
    """
    score = 5.0  # baseline — unknown/neutral

    age = wallet.wallet_age_days

    # Instant hard penalties for very new wallets
    if age >= 0:
        if age < 1:
            return 0.0   # wallet created today — max score = 0
        if age < 7:
            score -= 6

    # Launch history
    n = wallet.total_launches
    if n == 0:
        pass  # no prior history — stay neutral
    elif 2 <= n <= 5:
        score += 2   # experienced but not a spammer
    elif n > 10:
        score -= 2   # spray-and-pray pattern

    # Graduation signal (strongest positive)
    if wallet.graduated_count >= 1:
        score += 4

    # SOL balance
    if wallet.sol_balance > 5:
        score += 2

    # All known launches were rugs
    if wallet.total_launches > 0 and wallet.rug_count == wallet.total_launches:
        score -= 4

    return max(0.0, min(10.0, score))


# ── Public API ────────────────────────────────────────────────────────────────

async def score_dev(pubkey: str, token_mint: str, launch_ts: int) -> tuple[float, dict]:
    """
    Return (dev_score_0_to_10, detail_dict) for a developer pubkey.

    1. Check SQLite cache — if fresh (< 24h), return instantly.
    2. On cache miss: fetch from Helius, persist, score.
    3. Register the new token in dev_tokens.

    detail_dict contains the raw reputation data for display.
    """
    if not pubkey:
        return 5.0, {"reason": "no_pubkey"}

    db: Session = SessionLocal()
    try:
        now_ms = int(time.time() * 1000)

        # ── Cache check ───────────────────────────────────────────────────────
        wallet = db.get(DevWallet, pubkey)
        cache_fresh = wallet and (now_ms - wallet.last_updated_ts) < CACHE_TTL_MS

        if not cache_fresh:
            # ── Fetch from Helius ─────────────────────────────────────────────
            sol_balance = await _get_sol_balance(pubkey)
            txs         = await _get_tx_history(pubkey)
            launch_count, graduated_count, wallet_age_days = _parse_launch_history(txs)

            if wallet is None:
                wallet = DevWallet(
                    pubkey          = pubkey,
                    first_seen_ts   = now_ms,
                    sol_balance     = sol_balance,
                    total_launches  = launch_count,
                    graduated_count = graduated_count,
                    rug_count       = 0,
                    wallet_age_days = wallet_age_days,
                    last_updated_ts = now_ms,
                )
                try:
                    db.add(wallet)
                    db.commit()
                except IntegrityError:
                    # Another concurrent request already inserted — re-fetch and update
                    db.rollback()
                    wallet = db.get(DevWallet, pubkey)
                    if wallet:
                        wallet.sol_balance     = sol_balance
                        wallet.total_launches  = max(wallet.total_launches, launch_count)
                        wallet.graduated_count = max(wallet.graduated_count, graduated_count)
                        wallet.wallet_age_days = wallet_age_days
                        wallet.last_updated_ts = now_ms
                        db.commit()
                    else:
                        # Extremely unlikely — just return neutral
                        return 5.0, {"reason": "db_race"}
            else:
                wallet.sol_balance     = sol_balance
                wallet.total_launches  = max(wallet.total_launches, launch_count)
                wallet.graduated_count = max(wallet.graduated_count, graduated_count)
                wallet.wallet_age_days = wallet_age_days
                wallet.last_updated_ts = now_ms
                db.commit()

            db.refresh(wallet)

        # ── Register this token launch ────────────────────────────────────────
        existing_token = (
            db.query(DevToken)
            .filter_by(pubkey=pubkey, mint=token_mint)
            .first()
        )
        if not existing_token:
            db.add(DevToken(
                pubkey    = pubkey,
                mint      = token_mint,
                launch_ts = launch_ts,
                outcome   = "unknown",
                graduated = 0,
            ))
            # Increment launch counter on the wallet
            wallet.total_launches += 1
            db.commit()

        # ── Score ─────────────────────────────────────────────────────────────
        score = _score_dev_wallet(wallet)
        detail = {
            "sol_balance":     wallet.sol_balance,
            "total_launches":  wallet.total_launches,
            "graduated_count": wallet.graduated_count,
            "rug_count":       wallet.rug_count,
            "wallet_age_days": wallet.wallet_age_days,
            "cached":          cache_fresh,
        }
        return score, detail

    except Exception as exc:
        logger.warning("score_dev %s error: %s", pubkey[:8], exc)
        return 5.0, {"reason": f"error: {exc}"}
    finally:
        db.close()


def update_dev_outcome(dev_pubkey: str, mint: str, outcome: str) -> None:
    """
    Record the outcome for a specific dev+token pair.
    Updates dev_wallets.rug_count if outcome == 'rugged'.
    Called from /api/hype/outcome endpoint.
    """
    db: Session = SessionLocal()
    try:
        token = db.query(DevToken).filter_by(pubkey=dev_pubkey, mint=mint).first()
        if token:
            token.outcome = outcome
            if outcome in ("held", "pumped"):
                token.graduated = 1

        wallet = db.get(DevWallet, dev_pubkey)
        if wallet:
            # Recompute rug_count from dev_tokens
            rug_count = (
                db.query(DevToken)
                .filter_by(pubkey=dev_pubkey, outcome="rugged")
                .count()
            )
            wallet.rug_count = rug_count

        db.commit()
    except Exception as exc:
        logger.warning("update_dev_outcome error: %s", exc)
        db.rollback()
    finally:
        db.close()


def get_dev_card(pubkey: str) -> Optional[dict]:
    """Return a dev wallet reputation card for the API endpoint."""
    db: Session = SessionLocal()
    try:
        wallet = db.get(DevWallet, pubkey)
        if not wallet:
            return None
        tokens = db.query(DevToken).filter_by(pubkey=pubkey).all()
        return {
            "pubkey":          wallet.pubkey,
            "sol_balance":     wallet.sol_balance,
            "total_launches":  wallet.total_launches,
            "graduated_count": wallet.graduated_count,
            "rug_count":       wallet.rug_count,
            "wallet_age_days": wallet.wallet_age_days,
            "score":           _score_dev_wallet(wallet),
            "tokens": [
                {"mint": t.mint, "outcome": t.outcome, "launch_ts": t.launch_ts}
                for t in tokens
            ],
        }
    finally:
        db.close()
