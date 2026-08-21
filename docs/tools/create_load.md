# create_load

Creates a freight load under the account tied to your key and returns a public tracking link plus the driver links. PingPoint texts the driver link to `driverPhone` automatically — the driver installs the app from it and positions start flowing.

**Price:** $0.65 from the prepaid balance. On `402` nothing is created and nothing is charged.

**API equivalent:** `POST /v1/agent/loads` · **SDK:** `createLoad(input, { idempotencyKey? })`

## When to call

- The user wants to dispatch, register or start tracking a new shipment.

## When NOT to call

- Never call twice for the same shipment. When retrying after a failure, pass the **same** `idempotencyKey` so the balance is charged at most once.
- If the shipment has your own reference, pass it as `customerRef` — re-sending the same `customerRef` returns the existing load (`deduplicated: true`) instead of creating a duplicate.

## Parameters

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `driverPhone` | string | yes | Driver's phone in E.164, e.g. `+14155551234`. The driver link is sent to this number by SMS. |
| `pickups` | array of stops | yes, 1–2 | Pickup stops in order. More than 2 → `400 TOO_MANY_STOPS`. |
| `deliveries` | array of stops | yes, 1–3 | Delivery stops in order. More than 3 → `400 TOO_MANY_STOPS`. |
| `shipperName` | string | no | |
| `carrierName` | string | no | |
| `equipmentType` | string | no | e.g. `VAN`, `REEFER`, `FLATBED`. |
| `customerRef` | string | no | Your reference (PO number). Doubles as the dedup key. |
| `rate` | number | no | Rate in USD, informational — not shown to the driver. |
| `miles` | number | no | |
| `weight` | number | no | Cargo weight in pounds. |
| `truckNumber` | string | no | Bind to a known truck as a fallback driver resolution. |
| `idempotencyKey` | string | no | Same value on retries → the debit and the load happen at most once. Sent as the `Idempotency-Key` header, not in the body. |

Stop order in the arrays is the stop sequence, and stops cannot be added later — a load is not editable after creation.

Each stop:

| Field | Type | Required | Meaning |
|---|---|---|---|
| `address` | string | yes | Street address. |
| `city` | string | yes | |
| `state` | string | yes | Two-letter US state code, e.g. `TX`. |
| `zip` | string | yes | |
| `facilityName` | string | no | Stop name shown to the driver; defaults to the street address. |
| `date` | string | no | Window **start**, ISO 8601. |
| `dateTo` | string | no | Window **end**, ISO 8601. `onTime` and `delayMinutes` are measured against the `dateTo` of the last delivery stop — without it both stay `null`. Must not be earlier than `date`; an unparsable value is a `400 INVALID_STOP_WINDOW`, never silently dropped. |
| `lat`, `lng` | number | no | Pre-geocoded coordinates; only used when **both** are present. |

## Example

Request:

```json
{
  "driverPhone": "+15551234567",
  "pickups": [
    { "facilityName": "General Mills DC", "address": "6492 Tower Lane",
      "city": "Claremore", "state": "OK", "zip": "74017" }
  ],
  "deliveries": [
    { "address": "6499 Caldwell Park Dr", "city": "Charlotte", "state": "NC", "zip": "28269" }
  ],
  "customerRef": "PO-483920",
  "equipmentType": "VAN",
  "rate": 1450,
  "weight": 24000
}
```

Response (HTTP 201):

```json
{
  "success": true,
  "loadId": "3b9f6a2e-1c47-4d8a-9e02-7f5b1c8d4a63",
  "loadNumber": "LD-2026-042317",
  "trackingLink": "https://pingpoint.suverse.io/track/trk_…",
  "driverWebLink": "https://pingpoint.suverse.io/driver/drv_…",
  "driverAppLink": "pingpoint://driver/drv_…",
  "driverResolution": "none"
}
```

`driverResolution`: `bound` — attached to a known driver; `unresolved_truck` — `truckNumber` matched no driver (send `driverWebLink`); `none` — no driver yet (the SMS link handles it).

Dedup response (HTTP 200 — an existing load with the same `customerRef`):

```json
{
  "ok": true,
  "loadId": "3b9f6a2e-1c47-4d8a-9e02-7f5b1c8d4a63",
  "loadNumber": "LD-2026-042317",
  "trackingLink": "https://pingpoint.suverse.io/track/trk_…",
  "deduplicated": true
}
```

## Errors

| Code | Meaning |
|---|---|
| `400` + `fields[]` | Missing/invalid fields, listed as dotted paths (`pickups.0.zip`). |
| `400 INVALID_DRIVER_PHONE` | `driverPhone` does not normalize to E.164. |
| `401` | Missing or invalid key. |
| `402 INSUFFICIENT_FUNDS` | Balance can't cover $0.65 — nothing created, nothing charged. Body carries `balanceUsd`, `priceUsd`, `billingUrl`. |
| `422 UNKNOWN_BROKER` | The key's account is not registered on PingPoint. |
| `503 BILLING_UNAVAILABLE` | Billing backend unreachable — nothing charged, retry later. |
