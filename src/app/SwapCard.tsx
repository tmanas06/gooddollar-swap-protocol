"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Address, formatUnits, parseUnits } from "viem";
import { ensureChain, fmt, short, walletFor } from "@/lib/wallet";
import { CHAINS, type ChainKey } from "@/lib/contracts";
import {
  type StepStatus,
  applySlippage,
  buyGdWithNative,
  buyStepsFor,
  getBalances,
  quote,
  quoteBuyGd,
  quoteStable,
  readableError,
  stableStepsFor,
  stepsFor,
  swapGdToNative,
  swapStableToNative,
} from "@/lib/swap";

const errMsg = readableError;

const ORDER: ChainKey[] = ["xdc", "celo", "fuse"];

/** sell: G$ -> native. buy: native -> G$. */
type Dir = "sell" | "buy";

type Q = {
  key: ChainKey;
  dir: Dir;
  amountIn: bigint;
  out: bigint;
  mid?: { amount: bigint; symbol: string; decimals: number };
};

// Native kept back when pressing Max on a buy, so the user can still pay gas.
const GAS_RESERVE = 10n ** 17n; // 0.1 native

export default function SwapCard() {
  const [chainKey, setChainKey] = useState<ChainKey>("xdc");
  const cfg = CHAINS[chainKey];
  const [account, setAccount] = useState<Address>();
  const [balances, setBalances] = useState<{
    key: ChainKey;
    gd: bigint;
    native: bigint;
    stable: bigint;
    stableOut: bigint; // quoted native for the leftover stable balance
  }>();
  const [activeSteps, setActiveSteps] = useState<"full" | "stable">("full");
  const [dir, setDir] = useState<Dir>("sell");
  const [amount, setAmount] = useState("");
  const [lastQuote, setLastQuote] = useState<Q>();
  const [slippageBps, setSlippageBps] = useState(100);
  const [steps, setSteps] = useState<Record<string, { status: StepStatus; hash?: string }>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [success, setSuccess] = useState<string>();

  const inDecimals = dir === "sell" ? cfg.gd.decimals : 18;
  const outDecimals = dir === "sell" ? 18 : cfg.gd.decimals;
  const inSymbol = dir === "sell" ? "G$" : cfg.nativeSymbol;
  const outSymbol = dir === "sell" ? cfg.nativeSymbol : "G$";

  const amountIn = useMemo(() => {
    try {
      return amount && Number(amount) > 0 ? parseUnits(amount, inDecimals) : 0n;
    } catch {
      return 0n;
    }
  }, [amount, inDecimals]);

  const flip = () => {
    if (busy) return;
    setDir((d) => (d === "sell" ? "buy" : "sell"));
    setAmount("");
    setSteps({});
    setError(undefined);
    setSuccess(undefined);
  };

  const refreshBalances = useCallback(async (key: ChainKey, acc: Address) => {
    try {
      const b = await getBalances(CHAINS[key], acc);
      const stableOut = await quoteStable(CHAINS[key], b.stable).catch(() => 0n);
      setBalances({ key, ...b, stableOut });
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);

  const connect = async () => {
    setError(undefined);
    const provider = window.ethereum;
    if (!provider) {
      setError("No wallet found. Install MetaMask or another EVM wallet.");
      return;
    }
    try {
      await provider.request({ method: "eth_requestAccounts" });
      await ensureChain(provider, cfg);
      const [acc] = await walletFor(cfg).getAddresses();
      setAccount(acc);
      refreshBalances(chainKey, acc);
    } catch (e) {
      setError(errMsg(e));
    }
  };

  const selectChain = async (key: ChainKey) => {
    if (key === chainKey || busy) return;
    setChainKey(key);
    setAmount("");
    setSteps({});
    setError(undefined);
    setSuccess(undefined);
    if (account) {
      refreshBalances(key, account);
      try {
        await ensureChain(window.ethereum!, CHAINS[key]);
      } catch (e) {
        setError(errMsg(e));
      }
    }
  };

  // React to wallet account changes.
  const chainKeyRef = useRef(chainKey);
  useEffect(() => {
    chainKeyRef.current = chainKey;
  }, [chainKey]);
  useEffect(() => {
    const p = window.ethereum;
    if (!p?.on) return;
    const onAccounts = (accs: string[]) => {
      const acc = accs[0] as Address | undefined;
      setAccount(acc);
      if (acc) refreshBalances(chainKeyRef.current, acc);
      else setBalances(undefined);
    };
    p.on("accountsChanged", onAccounts);
    return () => p.removeListener?.("accountsChanged", onAccounts);
  }, [refreshBalances]);

  // Debounced quoting. The quote is only shown while it matches the current input + chain.
  useEffect(() => {
    if (amountIn === 0n) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const c = CHAINS[chainKey];
        const res =
          dir === "sell"
            ? await quote(c, amountIn).then((r) => ({ out: r.out, mid: r.mid }))
            : await quoteBuyGd(c, amountIn).then((r) => ({ out: r.gdOut, mid: r.mid }));
        if (!cancelled) {
          setLastQuote({ ...res, key: chainKey, dir, amountIn });
          setError(undefined);
        }
      } catch (e) {
        if (!cancelled) setError(`Quote failed: ${errMsg(e)}`);
      }
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [amountIn, chainKey, dir]);

  const q =
    lastQuote && amountIn > 0n && lastQuote.key === chainKey && lastQuote.dir === dir && lastQuote.amountIn === amountIn
      ? lastQuote
      : undefined;
  const quoting = amountIn > 0n && !q && !error;
  const bal = balances?.key === chainKey ? balances : undefined;
  const inBalance = bal ? (dir === "sell" ? bal.gd : bal.native) : undefined;
  const outBalance = bal ? (dir === "sell" ? bal.native : bal.gd) : undefined;
  const insufficient = inBalance !== undefined && amountIn > inBalance;
  const noGas = bal !== undefined && bal.native === 0n;
  const fullSteps = () => (dir === "sell" ? stepsFor(cfg) : buyStepsFor(cfg));
  const stepList = activeSteps === "stable" ? stableStepsFor(cfg) : fullSteps();
  // Reserve route applies slippage on both legs.
  const minReceived = q
    ? cfg.route.kind === "reserve-v3"
      ? applySlippage(applySlippage(q.out, slippageBps), slippageBps)
      : applySlippage(q.out, slippageBps)
    : 0n;
  const stableSym = cfg.route.kind === "reserve-v3" ? cfg.route.stable.symbol : "";
  const stableDec = cfg.route.kind === "reserve-v3" ? cfg.route.stable.decimals : 18;
  // Leftover stable from an interrupted G$ swap (ignore dust below 0.01).
  const leftover = bal && bal.stable * 100n >= 10n ** BigInt(stableDec) ? bal.stable : 0n;

  const run = async (mode: "full" | "stable") => {
    if (!account) return;
    if (mode === "full" && !q) return;
    setBusy(true);
    setError(undefined);
    setSuccess(undefined);
    setActiveSteps(mode);
    const list = mode === "stable" ? stableStepsFor(cfg) : fullSteps();
    setSteps(Object.fromEntries(list.map((s) => [s.id, { status: "pending" as StepStatus }])));
    let currentStep: string | undefined;
    const onProgress = (id: string, status: StepStatus, hash?: `0x${string}`) => {
      currentStep = id;
      setSteps((s) => ({ ...s, [id]: { status, hash: hash ?? s[id]?.hash } }));
    };
    try {
      await ensureChain(window.ethereum!, cfg);
      const wallet = walletFor(cfg);
      if (mode === "stable") {
        const out = await swapStableToNative({ cfg, wallet, account, amount: leftover, slippageBps, onProgress });
        setSuccess(`Swapped ${fmt(leftover, stableDec, 4)} ${stableSym} for ~${fmt(out, 18, 4)} ${cfg.nativeSymbol}`);
      } else if (dir === "sell") {
        const out = await swapGdToNative({ cfg, wallet, account, gdIn: amountIn, slippageBps, onProgress });
        setSuccess(
          `Swapped ${fmt(amountIn, cfg.gd.decimals, 2)} G$ for ~${fmt(out, 18, 4)} ${cfg.nativeSymbol} on ${cfg.chain.name}`,
        );
        setAmount("");
      } else {
        const got = await buyGdWithNative({ cfg, wallet, account, nativeIn: amountIn, slippageBps, onProgress });
        setSuccess(
          `Swapped ${fmt(amountIn, 18, 4)} ${cfg.nativeSymbol} for ${fmt(got, cfg.gd.decimals, 2)} G$ on ${cfg.chain.name}`,
        );
        setAmount("");
      }
    } catch (e) {
      if (currentStep) setSteps((s) => ({ ...s, [currentStep!]: { ...s[currentStep!], status: "error" } }));
      setError(errMsg(e));
    } finally {
      setBusy(false);
      refreshBalances(chainKey, account);
    }
  };

  const rate = q ? Number(formatUnits(q.out, outDecimals)) / Number(formatUnits(q.amountIn, inDecimals)) : undefined;

  let cta = "Swap";
  if (!account) cta = "Connect wallet";
  else if (!bal) cta = "Loading balance…";
  else if (amountIn === 0n) cta = "Enter an amount";
  else if (insufficient) cta = `Insufficient ${inSymbol} balance`;
  else if (noGas) cta = `Need ${cfg.nativeSymbol} for gas`;
  else if (quoting || !q) cta = "Fetching quote…";
  else if (busy) cta = "Swapping…";

  const disabled = account ? busy || !bal || quoting || !q || amountIn === 0n || insufficient || noGas : false;
  const setMax = () => {
    if (inBalance === undefined) return;
    const max = dir === "sell" ? inBalance : inBalance > GAS_RESERVE ? inBalance - GAS_RESERVE : 0n;
    setAmount(formatUnits(max, inDecimals));
  };
  const explorer = cfg.chain.blockExplorers!.default.url;

  return (
    <div className="w-full max-w-md">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-semibold tracking-tight">
          {inSymbol} → {outSymbol}
        </h1>
        {account ? (
          <span className="rounded-full border border-[var(--line)] px-3 py-1 font-mono text-sm">{short(account)}</span>
        ) : (
          <button onClick={connect} className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-white">
            Connect
          </button>
        )}
      </div>

      <div className="mb-3 grid grid-cols-3 gap-1 rounded-2xl border border-[var(--line)] bg-[var(--card)] p-1" role="tablist">
        {ORDER.map((k) => (
          <button
            key={k}
            role="tab"
            aria-selected={k === chainKey}
            disabled={busy}
            onClick={() => selectChain(k)}
            className={`rounded-xl py-2 text-sm font-medium transition ${
              k === chainKey ? "bg-[var(--accent)] text-white" : "text-[var(--muted)] hover:bg-[var(--field)]"
            }`}
          >
            {CHAINS[k].chain.name.replace(" Network", "")}
          </button>
        ))}
      </div>

      {leftover > 0n && (
        <div className="mb-3 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
          <p>
            You have <b>{fmt(leftover, stableDec, 4)} {stableSym}</b> on {cfg.chain.name}
            {bal && bal.stableOut > 0n && (
              <>
                {" "}
                (≈ {fmt(bal.stableOut, 18, 4)} {cfg.nativeSymbol})
              </>
            )}
            , probably from an unfinished swap.
          </p>
          <button
            onClick={() => run("stable")}
            disabled={busy || noGas}
            className="mt-3 w-full rounded-xl bg-[var(--accent)] py-2.5 font-medium text-white disabled:opacity-40"
          >
            {noGas ? `Need ${cfg.nativeSymbol} for gas` : `Finish swap: ${stableSym} → ${cfg.nativeSymbol}`}
          </button>
        </div>
      )}

      <div className="rounded-3xl border border-[var(--line)] bg-[var(--card)] p-4 shadow-sm">
        <div className="rounded-2xl bg-[var(--field)] p-4">
          <div className="flex justify-between text-sm text-[var(--muted)]">
            <span>You pay</span>
            {inBalance !== undefined && (
              <button className="hover:text-[var(--fg)]" onClick={setMax} disabled={busy}>
                Balance: {fmt(inBalance, inDecimals, dir === "sell" ? 2 : 4)} · Max
              </button>
            )}
          </div>
          <div className="mt-2 flex items-center gap-3">
            <input
              inputMode="decimal"
              placeholder="0"
              value={amount}
              disabled={busy}
              onChange={(e) => {
                const v = e.target.value.replace(",", ".");
                if (new RegExp(`^\\d*\\.?\\d{0,${inDecimals}}$`).test(v)) setAmount(v);
              }}
              className="min-w-0 flex-1 bg-transparent text-3xl outline-none placeholder:text-[var(--muted)]"
            />
            <span className="rounded-full bg-[var(--card)] px-3 py-1 font-medium">{inSymbol}</span>
          </div>
        </div>

        <div className="-my-2 flex justify-center">
          <button
            onClick={flip}
            disabled={busy}
            aria-label="Reverse swap direction"
            title="Reverse swap direction"
            className="relative z-10 flex h-9 w-9 items-center justify-center rounded-xl border-4 border-[var(--card)] bg-[var(--field)] text-[var(--muted)] transition hover:text-[var(--fg)] disabled:opacity-40"
          >
            ⇅
          </button>
        </div>

        <div className="rounded-2xl bg-[var(--field)] p-4">
          <div className="flex justify-between text-sm text-[var(--muted)]">
            <span>You receive (estimated)</span>
            {outBalance !== undefined && <span>Balance: {fmt(outBalance, outDecimals, dir === "sell" ? 4 : 2)}</span>}
          </div>
          <div className="mt-2 flex items-center gap-3">
            <span className={`min-w-0 flex-1 truncate text-3xl ${quoting ? "opacity-50" : ""}`}>
              {q ? fmt(q.out, outDecimals, dir === "sell" ? 6 : 2) : "0"}
            </span>
            <span className="rounded-full bg-[var(--card)] px-3 py-1 font-medium">{outSymbol}</span>
          </div>
        </div>

        {q && (
          <dl className="mt-3 space-y-1.5 px-1 text-sm text-[var(--muted)]">
            <div className="flex justify-between">
              <dt>Rate</dt>
              <dd>
                1 {inSymbol} ≈ {rate?.toPrecision(4)} {outSymbol}
              </dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt>Route</dt>
              <dd className="text-right">
                {q.mid
                  ? `${inSymbol} → ${fmt(q.mid.amount, q.mid.decimals, 4)} ${q.mid.symbol} → ${outSymbol}`
                  : cfg.route.kind === "v2"
                    ? `${inSymbol} → ${outSymbol} (${cfg.route.dexName})`
                    : cfg.routeLabel}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt>Minimum received</dt>
              <dd>
                {fmt(minReceived, outDecimals, dir === "sell" ? 6 : 2)} {outSymbol}
              </dd>
            </div>
          </dl>
        )}

        <div className="mt-3 flex items-center justify-between px-1 text-sm">
          <span className="text-[var(--muted)]">Slippage{cfg.route.kind === "reserve-v3" ? " (per leg)" : ""}</span>
          <div className="flex gap-1">
            {[50, 100, 200].map((bps) => (
              <button
                key={bps}
                onClick={() => setSlippageBps(bps)}
                disabled={busy}
                className={`rounded-full px-2.5 py-0.5 ${
                  slippageBps === bps ? "bg-[var(--accent)] text-white" : "bg-[var(--field)]"
                }`}
              >
                {bps / 100}%
              </button>
            ))}
          </div>
        </div>

        <button
          onClick={account ? () => run("full") : connect}
          disabled={disabled}
          className="mt-4 w-full rounded-2xl bg-[var(--accent)] py-3.5 text-lg font-medium text-white transition disabled:cursor-not-allowed disabled:opacity-40"
        >
          {cta}
        </button>

        {Object.keys(steps).length > 0 && (
          <ol className="mt-4 space-y-2 text-sm">
            {stepList.map(({ id, label }) => {
              const s = steps[id];
              const icon = { pending: "○", active: "◌", done: "●", skipped: "–", error: "✕" }[s?.status ?? "pending"];
              return (
                <li key={id} className="flex items-center justify-between gap-2">
                  <span className={s?.status === "active" ? "animate-pulse" : s?.status === "skipped" ? "opacity-50" : ""}>
                    <span className="mr-2 inline-block w-3">{icon}</span>
                    {label}
                    {s?.status === "skipped" && " (already approved)"}
                  </span>
                  {s?.hash && (
                    <a className="text-[var(--accent)] underline" href={`${explorer}/tx/${s.hash}`} target="_blank" rel="noreferrer">
                      tx
                    </a>
                  )}
                </li>
              );
            })}
          </ol>
        )}

        {error && <p className="mt-3 break-words rounded-xl bg-red-500/10 p-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
        {success && <p className="mt-3 rounded-xl bg-green-500/10 p-3 text-sm text-green-700 dark:text-green-400">{success}</p>}
      </div>

      <p className="mt-4 px-2 text-center text-xs text-[var(--muted)]">
        {cfg.route.kind === "reserve-v3"
          ? dir === "sell"
            ? `Swaps G$ via the GoodDollar reserve, then ${cfg.route.stable.symbol} → ${cfg.nativeSymbol} on Uniswap v3. Up to 4 wallet confirmations.`
            : `Swaps ${cfg.nativeSymbol} → ${cfg.route.stable.symbol} on Uniswap v3, then buys G$ from the GoodDollar reserve. Up to ${cfg.route.unwrap ? 3 : 4} wallet confirmations.`
          : dir === "sell"
            ? `Swaps G$ → ${cfg.nativeSymbol} on ${cfg.route.dexName}. Up to 2 wallet confirmations.`
            : `Swaps ${cfg.nativeSymbol} → G$ on ${cfg.route.dexName}. 1 wallet confirmation.`}{" "}
        You need a little {cfg.nativeSymbol} for gas.
      </p>
    </div>
  );
}
