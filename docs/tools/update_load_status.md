# update_load_status

**Deliberately closed.** Every call returns HTTP `410 STATUS_DOOR_CLOSED`. The tool exists (and is documented honestly) so that agents learn the contract from the description instead of burning a call to discover it.

**Price:** free (nothing happens).

**API equivalent:** `PATCH /v1/agent/loads/{loadNumber}/status` · **SDK:** `updateStatus(loadNumber, status)` — throws `ApiError` with `.status === 410`.

## Why it is closed

PingPoint owns the load lifecycle. Statuses advance automatically from driver GPS and geofence events (`PLANNED → AT_PICKUP → IN_TRANSIT → AT_DELIVERY → DELIVERED`), so a status can never be hand-set or spoofed: every status you read from [`get_load_position`](get_load_position.md) is backed by the truck's recorded position. See [architecture](../architecture.md) for how the geofence engine drives transitions.

## What to do instead

- BOL in hand → [`confirm_delivery`](confirm_delivery.md) (free).
- Anything else (e.g. cancelling a load) → done by the account owner in the PingPoint cabinet.

## Parameters

| Parameter | Type | Required | Meaning |
|---|---|---|---|
| `loadNumber` | string | yes | |
| `status` | enum | yes | `PLANNED`, `AT_PICKUP`, `IN_TRANSIT`, `DELIVERED`, `CANCELLED` — accepted by the schema, rejected by the server. |

## Response

Always (HTTP 410):

```json
{
  "error": "This endpoint is closed. PingPoint owns the load lifecycle; AgentOS must not change load status.",
  "code": "STATUS_DOOR_CLOSED"
}
```

Do not retry — this is the designed behavior, not an outage.
