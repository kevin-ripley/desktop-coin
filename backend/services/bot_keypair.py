"""
bot_keypair.py
--------------
Manages the dedicated bot signing keypair.

The keypair is loaded from the BOT_PRIVATE_KEY environment variable
(base58-encoded 64-byte secret key). If it is not set, a new keypair is
generated on first call and appended to the root .env.local file so it
survives backend restarts.

Security rules:
  - The private key NEVER leaves this module or the backend process.
  - Only the public key (string) is exposed via API endpoints.
  - Never commit the key file to version control.
"""

from __future__ import annotations

import os
from pathlib import Path

from solders.keypair import Keypair

_keypair: Keypair | None = None


def _root_env_path() -> Path:
    """Return absolute path to the project-root .env.local file."""
    # backend/services/bot_keypair.py  → ../../../.env.local
    return Path(__file__).resolve().parent.parent.parent / ".env.local"


def _keypair_from_env(raw: str) -> Keypair:
    """
    Accept two storage formats:
      • Hex-encoded 64 bytes  (written by this module)
      • JSON byte array       (written by solana-keygen / Phantom export)
    """
    raw = raw.strip()
    if raw.startswith("["):
        # JSON byte array: [1, 2, 3, ..., 64]
        import json
        return Keypair.from_bytes(bytes(json.loads(raw)))
    else:
        # Hex-encoded 64 bytes
        return Keypair.from_bytes(bytes.fromhex(raw))


def load_or_generate() -> Keypair:
    """
    Load the bot keypair from the environment, or generate a fresh one.

    A newly-generated key is appended to .env.local so it persists across
    restarts without the user needing to do anything manually.

    Storage format: hex-encoded 64-byte keypair (seed || pubkey).
    Also accepts Solana JSON keypair format [byte, byte, ...].
    """
    global _keypair

    raw = os.environ.get("BOT_PRIVATE_KEY", "").strip()
    if raw:
        _keypair = _keypair_from_env(raw)
        print(f"[bot_keypair] Loaded keypair. Public key: {_keypair.pubkey()}")
        return _keypair

    # ── Generate a new keypair ─────────────────────────────────────────────
    kp      = Keypair()
    pubkey  = str(kp.pubkey())
    privhex = kp.to_bytes().hex()   # 64-byte keypair as hex string

    # Persist to root .env.local
    env_file = _root_env_path()
    try:
        with open(env_file, "a", encoding="utf-8") as f:
            f.write(f"\nBOT_PRIVATE_KEY={privhex}\n")
        print(f"[bot_keypair] Generated new bot keypair.")
        print(f"[bot_keypair] Public key : {pubkey}")
        print(f"[bot_keypair] Key saved  : {env_file}")
        print(f"[bot_keypair] Fund this address with SOL before starting live trading.")
    except OSError as exc:
        print(f"[bot_keypair] WARNING: could not write key to {env_file}: {exc}")
        print(f"[bot_keypair] Add BOT_PRIVATE_KEY={privhex} to your .env.local manually.")

    os.environ["BOT_PRIVATE_KEY"] = privhex
    _keypair = kp
    return _keypair


def get_keypair() -> Keypair:
    global _keypair
    if _keypair is None:
        load_or_generate()
    assert _keypair is not None
    return _keypair


def get_public_key_str() -> str:
    return str(get_keypair().pubkey())
