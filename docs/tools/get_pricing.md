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
    "status_update": 0,
    "delivery_confirm": 0
  }
}
```

Known keys: `load_create`, `position_read`, `trip_stats`, `status_update`, `delivery_confirm`. New operations may add keys — treat the object as open.

## Errors

| Code | Meaning |
|---|---|
| `401` | Missing or invalid key. |
