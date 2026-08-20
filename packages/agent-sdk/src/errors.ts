/**
 * Every non-2xx answer maps to a typed error. The mapping mirrors the server's
 * actual response bodies (status + `code`/`reason` fields).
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
 * 422 on delivery-confirm — the load is not at its delivery stop yet.
 * Do NOT retry: the load completes automatically when the truck departs the delivery zone.
 */
export class DeliveryNotReadyError extends PingPointAgentError {
  /** Current load status as reported by the server. */
  readonly loadStatus?: string;
  constructor(message: string, status: number, body: any) {
    super(message, status, body);
    if (typeof body?.status === "string") this.loadStatus = body.status;
  }
}

/** 503 BILLING_UNAVAILABLE — billing backend unreachable; nothing was charged. Retry later. */
export class BillingUnavailableError extends PingPointAgentError {}

/** Any other non-2xx answer. */
export class ApiError extends PingPointAgentError {}

export function mapError(status: number, body: any): PingPointAgentError {
  const message =
    (typeof body?.error === "string" && body.error) ||
    (typeof body?.message === "string" && body.message) ||
    `PingPoint Agent API request failed with status ${status}`;

  const code = typeof body?.code === "string" ? body.code : undefined;
  const reason = typeof body?.reason === "string" ? body.reason : undefined;

  if (status === 402 || code === "INSUFFICIENT_FUNDS") {
    return new InsufficientFundsError(message, status, body);
  }
  if (code === "UNKNOWN_BROKER") {
    return new UnknownBrokerError(message, status, body);
  }
  if (code === "INVALID_DRIVER_PHONE") {
    return new InvalidDriverPhoneError(message, status, body);
  }
  if (status === 400 && Array.isArray(body?.fields)) {
    return new MissingFieldsError(message, status, body);
  }
  if (status === 422 && (reason === "bol_received_before_geofence_arrive" || message.includes("not at delivery"))) {
    return new DeliveryNotReadyError(message, status, body);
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
