# confirm_delivery

For a load waiting at its delivery stop: flips it to `DELIVERED` and records the BOL (proof of delivery) timestamp.

**Price:** free.

**API equivalent:** `POST /v1/agent/loads/{loadNumber}/delivery-confirm` · **SDK:** `confirmDelivery(loadNumber, { bolReceivedAt? })`

## When to call

- The user reports the BOL is in hand and the truck is at (or was at) the delivery stop.

## When NOT to call

- Before the driver reached the delivery stop — the call answers `422` with `reason: bol_received_before_geofence_arrive`. **Do not retry**: once the truck arrives the confirm will succeed, and without it the load completes automatically when the truck departs the delivery zone (statuses are geofence-driven).

## Parameters

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `loadNumber` | string | yes | |
| `bolReceivedAt` | string (ISO 8601) | no | When the BOL was received. Defaults to now. The SDK also accepts a `Date`. |

## Example

Request: `{ "loadNumber": "LD-2026-042317" }`

Response (HTTP 200):

```json
{ "ok": true, "oldStatus": "AT_DELIVERY", "newStatus": "DELIVERED" }
```

Idempotent case — the load was already `DELIVERED` (the call just records the timestamp):

```json
{ "ok": true, "idempotent": true }
```

Not-ready case (HTTP 422):

```json
{
  "error": "load not at delivery yet",
  "status": "IN_TRANSIT",
  "reason": "bol_received_before_geofence_arrive"
}
```

## Errors

| Code | Meaning |
|---|---|
| `400` | `bolReceivedAt` is not a parseable date. |
| `401` | Missing or invalid key. |
| `403` | The load belongs to another account. |
| `404` | No such load. |
| `422` + `reason: bol_received_before_geofence_arrive` | Truck not at the delivery stop yet — don't retry. |
| `422 UNKNOWN_BROKER` | The key's account is not registered on PingPoint. |
