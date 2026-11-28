import { type Address, type WalletClient, encodePacked, formatUnits } from "viem";
import { type ChainCfg, GD_BRIDGE, bridgeAbi, erc20Abi } from "./contracts";

// Same as the contract's default LZ adapter params (version 1, 400k gas on destination).
const ADAPTER_PARAMS = encodePacked(["uint16", "uint256"], [1, 400_000n]);

/** G$ uses 18 decimals on Celo/XDC and 2 on Fuse; the bridge works in 18-decimal "normalized" units. */
const to18 = (amount: bigint, decimals: number) => amount * 10n ** BigInt(18 - decimals);
const from18 = (amount: bigint, decimals: number) => amount / 10n ** BigInt(18 - decimals);

export type BridgeQuote = {
  amountIn: bigint; // source decimals
  received: bigint; // target decimals, after bridge fee
  bridgeFee: bigint; // target decimals
  lzFee: bigint; // source native, 18 decimals
  ok: boolean;
  reason?: string;
};

const REASONS: Record<string, string> = {
  minAmount: "Below the bridge minimum (10 G$)",
  accountDailyLimit: "Exceeds your 24h bridge limit",
  txLimit: "Exceeds the per-transaction bridge limit",
  dailyLimit: "Bridge daily limit reached, try later",
  closed: "Bridge is currently closed",
  "not whitelisted": "Destination requires a verified (whitelisted) GoodDollar account",
};

export async function quoteBridge(src: ChainCfg, dst: ChainCfg, account: Address, target: Address, amountIn: bigint) {
  const normalized = to18(amountIn, src.gd.decimals);
  const r = { address: GD_BRIDGE, abi: bridgeAbi } as const;
  const [lzId, srcClosed, limits, fees] = await Promise.all([
    src.client.readContract({ ...r, functionName: "lzChainIdsMapping", args: [BigInt(dst.chain.id)] }),
    src.client.readContract({ ...r, functionName: "isClosed" }),
    // Limits are enforced on the *destination* when minting. Check them up front so funds can't get stuck.
    dst.client.readContract({ ...r, functionName: "canBridge", args: [account, normalized] }),
    dst.client.readContract({ ...r, functionName: "bridgeFees" }),
  ] as const);
  const [ok, reason] = limits as readonly [boolean, string];
  const feeBps = (fees as readonly [bigint, bigint, bigint])[2];
  if (lzId === 0) throw new Error(`Bridge route ${src.chain.name} → ${dst.chain.name} is not configured`);
  const [lzFee] = (await src.client.readContract({
    address: GD_BRIDGE,
    abi: bridgeAbi,
    functionName: "estimateSendFee",
    args: [lzId as number, account, target, normalized, false, ADAPTER_PARAMS],
  })) as readonly [bigint, bigint];
  const fee18 = (normalized * feeBps) / 10_000n;
  const q: BridgeQuote = {
    amountIn,
    bridgeFee: from18(fee18, dst.gd.decimals),
    received: from18(normalized - fee18, dst.gd.decimals),
    lzFee,
    ok: ok && !srcClosed,
    reason: srcClosed ? REASONS.closed : ok ? undefined : (REASONS[reason] ?? reason),
  };
  return q;
}

export type BridgeStep = "approve" | "bridge";
type Progress = (step: BridgeStep, status: "active" | "done" | "skipped" | "error", hash?: `0x${string}`) => void;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function bridgeGd(opts: {
  src: ChainCfg;
  dst: ChainCfg;
  wallet: WalletClient;
  account: Address;
  target: Address;
  amountIn: bigint;
  onProgress: Progress;
}) {
  const { src, dst, wallet, account, target, amountIn, onProgress } = opts;
  const c = src.client;

  const bal = await c.readContract({ address: src.gd.address, abi: erc20Abi, functionName: "balanceOf", args: [account] });
  if (bal < amountIn)
    throw new Error(`Not enough G$ on ${src.chain.name}: have ${formatUnits(bal, src.gd.decimals)}, need ${formatUnits(amountIn, src.gd.decimals)}`);

  const q = await quoteBridge(src, dst, account, target, amountIn);
  if (!q.ok) throw new Error(q.reason ?? "Bridge limits not met");
  const nativeBal = await c.getBalance({ address: account });

  // 1) approve G$ to the bridge (it does transferFrom + burn)
  const readAllowance = () =>
    c.readContract({ address: src.gd.address, abi: erc20Abi, functionName: "allowance", args: [account, GD_BRIDGE] });
  if ((await readAllowance()) >= amountIn) onProgress("approve", "skipped");
  else {
    onProgress("approve", "active");
    const h = await wallet.writeContract({
      account,
      chain: src.chain,
      address: src.gd.address,
      abi: erc20Abi,
      functionName: "approve",
      args: [GD_BRIDGE, amountIn],
    });
    onProgress("approve", "active", h);
    const r = await c.waitForTransactionReceipt({ hash: h });
    if (r.status !== "success") throw new Error(`Approve reverted: ${h}`);
    let seen = 0n;
    for (let i = 0; i < 15 && seen < amountIn; i++) {
      seen = await readAllowance();
      if (seen < amountIn) await sleep(2000);
    }
    if (seen < amountIn) throw new Error("Approval confirmed but not visible / too small. Approve at least the bridge amount.");
    onProgress("approve", "done", h);
  }

  // 2) bridge, paying the LayerZero fee (+10% buffer; LZ refunds any excess to the sender)
  const value = (q.lzFee * 110n) / 100n;
  if (nativeBal < value)
    throw new Error(
      `Need ~${formatUnits(value, 18)} ${src.nativeSymbol} for the LayerZero fee (+ gas); you have ${formatUnits(nativeBal, 18)}`,
    );
  onProgress("bridge", "active");
  let request;
  for (let i = 0; ; i++) {
    try {
      ({ request } = await c.simulateContract({
        account,
        address: GD_BRIDGE,
        abi: bridgeAbi,
        functionName: "bridgeToWithLz",
        args: [target, BigInt(dst.chain.id), amountIn, ADAPTER_PARAMS],
        value,
      }));
      break;
    } catch (e) {
      if (i >= 4 || !/allowance|TRANSFER_FROM/i.test(String((e as Error).message))) throw e;
      await sleep(3000);
    }
  }
  const hash = await wallet.writeContract({ ...request, chain: src.chain });
  onProgress("bridge", "active", hash);
  const r = await c.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`Bridge tx reverted: ${hash}`);
  onProgress("bridge", "done", hash);
  return { hash, quote: q };
}

/** Poll the destination G$ balance until it grows (delivery usually takes a few minutes). */
export async function waitForArrival(dst: ChainCfg, target: Address, before: bigint, signal: AbortSignal) {
  while (!signal.aborted) {
    const now = await dst.client
      .readContract({ address: dst.gd.address, abi: erc20Abi, functionName: "balanceOf", args: [target] })
      .catch(() => before);
    if (now > before) return now - before;
    await sleep(10_000);
  }
  return 0n;
}

export const lzScanTx = (hash: string) => `https://layerzeroscan.com/tx/${hash}`;
