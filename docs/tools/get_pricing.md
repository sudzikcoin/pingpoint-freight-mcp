# get_pricing

Current USD price list for agent operations. The live list is the single source of truth — never hardcode prices.

**Price:** free (works at zero balance).

**API equivalent:** `GET /v1/agent/pricing` · **SDK:** `getPricing()`

## When to call

- The user asks what an action costs.
- Before cost-sensitive bulk work (e.g. creating many loads), to compute the total from live prices.

## Parameters

None.

## Example

Response (HTTP 200):

```json
{
  "currency": "USD",
  "prices": {
    "load_create": 0.65,
    "position_read": 0.02,
    "trip_stats": 0.02,
    "cancel": 0
  }
}
```

Known keys: `load_create`, `position_read`, `trip_stats`, `cancel`. The server also returns keys for operations that are not part of the agent API (internal pipelines, routes that answer 501) — treat the object as open and read only the keys you need.

## Errors

| Code | Meaning |
|---|---|
| `401` | Missing or invalid key. |
