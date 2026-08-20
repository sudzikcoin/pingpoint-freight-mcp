import { mapError, PingPointAgentError, ApiError } from "./errors.js";
import type {
  Balance,
  ConfirmDeliveryResult,
  CreateLoadInput,
  CreateLoadResult,
  LoadPosition,
  LoadStatus,
  Pricing,
  TripStatsResult,
  UpdateStatusResult,
} from "./types.js";

export interface PingPointAgentOptions {
  /** Your sup_agent_… key. Issued from the PingPoint cabinet (Integrations → Agent API), delivered by e-mail. */
  apiKey: string;
  /** Defaults to https://api.suverse.io */
  baseUrl?: string;
  /** Custom fetch implementation (tests, instrumentation). Defaults to global fetch. */
  fetch?: typeof fetch;
}

const DEFAULT_BASE_URL = "https://api.suverse.io";

/**
 * Typed client for the PingPoint Agent API (`https://api.suverse.io/v1/agent/*`).
 *
 * Auth: `Authorization: Bearer sup_agent_…` (key issued in the PingPoint
 * cabinet, Integrations → Agent API). Every non-2xx answer throws a typed
 * subclass of `PingPointAgentError` with `.status` and the raw `.body`;
 * nothing is retried automatically. Paid operations debit the broker's
 * prepaid balance: $0.65 per load created, $0.02 per position or trip-stats
 * read — everything else is free.
 */
export class PingPointAgent {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: PingPointAgentOptions) {
    if (!options?.apiKey || typeof options.apiKey !== "string") {
      throw new Error("PingPointAgent: apiKey is required (sup_agent_…)");
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new Error("PingPointAgent: global fetch is not available — use Node >= 18 or pass options.fetch");
    }
  }

  /**
   * Create a freight load and get back a public tracking link plus a driver
   * app link. Costs $0.65 from the broker's prepaid balance.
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
   * `BillingUnavailableError` (503 — retry later).
   */
  async createLoad(input: CreateLoadInput, options?: { idempotencyKey?: string }): Promise<CreateLoadResult> {
    return this.request<CreateLoadResult>("POST", "/v1/agent/loads", {
      body: input,
      idempotencyKey: options?.idempotencyKey,
    });
  }

  /**
   * Read a load's live state by load number (e.g. `LD-2026-123456`): current
   * status, GPS track (up to 500 points), stops with arrival/departure
   * timestamps, on-time flag, distance covered in miles and an ETA block.
   * Costs $0.02 per call from the broker's prepaid balance — every call is
   * billed, so do not poll in a tight loop.
   *
   * Throws: `NotFoundError` (404 — no load with this number),
   * `ForbiddenError` (403 — the load belongs to another broker),
   * `InsufficientFundsError` (402), `BillingUnavailableError` (503).
   */
  async getPosition(loadNumber: string): Promise<LoadPosition> {
    return this.request<LoadPosition>("GET", `/v1/agent/loads/${encodeURIComponent(loadNumber)}`);
  }

  /**
   * Aggregated summary of the load's whole GPS trip, computed on demand over
   * every recorded ping: distance (miles), duration, average/max speed (mph),
   * hard-acceleration and hard-braking counts, city/highway/parked/night
   * shares (percent 0–100) and GPS coverage. Meant for a completed
   * (DELIVERED) load — post-trip scoring, CO2 estimation, detention
   * evidence; on an in-progress load it returns the trip so far. Costs $0.02
   * per call from the broker's prepaid balance (same price as a position
   * read). For where the truck is right now use `getPosition` instead.
   *
   * Throws: `NotFoundError` (404 — no load with this number),
   * `ForbiddenError` (403 — the load belongs to another broker),
   * `InsufficientFundsError` (402 — nothing was charged),
   * `UnknownBrokerError` (422).
   */
  async getTripStats(loadNumber: string): Promise<TripStatsResult> {
    return this.request<TripStatsResult>("GET", `/v1/agent/loads/${encodeURIComponent(loadNumber)}/trip-stats`);
  }

  /**
   * Deliberately closed: every call answers HTTP 410 `STATUS_DOOR_CLOSED`
   * (thrown as `ApiError` with `.status === 410`). PingPoint owns the load
   * lifecycle — statuses advance automatically from driver GPS and geofence
   * events (PLANNED → AT_PICKUP → IN_TRANSIT → DELIVERED), so a status can
   * never be hand-set or spoofed: every status you read from `getPosition`
   * is backed by the truck's recorded position. Do not call this to move a
   * load along. When the BOL is in hand use `confirmDelivery`; anything else
   * is done by the broker in the PingPoint cabinet.
   */
  async updateStatus(loadNumber: string, status: LoadStatus): Promise<UpdateStatusResult> {
    return this.request<UpdateStatusResult>("PATCH", `/v1/agent/loads/${encodeURIComponent(loadNumber)}/status`, {
      body: { status },
    });
  }

  /**
   * Confirm delivery (BOL received) for a load at its delivery stop: flips it
   * to DELIVERED and records the BOL timestamp. Free. Idempotent — confirming
   * an already-DELIVERED load just records the timestamp (`idempotent: true`
   * in the result). `bolReceivedAt` is ISO 8601 or a `Date`; defaults to now.
   *
   * Throws: `DeliveryNotReadyError` (422 — the driver has not arrived yet;
   * do NOT retry, the load completes automatically when the truck departs
   * the delivery zone),
   * `NotFoundError` (404), `ForbiddenError` (403).
   */
  async confirmDelivery(
    loadNumber: string,
    options?: { bolReceivedAt?: string | Date },
  ): Promise<ConfirmDeliveryResult> {
    const bolReceivedAt =
      options?.bolReceivedAt instanceof Date ? options.bolReceivedAt.toISOString() : options?.bolReceivedAt;
    return this.request<ConfirmDeliveryResult>(
      "POST",
      `/v1/agent/loads/${encodeURIComponent(loadNumber)}/delivery-confirm`,
      { body: bolReceivedAt ? { bol_received_at: bolReceivedAt } : {} },
    );
  }

  /**
   * Current USD price list for agent operations (`load_create`,
   * `position_read`, `trip_stats`, `status_update`, `delivery_confirm`, …). Free. Check it
   * when the user asks what an action costs, or before cost-sensitive bulk
   * work — never hardcode prices.
   */
  async getPricing(): Promise<Pricing> {
    return this.request<Pricing>("GET", "/v1/agent/pricing");
  }

  /**
   * The broker's prepaid USD balance that pays for load creation ($0.65) and
   * position reads ($0.02). Free. Check it before creating loads when funds
   * are in doubt — a 402 on a paid call means nothing was charged.
   */
  async getBalance(): Promise<Balance> {
    return this.request<Balance>("GET", "/v1/agent/balance");
  }

  private async request<T>(
    method: string,
    path: string,
    options?: { body?: unknown; idempotencyKey?: string },
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (options?.body !== undefined) headers["Content-Type"] = "application/json";
    if (options?.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;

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

    if (!response.ok) {
      throw mapError(response.status, body);
    }
    return body as T;
  }
}

export type { PingPointAgentError };
