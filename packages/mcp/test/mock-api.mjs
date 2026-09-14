// Контракт-мок агентского API (/v1/agent/*) — формы ответов сняты с боевых
// хендлеров PingPoint (OPS-INTERNAL-KEYS.md). Используется тестами MCP и
// чистой проверкой установки. Никакой логики сверх контракта.
//
// Режим x402 (`startMockApi({ x402: { payTo } })`): те же ответы на
// /api/internal/loads* по протоколу server/x402/ — без X-PAYMENT 402 с
// accepts[], с X-PAYMENT — проверка подписи EIP-712 (viem.verifyTypedData),
// суммы, получателя и окна, затем ответ + X-PAYMENT-RESPONSE. Плюс мини
// JSON-RPC (eth_call balanceOf) для get_balance. Ключей и цепочки нет.
import http from "node:http";
import { verifyTypedData } from "viem";

const ARC_TESTNET = { chainId: 5042002, usdc: "0x3600000000000000000000000000000000000000", decimals: 6 };
const PRICES = { load_create: "650000", position_read: "20000", trip_stats: "20000", cancel: "0" };
const EIP3009_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

function operationFor(method, url) {
  if (method === "POST" && url === "/api/internal/loads") return "load_create";
  if (method === "GET" && /^\/api\/internal\/loads\/[^/]+\/trip-stats$/.test(url)) return "trip_stats";
  if (method === "GET" && /^\/api\/internal\/loads\/[^/]+$/.test(url)) return "position_read";
  if (method === "POST" && /^\/api\/internal\/loads\/[^/]+\/cancel$/.test(url)) return "cancel";
  return null;
}

export function startMockApi({ apiKey = "sup_agent_testkey", x402 = null, balanceUsdc = "5.5" } = {}) {
  const seen = [];
  const payments = [];
  const nonces = new Set();
  const server = http.createServer((req, res) => {
    const send = (status, body, extraHeaders = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
      res.end(JSON.stringify(body));
    };

    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, idem: req.headers["idempotency-key"], body, xPayment: req.headers["x-payment"] ?? null });

      // Mini JSON-RPC for get_balance in wallet mode: eth_call → balanceOf.
      if (req.method === "POST" && req.url === "/" && body?.jsonrpc) {
        const reply = (id, result) => send(200, { jsonrpc: "2.0", id, result });
        const one = (rpc) => {
          if (rpc.method === "eth_call") {
            const units = BigInt(Math.round(Number(balanceUsdc) * 10 ** ARC_TESTNET.decimals));
            return { jsonrpc: "2.0", id: rpc.id, result: "0x" + units.toString(16).padStart(64, "0") };
          }
          if (rpc.method === "eth_chainId") return { jsonrpc: "2.0", id: rpc.id, result: "0x" + ARC_TESTNET.chainId.toString(16) };
          return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `mock: ${rpc.method} not supported` } };
        };
        if (Array.isArray(body)) return send(200, body.map(one));
        const r = one(body);
        return r.error ? send(200, r) : reply(r.id, r.result);
      }

      // x402 door (/api/internal/loads*) — only when the mock was started with it.
      const op = operationFor(req.method, req.url ?? "");
      if (op) {
        if (!x402) return send(401, { error: "Unauthorized" });
        const offer = {
          scheme: "exact",
          network: "arc-testnet",
          maxAmountRequired: PRICES[op],
          resource: `http://mock${req.url}`,
          description: `PingPoint mock: ${op}`,
          mimeType: "application/json",
          payTo: x402.payTo,
          maxTimeoutSeconds: 300,
          asset: ARC_TESTNET.usdc,
          extra: { name: "USDC", version: "2" },
        };
        const paymentRequired = (error, code, status = 402) => send(status, { x402Version: 1, error, code, accepts: [offer] });
        const header = req.headers["x-payment"];
        if (!header) return paymentRequired("Payment required: send X-PAYMENT (x402, scheme exact).", "PAYMENT_REQUIRED");
        let payload;
        try {
          payload = JSON.parse(Buffer.from(String(header), "base64").toString("utf8"));
        } catch {
          return paymentRequired("X-PAYMENT is not base64 JSON", "PAYMENT_MALFORMED");
        }
        if (payload?.x402Version !== 1 || payload?.scheme !== "exact") return paymentRequired("bad scheme", "UNSUPPORTED_SCHEME");
        if (payload?.network !== "arc-testnet") return paymentRequired("bad network", "UNSUPPORTED_NETWORK");
        const a = payload?.payload?.authorization ?? {};
        if (String(a.to).toLowerCase() !== x402.payTo.toLowerCase()) return paymentRequired("wrong payTo", "WRONG_PAY_TO");
        if (BigInt(a.value) < BigInt(offer.maxAmountRequired)) return paymentRequired("amount too low", "INSUFFICIENT_AMOUNT");
        const now = Math.floor(Date.now() / 1000);
        if (Number(a.validAfter) > now) return paymentRequired("not yet valid", "AUTHORIZATION_NOT_YET_VALID");
        if (Number(a.validBefore) < now) return paymentRequired("expired", "AUTHORIZATION_EXPIRED");
        if (nonces.has(a.nonce)) return paymentRequired("this authorization nonce was already presented", "NONCE_USED");
        const valid = await verifyTypedData({
          address: a.from,
          domain: { name: "USDC", version: "2", chainId: ARC_TESTNET.chainId, verifyingContract: ARC_TESTNET.usdc },
          types: EIP3009_TYPES,
          primaryType: "TransferWithAuthorization",
          message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
          signature: payload.payload.signature,
        }).catch(() => false);
        if (!valid) return paymentRequired("signature does not recover to `from`", "INVALID_SIGNATURE");
        if (x402.insufficient) return paymentRequired(`payer ${a.from} has 0 USDC, needs ${offer.maxAmountRequired}`, "INSUFFICIENT_BALANCE");
        nonces.add(a.nonce);
        const needsSettle = BigInt(a.value) > 0n;
        const tx = needsSettle ? `0x${payments.length.toString(16).padStart(64, "0")}` : "";
        payments.push({ op, payer: a.from, value: a.value, tx });
        const settlement = Buffer.from(JSON.stringify({ success: true, transaction: tx, network: "arc-testnet", payer: a.from })).toString("base64");
        if (op === "load_create" && x402.dailyLimitHit) {
          return send(429, { error: "x402 limit reached: 20 loads per 24 hours per wallet. Try again later.", code: "X402_DAILY_LIMIT", limit: 20 });
        }
        if (req.url !== "/api/internal/loads" && !req.url.includes("LD-2026-000001")) {
          return send(403, { error: "Forbidden: load belongs to another payer", code: "X402_NOT_OWNER" });
        }
        // Same bodies as the key door: rewrite the path and fall through.
        req.url = req.url.replace("/api/internal/loads", "/v1/agent/loads");
        req.headers.authorization = `Bearer ${apiKey}`;
        res.setHeader("X-PAYMENT-RESPONSE", settlement);
      }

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
      resolve({ server, port: server.address().port, seen, payments, apiKey });
    });
  });
}
