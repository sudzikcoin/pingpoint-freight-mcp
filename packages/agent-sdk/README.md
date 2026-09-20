# @suverselabs/pingpoint-sdk

TypeScript SDK for **live truck GPS tracking** over the PingPoint Agent API: create a freight load, PingPoint texts the driver an app link (onboarding takes about a minute — no ELD provider, no corporate account, no annual contract), then read live position, GPS track, stop timeline and ETA, and cancel a load you no longer need — from your own software or AI agent.

No account yet? A **sandbox key** is published at <https://pingpoint.suverse.io/docs/#sandbox>: same endpoints, no signup, and the load drives itself through the full cycle in about 20 minutes. Or skip keys entirely and [pay per call with USDC](#pay-per-call-with-usdc) from a wallet on Arc, Base or Solana.

```bash
npm install @suverselabs/pingpoint-sdk
```

## Quick start

```ts
import { PingPointAgent } from "@suverselabs/pingpoint-sdk";

const pp = new PingPointAgent({ apiKey: process.env.PINGPOINT_AGENT_KEY! });

const load = await pp.createLoad({
  driverPhone: "+15551234567", // the driver app link is sent to this number
  pickups: [{ facilityName: "General Mills DC", address: "6492 Tower Lane", city: "Claremore", state: "OK", zip: "74017" }],
  deliveries: [{ address: "6499 Caldwell Park Dr", city: "Charlotte", state: "NC", zip: "28269" }],
});
console.log(load.loadNumber, load.trackingLink);

const pos = await pp.getPosition(load.loadNumber); // $0.02
console.log(pos.status, `${pos.pingCount} GPS points`);
```

Required on create: `driverPhone` (E.164) and the `pickups` / `deliveries` arrays — each stop needs `address`, `city`, `state`, `zip`. Everything else (`shipperName`, `carrierName`, `equipmentType`, `customerRef`, `rate`, `miles`, `weight`, `truckNumber`) is optional. A load may have several pickups and deliveries. `customerRef` doubles as a dedup key — re-sending it returns the existing load (`deduplicated: true`) instead of creating a duplicate.

## Operations

| Method | What it does | Returns | Price |
|---|---|---|---|
| `createLoad(input, {idempotencyKey?})` | Creates the load; driver gets the app link by SMS | `loadNumber`, public `trackingLink`, driver web/app links, dedup flag | $0.65 |
| `getPosition(loadNumber)` | Live state of the load | status, driver tracking state (`driverTracking`) with invite/open/decline timestamps, GPS track (last 500 points), stops with arrive/depart timestamps, distance, on-time flag, dwell times, ETA block | $0.02 |
| `getTripStats(loadNumber)` | Post-trip summary over the whole GPS trip (best on a DELIVERED load) | `stats` with distance, duration, avg/max speed, hard accel/brake counts, city/highway/parked/night shares, GPS coverage, first/last ping | $0.02 |
| `cancelLoad(loadNumber)` | Cancels the load: status CANCELLED, tracking stops, nothing deleted, no refund | `{ ok, loadNumber, previousStatus, status, cancelledAt, trackingEndedAt }`; a repeat call adds `idempotent: true` | free |
| `updateStatus(loadNumber, status)` | Not part of the API — statuses are GPS-verified, see below | throws `ApiError` (HTTP 501, `body.code: "OPERATION_NOT_AVAILABLE"`) | — |
| `getPricing()` | Current USD price list | `{ currency, prices }` | free |
| `getBalance()` | Prepaid balance | `{ currency, balanceUsd }` | free |

**Why `updateStatus` answers 501.** PingPoint drives load statuses itself, from driver GPS and geofence events, so external status writes don't exist. Treat that as a data-integrity guarantee: a status you read was never hand-set by anyone; it is backed by actually recorded position. The method is kept only so a caller that tries it gets a typed error instead of a mystery. Delivery confirmation is likewise not a vendor operation — it belongs to the carrier flow, where the carrier files the BOL over Telegram.

**Stops.** A load carries 1–2 pickups and 1–3 deliveries; array order is the stop sequence. Each stop takes an optional window: `date` (start) and `dateTo` (end). The end matters — `onTime` and `delayMinutes` are measured against the `dateTo` of the **last** delivery, so without it both stay `null`. Stops are fixed at creation: there is no add-stop call, and a load cannot be edited afterwards.

## Example — read a position

```ts
const pos = await pp.getPosition("LD-2026-042317");
```

```json
{
  "loadNumber": "LD-2026-042317",
  "status": "IN_TRANSIT",
  "createdAt": "2026-08-18T14:02:11.000Z",
  "deliveredAt": null,
  "driverTracking": "REPORTING",
  "inviteSentAt": "2026-08-18T14:02:12.000Z",
  "linkOpenedAt": null,
  "declinedAt": null,
  "distanceMiles": 412.7,
  "onTime": null,
  "delayMinutes": null,
  "pickupDwellMinutes": 38,
  "deliveryDwellMinutes": null,
  "stops": [
    { "type": "PICKUP", "sequence": 1, "city": "Claremore", "state": "OK",
      "windowFrom": "2026-08-18T15:00:00.000Z", "windowTo": "2026-08-18T19:00:00.000Z",
      "arrivedAt": "2026-08-18T15:47:31.000Z", "departedAt": "2026-08-18T16:25:09.000Z" },
    { "type": "DELIVERY", "sequence": 2, "city": "Charlotte", "state": "NC",
      "windowFrom": "2026-08-20T12:00:00.000Z", "windowTo": "2026-08-20T16:00:00.000Z",
      "arrivedAt": null, "departedAt": null }
  ],
  "gpsTrack": [
    { "lat": 36.3126, "lng": -95.6161, "speed": null, "heading": null, "ts": "2026-08-18T16:25:09.000Z" }
  ],
  "pingCount": 214,
  "eta": {
    "nextStop": { "type": "DELIVERY", "sequence": 2, "city": "Charlotte", "state": "NC" },
    "receivingWindow": { "from": "2026-08-20T12:00:00.000Z", "to": "2026-08-20T16:00:00.000Z" },
    "distanceToNextStopMi": 611.4,
    "driveTimeHours": 11.2,
    "moving": true,
    "stoppedForMinutes": null,
    "etaWindow": { "from": "2026-08-20T13:05:00.000Z", "to": "2026-08-20T15:40:00.000Z" },
    "tracking": { "state": "pinging", "noDataForMinutes": null },
    "reason": null
  }
}
```

(`gpsTrack` shortened; the API returns up to the last 500 points.)

## Example — trip summary stats

Once the load is DELIVERED (works mid-trip too — returns the trip so far):

```ts
const trip = await pp.getTripStats("LD-2026-648319"); // $0.02
```

```json
{
  "loadNumber": "LD-2026-648319",
  "loadId": "927741bc-dfd0-41ba-9e99-5c5031c756f9",
  "stats": {
    "dataPoints": 4785,
    "durationSeconds": 69329,
    "estimatedDistanceMiles": 486.591,
    "avgSpeedMph": 25.27,
    "maxSpeedMph": 88.22,
    "hardAccelCount": 280,
    "hardBrakeCount": 168,
    "cityMilesPct": 9.96,
    "highwayMilesPct": 88.65,
    "parkedTimePct": 53.65,
    "nightPct": 44.7,
    "coveragePct": 100,
    "firstAt": "2026-08-18T16:53:25.000Z",
    "lastAt": "2026-08-19T12:08:54.000Z"
  }
}
```

Distances are miles, speeds are mph, percentages are 0–100, timestamps are UTC. `getPosition` answers "where is the truck now"; `getTripStats` answers "how did the trip go".

## Example — cancel a load

```ts
const res = await pp.cancelLoad("LD-2026-815401");
```

```json
{
  "ok": true,
  "loadNumber": "LD-2026-815401",
  "previousStatus": "IN_TRANSIT",
  "status": "CANCELLED",
  "cancelledAt": "2026-08-21T04:49:21.654Z",
  "trackingEndedAt": "2026-08-21T04:49:21.654Z"
}
```

Tracking stops immediately: further driver pings are refused and the load leaves the driver app. Nothing is deleted — the stops and the GPS track recorded so far stay readable through `getPosition` and `getTripStats`. Money already spent on creating the load and on position reads is not refunded. Calling it again on the same load is safe: `{ ok: true, idempotent: true, loadNumber, status: "CANCELLED" }`. A DELIVERED load cannot be cancelled — that throws `LoadAlreadyDeliveredError` (409).

## Is the driver actually sharing?

`driverTracking` on the position read is the same word the PingPoint cabinet shows, so an agent can explain a silent load without reading the GPS track:

| `driverTracking` | Meaning | Look at |
|---|---|---|
| `NOT_BOUND` | Driver link never opened in the app | `inviteSentAt` (SMS went out?), `linkOpenedAt` (opened in a browser but app not installed) |
| `BOUND_SILENT` | App bound to the load, no position yet | wait for the first ping |
| `DECLINED` | Driver tapped "Not now" on the location-consent screen | `declinedAt`; cleared once the driver agrees |
| `REPORTING` | Positions arriving | `gpsTrack`, `eta` |
| `PAUSED_BY_DRIVER` | Sharing paused from the app | `eta.tracking.state === "driver_paused"` |

`null` means the load has no driver yet. Exported as the `DriverTrackingState` type.

## Webhooks

PingPoint pushes events to the webhook URL configured in the cabinet (Integrations → Webhooks); the SDK only types the event names as `WebhookEventType`: `pingpoint.load.created`, `pingpoint.load.updated`, `pingpoint.status.changed`, `pingpoint.load.completed`, `pingpoint.exception.raised`, `pingpoint.exception.resolved`. Every payload carries the load block (including `driverTracking`); the exception events add `exception: { id, type: "LATE" | "NO_SIGNAL" | "LONG_DWELL", detectedAt, resolvedAt, details }`. Details and signature verification: https://pingpoint.suverse.io/docs/webhooks

## Pay per call with USDC

The same operations without an account or a key: the client pays each call from a wallet, in USDC, over the [x402](https://x402.org) protocol (HTTP 402 + a signed USDC transfer). No prepaid balance, no facilitator, no gas — PingPoint's relayer submits the transfer and pays the gas; you only sign. Four networks:

| `network` | Chain | USDC | Wallet the SDK needs | Explorer |
|---|---|---|---|---|
| `arc-mainnet` | Arc (5042) | `0x3600…0000` (domain "USDC"/2) | EVM: `{ address, signTypedData }` | explorer.arc.io |
| `arc-testnet` | Arc testnet (5042002) | `0x3600…0000` (faucet USDC) | EVM: `{ address, signTypedData }` | testnet.arcscan.app |
| `base-mainnet` | Base (8453) | `0x8335…2913` (Circle, domain "USD Coin"/2) | EVM: `{ address, signTypedData }` | basescan.org |
| `solana-mainnet` | Solana mainnet | mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | Solana: `{ publicKey, signTransaction }` | solscan.io |

Arc mainnet, Base and Solana carry real USDC; Arc testnet is for trying things out with faucet USDC.

**EVM (Arc, Base)** — any EIP-712 signer; a viem local account fits as-is:

```ts
import { PingPointAgent } from "@suverselabs/pingpoint-sdk";
import { privateKeyToAccount } from "viem/accounts";

const pp = new PingPointAgent({
  wallet: privateKeyToAccount(process.env.WALLET_KEY as `0x${string}`),
  network: "arc-mainnet", // or "base-mainnet" / "arc-testnet"
});

const load = await pp.createLoad({ driverPhone, pickups, deliveries }); // 0.65 USDC
console.log(load.loadNumber, load.payment?.explorerUrl);               // explorer link (arc / basescan / solscan)

const pos = await pp.getPosition(load.loadNumber);                     // 0.02 USDC
await pp.cancelLoad(load.loadNumber);                                  // free — zero-value signature proves ownership
```

**Solana** — the wallet is an object with the base58 `publicKey` and `signTransaction(bytes)`: it receives the serialized, partially-unsigned transaction and returns it serialized with the wallet's signature added. Over a `@solana/web3.js` `Keypair`:

```ts
import { PingPointAgent, type X402SolanaSigner } from "@suverselabs/pingpoint-sdk";
import { Keypair, VersionedTransaction } from "@solana/web3.js";

const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.SOLANA_KEY_JSON!)));
const wallet: X402SolanaSigner = {
  publicKey: kp.publicKey.toBase58(),
  async signTransaction(bytes) {
    const tx = VersionedTransaction.deserialize(bytes);
    tx.sign([kp]);
    return tx.serialize();
  },
};

const pp = new PingPointAgent({
  wallet,
  network: "solana-mainnet",
  solanaRpcUrl: "https://<your-provider>", // optional; the public endpoint rate-limits
});
```

A wallet-adapter wallet works the same way (`signTransaction` deserializes, signs, serializes). The SDK builds the transaction itself: fee payer = PingPoint's relayer (from the offer's `extra.feePayer`), compute-budget limit and price, one SPL `TransferChecked` of exactly the quoted USDC from your associated token account to the treasury's, and a Memo nonce — then it signs as the payer only. You never pay SOL: the relayer is the fee payer. The SDK makes two JSON-RPC reads per paid call (`getLatestBlockhash`, `getAccountInfo` of the treasury token account) and nothing else; the ATA derivation and wire format are implemented in-package, so the SDK stays dependency-free.

How a paid call works: the SDK sends the request unpaid, the server answers `402` with one offer per network it accepts (amount, `payTo`, asset, network, and the EIP-712 domain or fee payer); the SDK picks the offer for its network, cross-checks the asset against the table above, signs and repeats the request with `X-PAYMENT`. The server verifies (signature, balance, on Solana also a simulation), settles on-chain, and only then runs the operation; the transaction hash or signature comes back in `payment`. A refused call (403, 404, 429, invalid input) costs nothing — ownership and limits are checked before settlement.

| Operation | Price (USDC) | Notes |
|---|---|---|
| Create a load | 0.65 | per wallet and network: **2 loads per 24 hours on a testnet, 20 on a mainnet**; a driver phone used by another wallet within the last hour is refused (`X402_DRIVER_PHONE_BUSY`) |
| Read load position | 0.02 per request | only loads created by this wallet (`403 X402_NOT_OWNER` otherwise) |
| Trip summary stats | 0.02 per request | same ownership rule |
| Cancel a load | free | zero-value signature, no transaction |
| Pricing | free | `getPricing()` reads the server's 402 offers, nothing signed |
| Balance | on-chain | `getBalance()` throws `WalletModeError` — read the wallet's USDC from the chain |

Limits and details: an EVM offer is valid for `maxTimeoutSeconds` (300 s) and every signature carries a one-time nonce; a Solana transaction lives as long as its blockhash (about a minute) and its payer signature is the nonce. The SDK refuses any offer above `maxUsdcPerCall` (default 1 USDC), on a different asset or network, or (Solana) without a valid `extra.feePayer` — before signing. Wallet mode talks to `https://pingpoint.suverse.io` directly (override with `baseUrl`). Errors: `PaymentError` (402 after signing — `INSUFFICIENT_BALANCE`, `NONCE_USED`, `AUTHORIZATION_EXPIRED`, `SETTLEMENT_FAILED`, on Solana also `WRONG_FEE_PAYER`, `INVALID_TRANSACTION`, `SIMULATION_FAILED` — nothing charged unless the transaction is present), `RateLimitedError` (429), `ForbiddenError` (403, another wallet's load), `BillingUnavailableError` (503 `X402_RELAYER_LOW_GAS` — the relayer is out of gas on that network, nothing charged, retry later).

The wallet's private key never enters the SDK: `wallet` is any object with `address` + `signTypedData(…)` (EVM) or `publicKey` + `signTransaction(bytes)` (Solana) — a local account, a hardware wallet bridge, a remote signer.

## Getting a key

1. Sign up at [pingpoint.suverse.io](https://pingpoint.suverse.io) (e-mail or Google/GitHub).
2. Cabinet → **Integrations → Agent API** → **Issue key**.
3. The `sup_agent_…` key arrives by e-mail; PingPoint never stores the secret. Lost it — re-issue from the same page.

Free operations work at zero balance. Paid ones debit your prepaid balance (cabinet → **Billing**); when it can't cover a call you get a typed 402 and nothing is charged.

## Pricing

| Operation | Price |
|---|---|
| Create a load | $0.65 |
| Read load position | $0.02 per request |
| Trip summary stats | $0.02 per request |
| Cancel a load | free |
| Pricing / balance | free |

The same prices apply in USDC when paying [per call with a wallet](#pay-per-call-with-usdc).

## Errors

Every failure is a typed error (all extend `PingPointAgentError` with `.status` and the raw `.body`):

`InsufficientFundsError` (402 — top up in the cabinet; carries `balanceUsd`/`priceUsd`), `MissingFieldsError` (400, `.fields` lists what's missing), `TooManyStopsError` (400 — over 2 pickups or 3 deliveries; carries `.limits` and `.received`), `InvalidDriverPhoneError`, `UnknownBrokerError` (422), `ForbiddenError` (403 — not your load), `NotFoundError` (404), `LoadAlreadyDeliveredError` (409 — cancel on a delivered load; **don't retry**, delivered is final), `BillingUnavailableError` (503 — nothing charged, retry later), `ApiError` (everything else, including the 501 `OPERATION_NOT_AVAILABLE` from `updateStatus`; `status: 0` = network failure). Wallet mode adds `PaymentError` (402 after signing, `.code` from the x402 protocol), `RateLimitedError` (429, per-wallet limits) and `WalletModeError` (raised locally: `getBalance` with a wallet, or an offer above `maxUsdcPerCall`).

Load creation answers through a gateway that wraps the body — the machine code lands in `upstreamCode` and the original body in `upstream`. The SDK unwraps both shapes, so you get the same typed error either way.

## Retries

Pass the same `idempotencyKey` when retrying `createLoad` — the balance is debited and the load created at most once:

```ts
await pp.createLoad(input, { idempotencyKey: "order-483920" });
```

## Options

```ts
new PingPointAgent({
  apiKey: "sup_agent_…",           // one of apiKey / wallet is required
  baseUrl: "https://api.suverse.io", // default with a key
  fetch: customFetch,               // optional (tests/instrumentation)
});

new PingPointAgent({
  wallet: privateKeyToAccount(key), // EVM: { address, signTypedData }; Solana: { publicKey, signTransaction }
  network: "arc-mainnet",           // required with a wallet: arc-mainnet | arc-testnet | base-mainnet | solana-mainnet
  maxUsdcPerCall: 1,                // default: refuse offers above 1 USDC
  solanaRpcUrl: "https://…",        // Solana only, optional (default: public mainnet RPC)
  baseUrl: "https://pingpoint.suverse.io", // default with a wallet
});
```

`agent.authMode` is `"key"` or `"wallet"`; `agent.walletAddress` is the payer — `0x…` on EVM, base58 on Solana (null with a key).

Node ≥ 18 (uses global `fetch`). Zero runtime dependencies.

MCP server for AI agents: [`@suverselabs/pingpoint-mcp`](https://www.npmjs.com/package/@suverselabs/pingpoint-mcp).

Full API documentation: **https://pingpoint.suverse.io/docs**
