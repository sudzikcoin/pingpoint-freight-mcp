# Billing

PingPoint's Agent API is **prepaid, per-call, no subscription**. You top up a USD balance in the cabinet and paid operations debit it as they run. There is no minimum contract, no monthly fee and no volume commitment.

## Prices

| Operation | Endpoint | Price |
|---|---|---|
| Create a load | `POST /v1/agent/loads` | $0.65 |
| Read load position | `GET /v1/agent/loads/{loadNumber}` | $0.02 per request |
| Trip summary stats | `GET /v1/agent/loads/{loadNumber}/trip-stats` | $0.02 per request |
| Update load status | `PATCH …/status` | free (endpoint intentionally closed — 410) |
| Confirm delivery | `POST …/delivery-confirm` | free |
| Price list | `GET /v1/agent/pricing` | free |
| Balance | `GET /v1/agent/balance` | free |

The prices above are current at the time of writing. The live list served by `GET /v1/agent/pricing` is the single source of truth — check it programmatically rather than hardcoding numbers.

## The rules

**Free operations work at zero balance.** You can always read pricing, read your balance, confirm a delivery and (pointlessly but harmlessly) hit the closed status endpoint with an empty account.

**A `402` means nothing happened.** When the balance can't cover an operation the call is rejected *before* any side effect: no load created, no money moved. The body tells you exactly where you stand:

```json
{
  "error": "Insufficient prepaid balance.",
  "code": "INSUFFICIENT_FUNDS",
  "balanceUsd": 0.35,
  "priceUsd": 0.65,
  "billingUrl": "/app/billing"
}
```

Top up in the cabinet under **Billing** and retry.

**A `503 BILLING_UNAVAILABLE` also means nothing was charged.** The billing backend was unreachable; retry later.

**Reads are billed per call.** Position and trip-stats reads cost $0.02 each, every time. Don't poll `get_load_position` in a tight loop — use webhooks for push-style updates and read on demand.

## Double-charge protection on create

Two independent mechanisms, use both:

1. **`Idempotency-Key` header** (SDK: `{ idempotencyKey }`) — transport-level. Retrying after a timeout or network failure with the same key debits the balance and creates the load **at most once**.
2. **`customerRef` dedup** — business-level. Re-sending the same `customerRef` returns the existing load with `deduplicated: true` (HTTP 200) instead of creating and charging a second one. Without a `customerRef`, dedup is skipped.

## Getting a key

1. Sign up at [pingpoint.suverse.io](https://pingpoint.suverse.io) (e-mail or Google/GitHub).
2. Cabinet → **Integrations → Agent API** → **Issue key**.
3. The `sup_agent_…` key arrives by e-mail. PingPoint never stores the secret; if it's lost, re-issue a new one from the same page.
