/**
 * Types mirror the live public contract of the PingPoint Agent API exactly.
 * Field names are taken from the server's actual responses, not invented
 * here — PingPoint is the single validator.
 */

/** One stop of a load. Address, city, state and zip are required per stop. */
export interface StopInput {
  address: string;
  city: string;
  state: string;
  zip: string;
  /** Shown as the stop name in the cabinet and driver app; defaults to the street address. */
  facilityName?: string;
  /** Planned window start, ISO 8601. */
  date?: string;
  /** Pre-geocoded coordinates. Only used when BOTH lat and lng are present. */
  lat?: number;
  lng?: number;
}

export interface CreateLoadInput {
  /** Driver's phone (E.164, e.g. +14155551234). The driver app link is sent to this number. Required. */
  driverPhone: string;
  /** At least one pickup. Order in the array = stop sequence. */
  pickups: StopInput[];
  /** At least one delivery. */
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
}

export type LoadStatus = "PLANNED" | "AT_PICKUP" | "IN_TRANSIT" | "DELIVERED" | "CANCELLED";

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

export interface LoadPosition {
  loadNumber: string;
  pingpointLoadId: string;
  status: LoadStatus | string;
  createdAt: string;
  deliveredAt: string | null;
  /** Haversine over the GPS track, miles. Null until there are at least 2 pings. */
  distanceMiles: number | null;
  onTime: boolean | null;
  delayMinutes: number | null;
  pickupDwellMinutes: number | null;
  deliveryDwellMinutes: number | null;
  stops: PositionStop[];
  gpsTrack: GpsPoint[];
  pingCount: number;
}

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
}

export interface UpdateStatusResult {
  ok: boolean;
  loadNumber: string;
  status: LoadStatus;
}

export interface ConfirmDeliveryResult {
  ok: boolean;
  oldStatus?: string;
  newStatus?: "DELIVERED";
  /** True when the load was already DELIVERED — the call just recorded the BOL timestamp. */
  idempotent?: boolean;
}

export interface Pricing {
  currency: "USD";
  prices: {
    load_create: number;
    position_read: number;
    trip_stats: number;
    status_update: number;
    delivery_confirm: number;
    [operation: string]: number;
  };
}

export interface Balance {
  currency: "USD";
  balanceUsd: number;
}
