// Контракт-мок агентского API (/v1/agent/*) — формы ответов сняты с боевых
// хендлеров PingPoint (OPS-INTERNAL-KEYS.md). Используется тестами MCP и
// чистой проверкой установки. Никакой логики сверх контракта.
//
// Режим x402 (`startMockApi({ x402: { payTo } })`): те же ответы на
// /api/internal/loads* по протоколу server/x402/ — без X-PAYMENT 402 с
// accepts[], с X-PAYMENT — проверка подписи EIP-712 (viem.verifyTypedData),
// суммы, получателя и окна, затем ответ + X-PAYMENT-RESPONSE. Плюс мини
// JSON-RPC (eth_call balanceOf) для get_balance. Ключей и цепочки нет.
//
// Режим Solana (`startMockApi({ x402: { network: "solana-mainnet", payTo,
// feePayer } })`): оффер в форме SVM (mint, payTo-владелец, extra.feePayer),
// X-PAYMENT = base64 частично подписанной транзакции — мок разбирает её
// через @solana/web3.js, проверяет fee payer, TransferChecked (сумма,
// destination = ATA казны) и ed25519-подпись плательщика; мини JSON-RPC
// отвечает на getLatestBlockhash / getAccountInfo / getTokenAccountBalance.
import http from "node:http";
import { verifyTypedData } from "viem";
import nacl from "tweetnacl";
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";

const ARC_TESTNET = { chainId: 5042002, usdc: "0x3600000000000000000000000000000000000000", decimals: 6 };
const SOLANA = { usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 };
const MOCK_BLOCKHASH = Keypair.fromSeed(new Uint8Array(32).fill(9)).publicKey.toBase58();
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

      // Mini JSON-RPC for get_balance in wallet mode: eth_call → balanceOf
      // (EVM) or getTokenAccountBalance / getLatestBlockhash / getAccountInfo (Solana).
      if (req.method === "POST" && req.url === "/" && body?.jsonrpc) {
        const reply = (id, result) => send(200, { jsonrpc: "2.0", id, result });
        const one = (rpc) => {
          if (rpc.method === "getLatestBlockhash") return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot: 1 }, value: { blockhash: MOCK_BLOCKHASH, lastValidBlockHeight: 100 } } };
          if (rpc.method === "getAccountInfo") return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot: 1 }, value: { lamports: 2039280, owner: TOKEN_PROGRAM_ID.toBase58(), data: ["", "base64"], executable: false, rentEpoch: 0 } } };
          if (rpc.method === "getTokenAccountBalance") {
            const units = BigInt(Math.round(Number(balanceUsdc) * 10 ** SOLANA.decimals));
            return { jsonrpc: "2.0", id: rpc.id, result: { context: { slot: 1 }, value: { amount: units.toString(), decimals: SOLANA.decimals, uiAmount: Number(balanceUsdc), uiAmountString: String(balanceUsdc) } } };
          }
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
        const solana = x402.network === "solana-mainnet";
        const offer = solana
          ? {
              scheme: "exact",
              network: "solana-mainnet",
              maxAmountRequired: PRICES[op],
              resource: `http://mock${req.url}`,
              description: `PingPoint mock: ${op}`,
              mimeType: "application/json",
              payTo: x402.payTo,
              maxTimeoutSeconds: 300,
              asset: SOLANA.usdc,
              extra: { feePayer: x402.feePayer },
            }
          : {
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
        if (payload?.network !== offer.network) return paymentRequired("bad network", "UNSUPPORTED_NETWORK");

        if (solana) {
          // ---- SVM door: partially-signed TransferChecked, fee payer = relayer.
          let tx;
          try {
            tx = VersionedTransaction.deserialize(Buffer.from(String(payload?.payload?.transaction ?? ""), "base64"));
          } catch {
            return paymentRequired("payload.transaction does not deserialize", "PAYMENT_MALFORMED");
          }
          const msg = tx.message;
          if (msg.staticAccountKeys[0].toBase58() !== x402.feePayer) return paymentRequired("fee payer must be the relayer", "WRONG_FEE_PAYER");
          const ixs = TransactionMessage.decompile(msg).instructions;
          const t = ixs.find((ix) => ix.programId.equals(TOKEN_PROGRAM_ID) && ix.data[0] === 12);
          if (!t) return paymentRequired("no TransferChecked", "INVALID_TRANSACTION");
          if (ixs.some((ix) => ix.keys.some((k) => k.pubkey.toBase58() === x402.feePayer))) return paymentRequired("fee payer inside an instruction", "INVALID_TRANSACTION");
          const amount = t.data.readBigUInt64LE(1);
          if (amount !== BigInt(offer.maxAmountRequired)) return paymentRequired("amount must equal the offer", amount < BigInt(offer.maxAmountRequired) ? "INSUFFICIENT_AMOUNT" : "PAYMENT_MALFORMED");
          const dest = getAssociatedTokenAddressSync(new PublicKey(SOLANA.usdc), new PublicKey(x402.payTo), true);
          if (!t.keys[2].pubkey.equals(dest)) return paymentRequired("wrong destination", "WRONG_PAY_TO");
          const payerKey = t.keys[3].pubkey;
          const payerIdx = msg.staticAccountKeys.findIndex((k) => k.equals(payerKey));
          const sig = tx.signatures[payerIdx];
          if (!sig || sig.every((b) => b === 0) || !nacl.sign.detached.verify(msg.serialize(), sig, payerKey.toBytes())) {
            return paymentRequired("payer signature missing or invalid", "INVALID_SIGNATURE");
          }
          const nonce = Buffer.from(sig).toString("base64");
          if (nonces.has(nonce)) return paymentRequired("this signed transaction was already presented", "NONCE_USED");
          if (x402.insufficient) return paymentRequired(`payer ${payerKey.toBase58()} has 0 USDC, needs ${offer.maxAmountRequired}`, "INSUFFICIENT_BALANCE");
          nonces.add(nonce);
          const needsSettle = amount > 0n;
          const txSig = needsSettle ? Keypair.generate().publicKey.toBase58() + Keypair.generate().publicKey.toBase58().slice(0, 44) : "";
          payments.push({ op, payer: payerKey.toBase58(), value: amount.toString(), tx: txSig, memo: ixs.find((ix) => ix.programId.toBase58() === "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr")?.data.toString("utf8") ?? null });
          const settlement = Buffer.from(JSON.stringify({ success: true, transaction: txSig, network: "solana-mainnet", payer: payerKey.toBase58() })).toString("base64");
          if (op === "load_create" && x402.dailyLimitHit) {
            return send(429, { error: "x402 limit reached: 20 loads per 24 hours per wallet on solana-mainnet. Try again later.", code: "X402_DAILY_LIMIT", limit: 20, network: "solana-mainnet" });
          }
          if (req.url !== "/api/internal/loads" && !req.url.includes("LD-2026-000001")) {
            return send(403, { error: "Forbidden: load belongs to another payer", code: "X402_NOT_OWNER" });
          }
          req.url = req.url.replace("/api/internal/loads", "/v1/agent/loads");
          req.headers.authorization = `Bearer ${apiKey}`;
          res.setHeader("X-PAYMENT-RESPONSE", settlement);
        } else {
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
