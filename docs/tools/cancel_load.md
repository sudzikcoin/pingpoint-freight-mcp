# cancel_load

Cancel a load the user no longer needs. The status becomes `CANCELLED` and tracking stops — further driver pings are refused and the load leaves the driver app.

**Price:** free (works at zero balance).

**API equivalent:** `POST /v1/agent/loads/{loadNumber}/cancel` · **SDK:** `cancelLoad(loadNumber)`

## When to call

- The shipment is called off, or the load was created by mistake.
- The user wants the driver to stop sharing position for this load.

## When NOT to call

- To finish a delivered load — delivery closes on its own when the truck departs the last delivery zone. A `DELIVERED` load cannot be cancelled at all.
- To fix a wrong address or a wrong stop. A load is not editable, so the fix is: cancel, then create a new load.
- Expecting a refund. Cancelling is free, but the $0.65 spent creating the load and anything spent on position reads stay spent — say that plainly if the user asks.

## Parameters

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `loadNumber` | string | yes | PingPoint load number, e.g. `LD-2026-815401`. |

## Example

```json
{ "loadNumber": "LD-2026-815401" }
```

Response:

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

Calling it again on the same load is safe and changes nothing:

```json
{ "ok": true, "idempotent": true, "loadNumber": "LD-2026-815401", "status": "CANCELLED" }
```

## What survives cancellation

Nothing is deleted. The load, its stops and the GPS track recorded up to the cancellation stay readable through [`get_load_position`](get_load_position.md) and [`get_trip_stats`](get_trip_stats.md) — useful when the cancellation itself has to be evidenced.

## Errors

| Error | Meaning |
|---|---|
| `LoadAlreadyDelivered` (409 `LOAD_ALREADY_DELIVERED`) | The load is already `DELIVERED`. Delivered is final — do not retry. |
| `NotFoundError` (404) | No load with that number. |
| `ForbiddenError` (403) | The load belongs to another account. |
| `UnknownBrokerError` (422) | The key's account is not registered on PingPoint. |
