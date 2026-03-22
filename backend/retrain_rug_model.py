"""
retrain_rug_model.py
--------------------
Retrain the rug detector from TradingAgent's training data and save
a joblib bundle compatible with THIS environment's numpy/sklearn versions.

Run once from the desktop-coin/ directory:
    python backend/retrain_rug_model.py

Or point to a custom data directory:
    python backend/retrain_rug_model.py --data-dir /path/to/TradingAgent/data
"""

import argparse
import json
import math
import time
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
from sklearn.ensemble import GradientBoostingClassifier
from sklearn.metrics import precision_score, roc_curve
from sklearn.preprocessing import StandardScaler
from sklearn.utils.class_weight import compute_sample_weight

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------
_DEFAULT_DATA_DIR  = Path(__file__).parent.parent.parent.parent / "TradingAgent" / "data"
_MODEL_OUT         = Path(__file__).parent / "models" / "rug_detector.joblib"

RISK_LEVEL_MAP = {"low": 0, "medium": 1, "high": 2, "critical": 3}
SENTIMENT_MAP  = {"bearish": 0, "neutral": 1, "bullish": 2}

FEATURE_COLS = [
    "price_usd", "market_cap", "volume_24h", "liquidity",
    "holder_count", "top10_holder_pct", "buy_pressure",
    "volatility_score", "bonding_progress", "quality_score",
    "buys_24h", "sells_24h", "dev_volume_24h",
    "sentiment_enc",
    "cluster_concentration", "launch_velocity",
    "low_wallet_density", "velocity_bot_flag",
    "cluster_concentration_launch_velocity",
    "buy_pressure_squared", "volatility_score_cubed",
]


# ---------------------------------------------------------------------------
# Data loading
# ---------------------------------------------------------------------------

def load_dataset(data_dir: Path) -> pd.DataFrame:
    files = sorted(data_dir.glob("train*.jsonl"))
    if not files:
        raise FileNotFoundError(f"No train*.jsonl files found in {data_dir}")
    frames = []
    for f in files:
        rows = [json.loads(line) for line in f.read_text(encoding="utf-8").splitlines() if line.strip()]
        frames.append(pd.DataFrame(rows))
        print(f"  {f.name}: {len(rows):,} rows")
    df = pd.concat(frames, ignore_index=True)
    print(f"  Total: {len(df):,} rows, {df.shape[1]} columns")
    return df


def build_features(df: pd.DataFrame) -> pd.DataFrame:
    eps = 1e-9

    df["risk_level_enc"] = df["risk_level"].map(RISK_LEVEL_MAP).fillna(0).astype(int)
    df["sentiment_enc"]  = df["sentiment"].map(SENTIMENT_MAP).fillna(1).astype(int)

    base_numeric = [
        "price_usd", "market_cap", "volume_24h", "liquidity",
        "holder_count", "top10_holder_pct", "buy_pressure",
        "volatility_score", "bonding_progress", "quality_score",
        "score", "buys_24h", "sells_24h", "dev_volume_24h",
    ]
    for col in base_numeric:
        if col in df.columns:
            df[col] = pd.to_numeric(df[col], errors="coerce").fillna(0)

    df["cluster_concentration"] = df["top10_holder_pct"] / (df["dev_volume_24h"] + eps)
    df["launch_velocity"]       = df["bonding_progress"] / (df["buys_24h"] + df["sells_24h"] + eps)
    df["low_wallet_density"]    = df["bonding_progress"] / (df["holder_count"] + eps)

    v99 = df["launch_velocity"].replace([np.inf, -np.inf], 0).quantile(0.99)
    df["velocity_bot_flag"] = (
        (df["launch_velocity"] > v99) & (df["holder_count"] < 50)
    ).astype(int)

    df["cluster_concentration_launch_velocity"] = df["cluster_concentration"] * df["launch_velocity"]
    df["buy_pressure_squared"]   = df["buy_pressure"] ** 2
    df["volatility_score_cubed"] = df["volatility_score"] ** 3

    for col in ["cluster_concentration", "launch_velocity", "low_wallet_density"]:
        df[col] = df[col].replace([np.inf, -np.inf], 0).fillna(0)

    return df


def derive_label(df: pd.DataFrame) -> pd.Series:
    return df["risk_level"].isin(["critical", "high"]).astype(int)


def temporal_split(df: pd.DataFrame, train_frac: float = 0.70):
    df_s = df.sort_values("timestamp").reset_index(drop=True)
    cut  = math.floor(len(df_s) * train_frac)
    return df_s.iloc[:cut].copy(), df_s.iloc[cut:].copy()


def profit_factor(y_true, y_pred, win_mult=2.0, loss_mult=1.0) -> float:
    mask   = y_pred == 0
    gains  = float(np.sum((y_true[mask] == 0) * win_mult))
    losses = float(np.sum((y_true[mask] == 1) * loss_mult))
    return round(gains / losses, 4) if losses > 0 else round(gains / 0.01, 4)


# ---------------------------------------------------------------------------
# Training
# ---------------------------------------------------------------------------

def train_and_save(data_dir: Path, output_path: Path) -> bool:
    print("Loading dataset...")
    df = load_dataset(data_dir)

    print("Engineering features...")
    df = build_features(df)

    rug_rate = derive_label(df).mean()
    lv_p99   = df["launch_velocity"].replace([np.inf, -np.inf], 0).quantile(0.99)
    print(f"  Rug rate (critical+high): {rug_rate:.3f}")
    print(f"  Launch Velocity 99th pct: {lv_p99:.4f}")

    print("Applying temporal split (70% train / 30% val)...")
    train_df, val_df = temporal_split(df)
    print(f"  Train: {len(train_df):,}  |  Val: {len(val_df):,}")

    X_train = train_df[FEATURE_COLS].fillna(0).values
    y_train = derive_label(train_df).values
    X_val   = val_df[FEATURE_COLS].fillna(0).values
    y_val   = derive_label(val_df).values

    if len(np.unique(y_train)) < 2:
        print("ERROR: only one class in training data — cannot train.")
        return False

    scaler  = StandardScaler()
    X_train = scaler.fit_transform(X_train)
    X_val   = scaler.transform(X_val)

    weights = compute_sample_weight("balanced", y_train)

    print("Training GradientBoostingClassifier...")
    model = GradientBoostingClassifier(
        n_estimators=300, max_depth=7,
        subsample=0.85, random_state=42, learning_rate=0.07,
    )
    model.fit(X_train, y_train, sample_weight=weights)

    proba = model.predict_proba(X_val)[:, 1]
    fpr, tpr, thresholds = roc_curve(y_val, proba)
    optimal_idx = np.argmax(tpr - fpr)
    threshold   = float(thresholds[optimal_idx])
    y_pred      = (proba >= threshold).astype(int)

    vp = float(precision_score(y_val, y_pred, zero_division=0))
    pf = profit_factor(y_val, y_pred)
    print(f"  Val precision : {vp:.4f}")
    print(f"  Profit factor : {pf:.4f}")
    print(f"  Threshold     : {threshold:.4f}")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    bundle = {
        "model":               model,
        "scaler":              scaler,
        "feature_cols":        FEATURE_COLS,
        "threshold":           threshold,
        "val_precision":       vp,
        "launch_velocity_p99": float(lv_p99),
        "trained_at":          time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    joblib.dump(bundle, output_path)
    print(f"\nModel saved to {output_path}")
    return True


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Retrain rug detector in this environment")
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=_DEFAULT_DATA_DIR,
        help=f"Path to directory containing train*.jsonl files (default: {_DEFAULT_DATA_DIR})",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=_MODEL_OUT,
        help=f"Where to save rug_detector.joblib (default: {_MODEL_OUT})",
    )
    args = parser.parse_args()

    print(f"Data dir : {args.data_dir}")
    print(f"Output   : {args.output}")

    if not args.data_dir.exists():
        print(f"\nERROR: data dir not found: {args.data_dir}")
        print("Pass --data-dir pointing to TradingAgent/data/ (or wherever train*.jsonl files live)")
        raise SystemExit(1)

    success = train_and_save(args.data_dir, args.output)
    raise SystemExit(0 if success else 1)
