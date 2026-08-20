# get_load_position

Reads a load's live state by load number: current status, GPS track, stop timeline with arrival/departure timestamps, distance covered, on-time flag, dwell times and an ETA block.

**Price:** $0.02 per call from the prepaid balance. **Every call is billed — do not poll in a loop.** For push-style updates use webhooks instead (see the [API docs](https://pingpoint.suverse.io/docs/)).

**API equivalent:** `GET /v1/agent/loads/{loadNumber}` · **SDK:** `getPosition(loadNumber)`

## When to call

- The user asks where a load is or how it is progressing right now.

## When NOT to call

- In a polling loop — every call costs $0.02.
- To summarize a finished trip — that is [`get_trip_stats`](get_trip_stats.md): position answers "where is the truck **now**", trip-stats answers "how did the **finished** trip go".

## Parameters

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `loadNumber` | string | yes | PingPoint load number, e.g. `LD-2026-123456`. |

## Example

Request: `{ "loadNumber": "LD-2026-042317" }`

Response (HTTP 200):

```json
{
  "loadNumber": "LD-2026-042317",
  "pingpointLoadId": "6f1c2d3e-8a45-4b9c-9d10-2e5f7a8b9c01",
  "status": "IN_TRANSIT",
  "createdAt": "2026-08-18T14:02:11.000Z",
  "deliveredAt": null,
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
    { "lat": 36.3126, "lng": -95.6161, "speed": 63.4, "heading": 291, "ts": "2026-08-18T16:25:09.000Z" }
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

(`gpsTrack` shortened here — the API returns up to the 500 most recent points, oldest first.)

## Field notes

- `gpsTrack[].speed` — mph, 1 decimal; `null` when the fix carries no speed. `heading` — degrees 0–359 (0 = north); `null` when unknown.
- `distanceMiles` — haversine over the **full** track of the load, not just the 500 returned points; `null` until there are at least 2 pings.
- `stops[].arrivedAt` / `departedAt` are set by geofence arrival/departure — see [architecture](../architecture.md).
- `onTime` — delivered within the delivery window with a 15-minute grace; `null` until delivered or when no window is set.
- `eta` is fail-soft: with too little data it degrades to a reason-only object instead of failing the call.
- All timestamps are UTC ISO 8601.

## Errors

| Code | Meaning |
|---|---|
| `401` | Missing or invalid key. |
| `402 INSUFFICIENT_FUNDS` | Balance can't cover $0.02 — nothing charged. |
| `403` | The load belongs to another account. |
| `404` | No such load. |
| `422 UNKNOWN_BROKER` | The key's account is not registered on PingPoint. |
