# Architecture: where the position comes from

This page explains how PingPoint collects a truck's position and why the data the API serves can be trusted. It describes the hosted platform; this repository contains the client side (SDK + MCP server) of the contract.

## Two independent position channels

```text
                +----------------------+
   SMS link --> |  Driver phone (app)  | --- background GPS fixes ---+
                +----------------------+                             |
                                                                     v
                +----------------------+   1 Hz frames    +---------------------+
                |  ELD dongle on the   | ---------------> | ingest (thinning)   |
                |  diagnostic port     |   over BLE,      +---------------------+
                |  (IOSiX, PT30)       |   app = gateway            |
                +----------------------+                            v
                                                          +------------------+
                                                          |  position store  |
                                                          +------------------+
```

**Channel 1 — the driver's phone.** The app reports background geolocation. This is the default channel and requires nothing but the phone the driver already has.

**Channel 2 — an ELD dongle.** A dongle on the truck's diagnostic port streams vehicle data over Bluetooth to the app, which relays it. Tested with IOSiX and Pacific Track PT30 hardware. The dongle emits frames at 1 Hz; the app thins the stream before upload, so the stored track stays dense enough for geofencing without shipping every frame.

The phone is the gateway for both channels — the dongle talks to the app over Bluetooth, not to the network. The two channels cover different failures: when the phone's GPS can't get a fix or the OS throttles background geolocation, positions keep coming from the dongle for as long as the engine runs. Dongle frames carry their own timestamps — taken from the frame itself, not from the moment of receipt — so a buffered backlog flushed after an offline stretch lands with the real times. The API consumer never sees the difference: both channels land in the same per-load track.

## Driver onboarding: one link, one install

When a load is created, PingPoint texts the driver a link. The link carries a **one-time load token**; opening it walks the driver through installing the app and granting consent, and the app exchanges that token for a **persistent device token**. The next load dispatched to the same phone number binds to the already-installed app — no new setup, the SMS link just opens it.

## Geofences drive the lifecycle

Every pickup and delivery stop gets a geofence around its geocoded coordinates. The transitions:

```text
PLANNED --> AT_PICKUP --> IN_TRANSIT --> AT_DELIVERY --> DELIVERED
        (enter first   (leave first   (enter last      (leave last
         stop's zone)   stop's zone)   stop's zone)     stop's zone)
```

- **Arrival** (`arrivedAt` on the stop) is recorded when the truck enters the stop's zone.
- **Departure** (`departedAt`) is recorded when it genuinely leaves. Departure detection uses hysteresis — a fix drifting near the boundary, or GPS jitter while parked inside the zone, does not fire a false depart; the truck has to actually move out.
- **Delivery**: entering the last stop's zone sets `AT_DELIVERY`; `DELIVERED` is set when the truck departs it. There is no manual shortcut — the lifecycle completes on its own.
- **Multi-stop loads**: only the ends move the load's status. Departing the **first** stop sets `IN_TRANSIT`, arriving at the **last** sets `AT_DELIVERY`, departing it sets `DELIVERED` — whatever the type of that stop. Middle stops record their own `arrivedAt`/`departedAt` and leave the status alone.
- **Thresholds**: the default zone radius is 3200 m; fixes with accuracy worse than 150 m are ignored for geofencing; arrival fires immediately at 50 m accuracy or better, otherwise after two consecutive fixes inside the zone; departure needs the truck past the radius plus hysteresis (the larger of 100 m and a third of the radius) and at least 60 seconds after arrival.

## Where the timestamps come from

| Timestamp | Source |
|---|---|
| `gpsTrack[].ts` | The position fix itself. |
| `stops[].arrivedAt` / `departedAt` | Geofence enter/exit events. |
| `deliveredAt` | The delivery transition (departure from the last stop's zone). |
| `onTime` / `delayMinutes` | Delivered-at compared to the delivery window (15 min grace). |
| Trip-stats `firstAt` / `lastAt` | First and last recorded ping of the load. |

All timestamps are UTC ISO 8601.

## Why statuses can't be written from outside

`PATCH /v1/agent/loads/{loadNumber}/status` always answers `501 OPERATION_NOT_AVAILABLE`. This is deliberate. If external writers could set statuses, a status would mean "someone said so". Without that door, a status means "the recorded position implies so" — every `AT_PICKUP`, `IN_TRANSIT`, `DELIVERED` you read is backed by GPS and geofence events, never by a keyboard. There is no manual affordance at all: delivery confirmation belongs to the carrier flow (the carrier files the BOL over Telegram) and answers `501` on this surface too. The only lifecycle call a vendor makes is `cancel_load`, and it can only stop a load — never mark one done.

For the consumer this converts load status from a claim into evidence — useful when the status feeds automated billing, detention disputes or customer notifications.

## What the API serves

- `GET /v1/agent/loads/{loadNumber}` — live state: status, up to the 500 most recent track points, stop timeline, distance (haversine over the full track), dwell times, and an ETA block computed from the stored route geometry and the latest position (fail-soft: degrades to a reason-only object when data is insufficient).
- `GET /v1/agent/loads/{loadNumber}/trip-stats` — post-trip aggregation computed on demand over **every** recorded ping: distance, speed profile, hard-accel/brake counts, city/highway/parked/night shares, GPS coverage. See [get_trip_stats](tools/get_trip_stats.md).
- Webhooks — push notifications for load events, HMAC-SHA256 signed; documented at [pingpoint.suverse.io/docs](https://pingpoint.suverse.io/docs/).
