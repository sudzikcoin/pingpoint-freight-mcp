# get_balance

The account's prepaid USD balance that pays for load creation ($0.65) and position/trip-stats reads ($0.02).

**Price:** free (works at zero balance).

**API equivalent:** `GET /v1/agent/balance` · **SDK:** `getBalance()`

## When to call

- The user asks about the balance.
- Before creating loads when funds are in doubt — although a `402` on a paid call is also safe: it means nothing was created and nothing was charged.

## Parameters

None.

## Example

Response (HTTP 200):

```json
{ "currency": "USD", "balanceUsd": 12.4 }
```

Top up in the PingPoint cabinet under **Billing**.

## Errors

| Code | Meaning |
|---|---|
| `401` | Missing or invalid key. |
