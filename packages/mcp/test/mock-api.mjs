// Контракт-мок агентского API (/v1/agent/*) — формы ответов сняты с боевых
// хендлеров PingPoint (OPS-INTERNAL-KEYS.md). Используется тестами MCP и
// чистой проверкой установки. Никакой логики сверх контракта.
import http from "node:http";

export function startMockApi({ apiKey = "sup_agent_testkey" } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, idem: req.headers["idempotency-key"], body });

      if (req.headers.authorization !== `Bearer ${apiKey}`) {
        return send(401, { error: "Unauthorized" });
      }

      if (req.method === "POST" && req.url === "/v1/agent/loads") {
        if (!body?.driverPhone) {
          return send(400, { error: "Missing or invalid fields", fields: ["driverPhone"] });
        }
        return send(201, {
          success: true,
          loadId: "mock-load-id",
          loadNumber: "LD-2026-000001",
          trackingLink: "https://pingpoint.suverse.io/track/trk_mock",
          driverWebLink: "https://pingpoint.suverse.io/driver/drv_mock",
          driverAppLink: "pingpoint://driver/drv_mock",
          driverResolution: "bound",
        });
      }
      if (req.method === "GET" && req.url === "/v1/agent/loads/LD-2026-000001") {
        return send(200, {
          loadNumber: "LD-2026-000001",
          pingpointLoadId: "mock-load-id",
          status: "IN_TRANSIT",
          createdAt: "2026-08-04T00:00:00.000Z",
          deliveredAt: null,
          distanceMiles: 12.5,
          onTime: null,
          delayMinutes: null,
          pickupDwellMinutes: null,
          deliveryDwellMinutes: null,
          stops: [
            { type: "PICKUP", sequence: 1, city: "Dallas", state: "TX", windowFrom: null, windowTo: null, arrivedAt: null, departedAt: null },
            { type: "DELIVERY", sequence: 2, city: "Houston", state: "TX", windowFrom: null, windowTo: null, arrivedAt: null, departedAt: null },
          ],
          gpsTrack: [{ lat: 32.7767, lng: -96.797, speed: null, heading: null, ts: "2026-08-04T00:10:00.000Z" }],
          pingCount: 1,
        });
      }
      if (req.method === "GET" && req.url === "/v1/agent/loads/LD-2026-000001/trip-stats") {
        return send(200, {
          loadNumber: "LD-2026-000001",
          loadId: "mock-load-id",
          stats: {
            dataPoints: 4785,
            durationSeconds: 69329,
            estimatedDistanceMiles: 486.591,
            avgSpeedMph: 25.27,
            maxSpeedMph: 88.22,
            hardAccelCount: 280,
            hardBrakeCount: 168,
            cityMilesPct: 9.96,
            highwayMilesPct: 88.65,
            parkedTimePct: 53.65,
            nightPct: 44.7,
            coveragePct: 100,
            firstAt: "2026-08-18T16:53:25.000Z",
            lastAt: "2026-08-19T12:08:54.000Z",
          },
        });
      }
      if (req.method === "PATCH" && req.url === "/v1/agent/loads/LD-2026-000001/status") {
        return send(200, { ok: true, loadNumber: "LD-2026-000001", status: body?.status });
      }
      if (req.method === "POST" && req.url === "/v1/agent/loads/LD-2026-000001/cancel") {
        return send(200, {
          ok: true,
          loadNumber: "LD-2026-000001",
          previousStatus: "IN_TRANSIT",
          status: "CANCELLED",
          cancelledAt: "2026-08-21T04:49:21.654Z",
          trackingEndedAt: "2026-08-21T04:49:21.654Z",
        });
      }
      if (req.method === "POST" && req.url === "/v1/agent/loads/LD-2026-000002/cancel") {
        return send(409, {
          error: "Delivered loads cannot be cancelled",
          code: "LOAD_ALREADY_DELIVERED",
          loadNumber: "LD-2026-000002",
          status: "DELIVERED",
        });
      }
      if (req.method === "GET" && req.url === "/v1/agent/pricing") {
        return send(200, { currency: "USD", prices: { load_create: 0.65, position_read: 0.02, trip_stats: 0.02, cancel: 0 } });
      }
      if (req.method === "GET" && req.url === "/v1/agent/balance") {
        return send(200, { currency: "USD", balanceUsd: 41.27 });
      }
      return send(404, { error: "Load not found" });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port, seen, apiKey });
    });
  });
}
