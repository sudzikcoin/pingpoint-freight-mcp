import { mapError, PingPointAgentError, ApiError, PaymentError, WalletModeError } from "./errors.js";
import type {
  Balance,
  CancelLoadResult,
  CreateLoadInput,
  CreateLoadResult,
  LoadPosition,
  LoadStatus,
  Pricing,
  TripStatsResult,
  UpdateStatusResult,
} from "./types.js";
import {
  formatUsdc,
  parseUsdc,
  receiptFromHeader,
  resolveNetwork,
  selectOffer,
  type PaymentRequirements,
  buildPaymentHeaderFor,
  isEvmSigner,
  isSolanaSigner,
  signerAddress,
  type X402AnySigner,
  type X402Network,
  type X402NetworkKey,
} from "./x402.js";

interface CommonOptions {
  /**
   * API base URL. Defaults to https://api.suverse.io with an API key and to
   * https://pingpoint.suverse.io with a wallet (the x402 door lives on the
   * PingPoint host itself, not behind the key gateway).
   */
  baseUrl?: string;
  /** Custom fetch implementation (tests, instrumentation). Defaults to global fetch. */
  fetch?: typeof fetch;
}

/** Auth with a `sup_agent_…` key: paid calls debit the broker's prepaid USD balance. */
export interface PingPointAgentKeyOptions extends CommonOptions {
  /** Your sup_agent_… key. Issued from the PingPoint cabinet (Integrations → Agent API), delivered by e-mail. */
  apiKey: string;
  wallet?: undefined;
  network?: undefined;
  maxUsdcPerCall?: undefined;
}

/**
 * Auth with a wallet (x402): no account, no key — every paid call is settled
 * in USDC from the wallet, per call, on the chosen network. See README,
 * "Pay per call with USDC".
 */
export interface PingPointAgentWalletOptions extends CommonOptions {
  apiKey?: undefined;
  /**
   * The paying wallet. EVM networks (`arc-mainnet`, `arc-testnet`, `base-mainnet`): an
   * EIP-712 signer — a viem `privateKeyToAccount(key)` works as-is.
   * `solana-mainnet`: `{ publicKey, signTransaction }` — see README for the
   * `@solana/web3.js` Keypair adapter.
   */
  wallet: X402AnySigner;
  /** Network to pay on: `arc-mainnet`, `arc-testnet`, `base-mainnet` or `solana-mainnet`. */
  network: X402NetworkKey;
  /**
   * Safety cap: refuse (with `WalletModeError`, before signing) any 402 offer
   * above this many USDC. Defaults to 1 — above every current price.
   */
  maxUsdcPerCall?: number;
  /**
   * Solana only: JSON-RPC endpoint for the two reads the SDK needs to build a
   * transaction (recent blockhash, treasury token account). Defaults to the
   * public mainnet endpoint, which rate-limits — pass your provider's URL.
   */
  solanaRpcUrl?: string;
}

export type PingPointAgentOptions = PingPointAgentKeyOptions | PingPointAgentWalletOptions;

const DEFAULT_BASE_URL = "https://api.suverse.io";
const DEFAULT_WALLET_BASE_URL = "https://pingpoint.suverse.io";
const DEFAULT_MAX_USDC_PER_CALL = 1;

type WalletAuth = { signer: X402AnySigner; network: X402Network; maxPerCall: bigint; rpcUrl?: string };

/**
 * Typed client for the PingPoint Agent API (`https://api.suverse.io/v1/agent/*`).
 *
 * Auth, one of two:
 * - `apiKey` — `Authorization: Bearer sup_agent_…` (key issued in the
 *   PingPoint cabinet, Integrations → Agent API). Paid operations debit the
 *   broker's prepaid balance: $0.65 per load created, $0.02 per position or
 *   trip-stats read — everything else is free.
 * - `wallet` + `network` — x402: the same operations paid per call in USDC
 *   on Arc (mainnet or testnet), Base or Solana, straight from the wallet (0.65 / 0.02 /
 *   0.02 USDC; cancel free). No account, no key; a wallet only ever sees the
 *   loads it created.
 *
 * Every non-2xx answer throws a typed subclass of `PingPointAgentError` with
 * `.status` and the raw `.body`; nothing is retried automatically.
 */
export class PingPointAgent {
  private readonly apiKey: string | null;
  private readonly wallet: WalletAuth | null;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: PingPointAgentOptions) {
    const hasKey = typeof options?.apiKey === "string" && options.apiKey.length > 0;
    const hasWallet = !!options?.wallet;
    if (hasKey && hasWallet) {
      throw new Error("PingPointAgent: pass either apiKey or wallet, not both");
    }
    if (!hasKey && !hasWallet) {
      throw new Error("PingPointAgent: apiKey is required (sup_agent_…) — or pass wallet + network to pay per call with USDC");
    }
    if (hasWallet) {
      const w = options as PingPointAgentWalletOptions;
      if (!w.network) throw new Error("PingPointAgent: network is required with a wallet (\"arc-mainnet\", \"arc-testnet\", \"base-mainnet\" or \"solana-mainnet\")");
      const network = resolveNetwork(w.network);
      if (network.vm === "evm" && !isEvmSigner(w.wallet)) {
        throw new Error(`PingPointAgent: ${network.key} needs an EVM wallet exposing \`address\` (0x…) and \`signTypedData()\` — a viem local account works as-is`);
      }
      if (network.vm === "svm" && !isSolanaSigner(w.wallet)) {
        throw new Error(`PingPointAgent: ${network.key} needs a Solana wallet exposing \`publicKey\` (base58) and \`signTransaction()\` — see README for the Keypair adapter`);
      }
      const cap = w.maxUsdcPerCall ?? DEFAULT_MAX_USDC_PER_CALL;
      if (!(typeof cap === "number" && Number.isFinite(cap) && cap >= 0)) throw new Error("PingPointAgent: maxUsdcPerCall must be a non-negative number");
      this.wallet = { signer: w.wallet, network, maxPerCall: parseUsdc(cap, network.decimals), rpcUrl: w.solanaRpcUrl };
      this.apiKey = null;
    } else {
      this.apiKey = (options as PingPointAgentKeyOptions).apiKey;
      this.wallet = null;
    }
    this.baseUrl = (options.baseUrl ?? (this.wallet ? DEFAULT_WALLET_BASE_URL : DEFAULT_BASE_URL)).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new Error("PingPointAgent: global fetch is not available — use Node >= 18 or pass options.fetch");
    }
  }

  /** "key" or "wallet" — which credential this client was built with. */
  get authMode(): "key" | "wallet" {
    return this.wallet ? "wallet" : "key";
  }

  /** Paying wallet address in wallet mode (0x… on EVM, base58 on Solana); null with an API key. */
  get walletAddress(): string | null {
    return this.wallet ? signerAddress(this.wallet.signer) : null;
  }

  /**
   * Create a freight load and get back a public tracking link plus a driver
   * app link. Costs $0.65 from the broker's prepaid balance (0.65 USDC from
   * the wallet in wallet mode; at most 20 loads per 24 hours per wallet).
   *
   * Required: `driverPhone` (E.164, e.g. `+14155551234` — PingPoint sends the
   * driver link to this number) and at least one pickup and one delivery stop;
   * every stop needs `address`, `city`, `state` (two-letter code) and `zip`.
   * Optional per stop: `facilityName`, `date` (ISO 8601 window start), pre-geocoded
   * `lat`+`lng` (only used as a pair). Optional on the load: `shipperName`,
   * `carrierName`, `equipmentType`, `rate` (USD), `miles`, `weight` (pounds),
   * `truckNumber`, and `customerRef` — the dedup key: re-sending the same
   * customerRef returns the existing load (`deduplicated: true`) instead of
   * creating a duplicate.
   *
   * Never call twice for the same shipment; on retries pass the same
   * `idempotencyKey` so the balance is charged at most once.
   *
   * Throws: `MissingFieldsError` (400, `.fields` names them),
   * `InvalidDriverPhoneError` (400), `InsufficientFundsError` (402 — nothing
   * was created or charged; top up in the cabinet), `UnknownBrokerError` (422),
   * `BillingUnavailableError` (503 — retry later). Wallet mode: `PaymentError`
   * (402 — e.g. `INSUFFICIENT_BALANCE`, nothing created), `RateLimitedError`
   * (429 — daily cap or driver phone used by another wallet within the hour).
   */
  async createLoad(input: CreateLoadInput, options?: { idempotencyKey?: string }): Promise<CreateLoadResult> {
    return this.request<CreateLoadResult>("POST", this.loadsPath(), {
      body: input,
      idempotencyKey: options?.idempotencyKey,
    });
  }

  /**
   * Read a load's live state by load number (e.g. `LD-2026-123456`): current
   * status, GPS track (up to 500 points), stops with arrival/departure
   * timestamps, on-time flag, distance covered in miles and an ETA block.
   * `driverTracking` says whether the driver is actually sharing
   * (`NOT_BOUND` / `BOUND_SILENT` / `DECLINED` / `REPORTING` /
   * `PAUSED_BY_DRIVER`); `inviteSentAt`, `linkOpenedAt` and `declinedAt`
   * explain a silent load without reading the GPS track.
   * Costs $0.02 per call from the broker's prepaid balance (0.02 USDC in
   * wallet mode) — every call is billed, so do not poll in a tight loop.
   *
   * Throws: `NotFoundError` (404 — no load with this number),
   * `ForbiddenError` (403 — the load belongs to another broker, or in wallet
   * mode to another wallet; nothing charged), `InsufficientFundsError` (402),
   * `BillingUnavailableError` (503), `PaymentError` (wallet mode 402).
   */
  async getPosition(loadNumber: string): Promise<LoadPosition> {
    return this.request<LoadPosition>("GET", this.loadsPath(loadNumber));
  }

  /**
   * Aggregated summary of the load's whole GPS trip, computed on demand over
   * every recorded ping: distance (miles), duration, average/max speed (mph),
   * hard-acceleration and hard-braking counts, city/highway/parked/night
   * shares (percent 0–100) and GPS coverage. Meant for a completed
   * (DELIVERED) load — post-trip scoring, CO2 estimation, detention
   * evidence; on an in-progress load it returns the trip so far. Costs $0.02
   * per call from the broker's prepaid balance (0.02 USDC in wallet mode —
   * same price as a position read). For where the truck is right now use
   * `getPosition` instead.
   *
   * Throws: `NotFoundError` (404 — no load with this number),
   * `ForbiddenError` (403 — the load belongs to another broker or wallet),
   * `InsufficientFundsError` (402 — nothing was charged),
   * `UnknownBrokerError` (422), `PaymentError` (wallet mode 402).
   */
  async getTripStats(loadNumber: string): Promise<TripStatsResult> {
    return this.request<TripStatsResult>("GET", `${this.loadsPath(loadNumber)}/trip-stats`);
  }

  /**
   * Not part of the API: every call answers HTTP 501 `OPERATION_NOT_AVAILABLE`
   * (thrown as `ApiError` with `.status === 501`). PingPoint owns the load
   * lifecycle — statuses advance automatically from driver GPS and geofence
   * events (PLANNED → AT_PICKUP → IN_TRANSIT → AT_DELIVERY → DELIVERED), so a
   * status can never be hand-set or spoofed: every status you read from
   * `getPosition` is backed by the truck's recorded position. Kept only so a
   * caller that tries it gets a typed error instead of a mystery. To stop a
   * load you no longer need, use `cancelLoad`. In wallet mode the error is
   * raised locally, without spending an authorization nonce.
   */
  async updateStatus(loadNumber: string, status: LoadStatus): Promise<UpdateStatusResult> {
    if (this.wallet) {
      throw new ApiError("Operation not available: load statuses are GPS-verified and cannot be set by hand", 501, {
        error: "Operation not available",
        code: "OPERATION_NOT_AVAILABLE",
      });
    }
    return this.request<UpdateStatusResult>("PATCH", `${this.loadsPath(loadNumber)}/status`, {
      body: { status },
    });
  }

  /**
   * Cancel a load you no longer need: the status becomes CANCELLED and
   * tracking stops — further driver pings are refused and the load drops out
   * of the driver app. Free (in wallet mode the wallet signs a zero-value
   * authorization that proves ownership; no transaction). Nothing is deleted:
   * the load, its stops and the GPS track recorded so far stay readable.
   * Money already spent on creating the load and on position reads is NOT
   * refunded.
   *
   * Idempotent — cancelling an already-cancelled load changes nothing and
   * answers `{ ok: true, idempotent: true }`.
   *
   * Throws: `LoadAlreadyDeliveredError` (409 — a delivered load is final, do
   * NOT retry), `NotFoundError` (404), `ForbiddenError` (403).
   */
  async cancelLoad(loadNumber: string): Promise<CancelLoadResult> {
    return this.request<CancelLoadResult>("POST", `${this.loadsPath(loadNumber)}/cancel`, { body: {} });
  }

  /**
   * Current price list for agent operations (`load_create`, `position_read`,
   * `trip_stats`, `cancel`, …). Free. Check it when the user asks what an
   * action costs, or before cost-sensitive bulk work — never hardcode prices.
   * The object is open: treat unknown keys as informational.
   *
   * With an API key the prices are USD (prepaid balance). In wallet mode the
   * SDK collects the server's 402 offers for each operation (three unpaid
   * probe requests, nothing signed, nothing charged) and reports them in
   * USDC with the network they were quoted for.
   */
  async getPricing(): Promise<Pricing> {
    if (!this.wallet) return this.request<Pricing>("GET", "/v1/agent/pricing");
    const probe = "LD-0000-000000";
    const [create, read, stats] = await Promise.all([
      this.probeOffer("POST", this.loadsPath(), {}),
      this.probeOffer("GET", this.loadsPath(probe)),
      this.probeOffer("GET", `${this.loadsPath(probe)}/trip-stats`),
    ]);
    const d = this.wallet.network.decimals;
    return {
      currency: "USDC",
      network: this.wallet.network.key,
      prices: {
        load_create: Number(formatUsdc(create.maxAmountRequired, d)),
        position_read: Number(formatUsdc(read.maxAmountRequired, d)),
        trip_stats: Number(formatUsdc(stats.maxAmountRequired, d)),
        cancel: 0,
      },
    };
  }

  /**
   * The broker's prepaid USD balance that pays for load creation ($0.65) and
   * position reads ($0.02). Free. Check it before creating loads when funds
   * are in doubt — a 402 on a paid call means nothing was charged.
   *
   * Not available in wallet mode (throws `WalletModeError`): the balance is
   * the wallet's USDC on-chain — read it from the chain (the MCP server does).
   */
  async getBalance(): Promise<Balance> {
    if (this.wallet) {
      throw new WalletModeError(
        `getBalance is not available with a wallet: the balance is the USDC held by ${signerAddress(this.wallet.signer)} on ${this.wallet.network.key} — read it on-chain`,
      );
    }
    return this.request<Balance>("GET", "/v1/agent/balance");
  }

  /** Path of the loads resource for the active door: key gateway vs x402 door. */
  private loadsPath(loadNumber?: string): string {
    const prefix = this.wallet ? "/api/internal/loads" : "/v1/agent/loads";
    return loadNumber === undefined ? prefix : `${prefix}/${encodeURIComponent(loadNumber)}`;
  }

  /** Wallet mode: an unpaid request just to read the 402 offer. */
  private async probeOffer(method: string, path: string, body?: unknown): Promise<PaymentRequirements> {
    const res = await this.send(method, path, { body });
    if (res.status !== 402) {
      throw new ApiError(`PingPointAgent: expected a 402 offer for ${method} ${path}, got ${res.status}`, res.status, res.body);
    }
    const offer = selectOffer((res.body as any)?.accepts, this.wallet!.network);
    if (!offer) throw this.networkMismatch(res.body);
    return offer;
  }

  private networkMismatch(body: unknown): PaymentError {
    const offered = Array.isArray((body as any)?.accepts) ? (body as any).accepts.map((a: any) => a?.network).join(", ") : "none";
    return new PaymentError(
      `PingPointAgent: the server offers no x402 payment on ${this.wallet!.network.key} (offered: ${offered})`,
      402,
      body,
      "PAYMENT_NETWORK_MISMATCH",
    );
  }

  private async request<T>(
    method: string,
    path: string,
    options?: { body?: unknown; idempotencyKey?: string },
  ): Promise<T> {
    if (!this.wallet) {
      const res = await this.send(method, path, options);
      if (!res.ok) throw mapError(res.status, res.body);
      return res.body as T;
    }

    // Wallet mode: unpaid request → 402 offer → sign → paid retry.
    const first = await this.send(method, path, options);
    if (first.status !== 402) {
      if (!first.ok) throw mapError(first.status, first.body, { wallet: true });
      return first.body as T; // nothing to pay (e.g. server without the x402 door)
    }
    const offer = selectOffer((first.body as any)?.accepts, this.wallet.network);
    if (!offer) throw this.networkMismatch(first.body);
    const amount = BigInt(offer.maxAmountRequired);
    if (amount > this.wallet.maxPerCall) {
      throw new WalletModeError(
        `PingPointAgent: the server asks ${formatUsdc(amount, this.wallet.network.decimals)} USDC for ${method} ${path}, above maxUsdcPerCall=${formatUsdc(this.wallet.maxPerCall, this.wallet.network.decimals)} — not signed`,
      );
    }
    const xPayment = await buildPaymentHeaderFor(this.wallet.signer, offer, this.wallet.network, { rpcUrl: this.wallet.rpcUrl, fetch: this.fetchImpl as any });
    const paid = await this.send(method, path, { ...options, xPayment });
    if (!paid.ok) throw mapError(paid.status, paid.body, { wallet: true });
    const receipt = receiptFromHeader(paid.paymentResponse, offer, this.wallet.network);
    if (receipt && paid.body && typeof paid.body === "object" && !Array.isArray(paid.body)) {
      (paid.body as any).payment = receipt;
    }
    return paid.body as T;
  }

  private async send(
    method: string,
    path: string,
    options?: { body?: unknown; idempotencyKey?: string; xPayment?: string },
  ): Promise<{ ok: boolean; status: number; body: unknown; paymentResponse: string | null }> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    if (options?.body !== undefined) headers["Content-Type"] = "application/json";
    if (options?.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
    if (options?.xPayment) headers["X-PAYMENT"] = options.xPayment;

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch (err: any) {
      throw new ApiError(`PingPoint Agent API unreachable: ${err?.message ?? err}`, 0, null);
    }

    let body: unknown = null;
    const text = await response.text();
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { ok: response.ok, status: response.status, body, paymentResponse: response.headers.get("x-payment-response") };
  }
}

export type { PingPointAgentError };
