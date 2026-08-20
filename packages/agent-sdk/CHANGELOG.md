# Changelog

## 0.3.1 — 2026-08-20

Repository move. No changes to the SDK's runtime code or wire contract.

- The package now lives in the public [pingpoint-freight-mcp](https://github.com/sudzikcoin/pingpoint-freight-mcp) monorepo (`packages/agent-sdk`); `repository` in package.json updated accordingly.
- License clarified as MIT with a LICENSE file shipped in the tarball.
- Internal comments cleaned up; anonymized the trip-stats example in the README.
- Corrected the delivery-completion wording in the `confirmDelivery` JSDoc, `DeliveryNotReadyError` docs and README: automatic delivery fires when the truck departs the delivery zone (arrival sets AT_DELIVERY), not on arrival.

## 0.3.0 — 2026-08-20

New method: trip summary stats.

- **`getTripStats(loadNumber)`** — `GET /v1/agent/loads/{loadNumber}/trip-stats`: aggregated summary of the load's whole GPS trip, computed on demand over every recorded ping. Returns `{ loadNumber, loadId, stats }` where `stats` carries 14 fields: `dataPoints`, `durationSeconds`, `estimatedDistanceMiles` (haversine over the full track), `avgSpeedMph` (whole span, stops included), `maxSpeedMph`, `hardAccelCount` (> +15 mph/min while moving > 20 mph), `hardBrakeCount` (< −20 mph/min while moving > 20 mph), `cityMilesPct` (miles at 5–45 mph), `highwayMilesPct` (miles above 45 mph), `parkedTimePct` (pings at ≤ 5 mph), `nightPct` (pings 23:00–07:00 UTC), `coveragePct` (pings vs. 1-per-minute expectation, capped at 100), `firstAt`, `lastAt` (UTC, null when the load has no pings). Percentages are 0–100. Costs $0.02 per call — same price as a position read. Meant for a completed (DELIVERED) load; on an in-progress load it returns the trip so far. For the truck's current location use `getPosition`.
- New exported types: `TripStats`, `TripStatsResult`.
- `Pricing.prices` now names `trip_stats` among the known keys.

## 0.2.1 — 2026-08-19

JSDoc release. No changes to the SDK's runtime code or wire contract.

- **JSDoc on every public method of `PingPointAgent`** rewritten to match the MCP tool descriptions, so the editor hint tells the same story as the agent-facing strings: what the method does, required fields with units and formats (E.164 phone, ISO 8601 dates, two-letter state codes, pounds, miles), the operation's price ($0.65 create / $0.02 position read / free otherwise), idempotency and dedup semantics, and the typed errors each method can throw.
- **`updateStatus`**: JSDoc now states the real contract — the endpoint is deliberately closed and every call answers HTTP 410 `STATUS_DOOR_CLOSED`; statuses advance automatically from driver GPS and geofence events, so a read status is always backed by recorded position (the previous docstring said "Set the load status explicitly. Free.").
- Added a class-level JSDoc for `PingPointAgent` (base URL, auth header, typed-error model, prepaid pricing).

## 0.2.0 — 2026-08-19

Discoverability and documentation release. No changes to the SDK's runtime code or API contract.

- **package.json**: rewrote `description` (what it is + what it can do, in one line); expanded `keywords` to 19 (truck, trucking, freight, gps, tracking, truck-tracking, driver-location, position, telematics, logistics, mcp, mcp-server, claude, agent, api, eld, carrier, broker, shipment); added `homepage` → https://pingpoint.suverse.io/docs.
- **README**: rewritten — operations table with return shapes, a full `getPosition` response example (including the ETA block), key issuance steps, pricing, link to the public docs.
- **Documented** that `updateStatus` currently answers HTTP 410 `STATUS_DOOR_CLOSED` (surfaced as `ApiError` with `status: 410`): PingPoint advances load statuses automatically from driver GPS and geofences, and external status writes are intentionally closed — a read status is always backed by recorded position, never hand-set.

## 0.1.0 — 2026-08-04

Initial release: `PingPointAgent` client (`createLoad`, `getPosition`, `updateStatus`, `confirmDelivery`, `getPricing`, `getBalance`), typed errors, idempotent create retries, zero runtime dependencies.
