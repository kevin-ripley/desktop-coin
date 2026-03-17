"""
seed_training_data.py
---------------------
Seeds the SQLite database with 8 known-successful pump.fun coins
as labeled 'pumped' training examples.

Data sourced from DexScreener on 2026-03-17. All coins had:
  - Graduated to PumpSwap (isGraduated=True)
  - MC > $100k + vol24h > $10k  →  outcome = 'pumped'
  - Organic trading (buy/sell h1 imbalance ratio all < 0.3)
  - Good social presence (Twitter at minimum)
  - Liquidity still intact (LP not pulled)

Key patterns correlated with success in this dataset:
  - isGraduated:       ALL 8 pumped
  - hasTwitter:        ALL 8 pumped
  - botVolumeRatio:    range 0.01 – 0.21 (organic, < 0.25)
  - liquidity_usd:     range $71k – $824k at evaluation
  - buyRatioH1:        range 47% – 64% (balanced or buy-heavy)
  - Market caps at peak: $583k – $17.4M

Run from project root:
    python -m backend.seed_training_data
"""

from __future__ import annotations

import json
import math
import sys
import os

# Allow running from project root
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backend.db.database import SessionLocal, engine
from backend.db import models as _models

# Create tables if they don't exist
_models.Base.metadata.create_all(bind=engine)

# ── Coin data from DexScreener (2026-03-17) ───────────────────────────────

SEED_COINS = [
    {
        "mint_address":    "EPuZ1X6pPzac3ELPsT59LStmgaSr4kBJvaAbL15Fpump",
        "coin_name":       "Distorted Face",
        "symbol":          "Distorted",
        "market_cap_usd":  688_863,
        "volume_24h":      324_492,
        "liquidity_usd":   101_412,
        "h1_buys": 67,  "h1_sells": 56,
        "h24_buys": 2286, "h24_sells": 1932,
        "price_change_24h": -2.2,
        "has_twitter": True,  "has_telegram": False, "has_website": True,
        "dex_boost_active": False,
        "pair_created_at": 1_773_079_978_000,   # ms
        "notes": "Stable graduated meme — organic buy/sell balance, good liq",
    },
    {
        "mint_address":    "NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump",
        "coin_name":       "Punch",
        "symbol":          "Punch",
        "market_cap_usd":  17_408_074,
        "volume_24h":      5_321_783,
        "liquidity_usd":   823_730,
        "h1_buys": 414, "h1_sells": 231,
        "h24_buys": 14470, "h24_sells": 13302,
        "price_change_24h": 75.23,
        "has_twitter": True,  "has_telegram": False, "has_website": True,
        "dex_boost_active": False,
        "pair_created_at": 1_770_282_065_000,
        "notes": "$17M MC — high vol, heavy buy pressure h1, +75% 24h. Strong pump.",
    },
    {
        "mint_address":    "6iA73gWCKkLWKbVr8rgibV57MMRxzsaqS9cWpgKBpump",
        "coin_name":       "what the dog doing?",
        "symbol":          "wtfdog",
        "market_cap_usd":  4_083_237,
        "volume_24h":      991_783,
        "liquidity_usd":   254_096,
        "h1_buys": 159, "h1_sells": 132,
        "h24_buys": 5696, "h24_sells": 3223,
        "price_change_24h": 17.46,
        "has_twitter": True,  "has_telegram": False, "has_website": True,
        "dex_boost_active": False,
        "pair_created_at": 1_772_029_361_000,
        "notes": "$4M MC — high h24 buy/sell ratio (1.77x), extremely organic",
    },
    {
        "mint_address":    "atVjZ7uM8sVrLFi5Xe1JiLGW6mW9pvQdTCWzhNFpump",
        "coin_name":       "World Peace",
        "symbol":          "Peace",
        "market_cap_usd":  592_359,
        "volume_24h":      564_911,
        "liquidity_usd":   106_281,
        "h1_buys": 55,  "h1_sells": 45,
        "h24_buys": 3590, "h24_sells": 3039,
        "price_change_24h": 6.04,
        "has_twitter": True,  "has_telegram": False, "has_website": True,
        "dex_boost_active": True,   # 100 active boosts on DexScreener
        "pair_created_at": 1_772_267_356_000,
        "notes": "DEX boost active (100). Website + Twitter. Metaverse project. Held well.",
    },
    {
        "mint_address":    "Cm6fNnMk7NfzStP9CZpsQA2v3jjzbcYGAxdJySmHpump",
        "coin_name":       "Buttcoin",
        "symbol":          "Buttcoin",
        "market_cap_usd":  15_526_650,
        "volume_24h":      965_763,
        "liquidity_usd":   676_005,
        "h1_buys": 215, "h1_sells": 222,
        "h24_buys": 3040, "h24_sells": 3203,
        "price_change_24h": 25.41,
        "has_twitter": True,  "has_telegram": False, "has_website": True,
        "dex_boost_active": False,
        "pair_created_at": 1_767_965_767_000,
        "notes": "$15M MC. Perfectly balanced h1 (49.2% buys) — clearest organic signal. +25% 24h.",
    },
    {
        "mint_address":    "4TyZGqRLG3VcHTGMcLBoPUmqYitMVojXinAmkL8xpump",
        "coin_name":       "testicle",
        "symbol":          "testicle",
        "market_cap_usd":  5_928_603,
        "volume_24h":      1_592_879,
        "liquidity_usd":   484_124,
        "h1_buys": 1412, "h1_sells": 1594,
        "h24_buys": 5989, "h24_sells": 6389,
        "price_change_24h": 111.0,
        "has_twitter": True,  "has_telegram": False, "has_website": True,
        "dex_boost_active": False,
        "pair_created_at": 1_766_317_978_000,
        "notes": "+111% 24h, $5.9M MC. Very high vol relative to MC. Viral meme name.",
    },
    {
        "mint_address":    "BkUWLJXVwYswqb7NSHNCLdwRjPi8bQ2Z4YzuRaQpump",
        "coin_name":       "Godzillabigtitzonpikahorse",
        "symbol":          "PIKAHORSE",
        "market_cap_usd":  733_211,
        "volume_24h":      373_130,
        "liquidity_usd":   71_365,
        "h1_buys": 331, "h1_sells": 202,
        "h24_buys": 2951, "h24_sells": 2178,
        "price_change_24h": 1795.0,
        "has_twitter": True,  "has_telegram": True,  "has_website": False,
        "dex_boost_active": False,
        "pair_created_at": 1_773_729_007_000,
        "notes": "+1795% 24h. Very new (12h old). Twitter+Telegram. Strong buy pressure h1.",
    },
    {
        "mint_address":    "v5g2uxKKpSAUXkCw8d51A2r9jvBJLDJD7jFPkTSpump",
        "coin_name":       "Gerald The Dolphin",
        "symbol":          "Gerald",
        "market_cap_usd":  583_175,
        "volume_24h":      979_403,
        "liquidity_usd":   70_223,
        "h1_buys": 281, "h1_sells": 194,
        "h24_buys": 5410, "h24_sells": 5093,
        "price_change_24h": -12.18,
        "has_twitter": True,  "has_telegram": False, "has_website": False,
        "dex_boost_active": False,
        "pair_created_at": 1_773_283_205_000,
        "notes": "High vol/MC ratio (1.68x). Buy-heavy h1. Twitter community. Held despite -12% dip.",
    },
]


def bot_ratio_from_h1(h1_buys: int, h1_sells: int) -> float:
    """
    Estimate bot volume ratio from h1 buy/sell imbalance.
    Perfectly balanced = ~0.0 (organic).
    Heavy one-sided activity = higher (bots/wash traders).
    """
    total = h1_buys + h1_sells
    if total == 0:
        return 0.5
    buy_ratio = h1_buys / total
    # Divergence from 50/50 baseline, scaled to 0–1
    return round(abs(buy_ratio - 0.5) * 2.0 * 0.75, 3)  # max ~0.75


def holder_count_estimate(h24_buys: int) -> int:
    """Rough unique-holder estimate: ~15% of h24 buy transactions are new holders."""
    return max(50, int(h24_buys * 0.15))


def build_features(coin: dict, now_ms: int) -> dict:
    age_min = max(0.0, (now_ms - coin["pair_created_at"]) / 60_000)
    vol_5m = (coin["volume_24h"] / 24 / 12)   # rough 5-min estimate from 24h avg

    return {
        # On-chain structural — pump.fun always revokes both on graduation
        "mint_authority_active":     False,
        "freeze_authority_active":   False,
        "lp_locked":                 None,      # unknown without Raydium RPC check
        "lp_owned_by_dev":           False,     # pump.fun protocol LP

        # Holder distribution — not available from DexScreener
        "top10_holder_pct":          None,
        "dev_hold_pct":              None,
        "holder_count":              holder_count_estimate(coin["h24_buys"]),
        "dev_dump_pct_24h":          None,
        "liquidity_removed_pct_24h": None,

        # Behavioral
        "age_minutes":          round(age_min, 1),
        "market_cap_usd":       coin["market_cap_usd"],
        "volume_5m":            round(vol_5m, 2),
        "bot_volume_ratio":     bot_ratio_from_h1(coin["h1_buys"], coin["h1_sells"]),
        "time_to_ath_minutes":  None,
        # Use price change as drawdown proxy (negative change = drawdown)
        "max_drawdown_1h":      max(0.0, -coin["price_change_24h"] / 100) if coin["price_change_24h"] < 0 else 0.0,
        "holder_growth_24h":    None,
        "volatility_1h":        None,

        # Social
        "has_twitter":    coin["has_twitter"],
        "has_telegram":   coin["has_telegram"],
        "has_website":    coin["has_website"],
        "reply_count":    0,

        # pump.fun launch signals — all graduated
        "is_graduated":     True,
        "is_king_of_hill":  False,
        "initial_buy_sol":  0.0,
        "v_sol_reserves":   0.0,
        "v_token_reserves": 0.0,

        # DexScreener signals
        "dex_boost_active":       coin["dex_boost_active"],
        "prior_launch_max_mcap":  None,
    }


def risk_score_estimate(coin: dict) -> tuple[float, float, str]:
    """
    Rough rule-based risk/confidence estimate for seeded entries.
    These are all pumped coins so they passed the market's filter.
    """
    risk = 35.0   # baseline for a graduated pump.fun coin

    # Lower risk for strong socials
    if coin["has_twitter"]:      risk -= 3
    if coin["has_website"]:      risk -= 2
    if coin["has_telegram"]:     risk -= 2
    if coin["dex_boost_active"]: risk -= 5

    # Lower risk for healthy buy/sell ratio
    ratio = coin["h1_buys"] / max(1, coin["h1_buys"] + coin["h1_sells"])
    if 0.45 <= ratio <= 0.65:   risk -= 5   # organic

    # Lower risk for large MC (market voted it safe)
    if coin["market_cap_usd"] > 1_000_000:  risk -= 5
    if coin["market_cap_usd"] > 5_000_000:  risk -= 3

    risk = max(10, min(50, risk))
    confidence = min(75, 40 + math.log1p(coin["market_cap_usd"] / 10_000) * 3)

    category = (
        "low"    if risk < 30 else
        "medium" if risk < 55 else
        "high"
    )
    return round(risk, 1), round(confidence, 1), category


def seed():
    now_ms = 1_773_771_900_000   # 2026-03-17 timestamp from DexScreener

    db = SessionLocal()
    inserted = 0
    skipped = 0

    try:
        for coin in SEED_COINS:
            existing = db.query(_models.TrainingEntry).filter_by(
                mint_address=coin["mint_address"]
            ).first()
            if existing:
                print(f"  SKIP  {coin['coin_name']} (already in DB)")
                skipped += 1
                continue

            feats = build_features(coin, now_ms)
            risk, conf, category = risk_score_estimate(coin)

            entry = _models.TrainingEntry(
                mint_address=       coin["mint_address"],
                coin_name=          coin["coin_name"],
                risk_score=         risk,
                confidence_score=   conf,
                predicted_category= category,
                model_version=      "1.0.0-seed",
                flag_codes=         "",
                outcome=            "pumped",
                outcome_notes=      f"seed: {coin['notes']}",
                analysis_timestamp= coin["pair_created_at"],
                outcome_timestamp=  now_ms,
                features_json=      json.dumps(feats),
                source=             "manual",
            )
            db.add(entry)
            db.flush()

            bot = feats["bot_volume_ratio"]
            print(
                f"  ADD   {coin['coin_name']:30s}  MC=${coin['market_cap_usd']:>10,.0f}"
                f"  risk={risk:>4.1f}  bot={bot:.3f}  outcome=pumped"
            )
            inserted += 1

        db.commit()
        print(f"\nDone — inserted {inserted}, skipped {skipped} (already existed).")

        if inserted > 0:
            print("\nCorrelation patterns in this seed dataset:")
            print("  isGraduated:      ALL 8  (pump.fun graduation = market passed filter)")
            print("  hasTwitter:       ALL 8  (social presence required)")
            print("  botVolumeRatio:   0.01 – 0.21  (organic trading, < 0.25)")
            print("  liquidity_usd:    $71k – $824k  (LP not pulled)")
            print("  h24 buy ratio:    47% – 64%  (balanced or buy-heavy)")
            print("  MC range:         $583k – $17.4M at time of snapshot")
            print("\nNext: run POST /api/model/train to incorporate these into XGBoost.")

    except Exception as e:
        db.rollback()
        print(f"ERROR: {e}", file=sys.stderr)
        raise
    finally:
        db.close()


if __name__ == "__main__":
    print("Seeding training database with 8 known-pumped coins...\n")
    seed()
