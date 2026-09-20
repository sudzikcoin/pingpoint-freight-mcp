/**
 * x402 wallet mode: pay per call with USDC instead of an API key.
 *
 * Protocol (x402 v1, scheme "exact"): the first request goes out without
 * credentials, the server answers 402 with `accepts[]` — one offer per
 * network it takes payment on (price, payTo, asset, network, and either the
 * EIP-712 domain or the fee payer). The client picks the offer for its own
 * network, signs, and repeats the request with the base64 payload in
 * `X-PAYMENT`. The server verifies, settles through its own relayer (the
 * caller pays no gas) and answers the original request with
 * `X-PAYMENT-RESPONSE` (tx hash / signature) attached. Free operations
 * (cancel) use the same handshake with a zero-value payment — it acts as the
 * wallet's signature of identity.
 *
 * - EVM networks (Arc, Base): an EIP-3009 TransferWithAuthorization signed
 *   with EIP-712 — no RPC needed, everything is in the offer plus the chain
 *   id from the table below. Signing is delegated to an `X402Signer` (a viem
 *   `privateKeyToAccount` result fits as-is).
 * - Solana: a partially-signed transaction with one SPL `TransferChecked`
 *   whose fee payer is the server's relayer (`extra.feePayer`); the SDK
 *   builds it (see x402-solana.ts, two JSON-RPC reads) and an
 *   `X402SolanaSigner` signs it.
 * The package stays dependency-free either way.
 */
import { buildSolanaPaymentHeader, isBase58Address, type FetchLike, type X402SolanaSigner } from "./x402-solana.js";

export type X402NetworkKey = "arc-testnet" | "arc-mainnet" | "base-mainnet" | "solana-mainnet";

interface X402NetworkBase {
  key: X402NetworkKey;
  decimals: number;
  explorerTxUrl?: (hash: string) => string;
  /**
   * False while the network's USDC parameters are not yet published; the
   * client refuses to construct with such a network instead of guessing.
   */
  available: boolean;
}

/** EVM network: USDC with EIP-3009, signed with EIP-712. */
export interface X402EvmNetwork extends X402NetworkBase {
  vm: "evm";
  chainId: number;
  /** USDC contract (EIP-3009). */
  usdc: `0x${string}`;
  /** EIP-712 domain of the USDC contract. */
  eip712: { name: string; version: string };
}

/** Solana network: USDC mint, partially-signed TransferChecked transaction. */
export interface X402SvmNetwork extends X402NetworkBase {
  vm: "svm";
  /** CAIP-2 id the server may also use in offers. */
  caip2: string;
  /** USDC mint. */
  usdc: string;
  /** Default JSON-RPC endpoint (blockhash + treasury account lookup). */
  rpcUrl: string;
}

export type X402Network = X402EvmNetwork | X402SvmNetwork;

/**
 * Networks the SDK can sign for. Values must match the server's
 * `server/x402/config.ts` — the 402 offer is cross-checked against them so a
 * misconfigured server can never make the wallet sign for a different asset.
 */
export const X402_NETWORKS: {
  "arc-testnet": X402EvmNetwork;
  "arc-mainnet": X402EvmNetwork;
  "base-mainnet": X402EvmNetwork;
  "solana-mainnet": X402SvmNetwork;
} = {
  "arc-testnet": {
    key: "arc-testnet",
    vm: "evm",
    chainId: 5042002,
    usdc: "0x3600000000000000000000000000000000000000",
    decimals: 6,
    eip712: { name: "USDC", version: "2" },
    explorerTxUrl: (hash) => `https://testnet.arcscan.app/tx/${hash}`,
    available: true,
  },
  // Arc mainnet: chain 5042, USDC at the same protocol address as on the
  // testnet, EIP-712 domain "USDC"/2 — verified against the contract's
  // DOMAIN_SEPARATOR on 2026-09-19. Gas is USDC itself; the SDK never pays it.
  "arc-mainnet": {
    key: "arc-mainnet",
    vm: "evm",
    chainId: 5042,
    usdc: "0x3600000000000000000000000000000000000000",
    decimals: 6,
    eip712: { name: "USDC", version: "2" },
    explorerTxUrl: (hash) => `https://explorer.arc.io/tx/${hash}`,
    available: true,
  },
  // Base mainnet: Circle USDC (FiatTokenV2_2). The EIP-712 domain name is
  // "USD Coin" — verified against the contract's DOMAIN_SEPARATOR.
  "base-mainnet": {
    key: "base-mainnet",
    vm: "evm",
    chainId: 8453,
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    decimals: 6,
    eip712: { name: "USD Coin", version: "2" },
    explorerTxUrl: (hash) => `https://basescan.org/tx/${hash}`,
    available: true,
  },
  // Solana mainnet: Circle USDC mint (x402 exact/SVM spec, Circle docs).
  "solana-mainnet": {
    key: "solana-mainnet",
    vm: "svm",
    caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    decimals: 6,
    rpcUrl: "https://api.mainnet-beta.solana.com",
    explorerTxUrl: (sig) => `https://solscan.io/tx/${sig}`,
    available: true,
  },
};

/** EIP-712 types of the USDC `transferWithAuthorization` message (EIP-3009). */
export const TRANSFER_WITH_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export interface TypedDataDomain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: `0x${string}`;
}

export interface TransferAuthorizationMessage {
  from: `0x${string}`;
  to: `0x${string}`;
  value: bigint;
  validAfter: bigint;
  validBefore: bigint;
  nonce: `0x${string}`;
}

/**
 * What the SDK needs from an EVM wallet: its address and an EIP-712 signer.
 * A viem local account (`privateKeyToAccount(key)`) satisfies this interface
 * directly; so does any object that forwards to a hardware or remote signer.
 */
export interface X402Signer {
  readonly address: `0x${string}`;
  signTypedData(parameters: {
    domain: TypedDataDomain;
    types: typeof TRANSFER_WITH_AUTHORIZATION_TYPES;
    primaryType: "TransferWithAuthorization";
    message: TransferAuthorizationMessage;
  }): Promise<`0x${string}`>;
}

export type { X402SolanaSigner };
/** Either kind of wallet; which one is required follows from the network's `vm`. */
export type X402AnySigner = X402Signer | X402SolanaSigner;

export function isEvmSigner(s: unknown): s is X402Signer {
  return !!s && typeof s === "object" && /^0x[0-9a-fA-F]{40}$/.test(String((s as any).address)) && typeof (s as any).signTypedData === "function";
}
export function isSolanaSigner(s: unknown): s is X402SolanaSigner {
  return !!s && typeof s === "object" && isBase58Address((s as any).publicKey) && typeof (s as any).signTransaction === "function";
}
export function signerAddress(s: X402AnySigner): string {
  return isEvmSigner(s) ? s.address : (s as X402SolanaSigner).publicKey;
}

/** One entry of the server's 402 `accepts[]`. */
export interface PaymentRequirements {
  scheme: "exact";
  network: string;
  /** Price in base units of the asset, decimal string (650000 = 0.65 USDC). */
  maxAmountRequired: string;
  resource: string;
  description: string;
  mimeType: string;
  payTo: string;
  maxTimeoutSeconds: number;
  asset: string;
  /** EVM: EIP-712 domain (name, version). Solana: feePayer — the server's relayer. */
  extra: { name?: string; version?: string; feePayer?: string };
}

/** Decoded `X-PAYMENT-RESPONSE`, attached as `payment` to the result of a paid call. */
export interface X402Receipt {
  /** Settlement transaction hash (EVM) or signature (Solana); empty string for a zero-value (free) payment. */
  transaction: string;
  network: string;
  /** Wallet address that paid. */
  payer: string;
  /** Amount charged, in USDC (e.g. "0.65"). */
  amountUsdc: string;
  /** Block-explorer link for the transaction, when the network has one. */
  explorerUrl?: string;
}

export function resolveNetwork(key: string): X402Network {
  const net = (X402_NETWORKS as Record<string, X402Network | undefined>)[key];
  if (!net) {
    throw new Error(`PingPointAgent: unknown network "${key}" — supported: ${Object.keys(X402_NETWORKS).join(", ")}`);
  }
  if (!net.available) {
    const available = Object.values(X402_NETWORKS).filter((n) => n.available).map((n) => `"${n.key}"`).join(", ");
    throw new Error(`PingPointAgent: network "${key}" is not available yet; use one of ${available}`);
  }
  return net;
}

/** Base units → decimal USDC string without float drift: 650000 → "0.65". */
export function formatUsdc(baseUnits: bigint | string, decimals: number): string {
  const v = BigInt(baseUnits);
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const s = abs.toString().padStart(decimals + 1, "0");
  const int = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return `${neg ? "-" : ""}${int}${frac ? `.${frac}` : ""}`;
}

/** USDC decimal string/number → base units: 0.65 → 650000n. */
export function parseUsdc(amount: number | string, decimals: number): bigint {
  const str = typeof amount === "number" ? amount.toFixed(decimals) : String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) throw new Error(`bad USDC amount "${amount}"`);
  const [int, frac = ""] = str.split(".");
  if (frac.length > decimals) throw new Error(`USDC amount "${amount}" has more than ${decimals} decimals`);
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

async function randomNonce(): Promise<`0x${string}`> {
  const bytes = new Uint8Array(32);
  let webcrypto: { getRandomValues(a: Uint8Array): Uint8Array } | undefined = (globalThis as any).crypto;
  if (!webcrypto?.getRandomValues) {
    // Node 18 exposes Web Crypto only through the module; the computed
    // specifier keeps bundlers and browser builds from resolving it.
    const mod = await import(/* @vite-ignore */ "node:" + "crypto").catch(() => undefined);
    webcrypto = mod?.webcrypto;
  }
  if (!webcrypto?.getRandomValues) throw new Error("PingPointAgent: no secure random source (Web Crypto) available");
  webcrypto.getRandomValues(bytes);
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function bytesToBinary(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

export function encodeBase64Json(value: unknown): string {
  return btoa(bytesToBinary(new TextEncoder().encode(JSON.stringify(value))));
}

export function decodeBase64Json<T = unknown>(b64: string): T | null {
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
  } catch {
    return null;
  }
}

/** Names under which the server may announce this network in `accepts[]`. */
export function networkAliases(network: X402Network): Set<string> {
  return network.vm === "evm"
    ? new Set([network.key, `eip155:${network.chainId}`])
    : new Set([network.key, network.caip2.toLowerCase(), "solana"]);
}

/**
 * Pick the offer this wallet can pay and make sure it is the asset we
 * expect. Returns null when the server offers nothing on our network.
 */
export function selectOffer(accepts: unknown, network: X402Network): PaymentRequirements | null {
  if (!Array.isArray(accepts)) return null;
  const aliases = networkAliases(network);
  for (const a of accepts as PaymentRequirements[]) {
    if (!a || a.scheme !== "exact") continue;
    if (!aliases.has(String(a.network).toLowerCase())) continue;
    const assetMatches = network.vm === "evm" ? String(a.asset).toLowerCase() === network.usdc.toLowerCase() : String(a.asset) === network.usdc;
    if (!assetMatches) {
      throw new Error(
        `PingPointAgent: 402 offer asks for asset ${a.asset} on ${a.network}, but USDC there is ${network.usdc} — refusing to sign`,
      );
    }
    if (network.vm === "evm") {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(a.payTo))) throw new Error(`PingPointAgent: 402 offer has a malformed payTo "${a.payTo}"`);
    } else {
      if (!isBase58Address(a.payTo)) throw new Error(`PingPointAgent: 402 offer has a malformed payTo "${a.payTo}"`);
      if (!isBase58Address(a.extra?.feePayer)) throw new Error("PingPointAgent: 402 offer for Solana names no valid extra.feePayer");
    }
    if (!/^\d+$/.test(String(a.maxAmountRequired))) throw new Error(`PingPointAgent: 402 offer has a malformed amount "${a.maxAmountRequired}"`);
    return a;
  }
  return null;
}

/**
 * Sign an EIP-3009 authorization for exactly `offer.maxAmountRequired` and
 * return the `X-PAYMENT` header value (base64 x402 payload).
 */
export async function buildPaymentHeader(signer: X402Signer, offer: PaymentRequirements, network: X402EvmNetwork): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const timeout = Number.isFinite(offer.maxTimeoutSeconds) && offer.maxTimeoutSeconds > 0 ? Math.floor(offer.maxTimeoutSeconds) : 300;
  const message: TransferAuthorizationMessage = {
    from: signer.address,
    to: offer.payTo as `0x${string}`,
    value: BigInt(offer.maxAmountRequired),
    validAfter: BigInt(now - 60),
    validBefore: BigInt(now + timeout),
    nonce: await randomNonce(),
  };
  const signature = await signer.signTypedData({
    domain: {
      name: offer.extra?.name ?? network.eip712.name,
      version: offer.extra?.version ?? network.eip712.version,
      chainId: network.chainId,
      verifyingContract: offer.asset as `0x${string}`,
    },
    types: TRANSFER_WITH_AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization",
    message,
  });
  return encodeBase64Json({
    x402Version: 1,
    scheme: "exact",
    network: offer.network,
    payload: {
      signature,
      authorization: {
        from: message.from,
        to: message.to,
        value: message.value.toString(),
        validAfter: message.validAfter.toString(),
        validBefore: message.validBefore.toString(),
        nonce: message.nonce,
      },
    },
  });
}

export interface PaymentHeaderContext {
  /** Solana only: JSON-RPC endpoint (defaults to the network table). */
  rpcUrl?: string;
  /** Solana only: fetch used for the two RPC reads. */
  fetch: FetchLike;
}

/** `X-PAYMENT` for either kind of network: EVM signature or Solana transaction. */
export async function buildPaymentHeaderFor(
  signer: X402AnySigner,
  offer: PaymentRequirements,
  network: X402Network,
  ctx: PaymentHeaderContext,
): Promise<string> {
  if (network.vm === "evm") {
    if (!isEvmSigner(signer)) throw new Error(`PingPointAgent: ${network.key} needs an EVM wallet (address + signTypedData)`);
    return buildPaymentHeader(signer, offer, network);
  }
  if (!isSolanaSigner(signer)) throw new Error(`PingPointAgent: ${network.key} needs a Solana wallet (publicKey + signTransaction)`);
  return buildSolanaPaymentHeader(signer, offer, { rpcUrl: ctx.rpcUrl ?? network.rpcUrl, fetch: ctx.fetch, decimals: network.decimals });
}

export function receiptFromHeader(header: string | null, offer: PaymentRequirements, network: X402Network): X402Receipt | undefined {
  if (!header) return undefined;
  const r = decodeBase64Json<{ success?: boolean; transaction?: string; network?: string; payer?: string }>(header);
  if (!r || typeof r !== "object") return undefined;
  const transaction = typeof r.transaction === "string" ? r.transaction : "";
  const receipt: X402Receipt = {
    transaction,
    network: typeof r.network === "string" ? r.network : offer.network,
    payer: typeof r.payer === "string" ? r.payer : "",
    amountUsdc: formatUsdc(offer.maxAmountRequired, network.decimals),
  };
  if (transaction && network.explorerTxUrl) receipt.explorerUrl = network.explorerTxUrl(transaction);
  return receipt;
}
