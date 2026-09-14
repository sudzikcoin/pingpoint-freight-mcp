/**
 * Types mirror the live public contract of the PingPoint Agent API exactly.
 * Field names are taken from the server's actual responses, not invented
 * here — PingPoint is the single validator.
 */
import type { X402Receipt } from "./x402.js";

/** One stop of a load. Address, city, state and zip are required per stop. */
export interface StopInput {
  address: string;
  city: string;
  state: string;
  zip: string;
  /** Shown as the stop name in the cabinet and driver app; defaults to the street address. */
  facilityName?: string;
  /** Delivery/pickup window START, ISO 8601. */
  date?: string;
  /**
   * Window END, ISO 8601. `onTime` and `delayMinutes` on the position read are
   * measured against the `dateTo` of the LAST delivery stop — without it both
   * stay null. Must not be earlier than `date`; an unparsable value is a 400
   * (INVALID_STOP_WINDOW), never silently dropped.
   */
  dateTo?: string;
  /** Pre-geocoded coordinates. Only used when BOTH lat and lng are present. */
  lat?: number;
  lng?: number;
}

export interface CreateLoadInput {
  /** Driver's phone (E.164, e.g. +14155551234). The driver app link is sent to this number. Required. */
  driverPhone: string;
  /** 1 to 2 pickups. Order in the array = stop sequence. More than 2 is a 400 (TOO_MANY_STOPS). */
  pickups: StopInput[];
  /** 1 to 3 deliveries. More than 3 is a 400 (TOO_MANY_STOPS). */
  deliveries: StopInput[];
  shipperName?: string;
  carrierName?: string;
  equipmentType?: string;
  /**
   * Your own reference (PO number etc.). Doubles as the dedup key: re-sending
   * the same customerRef returns the existing load instead of creating a
   * duplicate. Without it dedup is skipped.
   */
  customerRef?: string;
  /** Rate in USD. Informational — not shown to the driver. */
  rate?: number;
  miles?: number;
  /** Cargo weight in pounds. */
  weight?: number;
  /** Bind to a known truck as a fallback driver resolution. */
  truckNumber?: string;
}

export type DriverResolution = "bound" | "unresolved_truck" | "none";

export interface CreateLoadResult {
  loadId: string;
  loadNumber: string;
  /** Public tracking page for the customer. */
  trackingLink: string;
  /** Driver app link (web). Sent to driverPhone automatically. */
  driverWebLink: string;
  driverAppLink: string;
  driverResolution?: DriverResolution;
  unresolvedTruckNumber?: string;
  /** True when an existing load with the same customerRef was returned instead of creating a new one. */
  deduplicated?: boolean;
  /** Wallet mode only: the settled x402 payment (tx hash, payer, amount). */
  payment?: X402Receipt;
}

export type LoadStatus =
  | "PLANNED"
  | "AT_PICKUP"
  | "IN_TRANSIT"
  | "AT_DELIVERY"
  | "DELIVERED"
  | "CANCELLED";

export interface PositionStop {
  type: "PICKUP" | "DELIVERY";
  sequence: number;
  city: string;
  state: string;
  windowFrom: string | null;
  windowTo: string | null;
  arrivedAt: string | null;
  departedAt: string | null;
}

export interface GpsPoint {
  lat: number;
  lng: number;
  /** Ground speed in mph (1 decimal); null when the fix carries no speed. */
  speed: number | null;
  /** Heading in degrees 0-359 (0 = north); null when unknown. */
  heading: number | null;
  ts: string;
}

/**
 * Driver-side tracking state — the same word the PingPoint cabinet shows.
 * - `NOT_BOUND` — the driver link was never opened in the app.
 * - `BOUND_SILENT` — the app is bound to the load but has never sent a position.
 * - `DECLINED` — the driver tapped "Not now" on the location-consent screen (see `declinedAt`).
 * - `REPORTING` — positions are arriving.
 * - `PAUSED_BY_DRIVER` — location sharing was paused from the app.
 */
export type DriverTrackingState =
  | "NOT_BOUND"
  | "BOUND_SILENT"
  | "DECLINED"
  | "REPORTING"
  | "PAUSED_BY_DRIVER";

/**
 * ETA block computed from the stored route geometry and the latest position.
 * Fail-soft: when there is not enough data every estimate is null and
 * `reason` says why (e.g. `no_position`, `stale_position`, `en_route_to_pickup`,
 * `at_final_stop`, `load_not_active`, `no_route_geometry`).
 */
export interface EtaBlock {
  /** The stop the truck is heading to; null when there is none left. */
  nextStop: { type: "PICKUP" | "DELIVERY" | string; sequence: number; city: string | null; state: string | null } | null;
  /** Receiving window of `nextStop`, ISO 8601. */
  receivingWindow: { from: string | null; to: string | null } | null;
  /** Remaining route distance to `nextStop`, miles. */
  distanceToNextStopMi: number | null;
  /** Pure driving time to `nextStop`, hours (2 decimals). */
  driveTimeHours: number | null;
  /** Whether the truck is moving per the most recent pings. */
  moving: boolean | null;
  /** How long the truck has been stopped, minutes; null while moving or unknown. */
  stoppedForMinutes: number | null;
  /** Estimated arrival window at `nextStop`, ISO 8601. `to` is null when only a point estimate exists. */
  etaWindow: { from: string; to: string | null } | null;
  /** Data-freshness of the position feeding the estimate. */
  tracking: { state: "pinging" | "driver_paused" | "no_data"; noDataForMinutes: number | null };
  /** Why no estimate could be made; null when `etaWindow` is set. */
  reason: string | null;
}

export interface LoadPosition {
  loadNumber: string;
  pingpointLoadId: string;
  status: LoadStatus | string;
  createdAt: string;
  deliveredAt: string | null;
  /** Driver-side tracking state; null when the load has no driver. */
  driverTracking: DriverTrackingState | null;
  /** When the driver-link SMS was last sent to the driver's phone, ISO 8601. null if no SMS went out. */
  inviteSentAt: string | null;
  /** First time the driver link was opened in a browser (app not installed at that moment). null if never. */
  linkOpenedAt: string | null;
  /** When the driver declined location sharing on the app's consent screen. Cleared (null) once the driver agrees. */
  declinedAt: string | null;
  /** Haversine over the GPS track, miles. Null until there are at least 2 pings. */
  distanceMiles: number | null;
  onTime: boolean | null;
  delayMinutes: number | null;
  pickupDwellMinutes: number | null;
  deliveryDwellMinutes: number | null;
  stops: PositionStop[];
  gpsTrack: GpsPoint[];
  pingCount: number;
  /** ETA to the next stop, always present; reason-only when there is not enough data. */
  eta: EtaBlock;
  /** Wallet mode only: the settled x402 payment (tx hash, payer, amount). */
  payment?: X402Receipt;
}

/**
 * Event names delivered to the broker's webhook URL (configured in the
 * cabinet: Integrations -> Webhooks). Every payload carries the load block
 * (loadNumber, status, `driverTracking`, …). `pingpoint.exception.raised` /
 * `pingpoint.exception.resolved` add an `exception` object:
 * `{ id, type: "LATE" | "NO_SIGNAL" | "LONG_DWELL", detectedAt, resolvedAt, details }`.
 */
export type WebhookEventType =
  | "pingpoint.load.created"
  | "pingpoint.load.updated"
  | "pingpoint.status.changed"
  | "pingpoint.load.completed"
  | "pingpoint.exception.raised"
  | "pingpoint.exception.resolved";

/**
 * Aggregated summary of a load's whole GPS trip, computed on demand over
 * every recorded ping. Percentages are 0–100; timestamps are UTC ISO 8601.
 */
export interface TripStats {
  /** GPS pings with a fix recorded for this load. */
  dataPoints: number;
  /** Trip span in seconds: lastAt − firstAt. */
  durationSeconds: number;
  /** Haversine over the full recorded track, miles. */
  estimatedDistanceMiles: number;
  /** Average speed over the whole span (including stops), mph. */
  avgSpeedMph: number;
  /** Maximum recorded ground speed, mph. */
  maxSpeedMph: number;
  /** Hard accelerations: speed gain over +15 mph/min while moving faster than 20 mph. */
  hardAccelCount: number;
  /** Hard brakings: speed drop under −20 mph/min while moving faster than 20 mph. */
  hardBrakeCount: number;
  /** Share of miles driven at 5–45 mph, percent 0–100. */
  cityMilesPct: number;
  /** Share of miles driven above 45 mph, percent 0–100. */
  highwayMilesPct: number;
  /** Share of pings at or under 5 mph (parked or idling), percent 0–100. */
  parkedTimePct: number;
  /** Share of pings between 23:00 and 07:00 UTC, percent 0–100. */
  nightPct: number;
  /** GPS coverage: dataPoints vs. one-ping-per-minute expectation, percent, capped at 100. */
  coveragePct: number;
  /** First recorded ping (UTC ISO 8601). Null when the load has no pings. */
  firstAt: string | null;
  /** Last recorded ping (UTC ISO 8601). Null when the load has no pings. */
  lastAt: string | null;
}

export interface TripStatsResult {
  loadNumber: string;
  /** PingPoint internal load id (UUID). */
  loadId: string;
  stats: TripStats;
  /** Wallet mode only: the settled x402 payment (tx hash, payer, amount). */
  payment?: X402Receipt;
}

export interface UpdateStatusResult {
  ok: boolean;
  loadNumber: string;
  status: LoadStatus;
}

/** Result of `cancelLoad`. */
export interface CancelLoadResult {
  ok: true;
  loadNumber: string;
  status: "CANCELLED";
  /** Status the load had before cancellation. Absent on a repeat call. */
  previousStatus?: string;
  /** Absent on a repeat call. */
  cancelledAt?: string;
  /** From this moment driver pings are refused. Absent on a repeat call. */
  trackingEndedAt?: string;
  /** true when the load was already CANCELLED and nothing changed. */
  idempotent?: boolean;
  /** Wallet mode only: the zero-value authorization that identified the wallet (no transaction). */
  payment?: X402Receipt;
}

export interface Pricing {
  /** "USD" with an API key (prepaid balance); "USDC" in wallet mode (x402 offers). */
  currency: "USD" | "USDC";
  /** Wallet mode only: the network the USDC prices were quoted for. */
  network?: string;
  prices: {
    load_create: number;
    position_read: number;
    trip_stats: number;
    cancel: number;
    /** The list is open — the server may add keys for operations not listed here. */
    [operation: string]: number;
  };
}

export interface Balance {
  currency: "USD";
  balanceUsd: number;
}
