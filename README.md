# G$ Swap & Bridge

A local, wallet-connected dapp for **GoodDollar (G$)** on **XDC, Celo and Fuse**:

| Feature | What it does |
|---|---|
| **Swap** | G$ → native coin on the same chain (G$→XDC, G$→CELO, G$→FUSE) |
| **Recovery** | Finishes an interrupted swap (leftover cUSD on Celo / USDC on XDC → native) |
| **Bridge: G$** | Move G$ between any two of XDC, Celo, Fuse (6 directions) |
| **Bridge: Native coin** | XDC / CELO / FUSE on one chain → native coin on another, routed through G$ |

No backend, no API keys, no private keys. Everything runs in the browser and talks directly to public RPCs and your injected wallet (MetaMask, etc.). Nothing is deployed; this project is local only.

> ⚠️ **Status:** quotes are live and every transaction path was dry-run (simulated) against mainnet state, but **no real transaction has been sent from a real wallet yet**. Start with a small amount on each route. See [Verification](#9-verification--what-was-and-wasnt-tested).

---

## Contents

1. [Running it](#1-running-it)
2. [Project structure](#2-project-structure)
3. [How each feature works](#3-how-each-feature-works)
4. [Contract addresses](#4-contract-addresses)
5. [Cost analysis](#5-cost-analysis)
6. [Liquidity & price impact](#6-liquidity--price-impact)
7. [Worked examples](#7-worked-examples)
8. [Recommendations: when to use what](#8-recommendations-when-to-use-what)
9. [Verification: what was and wasn't tested](#9-verification--what-was-and-wasnt-tested)
10. [Safety design](#10-safety-design)
11. [Known limitations & risks](#11-known-limitations--risks)
12. [Troubleshooting](#12-troubleshooting)

---

## 1. Running it

```bash
npm install
npm run dev
```

Open **http://127.0.0.1:3000** (or `:3001` if 3000 is taken; the terminal prints the port).

- Use `127.0.0.1` rather than `localhost` if you see **HTTP 431**. That error comes from large cookies other localhost apps have set. The `dev` script also raises Node's header limit (`--max-http-header-size=81920`), and `next.config.ts` allows `127.0.0.1` for hot reload.
- Production build check: `npm run build`. Type check: `npx tsc --noEmit`. Lint: `npm run lint`.

Requirements: Node 20+ and a browser wallet extension. The app adds or switches the network in your wallet automatically.

---

## 2. Project structure

```
src/
├── app/
│   ├── page.tsx          # renders <App/>
│   ├── App.tsx           # Swap | Bridge mode switch (both stay mounted)
│   ├── SwapCard.tsx      # Swap UI + cUSD/USDC recovery banner
│   ├── BridgeCard.tsx    # Bridge UI: G$ mode and Native-coin mode
│   ├── layout.tsx, globals.css
└── lib/
    ├── contracts.ts      # chains, RPCs, all addresses, ABIs, route config
    ├── swap.ts           # quoting + execution: G$→native, native→G$, recovery leg
    ├── bridge.ts         # GoodDollar MessagePassingBridge: quote, limits, send, arrival tracking
    └── wallet.ts         # connect, switch/add chain, formatting helpers
```

Stack: Next.js 16 (App Router), React 19, Tailwind 4, viem 2. There's no wagmi; the app talks to `window.ethereum` directly.

---

## 3. How each feature works

### 3.1 Swap: G$ → native

| Chain | Route | Wallet confirmations |
|---|---|---|
| **XDC** | G$ → USDC via **GoodDollar reserve** (Mento Broker), then USDC → WXDC on **Uniswap v3** + unwrap to native XDC (one multicall) | up to 4 (2 approvals + 2 swaps) |
| **Celo** | G$ → cUSD via **GoodDollar reserve**, then cUSD → CELO on **Uniswap v3** (CELO is itself an ERC-20, no unwrap) | up to 4 |
| **Fuse** | G$ → FUSE directly on **Voltage** (Uniswap-v2 fork) G$/WFUSE pool, `swapExactTokensForETH` | up to 2 |

Details:
- Approvals are **exact-amount** and are skipped if an existing allowance already covers the amount.
- The second leg is **re-quoted with the USDC/cUSD actually received**, not the original estimate.
- For the Uniswap leg the app quotes several fee tiers (XDC: 0.05% & 0.3%; Celo: 0.01% & 0.3%) and uses whichever pays most.
- Slippage (0.5 / 1 / 2%) is applied **per leg**, so the worst case on two-leg routes is about double. "Minimum received" shows this.

**Recovery:** if a two-leg swap stops after leg 1, you hold cUSD (Celo) or USDC (XDC). The Swap tab detects any balance ≥ 0.01 and shows **"Finish swap: cUSD → CELO"**, which runs only leg 2.

### 3.2 Bridge: G$

Uses GoodDollar's official **MessagePassingBridge** (MPB) over **LayerZero**:

1. `approve(G$, bridge, amount)`
2. `bridgeToWithLz(target, targetChainId, amount, adapterParams)` with `msg.value` = LayerZero fee × 1.1 (LayerZero refunds the excess to the sender)
3. The bridge **burns** G$ on the source; LayerZero relays; the bridge **mints** G$ on the destination (minus 0.1%).
4. The app polls your destination G$ balance and shows **✓ Arrived**, plus a LayerZero Scan link.

Before sending, the app calls `canBridge()` **on the destination chain**. Limits are enforced when minting there, so this check prevents a transfer that would get stuck on arrival.

Bridge parameters (identical on all three chains, read from the contracts):

| Parameter | Value |
|---|---|
| Bridge fee | **0.1%** (10 bps), taken on the destination |
| Minimum amount | **10 G$** |
| Per-tx / per-account 24h / global 24h limit | 300,000,000 G$ each |
| Whitelist required | No (`onlyWhitelisted = false`) |
| Decimals | G$ has 18 decimals on Celo/XDC and **2 on Fuse**; the bridge normalizes to 18 internally |

### 3.3 Bridge: native coin (XDC / CELO / FUSE)

There is **no direct bridge** for these native coins between these chains. LI.FI recognizes all three chains but returns "No available quotes" for every native↔native pair (checked Nov 2026). So the app builds a route from verified parts:

```
[source]  native → G$        (buy: Voltage on Fuse, or Uniswap v3 + GoodDollar reserve on Celo/XDC)
          G$ → bridge (LayerZero)
[dest]    G$ → native        (same swap routes as §3.1)  ← you confirm this after arrival
```

Notes:
- Native mode always delivers to **your own address**, because you must sign the final swap on the destination chain.
- You need a little of the **destination** native coin for gas on the final swap.
- If you close the page mid-way, the G$ still arrives. Finish with **Swap → destination chain**.
- XDC native in is sent as `msg.value` (the router wraps it to WXDC). CELO native in is an ERC-20 and needs an approve.

---

## 4. Contract addresses

All addresses were checked on-chain (code present, expected behaviour). Main sources: `GoodDollar/GoodProtocol/releases/deployment.json` (`production-xdc`, `production-celo`, `production` = Fuse), `GoodDollar/GoodBridge/.../release/mpb.json`, Uniswap v3 deployments.

### XDC (chainId 50)
| Contract | Address |
|---|---|
| G$ (SuperGoodDollar, 18 dec) | `0xEC2136843a983885AebF2feB3931F73A8eBEe50c` |
| USDC (6 dec, reserve asset) | `0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1` |
| WXDC | `0x951857744785e80e2de051c32ee7b25f9c458c42` |
| Mento Broker | `0x88de45906D4F5a57315c133620cfa484cB297541` |
| GoodDollar Exchange Provider | `0x2fFBB49055d487DdBBb0C052Cd7c2a02A7971e41` |
| G$/USDC exchangeId | `0xf8d028730f58a008390c265fca425bb912e4c7efa370d4cef756a06f5029acd2` |
| Uniswap v3 SwapRouter02 | `0xaa52bB8110fE38D0d2d2AF0B85C3A3eE622CA455` |
| Uniswap v3 QuoterV2 | `0x5911cB3633e764939edc2d92b7e1ad375Bb57649` |

> Note: GoodDollar's docs page lists the XDC Broker as `0x94A3…463b` (linked to celoscan). That is actually the **MentoReserve**, not the Broker. The correct Broker is above.

### Celo (chainId 42220)
| Contract | Address |
|---|---|
| G$ (SuperGoodDollar, 18 dec) | `0x62B8B11039FcfE5aB0C56E502b1C372A3d2a9c7A` |
| cUSD (18 dec, reserve asset) | `0x765DE816845861e75A25fCA122bb6898B8B1282a` |
| CELO (native, also ERC-20) | `0x471EcE3750Da237f93B8E339c536989b8978a438` |
| Mento Broker | `0x88de45906D4F5a57315c133620cfa484cB297541` |
| GoodDollar Exchange Provider | `0x2fFBB49055d487DdBBb0C052Cd7c2a02A7971e41` |
| G$/cUSD exchangeId | `0xba77f5c7bb3317643c6d81d1ef3f9913561741d92095f88efa402faf2cbe9124` |
| Uniswap v3 SwapRouter02 | `0x5615CDAb10dc425a742d643d949a7F474C01abc4` |
| Uniswap v3 QuoterV2 | `0x82825d0554fA07f7FC52Ab63c961F330fdEFa8E8` |

### Fuse (chainId 122)
| Contract | Address |
|---|---|
| G$ (**2 decimals**) | `0x495d133B938596C9984d462F007B676bDc57eCEC` |
| WFUSE | `0x0BE9e53fd7EDaC9F859882AfdDa116645287C629` |
| Voltage Router (v2) | `0xE3F85aAd0c8DD7337427B9dF5d0fB741d65EEEB5` |
| G$/WFUSE pair | `0xa02ed9Fe9e3351FE2cd1F588B23973C1542dCbCC` |

### Bridge (same address on all three chains)
| Contract | Address |
|---|---|
| GoodDollar MessagePassingBridge (proxy) | `0xa3247276DbCC76Dd7705273f766eB3E8a5ecF4a5` |

LayerZero chain IDs used by the bridge: Celo `125`, Fuse `138`, XDC `365`. Trusted remotes in all 6 directions point to the same address.

> Fuse also has an older MPB instance at `0x7358…5485`. Its trusted remotes point to itself, not to the XDC/Celo bridges, so it is **not** used.

### RPCs (all CORS-enabled for browser use)
- XDC: `xdc.public-rpc.com`, `erpc.xdcrpc.com`, `erpc.xinfin.network`. (`rpc.xinfin.network` blocks non-browser clients via Cloudflare; `rpc.xdc.org` returned 502.)
- Celo: `forno.celo.org`, `celo.drpc.org`
- Fuse: `rpc.fuse.io`, `fuse.drpc.org`

---

## 5. Cost analysis

> **Snapshot:** all numbers below are **on-chain quotes taken 10–12 Nov 2026**. Prices and liquidity move, so treat them as orders of magnitude. The app always shows a live quote before you confirm.

### 5.1 Reference prices (derived on-chain, no external price feed)

| Asset | Price | How derived |
|---|---|---|
| XDC | **≈ $0.0304** | 1 USDC → 32.87 XDC (Uniswap v3 0.3%) |
| CELO | **≈ $0.0656** | 1 cUSD → 15.25 CELO (Uniswap v3 0.01%) |
| G$ (reserve sell price) | **≈ $0.000116** | 10,000 G$ → 1.158 USDC (XDC) / 1.142 cUSD (Celo) |
| G$ (reserve buy price) | **≈ $0.000128** | 1.189 USDC → 9,244 G$ (XDC) / 1.109 cUSD → 8,710 G$ (Celo) |
| FUSE | **≈ $0.0068** *(indirect)* | 10,000 G$ → 169.6 FUSE on Voltage, valued at the G$ reserve sell price. There's no deep FUSE/stable pool to confirm it, so treat it as approximate. |

### 5.2 Cost components

| Component | Applies to | Size | Notes |
|---|---|---|---|
| **GoodDollar reserve spread** | Any route that **buys and then sells** G$ through the reserve (Celo/XDC) | **≈ 11.0% (XDC), ≈ 11.5% (Celo)** | Gap between buy price (~$0.000128) and sell price (~$0.000116) per G$. Selling alone costs nothing beyond the sell price; the spread is the round-trip penalty. |
| Uniswap v3 pool fee | XDC & Celo swap leg 2, native buy leg 1 | 0.3% (XDC), 0.01% (Celo best pool) | Plus price impact, see §6 |
| Voltage pool fee | Fuse swaps | 0.3% | Plus price impact, which is large on Fuse, see §6 |
| **Bridge fee** | Every bridge transfer | **0.1%** of G$ bridged | Taken on the destination chain |
| **LayerZero fee** | Every bridge transfer | **≈ $1.0–1.2, fixed** | Paid in source native coin; table below |
| Gas | Every transaction | **< $0.01 per full flow** (estimate) | All three chains have very cheap gas. Not measured precisely; see §5.4 |
| Slippage tolerance | Every swap | 0.5/1/2% setting | A *maximum*, not a cost. You usually get close to the quote. |

### 5.3 LayerZero fee per direction (fixed per transfer, independent of amount)

| From → To | Fee (native) | ≈ USD |
|---|---|---|
| XDC → Celo | 34.47 XDC | $1.05 |
| XDC → Fuse | 33.31 XDC | $1.01 |
| Celo → XDC | 15.57 CELO | $1.02 |
| Celo → Fuse | 16.03 CELO | $1.05 |
| Fuse → XDC | 158.93 FUSE | ≈ $1.09* |
| Fuse → Celo | 169.22 FUSE | ≈ $1.16* |

\* FUSE USD price is indirect (see §5.1).
The app sends fee × 1.1 and LayerZero refunds the unused part. Because the fee is **fixed**, small transfers are expensive in percentage terms:

| G$ bridged | ≈ USD value | Fixed LZ fee as % of value | + 0.1% bridge fee | **Total cost** |
|---|---|---|---|---|
| 10,000 G$ | $1.16 | ~90% | 0.1% | **~90%** |
| 100,000 G$ | $11.6 | ~9% | 0.1% | **~9%** |
| 1,000,000 G$ | $116 | ~0.9% | 0.1% | **~1%** |
| 10,000,000 G$ | $1,160 | ~0.09% | 0.1% | **~0.2%** |

### 5.4 Gas (estimate)

Gas wasn't measured per transaction. Typical gas usage: approve ≈ 50k, Uniswap v3 swap ≈ 150k, Mento reserve swap ≈ 200–300k (SuperToken), bridge send ≈ 300k. A full 4-step swap or a 6-step native bridge leg is about 0.6–1.2M gas. At these chains' typical gas prices, that is well **under $0.01** per chain. Gas is negligible compared with the reserve spread and the LayerZero fee.

You **must still hold some native coin** for gas:
- **Swap:** on the chain you swap on.
- **Bridge:** on the source chain, enough for the LZ fee plus gas.
- **Native bridge:** on the source, plus a little on the destination for the final swap. "Max" keeps back 1 XDC / 0.05 CELO / 1 FUSE for gas.

---

## 6. Liquidity & price impact

Pool depths at snapshot time:

| Pool | Depth | Comment |
|---|---|---|
| XDC: USDC/WXDC 0.3% (Uniswap v3) | ~37.2k USDC + 3.84M WXDC | Healthy |
| Celo: cUSD/CELO 0.01% (Uniswap v3) | ~3.65k cUSD + 29.4k CELO | **Shallow** |
| Celo: cUSD/CELO 0.3% (Uniswap v3) | ~2.39k cUSD + 58.7k CELO | Fallback; the app picks the better quote |
| Fuse: G$/WFUSE (Voltage v2) | ~2.95M G$ + 50.4k WFUSE (≈ $340 per side) | **Very shallow** |
| GoodDollar reserve (XDC, Celo) | Bonding curve | No pool-style impact at these sizes; price follows the curve |

Approximate price impact + pool fee for selling into each pool (constant-product approximation; v3 concentrated liquidity can differ):

| Trade size | XDC leg 2 (USDC→XDC) | Celo leg 2 (cUSD→CELO) | Fuse (G$→FUSE) |
|---|---|---|---|
| $1 | ~0.3% | ~0.0% | **~0.6%** |
| $10 | ~0.3% | ~0.3% | **~3%** |
| $100 | ~0.6% | ~2.7% | **~23%** |
| $1,000 | ~2.9% | **~21%** | **~75%** |

**What this means:**
- **Fuse:** keep swaps to roughly **≤ $10**. For larger amounts, **bridge G$ to XDC first** and swap there (reserve + deeper pool).
- **Celo:** fine up to about $100. Larger CELO swaps lose a lot in the shallow cUSD/CELO pool. Split the trade, or take cUSD and stop there.
- **XDC:** the deepest second leg; comfortable to around $1,000.

---

## 7. Worked examples

All figures are from snapshot quotes.

### A. Swap 10,000 G$ (~$1.16) to native on each chain
| Chain | Output | ≈ USD |
|---|---|---|
| XDC | 38.06–38.47 XDC (via 1.158 USDC) | $1.16–1.17 |
| Celo | 17.41 CELO (via 1.142 cUSD) | $1.14 |
| Fuse | 169.57 FUSE | ≈ $1.16 (indirect price) |

At this size, all three give roughly the reserve sell value. Costs are only pool fees.

### B. Bridge 1,000 G$ (any direction)
You receive **999 G$** and pay a LayerZero fee of about $1. The fee is roughly **9×** the value moved (1,000 G$ ≈ $0.12). It's only useful for testing.

### C. Native bridge: 200 FUSE → CELO
```
200 FUSE → 11,574 G$ (Voltage) → bridge → 11,563 G$ (−0.1%) → reserve → ~1.32 cUSD → ~20.30 CELO
plus a LayerZero fee of ~169 FUSE (≈ $1.16), paid on top
```
Total spent ≈ 369 FUSE (≈ $2.5) to receive ≈ 20.3 CELO (≈ $1.33). At this size the fixed fee dominates.
This route **does not pay the reserve spread**, because it buys on Voltage rather than the reserve.

### D. Native bridge: XDC → CELO at different sizes
Route: XDC → USDC → (reserve buy) G$ → bridge → (reserve sell) cUSD → CELO.

| You send | Variable loss (spread + pool + bridge fee) | + LZ fee ($1.05) | You receive | **Total loss** |
|---|---|---|---|---|
| $1.22 (40 XDC) | 11.5% | $1.05 | $1.08 | **~52%** |
| $10 | 11.5% | $1.05 | $8.85 | **~20%** |
| $100 | 11.5% (+ ~2.7% Celo pool impact) | $1.05 | ~$86 | **~14–15%** |

---

## 8. Recommendations: when to use what

| Goal | Best option | Why |
|---|---|---|
| Cash out G$ on a chain | **Swap** on that chain | Only the reserve sell price + pool fee |
| Cash out a **large** G$ amount held on Fuse | **Bridge G$ → XDC**, then Swap on XDC | Fuse pool is very shallow; XDC has the reserve + deepest pool |
| Move G$ between chains | **Bridge: G$** with **≥ 100k G$** | Fixed ~$1 LZ fee; under ~100k G$ it costs > 9% |
| Move **native coin** between chains | **Avoid if possible**; otherwise send ≥ $50–100 per transfer | About 11% reserve round-trip + $1 fixed. Fuse-sourced routes skip the reserve buy |
| Recover from a half-finished swap | **Swap tab → "Finish swap"** banner | Sends only the second leg |

A centralized exchange that lists both coins may be cheaper for native↔native moves, but that's outside this app.

---

## 9. Verification: what was and wasn't tested

| Check | XDC | Celo | Fuse |
|---|---|---|---|
| All addresses have code & behave as expected | ✅ | ✅ | ✅ |
| Live quotes (swap, buy, bridge, native bridge) shown in UI | ✅ | ✅ | ✅ |
| Swap G$→native, **full simulation** on mainnet state | ✅ both legs | ✅ both legs (from real holders*) | ⚠️ call reaches `transferFrom` (RPC has no state overrides) |
| Native→G$ buy, simulation | ✅ both legs | ✅ both legs | ✅ |
| Bridge send, simulation | ✅ (XDC→Celo) | ✅ (Celo→Fuse) | ⚠️ route & fee verified, send not simulated |
| `npx tsc`, `npm run lint`, `npm run build` | ✅ | | |
| **Real transaction from a real wallet** | ❌ | ❌ | ❌ |

\* G$ on Celo/XDC is a Superfluid **SuperToken**, and cUSD uses non-standard storage. A fake-balance simulation can't set their balances, so those checks were run as addresses that really hold the tokens (Uniswap pools), with only the allowance overridden.

Observed in real use: a Celo swap **completed leg 1 (G$ → cUSD) but not leg 2**. That led to the recovery banner, allowance polling, and the fresh balance check described below.

---

## 10. Safety design

- **Simulate before signing:** every write is `simulateContract`'d first, so most reverts show up *before* the wallet prompt.
- **Exact approvals:** never unlimited.
- **Fresh balance checks** right before swapping and bridging. The UI disables actions until balances load.
- **RPC-lag tolerance:** after an approval, the app polls until the new allowance is visible (up to ~30 s), and retries simulation on allowance errors. Public RPCs are load-balanced and nodes can lag a block or two.
- **Destination limit check** (`canBridge` on the target chain) before bridging, so funds can't get stuck on arrival.
- **Per-leg slippage protection** (`amountOutMin`) and a 20-minute deadline on DEX swaps.
- **Readable errors:** Superfluid `0x2f4cb941` maps to "G$ balance too low".
- **No custody:** the app holds no keys or funds. It only builds transactions for your wallet to sign.

---

## 11. Known limitations & risks

- **Untested with a real wallet**: see §9. Do a small test per route first.
- **Two-transaction routes aren't atomic**: XDC/Celo swaps and native bridging can stop mid-way. Funds are never lost, but they may sit as USDC/cUSD or as G$ on the destination. Use the recovery banner or the Swap tab.
- **Native bridge needs destination gas** for the final swap. If you have none there, the G$ waits in your wallet until you get some.
- **Reserve spread (~11%)**: an economic cost of GoodDollar's reserve design, not a bug.
- **Shallow pools on Fuse and Celo** (§6): large trades lose a lot to price impact. The quote shows it, so read the output before confirming.
- **Bridge delivery** depends on LayerZero relayers (usually 2–10 minutes). If a message is delayed, track it on LayerZero Scan. Funds are burned on the source and minted when the message executes.
- **Fuse prices** are only as good as the Voltage pool. FUSE USD values here are indirect.
- **Public RPCs** may be slow or rate-limited; the app falls back across several.
- **Multiple wallet extensions** (e.g. BlockWallet and MetaMask) compete for `window.ethereum`. Disable the one you don't want to use.
- **Addresses are hard-coded** in `src/lib/contracts.ts`. If GoodDollar upgrades or migrates contracts, update them from `deployment.json` / `mpb.json`.

---

## 12. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| **HTTP 431** on localhost | Large cookies from other localhost apps | Open `http://127.0.0.1:<port>`, or clear localhost cookies |
| `WebSocket … /_next/hmr failed` | Dev origin not allowed | Already fixed (`allowedDevOrigins: ["127.0.0.1"]`). Restart `npm run dev` |
| `BlankProvider.ts … Unknown response` | BlockWallet extension log noise | Harmless |
| `SuperToken: transfer amount exceeds allowance` | Approval not yet visible on the RPC node, or the wallet lowered the spending cap | Retry. The app now waits for the allowance. Approve at least the full amount |
| `0x2f4cb941` / "G$ balance too low" | Trying to swap G$ you no longer have (e.g. leg 1 already converted it) | Check the recovery banner; use "Finish swap" |
| `STF` / `TRANSFER_FROM_FAILED` | Missing or too-small approval | Re-run; approval is requested automatically |
| Bridge button says a limit reason | Destination `canBridge` failed (min 10 G$, daily limits, closed) | Adjust the amount or try later |
| Native bridge stuck at "Waiting for G$" | LayerZero delivery in progress | Use the LayerZero Scan link. If you close the page, finish via Swap later |
