/**
 * x402 wallet mode: pay per call with USDC instead of an API key.
 *
 * Protocol (x402 v1, scheme "exact"): the first request goes out without
 * credentials, the server answers 402 with `accepts[]` (price, payTo, asset,
 * network, EIP-712 domain); the client signs an EIP-3009
 * TransferWithAuthorization for exactly that amount and repeats the request
 * with the base64 payload in `X-PAYMENT`. The server verifies the signature,
 * settles the transfer through its own relayer (the caller pays no gas) and
 * answers the original request with `X-PAYMENT-RESPONSE` (tx hash) attached.
 * Free operations (cancel) use the same handshake with a zero-value
 * authorization — it acts as the wallet's signature of identity.
 *
 * The SDK never talks to an RPC: everything it needs to sign is in the 402
 * offer, and the chain id comes from the network table below. Signing is
 * delegated to a caller-supplied `X402Signer` (a viem `privateKeyToAccount`
 * result fits as-is), so the package stays dependency-free.
 */

export type X402NetworkKey = "arc-testnet" | "arc-mainnet";

export interface X402Network {
  key: X402NetworkKey;
  chainId: number;
  /** USDC contract (EIP-3009). */
  usdc: `0x${string}`;
  decimals: number;
  /** EIP-712 domain of the USDC contract. */
  eip712: { name: string; version: string };
  explorerTxUrl?: (hash: string) => string;
  /**
   * False while the network's USDC parameters are not yet published; the
   * client refuses to construct with such a network instead of guessing.
   */
  available: boolean;
}

/**
 * Networks the SDK can sign for. Values must match the server's
 * `server/x402/config.ts` — the 402 offer is cross-checked against them so a
 * misconfigured server can never make the wallet sign for a different asset.
 */
export const X402_NETWORKS: Record<X402NetworkKey, X402Network> = {
  "arc-testnet": {
    key: "arc-testnet",
    chainId: 5042002,
    usdc: "0x3600000000000000000000000000000000000000",
    decimals: 6,
    eip712: { name: "USDC", version: "2" },
    explorerTxUrl: (hash) => `https://testnet.arcscan.app/tx/${hash}`,
    available: true,
  },
  // Filled in once Circle publishes the Arc mainnet USDC contract; until then
  // `new PingPointAgent({ network: "arc-mainnet" })` throws.
  "arc-mainnet": {
    key: "arc-mainnet",
    chainId: 0,
    usdc: "0x0000000000000000000000000000000000000000",
    decimals: 6,
    eip712: { name: "USDC", version: "2" },
    available: false,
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
 * What the SDK needs from a wallet: its address and an EIP-712 signer. A viem
 * local account (`privateKeyToAccount(key)`) satisfies this interface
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
  extra: { name: string; version: string };
}

/** Decoded `X-PAYMENT-RESPONSE`, attached as `payment` to the result of a paid call. */
export interface X402Receipt {
  /** Settlement transaction hash; empty string for a zero-value (free) authorization. */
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
    throw new Error(`PingPointAgent: network "${key}" is not available yet (USDC on Arc mainnet is not published); use "arc-testnet"`);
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

/**
 * Pick the offer this wallet can pay and make sure it is the asset we
 * expect. Returns null when the server offers nothing on our network.
 */
export function selectOffer(accepts: unknown, network: X402Network): PaymentRequirements | null {
  if (!Array.isArray(accepts)) return null;
  const aliases = new Set([network.key, `eip155:${network.chainId}`]);
  for (const a of accepts as PaymentRequirements[]) {
    if (!a || a.scheme !== "exact") continue;
    if (!aliases.has(String(a.network).toLowerCase())) continue;
    if (String(a.asset).toLowerCase() !== network.usdc.toLowerCase()) {
      throw new Error(
        `PingPointAgent: 402 offer asks for asset ${a.asset} on ${a.network}, but USDC there is ${network.usdc} — refusing to sign`,
      );
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(a.payTo))) throw new Error(`PingPointAgent: 402 offer has a malformed payTo "${a.payTo}"`);
    if (!/^\d+$/.test(String(a.maxAmountRequired))) throw new Error(`PingPointAgent: 402 offer has a malformed amount "${a.maxAmountRequired}"`);
    return a;
  }
  return null;
}

/**
 * Sign an EIP-3009 authorization for exactly `offer.maxAmountRequired` and
 * return the `X-PAYMENT` header value (base64 x402 payload).
 */
export async function buildPaymentHeader(signer: X402Signer, offer: PaymentRequirements, network: X402Network): Promise<string> {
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
