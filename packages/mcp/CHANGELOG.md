# Changelog

## 0.5.2 — 2026-10-25

Hosted endpoint: connect over Streamable HTTP without installing anything.

- **Added** hosted server at `https://pingpoint.suverse.io/mcp` (MCP Streamable HTTP, stateless). Send your key as `Authorization: Bearer sup_agent_…`; every request is served with that key alone — the hosted server keeps no credentials. `initialize` and `tools/list` work without a key, so clients and catalogs can discover the tools; a `tools/call` without one answers HTTP 401. Prices are the same as with the npm package (charged to the key's prepaid balance). Wallet mode (x402) stays local-only: run the package with `PINGPOINT_WALLET_KEY_FILE`.
- **Added** `PINGPOINT_HTTP_PORT` (and `PINGPOINT_HTTP_HOST`, default `127.0.0.1`) to self-host the same endpoint: the server listens on `POST /mcp` (plus `GET /healthz`) instead of stdio and refuses to start if `PINGPOINT_AGENT_KEY` or `PINGPOINT_WALLET_KEY_FILE` is also set.
- **Changed** registry manifest lists the hosted endpoint under `remotes`. The stdio behaviour is exactly as 0.5.1.

## 0.5.1 — 2026-09-20

Arc mainnet in wallet mode.

- **Added** `PINGPOINT_NETWORK=arc-mainnet` — the key file holds an EVM private key, payments settle in USDC on Arc (chain 5042, USDC `0x3600…0000`, domain "USDC"/2); `get_balance` reads the wallet's USDC on Arc via `https://rpc.mainnet.arc.io` (override with `PINGPOINT_RPC_URL`). Paid results link to `explorer.arc.io`. It used to be refused as "not available yet".
- **Changed** the default `PINGPOINT_NETWORK` stays `arc-testnet`; the PingPoint server now lists `arc-mainnet` first in its 402 offers, and its alias `arc` means `arc-mainnet` — use `arc-testnet` for the testnet.
- **Changed** requires `@suverselabs/pingpoint-sdk` ^0.5.1. API key mode behaves exactly as 0.5.0.

## 0.5.0 — 2026-09-14

Wallet mode: pay per call with USDC (x402) instead of holding an API key — on Arc testnet, Base or Solana.

- **Added** `PINGPOINT_WALLET_KEY_FILE` — path to a file with the paying wallet's key. With it the server pays every call from that wallet: 0.65 USDC per load, 0.02 USDC per position or trip-stats read, cancel free. `PINGPOINT_NETWORK` picks the chain: `arc-testnet` (default) and `base-mainnet` take an EVM private key (`0x` + 64 hex); `solana-mainnet` takes a Solana secret key (the 64-byte JSON array from `solana-keygen`, or base58) and signs partially-signed transactions whose fee payer is PingPoint's relayer — the wallet needs no SOL. `arc-mainnet` is refused until USDC there is published. Exactly one of `PINGPOINT_AGENT_KEY` / `PINGPOINT_WALLET_KEY_FILE` must be set; the server refuses to start with both, neither, an unknown network, or a key of the wrong kind for the network, and explains why.
- **Changed** tool descriptions quote the price in the active currency ($ with a key, USDC with a wallet) and, in wallet mode, mention the per-wallet limits and that only the wallet's own loads are readable. Paid results carry `payment` (tx hash, explorer link).
- **Changed** `get_balance` in wallet mode reads the wallet's USDC on-chain (ERC-20 `balanceOf` on Arc/Base, `getTokenAccountBalance` of the associated token account on Solana; `PINGPOINT_RPC_URL` overrides the public RPC, which rate-limits) and returns the address to fund plus `loadsAffordable`. `get_pricing` in wallet mode reports the server's USDC offers.
- **Added** model-facing errors `PaymentFailed (<code>)` with a funding hint naming the wallet, `RateLimited (X402_DAILY_LIMIT | X402_DRIVER_PHONE_BUSY)`, `NotAvailableInWalletMode`.
- **Added** dependencies `viem` (EVM key file → signer, balance read) and `@solana/web3.js` (Solana keypair → signer). Registry manifest lists the new variables.
- API key mode behaves exactly as 0.4.2.

## 0.4.2 — 2026-09-06

`get_load_position` now tells the agent whether the driver is actually sharing.

- **Changed** `get_load_position` description — the response carries `driverTracking` (`NOT_BOUND` / `BOUND_SILENT` / `DECLINED` / `REPORTING` / `PAUSED_BY_DRIVER`) plus `inviteSentAt`, `linkOpenedAt`, `declinedAt`, so an agent can explain a silent load (link never opened, consent declined, sharing paused) instead of guessing from an empty GPS track. The ETA block is now mentioned too.
- **Changed** registry description (`server.json`) mentions driver state; still under the 100-character limit.
- **Changed** requires `@suverselabs/pingpoint-sdk` ^0.4.2 (typed `driverTracking`, `eta`, `WebhookEventType`).
- Webhooks: PingPoint now emits `pingpoint.exception.raised` / `pingpoint.exception.resolved` (LATE, NO_SIGNAL, LONG_DWELL). Webhooks are configured in the cabinet, not through MCP tools — see https://pingpoint.suverse.io/docs/webhooks.

## 0.4.1 — 2026-08-21

Metadata only — no code changes.

- **Changed** the package description now fits npm's 255-character limit, so the registry card reads in full instead of being cut mid-word. The same text is used in `server.json` for the MCP registry.
- **Changed** requires `@suverselabs/pingpoint-sdk` ^0.4.1 (also a metadata-only release).

## 0.4.0 — 2026-08-21

`cancel_load` replaces `confirm_delivery`; stop windows gain an end.

- **Added** tool `cancel_load` — free, idempotent, stops tracking without deleting anything and without refunding what was already spent. A delivered load answers LoadAlreadyDelivered with do-not-retry guidance.
- **Added** `dateTo` to the stop schema — the window end. `onTime` is measured against the `dateTo` of the last delivery stop.
- **Added** stop caps in the input schema: `pickups` 1–2, `deliveries` 1–3. Exceeding them fails before the request leaves the machine; the server enforces the same limits.
- **Removed** tool `confirm_delivery`. Delivery confirmation is part of the carrier flow (BOL over Telegram), not a vendor operation; the route now answers 501.
- **Changed** `update_load_status` now reports 501 `OPERATION_NOT_AVAILABLE` instead of 410 `STATUS_DOOR_CLOSED`, and its status enum gained `AT_DELIVERY`.
- **Changed** requires `@suverselabs/pingpoint-sdk` ^0.4.0.

## 0.3.1 — 2026-08-20

Repository move. No changes to tool names, input schemas or the wire protocol.

- The package now lives in the public [pingpoint-freight-mcp](https://github.com/sudzikcoin/pingpoint-freight-mcp) monorepo (`packages/mcp`); `repository` in package.json and `server.json` updated accordingly.
- License clarified as MIT with a LICENSE file shipped in the tarball.
- Corrected the delivery-completion wording in `confirm_delivery` (tool description and the DeliveryNotReady guidance shown to agents): automatic delivery fires when the truck departs the delivery zone (arrival sets AT_DELIVERY), not on arrival.
- Bumped `@suverselabs/pingpoint-sdk` to ^0.3.1 (repository-move release, same wire contract).

## 0.3.0 — 2026-08-20

New tool: trip summary stats.

- **`get_trip_stats`** (`GET /v1/agent/loads/{loadNumber}/trip-stats`, $0.02 per call): aggregated summary of a load's whole GPS trip, computed over every recorded ping. Returns `{ loadNumber, loadId, stats }` with 14 stats fields: `dataPoints`, `durationSeconds`, `estimatedDistanceMiles` (haversine over the full track), `avgSpeedMph` (whole span, stops included), `maxSpeedMph`, `hardAccelCount`, `hardBrakeCount`, `cityMilesPct`, `highwayMilesPct`, `parkedTimePct`, `nightPct`, `coveragePct`, `firstAt`, `lastAt` (UTC). Meant for a completed (DELIVERED) load — post-trip scoring, CO2/fuel estimation, detention evidence; on an in-progress load it returns the trip so far. Clearly separated from `get_load_position`: position answers "where is the truck now", trip-stats answers "how did the finished trip go".
- `get_pricing` / `get_balance` descriptions now name `trip_stats` among the operations.
- Bumped `@suverselabs/pingpoint-sdk` to ^0.3.0 (adds `getTripStats`).

## 0.2.1 — 2026-08-19

Truth-in-descriptions release. No changes to tool names, input schemas or the wire protocol.

- **`update_load_status`**: the tool description now states the real contract — the endpoint is deliberately closed and every call returns HTTP 410 `STATUS_DOOR_CLOSED`. PingPoint advances load statuses automatically from driver GPS and geofence events, so a status can never be hand-set: what you read from `get_load_position` is backed by recorded position. The previous description promised a working status write; agents were burning a call to discover the 410.
- **`confirm_delivery`**: description no longer claims the call "fires delivery webhooks" (broker webhooks fire on the geofence delivery path, not from this call); documented the idempotent behavior on already-DELIVERED loads instead.
- Bumped `@suverselabs/pingpoint-sdk` to ^0.2.1 (JSDoc release of the SDK, same wire contract).

## 0.2.0 — 2026-08-19

Discoverability and documentation release. No changes to the server's runtime behavior or tool contracts.

- **package.json**: rewrote `description` (what it is + what it can do, in one line); expanded `keywords` to 19 (truck, trucking, freight, gps, tracking, truck-tracking, driver-location, position, telematics, logistics, mcp, mcp-server, claude, agent, api, eld, carrier, broker, shipment); added `homepage` → https://pingpoint.suverse.io/docs; added `mcpName` (`io.github.sudzikcoin/pingpoint`) for the official MCP registry; bumped the `@suverselabs/pingpoint-sdk` dependency to ^0.2.0.
- **README**: rewritten — `claude mcp add` one-liner, tools table with return shapes, a full `get_load_position` request/response example (including the ETA block), key issuance steps, pricing, link to the public docs.
- **Documented** that `update_load_status` currently answers HTTP 410 `STATUS_DOOR_CLOSED`: PingPoint advances load statuses automatically from driver GPS and geofences, and external status writes are intentionally closed — a read status is always backed by recorded position, never hand-set.

## 0.1.0 — 2026-08-04

Initial release: stdio MCP server over `@suverselabs/pingpoint-sdk` with tools `create_load`, `get_load_position`, `update_load_status`, `confirm_delivery`, `get_pricing`, `get_balance`.
