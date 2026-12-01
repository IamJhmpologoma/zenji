# Zenji — verifiable prop-firm rails on Solana

Zenji is a trading-evaluation ("prop firm") system where code decides every pass, fail and payout, and anyone can check the result on Solana.

**Live devnet demo:** https://zenji-v2-jhmpologoma-8954.vercel.app
**Program (devnet):** [`EF4Zs5uQ9qBddG691DuHxWWvCFSuEeiBxyG2WVBCJG9B`](https://explorer.solana.com/address/EF4Zs5uQ9qBddG691DuHxWWvCFSuEeiBxyG2WVBCJG9B?cluster=devnet)

## How it works

1. **Purchase.** A trader buys a challenge in USDC. In the same transaction the program records the tier, a hash of the account's terms and a salted identity hash, and splits the fee: 45% payout vault, 40% operations, 10% emergency reserve, 5% tax and legal.
2. **Evaluation.** A deterministic, integer-only engine (`app/public/engine.js`) replays the trader's raw activity log and applies the rulebook: +8% Stage 1, +5% Stage 2, 5% daily loss, 10% static max loss, 3 minimum trading days per stage.
3. **Attestation.** The engine signs each decision as a 133-byte message (below) with an Ed25519 key. The relayer submits it with an Ed25519 precompile instruction; the program checks that instruction via the instructions sysvar.
4. **Funded-slot gate.** On a Stage 2 pass the program opens a funded slot only if the vault's free USDC (balance − committed − owed) covers 2 × the tier's cycle cap. Otherwise the account joins a per-tier FIFO queue and that tier's sales pause until the queue clears.
5. **Payouts.** Every 14 days: 80% of profit to the trader, paid by the program from its vault up to the tier's per-cycle cap; the rest carries forward. Cycles must be in order and at least one cycle apart; lifetime limit 6 paid cycles; minimum $50.
6. **Safety.** There is no admin withdrawal instruction. Pause/unpause needs 2 of 3 configured signers and cannot change balances or terms.
7. **Verification.** Anyone can replay a decision from its raw log in the browser, check the record hash inside the signed message, and confirm the transaction on Solana.

### Signed decision format (133 bytes)

| Bytes | Field |
| --- | --- |
| 0–5 | `"ZENJI2"` |
| 6 | kind: 1 Stage 1 pass, 2 Stage 2 pass, 3 fail, 4 payout, 5 payout skipped, 6 graduated, 7 settlement |
| 7–38 | account address |
| 39–70 | terms hash |
| 71–74 | sequence (engine seq + 1, strictly increasing) |
| 75–82 | decision time (ms) |
| 83–90 | payout amount (micro-USDC) |
| 91–92 | cycle number |
| 93–100 | carry owed after the decision (micro-USDC) |
| 101–132 | SHA-256 of the full canonical decision record |

## Repository layout

| Path | What |
| --- | --- |
| `program/` | Native Solana program (Rust, `solana-program` 2.2): purchase, attest, queue crank, pause |
| `app/public/engine.js` | Shared evaluation engine and message encoder (browser + server) |
| `app/public/` | Trader portal, on-chain vault dashboard, Verify page |
| `app/api/` | Vercel functions: buy, submit, attest, crank, faucet, pause, withdraw-attempt, simulated traders, setup, self-test |
| `app/scripts/localtest.mjs` | End-to-end test of the compiled program in LiteSVM (23 checks) |
| `v1-demo/` | V1: single-file browser simulation of the whole firm |

## Build and test

```bash
# Program (needs solana platform-tools; tested with v1.52)
cd program && cargo build-sbf --tools-version v1.52

# Program tests in a local Solana VM
cd ../app && npm install && npm run test:program
```

### Deploy (Vercel + devnet)

Set these environment variables on the Vercel project (JSON secret-key arrays for keypairs):
`SPONSOR_SECRET`, `ENGINE_SECRET`, `PROGRAM_SECRET`, `BUFFER_SECRET`, `MINT_SECRET`, `SIGNER_A_SECRET`, `SIGNER_B_SECRET`, `SIGNER_C_SECRET`, `OPS_SECRET`, `EMERG_SECRET`, `TAX_SECRET`, `PROGRAM_ID`, `MINT_ID`, `SETUP_TOKEN`, `SOLANA_RPC` (a dedicated devnet RPC), `PUBLIC_RPC`, `RESERVE_USDC`.

Fund the sponsor with devnet SOL (~2 SOL), then call `/api/setup?token=…&step=buffer` (repeat until nothing remains), `step=deploy`, `step=init`, and `/api/selftest?token=…` for an end-to-end check.

## What is simulated in the demo

The gold price and trading platform, KYC (a salted wallet hash), test USDC (a devnet token with no value), other traders (real on-chain purchases from bot wallets), and the multisig keys (held by the demo server so testers can choose signers). The demo wallet's key lives in the browser's local storage.

## Status

Devnet prototype. Not audited. Do not use with real funds.

## License

MIT
