import { type Address, type EIP1193Provider, type WalletClient, createWalletClient, custom, formatUnits } from "viem";
import type { ChainCfg } from "./contracts";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export const fmt = (v: bigint, d: number, max = 6) =>
  Number(formatUnits(v, d)).toLocaleString(undefined, { maximumFractionDigits: max });

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export async function ensureChain(provider: EIP1193Provider, cfg: ChainCfg) {
  const { chain } = cfg;
  const hex = `0x${chain.id.toString(16)}` as const;
  const current = await provider.request({ method: "eth_chainId" });
  if (Number(current) === chain.id) return;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId: hex,
          chainName: chain.name,
          nativeCurrency: chain.nativeCurrency,
          rpcUrls: [...chain.rpcUrls.default.http],
          blockExplorerUrls: [chain.blockExplorers!.default.url],
        },
      ],
    });
  }
}

export const walletFor = (c: ChainCfg): WalletClient =>
  createWalletClient({ chain: c.chain, transport: custom(window.ethereum!) });

/** Request accounts + switch to cfg's chain. Returns the connected account. */
export async function connectWallet(cfg: ChainCfg): Promise<Address> {
  const provider = window.ethereum;
  if (!provider) throw new Error("No wallet found. Install MetaMask or another EVM wallet.");
  await provider.request({ method: "eth_requestAccounts" });
  await ensureChain(provider, cfg);
  const [acc] = await walletFor(cfg).getAddresses();
  return acc;
}
