/**
 * Every non-2xx answer maps to a typed error. The mapping mirrors the server's
 * actual bodies (status + `code` field, wrapped in `upstream` on load creation).
 */

export class PingPointAgentError extends Error {
  /** HTTP status of the failed response, 0 for transport-level failures. */
  readonly status: number;
  /** Raw response body as the server sent it. */
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = new.target.name;
    this.status = status;
    this.body = body;
  }
}

/** 400 — a required field is missing or invalid. `fields` names them. */
export class MissingFieldsError extends PingPointAgentError {
  readonly fields: string[];
  constructor(message: string, status: number, body: any) {
    super(message, status, body);
    this.fields = Array.isArray(body?.fields) ? body.fields : [];
  }
}

/** 400 INVALID_DRIVER_PHONE — driverPhone does not normalize to E.164. */
export class InvalidDriverPhoneError extends PingPointAgentError {}

/** 402 INSUFFICIENT_FUNDS — the broker's prepaid balance cannot cover the operation. */
export class InsufficientFundsError extends PingPointAgentError {
  /** Balance after GovHub's check, USD. Absent when the 402 didn't carry it. */
  readonly balanceUsd?: number;
  /** Price of the rejected operation, USD. */
  readonly priceUsd?: number;
  readonly billingUrl?: string;
  constructor(message: string, status: number, body: any) {
    super(message, status, body);
    if (typeof body?.balanceUsd === "number") this.balanceUsd = body.balanceUsd;
    if (typeof body?.priceUsd === "number") this.priceUsd = body.priceUsd;
    if (typeof body?.billingUrl === "string") this.billingUrl = body.billingUrl;
  }
}

/** 403 — the load belongs to another broker (or the key's scope forbids it). */
export class ForbiddenError extends PingPointAgentError {}

/** 404 — no load with this loadNumber. */
export class NotFoundError extends PingPointAgentError {}

/** 422 UNKNOWN_BROKER — the key's broker is not registered on PingPoint. */
export class UnknownBrokerError extends PingPointAgentError {
  readonly brokerEmail?: string;
  constructor(message: string, status: number, body: any) {
    super(message, status, body);
    if (typeof body?.brokerEmail === "string") this.brokerEmail = body.brokerEmail;
  }
}

/**
 * 409 LOAD_ALREADY_DELIVERED — cancel on a load that is already DELIVERED.
 * Delivered is final: do NOT retry.
 */
export class LoadAlreadyDeliveredError extends PingPointAgentError {
  /** Current load status as reported by the server. */
  readonly loadStatus?: string;
  constructor(message: string, status: number, body: any) {
    super(message, status, body);
    if (typeof body?.status === "string") this.loadStatus = body.status;
  }
}

/**
 * 400 TOO_MANY_STOPS — more than 2 pickups or more than 3 deliveries.
 * Nothing was created and nothing was charged.
 */
export class TooManyStopsError extends PingPointAgentError {
  /** The caps in force, e.g. { pickups: 2, deliveries: 3 }. */
  readonly limits?: { pickups?: number; deliveries?: number };
  /** What the request carried. */
  readonly received?: { pickups?: number; deliveries?: number };
  constructor(message: string, status: number, body: any) {
    super(message, status, body);
    if (body?.limits && typeof body.limits === "object") this.limits = body.limits;
    if (body?.received && typeof body.received === "object") this.received = body.received;
  }
}

/** 503 BILLING_UNAVAILABLE — billing backend unreachable; nothing was charged. Retry later. */
export class BillingUnavailableError extends PingPointAgentError {}

/**
 * Wallet mode only: the x402 payment was refused after the SDK signed it.
 * `code` is the server's protocol code — `INSUFFICIENT_BALANCE` (fund the
 * wallet with USDC on Arc), `NONCE_USED`, `AUTHORIZATION_EXPIRED`,
 * `INVALID_SIGNATURE`, `SETTLEMENT_FAILED`, `RPC_UNAVAILABLE`, … A settle
 * failure means the transfer did not happen and nothing was charged.
 * `PAYMENT_NETWORK_MISMATCH` is raised locally when the server offers no
 * payment option on the wallet's network.
 */
export class PaymentError extends PingPointAgentError {
  readonly code: string;
  /** The server's offer (price, payTo, network) that was being paid. */
  readonly offer?: unknown;
  constructor(message: string, status: number, body: any, code?: string) {
    super(message, status, body);
    this.code = code ?? (typeof body?.code === "string" ? body.code : "PAYMENT_FAILED");
    const accepts = Array.isArray(body?.accepts) ? body.accepts : undefined;
    if (accepts?.length) this.offer = accepts[0];
  }
}

/**
 * 429 — a per-wallet limit of the x402 door: `X402_DAILY_LIMIT` (20 loads
 * created per 24 hours per wallet) or `X402_DRIVER_PHONE_BUSY` (this driver
 * phone was used by another wallet within the hour). Nothing was charged.
 */
export class RateLimitedError extends PingPointAgentError {
  readonly code?: string;
  readonly limit?: number;
  constructor(message: string, status: number, body: any) {
    super(message, status, body);
    if (typeof body?.code === "string") this.code = body.code;
    if (typeof body?.limit === "number") this.limit = body.limit;
  }
}

/**
 * Thrown locally (status 0) when a method has no meaning for the current
 * auth mode — e.g. `getBalance` with a wallet (the balance lives on-chain) or
 * a price cap in `maxUsdcPerCall` that the 402 offer exceeds.
 */
export class WalletModeError extends PingPointAgentError {
  constructor(message: string) {
    super(message, 0, null);
  }
}

/** Any other non-2xx answer. */
export class ApiError extends PingPointAgentError {}

export function mapError(status: number, body: any, opts: { wallet?: boolean } = {}): PingPointAgentError {
  const message =
    (typeof body?.error === "string" && body.error) ||
    (typeof body?.message === "string" && body.message) ||
    `PingPoint Agent API request failed with status ${status}`;

  // Load creation answers through the gateway, which wraps our body: the
  // machine code lands in `upstreamCode` and the original body in `upstream`.
  // Read both shapes so a caller gets the same typed error either way.
  const inner = body?.upstream && typeof body.upstream === "object" ? body.upstream : body;
  const code =
    (typeof body?.code === "string" && body.code !== "UPSTREAM_ERROR" && body.code) ||
    (typeof body?.upstreamCode === "string" && body.upstreamCode) ||
    (typeof inner?.code === "string" && inner.code) ||
    undefined;

  if (status === 402 && (opts.wallet || body?.x402Version !== undefined)) {
    return new PaymentError(message, status, body, code);
  }
  if (status === 402 || code === "INSUFFICIENT_FUNDS") {
    return new InsufficientFundsError(message, status, body);
  }
  if (status === 429) {
    return new RateLimitedError(message, status, body);
  }
  if (code === "UNKNOWN_BROKER") {
    return new UnknownBrokerError(message, status, inner);
  }
  if (code === "INVALID_DRIVER_PHONE") {
    return new InvalidDriverPhoneError(message, status, inner);
  }
  if (code === "TOO_MANY_STOPS") {
    return new TooManyStopsError(message, status, inner);
  }
  if (code === "LOAD_ALREADY_DELIVERED" || status === 409) {
    return new LoadAlreadyDeliveredError(message, status, inner);
  }
  if (status === 400 && Array.isArray(inner?.fields)) {
    return new MissingFieldsError(message, status, inner);
  }
  if (status === 403) {
    return new ForbiddenError(message, status, body);
  }
  if (status === 404) {
    return new NotFoundError(message, status, body);
  }
  if (status === 503 || code === "BILLING_UNAVAILABLE") {
    return new BillingUnavailableError(message, status, body);
  }
  return new ApiError(message, status, body);
}
