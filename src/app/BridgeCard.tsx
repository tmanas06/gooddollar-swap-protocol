"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { type Address, formatUnits, isAddress, parseUnits } from "viem";
import { CHAINS, type ChainKey, erc20Abi } from "@/lib/contracts";
import { type BridgeQuote, bridgeGd, lzScanTx, quoteBridge, waitForArrival } from "@/lib/bridge";
import {
  type BuyQuote,
  type Quote,
  buyGdWithNative,
  buyStepsFor,
  quote as quoteSell,
  quoteBuyGd,
  readableError,
  stepsFor,
  swapGdToNative,
} from "@/lib/swap";
import { connectWallet, ensureChain, fmt, short, walletFor } from "@/lib/wallet";

const ORDER: ChainKey[] = ["xdc", "celo", "fuse"];
const name = (k: ChainKey) => CHAINS[k].chain.name.replace(" Network", "");
const DUMMY = "0x000000000000000000000000000000000000dEaD" as Address;
const SLIPPAGE_BPS = 100;
// Native kept back for gas when using "Max" / checking balance in native mode.
const GAS_RESERVE: Record<ChainKey, bigint> = {
  xdc: parseUnits("1", 18),
  celo: parseUnits("0.05", 18),
  fuse: parseUnits("1", 18),
};

type Asset = "gd" | "native";
type Status = "pending" | "active" | "done" | "skipped" | "error";
type StepState = { status: Status; hash?: string };
type StepDef = { id: string; label: string; chain: ChainKey };

type FullQuote = {
  id: string;
  buy?: BuyQuote; // native mode: native -> G$ on source
  bridge: BridgeQuote; // G$ source -> G$ destination
  sell?: Quote; // native mode: G$ -> native on destination
  valueNative?: bigint; // what's being sent, valued in source native (to compare against the LZ fee)
};

// Warn when the LayerZero fee is a large share of what's sent; block (unless acknowledged) when it exceeds it.
const FEE_WARN_PCT = 20;
const FEE_TARGET_PCT = 10n; // suggest an amount that keeps the fee at or below this

function ChainSelect({
  value,
  onChange,
  label,
  disabled,
}: {
  value: ChainKey;
  onChange: (k: ChainKey) => void;
  label: string;
  disabled: boolean;
}) {
  return (
    <label className="flex-1">
      <span className="mb-1 block text-xs text-[var(--muted)]">{label}</span>
      <select
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value as ChainKey)}
        className="w-full rounded-xl border border-[var(--line)] bg-[var(--field)] px-3 py-2 font-medium"
      >
        {ORDER.map((k) => (
          <option key={k} value={k}>
            {name(k)}
          </option>
        ))}
      </select>
    </label>
  );
}

export default function BridgeCard() {
  const [asset, setAsset] = useState<Asset>("gd");
  const [srcKey, setSrcKey] = useState<ChainKey>("fuse");
  const [dstKey, setDstKey] = useState<ChainKey>("celo");
  const src = CHAINS[srcKey];
  const dst = CHAINS[dstKey];

  const [account, setAccount] = useState<Address>();
  const [bal, setBal] = useState<{ key: ChainKey; gd: bigint; native: bigint }>();
  const [amount, setAmount] = useState("");
  const [recipient, setRecipient] = useState("");
  const [lastQuote, setLastQuote] = useState<FullQuote>();
  const [stepDefs, setStepDefs] = useState<StepDef[]>([]);
  const [steps, setSteps] = useState<Record<string, StepState>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [sentHash, setSentHash] = useState<string>();
  const [arrival, setArrival] = useState<{
    status: "waiting" | "arrived";
    amount?: bigint;
    dst: ChainKey;
    thenSell: boolean; // native mode: swap arrived G$ -> native on destination
  }>();
  const [done, setDone] = useState<string>();
  const [feeAcceptedFor, setFeeAcceptedFor] = useState<string>();
  const abortRef = useRef<AbortController | null>(null);

  const inDecimals = asset === "gd" ? src.gd.decimals : 18;
  const amountIn = useMemo(() => {
    try {
      return amount && Number(amount) > 0 ? parseUnits(amount, inDecimals) : 0n;
    } catch {
      return 0n;
    }
  }, [amount, inDecimals]);

  // Native mode always delivers to yourself (you sign the final swap on the destination chain).
  const useRecipient = asset === "gd" && recipient.trim() !== "";
  const recipientInvalid = useRecipient && !isAddress(recipient.trim());
  const target = (useRecipient ? recipient.trim() : account) as Address | undefined;
  const quoteAddr = target ?? DUMMY;
  const quoteId = `${asset}-${srcKey}-${dstKey}-${amountIn}-${quoteAddr}`;

  const loadBalance = async (key: ChainKey, acc: Address) => {
    try {
      const c = CHAINS[key];
      const [gd, native] = await Promise.all([
        c.client.readContract({ address: c.gd.address, abi: erc20Abi, functionName: "balanceOf", args: [acc] }),
        c.client.getBalance({ address: acc }),
      ]);
      setBal({ key, gd, native });
    } catch (e) {
      setError(readableError(e));
    }
  };

  const connect = async () => {
    setError(undefined);
    try {
      const acc = await connectWallet(src);
      setAccount(acc);
      loadBalance(srcKey, acc);
    } catch (e) {
      setError(readableError(e));
    }
  };

  const reset = () => {
    setStepDefs([]);
    setSteps({});
    setError(undefined);
  };

  const pick = (newSrc: ChainKey, newDst: ChainKey) => {
    if (busy) return;
    if (newSrc === newDst) newDst = ORDER.find((k) => k !== newSrc)!;
    const srcChanged = newSrc !== srcKey;
    setSrcKey(newSrc);
    setDstKey(newDst);
    reset();
    if (srcChanged) {
      setAmount("");
      if (account) {
        loadBalance(newSrc, account);
        ensureChain(window.ethereum!, CHAINS[newSrc]).catch((e) => setError(readableError(e)));
      }
    }
  };

  const pickAsset = (a: Asset) => {
    if (busy || a === asset) return;
    setAsset(a);
    setAmount("");
    reset();
  };

  // Debounced quote: [buy] -> bridge (fees + destination limits) -> [sell].
  useEffect(() => {
    if (amountIn === 0n || recipientInvalid) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const s = CHAINS[srcKey];
        const d = CHAINS[dstKey];
        const buy = asset === "native" ? await quoteBuyGd(s, amountIn) : undefined;
        const gdIn = buy ? buy.gdOut : amountIn;
        const bridge = await quoteBridge(s, d, account ?? quoteAddr, quoteAddr, gdIn);
        const sell = asset === "native" && bridge.received > 0n ? await quoteSell(d, bridge.received) : undefined;
        const valueNative =
          asset === "native" ? amountIn : await quoteSell(s, amountIn).then((r) => r.out, () => undefined);
        if (!cancelled) {
          setLastQuote({ id: quoteId, buy, bridge, sell, valueNative });
          setError(undefined);
        }
      } catch (e) {
        if (!cancelled) setError(`Quote failed: ${readableError(e)}`);
      }
    }, 450);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [amountIn, asset, srcKey, dstKey, quoteAddr, account, recipientInvalid, quoteId]);

  useEffect(() => () => abortRef.current?.abort(), []);

  const q = lastQuote?.id === quoteId && amountIn > 0n ? lastQuote : undefined;
  const b = bal?.key === srcKey ? bal : undefined;
  const quoting = amountIn > 0n && !q && !error && !recipientInvalid;
  const lzWithBuffer = q ? (q.bridge.lzFee * 110n) / 100n : 0n;

  // Balance checks
  const insufficient =
    b !== undefined && (asset === "gd" ? amountIn > b.gd : amountIn + lzWithBuffer + GAS_RESERVE[srcKey] > b.native);
  const noGasForLz = asset === "gd" && b !== undefined && q !== undefined && b.native < lzWithBuffer;
  const maxNative = b ? b.native - lzWithBuffer - GAS_RESERVE[srcKey] : 0n;

  // LayerZero fee vs. value sent (both in source native).
  const valueNative = q?.valueNative;
  const feePct =
    q && valueNative && valueNative > 0n ? Number((q.bridge.lzFee * 10_000n) / valueNative) / 100 : undefined;
  const feeTooHigh = feePct !== undefined && feePct >= 100;
  const feeAccepted = feeAcceptedFor === quoteId;
  // Amount (in input units) at which the fee drops to FEE_TARGET_PCT of what's sent.
  const suggestedAmount =
    q && valueNative && valueNative > 0n ? (amountIn * q.bridge.lzFee * (100n / FEE_TARGET_PCT)) / valueNative : undefined;

  const setMax = () => {
    if (!b) return;
    if (asset === "gd") setAmount(formatUnits(b.gd, src.gd.decimals));
    else if (maxNative > 0n) setAmount(formatUnits(maxNative, 18));
    else setError(`Not enough ${src.nativeSymbol} to cover the LayerZero fee and gas`);
  };

  const onProgress = (prefix: string) => (id: string, status: Status, hash?: `0x${string}`) =>
    setSteps((s) => ({ ...s, [`${prefix}:${id}`]: { status, hash: hash ?? s[`${prefix}:${id}`]?.hash } }));

  const runningStep = () => Object.entries(stepsRef.current).find(([, v]) => v.status === "active")?.[0];
  const stepsRef = useRef(steps);
  useEffect(() => {
    stepsRef.current = steps;
  }, [steps]);

  const markError = () => {
    const id = runningStep();
    if (id) setSteps((s) => ({ ...s, [id]: { ...s[id], status: "error" } }));
  };

  const doBridge = async () => {
    if (!account || !q || !target) return;
    const s = src;
    const d = dst;
    const sKey = srcKey;
    const dKey = dstKey;
    setBusy(true);
    setError(undefined);
    setSentHash(undefined);
    setArrival(undefined);
    setDone(undefined);

    const defs: StepDef[] = [
      ...(asset === "native" ? buyStepsFor(s).map((x) => ({ ...x, id: `buy:${x.id}`, chain: sKey })) : []),
      { id: "bridge:approve", label: "Approve G$ for the bridge", chain: sKey },
      { id: "bridge:bridge", label: `Send G$ ${name(sKey)} → ${name(dKey)}`, chain: sKey },
      ...(asset === "native"
        ? stepsFor(d).map((x) => ({ ...x, id: `sell:${x.id}`, chain: dKey, label: `${x.label} on ${name(dKey)}` }))
        : []),
    ];
    setStepDefs(defs);
    setSteps(Object.fromEntries(defs.map((x) => [x.id, { status: "pending" as Status }])));

    try {
      await ensureChain(window.ethereum!, s);
      const wallet = walletFor(s);

      // 1) native mode: buy G$ on the source chain
      let gdToBridge = amountIn;
      if (asset === "native") {
        gdToBridge = await buyGdWithNative({
          cfg: s,
          wallet,
          account,
          nativeIn: amountIn,
          slippageBps: SLIPPAGE_BPS,
          onProgress: onProgress("buy"),
        });
      }

      // 2) bridge G$
      const before = await d.client.readContract({
        address: d.gd.address,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [target],
      });
      const { hash } = await bridgeGd({
        src: s,
        dst: d,
        wallet,
        account,
        target,
        amountIn: gdToBridge,
        onProgress: onProgress("bridge"),
      });
      setSentHash(hash);
      setAmount("");

      // 3) wait for delivery on the destination chain
      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;
      const thenSell = asset === "native";
      setArrival({ status: "waiting", dst: dKey, thenSell });
      waitForArrival(d, target, before, ac.signal).then((got) => {
        if (!ac.signal.aborted) setArrival({ status: "arrived", amount: got, dst: dKey, thenSell });
      });
      if (!thenSell) setDone(`Bridged ${fmt(gdToBridge, s.gd.decimals, 2)} G$ to ${name(dKey)}`);
    } catch (e) {
      markError();
      setError(readableError(e));
    } finally {
      setBusy(false);
      loadBalance(sKey, account);
    }
  };

  // Native mode, final step: swap the G$ that arrived into the destination's native coin.
  const doSellOnDestination = async () => {
    if (!account || arrival?.status !== "arrived" || !arrival.amount) return;
    const d = CHAINS[arrival.dst];
    setBusy(true);
    setError(undefined);
    try {
      await ensureChain(window.ethereum!, d);
      const native = await d.client.getBalance({ address: account });
      if (native === 0n)
        throw new Error(`You need a little ${d.nativeSymbol} on ${name(arrival.dst)} to pay gas for the final swap.`);
      const out = await swapGdToNative({
        cfg: d,
        wallet: walletFor(d),
        account,
        gdIn: arrival.amount,
        slippageBps: SLIPPAGE_BPS,
        onProgress: onProgress("sell"),
      });
      setDone(`Done: received ~${fmt(out, 18, 4)} ${d.nativeSymbol} on ${name(arrival.dst)}`);
      setArrival(undefined);
    } catch (e) {
      markError();
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };

  const outSymbol = asset === "native" ? dst.nativeSymbol : "G$";
  const outAmount = q ? (asset === "native" ? (q.sell?.out ?? 0n) : q.bridge.received) : 0n;
  const outDecimals = asset === "native" ? 18 : dst.gd.decimals;

  let cta = "Bridge";
  if (!account) cta = "Connect wallet";
  else if (!b) cta = "Loading balance…";
  else if (amountIn === 0n) cta = "Enter an amount";
  else if (recipientInvalid) cta = "Invalid recipient address";
  else if (quoting || !q) cta = "Fetching quote…";
  else if (!q.bridge.ok) cta = q.bridge.reason ?? "Bridge limits not met";
  else if (insufficient)
    cta =
      asset === "gd"
        ? `Insufficient G$ on ${name(srcKey)}`
        : `Need ${src.nativeSymbol} for amount + ~${fmt(lzWithBuffer, 18, 2)} fee + gas`;
  else if (noGasForLz) cta = `Need ~${fmt(lzWithBuffer, 18, 2)} ${src.nativeSymbol} for fees`;
  else if (feeTooHigh && !feeAccepted) cta = "Fee is more than you're sending";
  else if (busy) cta = "Bridging…";
  else cta = asset === "native" ? `Bridge ${src.nativeSymbol} → ${dst.nativeSymbol}` : "Bridge G$";
  const disabled = account
    ? busy ||
      !b ||
      amountIn === 0n ||
      recipientInvalid ||
      !q ||
      !q.bridge.ok ||
      insufficient ||
      noGasForLz ||
      (feeTooHigh && !feeAccepted)
    : false;

  return (
    <div className="w-full max-w-md">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="text-xl font-semibold tracking-tight">
          Bridge {asset === "gd" ? "G$" : `${src.nativeSymbol} → ${dst.nativeSymbol}`}
        </h1>
        {account ? (
          <span className="rounded-full border border-[var(--line)] px-3 py-1 font-mono text-sm">{short(account)}</span>
        ) : (
          <button onClick={connect} className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-medium text-white">
            Connect
          </button>
        )}
      </div>

      <div className="mb-3 grid grid-cols-2 gap-1 rounded-2xl border border-[var(--line)] bg-[var(--card)] p-1" role="tablist">
        {(
          [
            ["gd", "G$"],
            ["native", "Native coin"],
          ] as const
        ).map(([a, label]) => (
          <button
            key={a}
            role="tab"
            aria-selected={asset === a}
            disabled={busy}
            onClick={() => pickAsset(a)}
            className={`rounded-xl py-2 text-sm font-medium transition ${
              asset === a ? "bg-[var(--accent)] text-white" : "text-[var(--muted)] hover:bg-[var(--field)]"
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="rounded-3xl border border-[var(--line)] bg-[var(--card)] p-4 shadow-sm">
        <div className="flex items-end gap-2">
          <ChainSelect label="From" value={srcKey} disabled={busy} onChange={(k) => pick(k, dstKey)} />
          <button
            aria-label="Swap direction"
            disabled={busy}
            onClick={() => pick(dstKey, srcKey)}
            className="mb-0.5 rounded-xl border border-[var(--line)] px-3 py-2 hover:bg-[var(--field)]"
          >
            ⇄
          </button>
          <ChainSelect label="To" value={dstKey} disabled={busy} onChange={(k) => pick(srcKey, k)} />
        </div>

        <div className="mt-3 rounded-2xl bg-[var(--field)] p-4">
          <div className="flex justify-between text-sm text-[var(--muted)]">
            <span>You send</span>
            {b && (
              <button className="hover:text-[var(--fg)]" onClick={setMax} disabled={busy}>
                Balance: {asset === "gd" ? fmt(b.gd, src.gd.decimals, 2) : fmt(b.native, 18, 4)} · Max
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
            <span className="rounded-full bg-[var(--card)] px-3 py-1 font-medium">
              {asset === "gd" ? "G$" : src.nativeSymbol}
            </span>
          </div>
        </div>

        <div className="my-1 flex justify-center text-[var(--muted)]">↓</div>

        <div className="rounded-2xl bg-[var(--field)] p-4">
          <div className="text-sm text-[var(--muted)]">You receive on {name(dstKey)} (estimated)</div>
          <div className="mt-2 flex items-center gap-3">
            <span className={`min-w-0 flex-1 truncate text-3xl ${quoting ? "opacity-50" : ""}`}>
              {q ? fmt(outAmount, outDecimals, asset === "native" ? 6 : 2) : "0"}
            </span>
            <span className="rounded-full bg-[var(--card)] px-3 py-1 font-medium">{outSymbol}</span>
          </div>
        </div>

        {asset === "gd" && (
          <label className="mt-3 block">
            <span className="mb-1 block px-1 text-xs text-[var(--muted)]">
              Recipient on {name(dstKey)} (optional, defaults to you)
            </span>
            <input
              value={recipient}
              disabled={busy}
              placeholder={account ?? "0x…"}
              onChange={(e) => setRecipient(e.target.value)}
              className={`w-full rounded-xl border bg-[var(--field)] px-3 py-2 font-mono text-sm outline-none ${
                recipientInvalid ? "border-red-500" : "border-[var(--line)]"
              }`}
            />
          </label>
        )}

        {q && (
          <dl className="mt-3 space-y-1.5 px-1 text-sm text-[var(--muted)]">
            {asset === "native" && q.buy && (
              <div className="flex justify-between gap-4">
                <dt>Route</dt>
                <dd className="text-right">
                  {src.nativeSymbol} → {fmt(q.buy.gdOut, src.gd.decimals, 0)} G$ → bridge →{" "}
                  {fmt(q.bridge.received, dst.gd.decimals, 0)} G$ → {dst.nativeSymbol}
                </dd>
              </div>
            )}
            {asset === "gd" && (
              <div className="flex justify-between">
                <dt>You receive</dt>
                <dd className="font-medium text-[var(--fg)]">{fmt(q.bridge.received, dst.gd.decimals, 2)} G$</dd>
              </div>
            )}
            <div className="flex justify-between">
              <dt>Bridge fee (0.1%)</dt>
              <dd>{fmt(q.bridge.bridgeFee, dst.gd.decimals, 2)} G$</dd>
            </div>
            <div className="flex justify-between">
              <dt>LayerZero fee</dt>
              <dd>
                ~{fmt(q.bridge.lzFee, 18, 3)} {src.nativeSymbol}
                {feePct !== undefined && ` (${feePct >= 1000 ? ">1000" : feePct.toFixed(feePct < 10 ? 1 : 0)}% of amount)`}
                {asset === "native" && " on top"}
              </dd>
            </div>
            <div className="flex justify-between">
              <dt>Arrives in</dt>
              <dd>usually 2–10 min</dd>
            </div>
          </dl>
        )}

        {q && feePct !== undefined && feePct >= FEE_WARN_PCT && (
          <div
            className={`mt-3 rounded-xl p-3 text-sm ${
              feeTooHigh ? "bg-red-500/10 text-red-700 dark:text-red-400" : "bg-amber-500/10 text-amber-800 dark:text-amber-300"
            }`}
          >
            <p>
              {feeTooHigh ? (
                <>
                  The LayerZero fee (~{fmt(q.bridge.lzFee, 18, 2)} {src.nativeSymbol}) is worth{" "}
                  <b>more than what you&apos;re sending</b>. It&apos;s a flat per-transfer fee, so small amounts lose money.
                </>
              ) : (
                <>
                  The LayerZero fee is <b>~{feePct.toFixed(0)}%</b> of what you&apos;re sending. It&apos;s a flat
                  per-transfer fee, so larger amounts are much cheaper proportionally.
                </>
              )}
              {suggestedAmount !== undefined && suggestedAmount > amountIn && (
                <>
                  {" "}
                  Send at least ~{fmt(suggestedAmount, inDecimals, asset === "gd" ? 0 : 2)}{" "}
                  {asset === "gd" ? "G$" : src.nativeSymbol} to keep it under {FEE_TARGET_PCT.toString()}%.
                </>
              )}
            </p>
            {feeTooHigh && (
              <label className="mt-2 flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={feeAccepted}
                  disabled={busy}
                  onChange={(e) => setFeeAcceptedFor(e.target.checked ? quoteId : undefined)}
                />
                I understand, bridge anyway
              </label>
            )}
          </div>
        )}

        {asset === "native" && (
          <p className="mt-3 rounded-xl bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
            There is no direct native-coin bridge between these chains, so this routes through G$: buy G$ on{" "}
            {name(srcKey)}, bridge it, then sell on {name(dstKey)}. The GoodDollar reserve (Celo/XDC) has a ~10% buy/sell
            spread, so expect to lose roughly 10% plus the LayerZero fee. After the G$ arrives you confirm one more swap on{" "}
            {name(dstKey)} (needs a little {dst.nativeSymbol} for gas).
          </p>
        )}

        <button
          onClick={account ? doBridge : connect}
          disabled={disabled}
          className="mt-4 w-full rounded-2xl bg-[var(--accent)] py-3.5 text-lg font-medium text-white transition disabled:cursor-not-allowed disabled:opacity-40"
        >
          {cta}
        </button>

        {stepDefs.length > 0 && (
          <ol className="mt-4 space-y-2 text-sm">
            {stepDefs.map(({ id, label, chain }) => {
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
                    <a
                      className="text-[var(--accent)] underline"
                      href={`${CHAINS[chain].chain.blockExplorers!.default.url}/tx/${s.hash}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      tx
                    </a>
                  )}
                </li>
              );
            })}
          </ol>
        )}

        {sentHash && arrival && (
          <div className="mt-3 rounded-xl bg-[var(--field)] p-3 text-sm">
            {arrival.status === "arrived" ? (
              <p className="text-green-700 dark:text-green-400">
                ✓ Arrived: {fmt(arrival.amount ?? 0n, CHAINS[arrival.dst].gd.decimals, 2)} G$ on {name(arrival.dst)}
              </p>
            ) : (
              <p className="animate-pulse">Sent. Waiting for G$ to arrive on {name(arrival.dst)}…</p>
            )}
            <a className="mt-1 inline-block text-[var(--accent)] underline" href={lzScanTx(sentHash)} target="_blank" rel="noreferrer">
              Track on LayerZero Scan
            </a>
            {arrival.thenSell && arrival.status === "arrived" && (
              <button
                onClick={doSellOnDestination}
                disabled={busy}
                className="mt-3 w-full rounded-xl bg-[var(--accent)] py-2.5 font-medium text-white disabled:opacity-40"
              >
                Final step: swap G$ → {CHAINS[arrival.dst].nativeSymbol} on {name(arrival.dst)}
              </button>
            )}
            {arrival.thenSell && arrival.status === "waiting" && (
              <p className="mt-2 text-xs text-[var(--muted)]">
                Keep this page open. If you close it, your G$ still arrives — finish with Swap → {name(arrival.dst)}.
              </p>
            )}
          </div>
        )}

        {done && <p className="mt-3 rounded-xl bg-green-500/10 p-3 text-sm text-green-700 dark:text-green-400">{done}</p>}
        {error && <p className="mt-3 break-words rounded-xl bg-red-500/10 p-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      </div>

      <p className="mt-4 px-2 text-center text-xs text-[var(--muted)]">
        Uses GoodDollar&apos;s official MessagePassingBridge (LayerZero): G$ is burned on {name(srcKey)} and minted on{" "}
        {name(dstKey)}. Min 10 G$ bridged. LayerZero fee is paid in {src.nativeSymbol}; any excess is refunded.
      </p>
    </div>
  );
}
