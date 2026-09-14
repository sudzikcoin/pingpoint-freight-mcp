# Changelog

## 0.5.0 — 2026-09-14

Second way to authenticate: a wallet instead of an API key, paying per call with USDC on Arc over x402.

- **Added** `new PingPointAgent({ wallet, network })` — `wallet` is any EIP-712 signer with `address` + `signTypedData()` (a viem `privateKeyToAccount(key)` fits as-is), `network` is `"arc-testnet"` today (`"arc-mainnet"` is reserved and throws until Circle publishes USDC there). Exactly one of `apiKey` / `wallet` must be given.
- **Added** the x402 handshake inside the client: an unpaid request, the server's `402` offer (`accepts[]`), an EIP-3009 `TransferWithAuthorization` signed for exactly the quoted amount, and one paid retry with `X-PAYMENT`. The offer is cross-checked against the built-in network table (asset, chain id) before anything is signed; the SDK never talks to an RPC. Free operations (`cancelLoad`) sign a zero-value authorization that proves ownership.
- **Added** `payment?: X402Receipt` on `CreateLoadResult`, `LoadPosition`, `TripStatsResult` and `CancelLoadResult` — transaction hash, payer, amount in USDC and an explorer link, decoded from `X-PAYMENT-RESPONSE`.
- **Added** `maxUsdcPerCall` option (default 1 USDC): an offer above it is refused before signing with `WalletModeError`.
- **Added** errors: `PaymentError` (402 in wallet mode, `.code` = `INSUFFICIENT_BALANCE`, `NONCE_USED`, `SETTLEMENT_FAILED`, `PAYMENT_NETWORK_MISMATCH`, …), `RateLimitedError` (429 `X402_DAILY_LIMIT` — 20 loads per 24 h per wallet — and `X402_DRIVER_PHONE_BUSY`), `WalletModeError` (a method that has no meaning for the active mode).
- **Added** `authMode`, `walletAddress` getters; `X402_NETWORKS`, `formatUsdc`, `parseUsdc` and the `X402Signer` / `X402Receipt` / `PaymentRequirements` types.
- **Changed** `getPricing()` in wallet mode collects the server's 402 offers (three unpaid probes, nothing signed) and reports `{ currency: "USDC", network, prices }`; `Pricing.currency` is now `"USD" | "USDC"`. `getBalance()` throws `WalletModeError` with a wallet — the balance is the wallet's USDC on-chain.
- **Changed** the wallet door lives on the PingPoint host itself: default `baseUrl` is `https://pingpoint.suverse.io` and paths are `/api/internal/loads…` in wallet mode. Key mode is untouched: same host, paths, headers and errors as 0.4.2.
- Still zero runtime dependencies.

## 0.4.2 — 2026-09-06

Driver-side tracking state on the position read; ETA and webhook event names typed.

- **Added** `driverTracking` on `LoadPosition` — `NOT_BOUND` / `BOUND_SILENT` / `DECLINED` / `REPORTING` / `PAUSED_BY_DRIVER`, null when the load has no driver. Exported as `DriverTrackingState`. Answers "is the driver actually sharing?" without reading the GPS track.
- **Added** `inviteSentAt`, `linkOpenedAt`, `declinedAt` on `LoadPosition` — when the driver-link SMS went out, when the link was first opened in a browser, when the driver declined location sharing (cleared once they agree).
- **Added** `eta: EtaBlock` on `LoadPosition` — the ETA block the API has returned since 1.1.0 was missing from the type. Always present; reason-only when there is not enough data.
- **Added** `WebhookEventType` — the six event names delivered to the broker's webhook URL, including the new `pingpoint.exception.raised` / `pingpoint.exception.resolved` (LATE, NO_SIGNAL, LONG_DWELL).
- No runtime changes: the client sends the same requests as 0.4.1.

## 0.4.1 — 2026-08-21

Metadata only — no code changes.

- **Changed** the package description now fits npm's 255-character limit, so the registry card reads in full instead of being cut mid-word.

## 0.4.0 — 2026-08-21

Load cancellation replaces delivery confirmation; stop windows gain an end.

- **Added** `cancelLoad(loadNumber)` — free, idempotent, stops tracking without deleting anything and without refunding what was already spent. Throws the new `LoadAlreadyDeliveredError` (409) on a delivered load.
- **Added** `dateTo` on `StopInput` — the window end. `onTime` and `delayMinutes` are measured against the `dateTo` of the last delivery stop; without it both stay null.
- **Added** `TooManyStopsError` (400) — a load takes at most 2 pickups and 3 deliveries; the error carries `limits` and `received`.
- **Added** `AT_DELIVERY` to `LoadStatus`, which the API has always been able to return.
- **Removed** `confirmDelivery()`, `ConfirmDeliveryResult` and `DeliveryNotReadyError`. Delivery confirmation is part of the carrier flow (BOL over Telegram), not a vendor operation; the route now answers 501.
- **Changed** `updateStatus()` now answers 501 `OPERATION_NOT_AVAILABLE` instead of 410 `STATUS_DOOR_CLOSED`. The method is kept only to give callers a typed error.
- **Changed** error mapping unwraps gateway-wrapped bodies (`upstreamCode` / `upstream`), so load-creation errors map to the same typed errors as everything else.
- **Changed** `Pricing.prices` documents `cancel` instead of `delivery_confirm`; the object stays open, and the server still returns other keys.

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
