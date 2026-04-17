"""
mint_enrichment.py
------------------
On-chain enrichment for new pump.fun mints.

Computes:
  - dev_hold_pct:     deployer wallet's current token balance as % of supply
  - bundler_hold_pct: wallets that transacted in the SAME SLOT as mint creation
  - insider_hold_pct: wallets that bought within first 120s of creation

Uses Solana RPC calls via bot_rpc.py. Each enrichment takes ~1-2s per token.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field

from . import bot_rpc

# Wallets that bought within this many seconds of creation = "insider"
INSIDER_WINDOW_SEC = 120

# Known program addresses to exclude from holder analysis
_EXCLUDED_PROGRAMS = {
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",    # SPL Token program
    "11111111111111111111111111111111",                   # System program
    "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",    # pump.fun program
    "Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1",   # pump.fun fee account
    "CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbCJ7LxmDn12UV",   # pump.fun migration
}


@dataclass
class MintEnrichment:
    """Result of on-chain enrichment for a single mint."""
    mint:             str
    total_supply:     int   = 0
    dev_hold_pct:     float = 0.0
    bundler_hold_pct: float = 0.0
    insider_hold_pct: float = 0.0
    holder_count:     int   = 0
    # Detail for logging
    dev_balance:      int   = 0
    bundler_wallets:  int   = 0
    insider_wallets:  int   = 0
    error:            str   = ""


async def enrich_mint(mint: str, dev_pubkey: str, created_ts_ms: int = 0) -> MintEnrichment:
    """
    Fetch dev hold, bundler hold, and insider hold for a mint.

    Args:
        mint:          Token mint address
        dev_pubkey:    Deployer wallet address (from pump_feed SnipeEvent)
        created_ts_ms: Token creation timestamp in unix ms (for insider window)
    """
    result = MintEnrichment(mint=mint)

    try:
        # 1. Get total supply + dev balance in parallel
        supply_task = asyncio.create_task(bot_rpc.get_token_supply(mint))
        dev_bal_task = asyncio.create_task(bot_rpc.get_token_balance(dev_pubkey, mint))
        sigs_task = asyncio.create_task(
            bot_rpc.get_signatures_for_address(mint, limit=20)
        )

        total_supply, dev_balance_raw, signatures = await asyncio.gather(
            supply_task, dev_bal_task, sigs_task
        )

        result.total_supply = total_supply or 0
        result.dev_balance = dev_balance_raw or 0

        # If getTokenSupply failed, try estimating from largest accounts
        if result.total_supply <= 0:
            largest = await bot_rpc.get_token_largest_accounts(mint)
            if largest:
                # Sum all known holder balances as a lower bound for supply
                result.total_supply = sum(h.get("amount", 0) for h in largest)
                result.holder_count = len([h for h in largest if h.get("amount", 0) > 0])

        if result.total_supply <= 0:
            result.error = "Could not fetch total supply"
            # Still set dev_hold to 0 so the entry can be evaluated (not stuck as -1)
            result.dev_hold_pct = 0.0
            result.bundler_hold_pct = 0.0
            result.insider_hold_pct = 0.0
            return result

        # 2. Dev hold %
        result.dev_hold_pct = (result.dev_balance / result.total_supply) * 100

        # 3. Analyze early transactions for bundler + insider detection
        if signatures:
            bundler_pct, bundler_count, insider_pct, insider_count = await _analyze_early_txs(
                mint, dev_pubkey, signatures, result.total_supply, created_ts_ms
            )
            result.bundler_hold_pct = bundler_pct
            result.bundler_wallets = bundler_count
            result.insider_hold_pct = insider_pct
            result.insider_wallets = insider_count

        # 4. Get holder count from largest accounts (quick estimate)
        largest = await bot_rpc.get_token_largest_accounts(mint)
        result.holder_count = len([h for h in largest if h.get("amount", 0) > 0])

    except Exception as e:
        result.error = str(e)

    return result


async def _analyze_early_txs(
    mint: str,
    dev_pubkey: str,
    signatures: list[dict],
    total_supply: int,
    created_ts_ms: int,
) -> tuple[float, int, float, int]:
    """
    Analyze early transactions to detect bundled and insider wallets.

    Returns: (bundler_hold_pct, bundler_count, insider_hold_pct, insider_count)
    """
    if not signatures:
        return 0.0, 0, 0.0, 0

    # Signatures come newest-first; the LAST one is the creation tx
    creation_sig = signatures[-1]
    creation_slot = creation_sig.get("slot", 0)
    creation_time = creation_sig.get("blockTime", 0)  # unix seconds

    # If we have created_ts_ms, use it; otherwise use blockTime
    if created_ts_ms > 0:
        creation_time = created_ts_ms // 1000
    elif creation_time == 0:
        # Can't determine creation time — skip insider detection
        creation_time = 0

    # Classify wallets
    bundled_sigs: list[str] = []   # same slot as creation
    insider_sigs: list[str] = []   # within INSIDER_WINDOW_SEC of creation

    for sig_info in signatures:
        sig = sig_info.get("signature", "")
        slot = sig_info.get("slot", 0)
        block_time = sig_info.get("blockTime", 0)

        if not sig:
            continue

        # Skip the creation tx itself and failed txs
        if sig == creation_sig.get("signature"):
            continue
        if sig_info.get("err") is not None:
            continue

        # Bundler: same slot as creation (likely same Jito bundle)
        if slot == creation_slot and creation_slot > 0:
            bundled_sigs.append(sig)

        # Insider: within first 120 seconds
        if creation_time > 0 and block_time > 0:
            if 0 < (block_time - creation_time) <= INSIDER_WINDOW_SEC:
                insider_sigs.append(sig)

    # Fetch fee-payers (buyers) from bundled + insider transactions
    all_sigs = list(set(bundled_sigs + insider_sigs))
    if not all_sigs:
        return 0.0, 0, 0.0, 0

    # Limit to 10 txs to avoid excessive RPC calls
    all_sigs = all_sigs[:10]

    # Fetch transactions in parallel (max 5 concurrent)
    sem = asyncio.Semaphore(5)

    async def _get_fee_payer(sig: str) -> str | None:
        async with sem:
            tx = await bot_rpc.get_parsed_transaction(sig)
            if not tx:
                return None
            msg = tx.get("transaction", {}).get("message", {})
            account_keys = msg.get("accountKeys", [])
            if account_keys:
                # Fee payer is always the first account
                first = account_keys[0]
                pubkey = first.get("pubkey", "") if isinstance(first, dict) else str(first)
                if pubkey and pubkey not in _EXCLUDED_PROGRAMS and pubkey != dev_pubkey:
                    return pubkey
            return None

    fee_payer_tasks = [_get_fee_payer(sig) for sig in all_sigs]
    fee_payers = await asyncio.gather(*fee_payer_tasks)

    # Map sig → fee_payer
    sig_to_payer: dict[str, str] = {}
    for sig, payer in zip(all_sigs, fee_payers):
        if payer:
            sig_to_payer[sig] = payer

    bundler_wallets = set()
    insider_wallets = set()

    for sig in bundled_sigs:
        payer = sig_to_payer.get(sig)
        if payer:
            bundler_wallets.add(payer)

    for sig in insider_sigs:
        payer = sig_to_payer.get(sig)
        if payer:
            insider_wallets.add(payer)

    # Check current token balances for each wallet
    bundler_hold_pct = 0.0
    insider_hold_pct = 0.0

    all_wallets = list(bundler_wallets | insider_wallets)
    if all_wallets:
        balance_tasks = [bot_rpc.get_token_balance(w, mint) for w in all_wallets]
        balances = await asyncio.gather(*balance_tasks)
        wallet_balances = dict(zip(all_wallets, balances))

        for w in bundler_wallets:
            bal = wallet_balances.get(w) or 0
            bundler_hold_pct += (bal / total_supply) * 100

        for w in insider_wallets:
            bal = wallet_balances.get(w) or 0
            insider_hold_pct += (bal / total_supply) * 100

    return bundler_hold_pct, len(bundler_wallets), insider_hold_pct, len(insider_wallets)
