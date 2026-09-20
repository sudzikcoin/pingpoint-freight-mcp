import { describe, expect, it } from "vitest";
import {
  BillingUnavailableError,
  ForbiddenError,
  PaymentError,
  PingPointAgent,
  RateLimitedError,
  WalletModeError,
  X402_NETWORKS,
  formatUsdc,
  parseUsdc,
  type X402Signer,
} from "../src/index.js";

const NET = X402_NETWORKS["arc-testnet"];
const PAYER = "0x0bD4E2e4789a593C5Aa907218f7B1A51f08C6FbA" as const;
const PAY_TO = "0xBB8D6ac3a71949d4e8baA22a4A4B78807395CE9B";
const FAKE_SIG = `0x${"ab".repeat(65)}` as const;

function offer(amount: string, path: string, overrides: Partial<Record<string, unknown>> = {}) {
  return {
    scheme: "exact",
    network: "arc-testnet",
    maxAmountRequired: amount,
    resource: `https://pingpoint.suverse.io${path}`,
    description: "PingPoint: test",
    mimeType: "application/json",
    payTo: PAY_TO,
    maxTimeoutSeconds: 300,
    asset: NET.usdc,
    extra: { name: "USDC", version: "2" },
    ...overrides,
  };
}

function b64(o: unknown) {
  return btoa(JSON.stringify(o));
}
function unb64(s: string) {
  return JSON.parse(atob(s));
}

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
  xPayment: any | null;
}

/** Signer stub: records what it was asked to sign, returns a fixed signature. */
function fakeSigner() {
  const signed: any[] = [];
  const signer: X402Signer = {
    address: PAYER,
    async signTypedData(params) {
      signed.push(params);
      return FAKE_SIG;
    },
  };
  return { signer, signed };
}

/**
 * x402 mock server: without X-PAYMENT answers 402 with the offer for the
 * path; with it, validates the payload shape and answers `paid`.
 */
function walletAgent(
  paid: { status: number; body: unknown; settlement?: unknown },
  opts: { price?: string; accepts?: unknown; maxUsdcPerCall?: number; network?: any } = {},
) {
  const captured: Captured[] = [];
  const { signer, signed } = fakeSigner();
  const agent = new PingPointAgent({
    wallet: signer,
    network: opts.network ?? "arc-testnet",
    maxUsdcPerCall: opts.maxUsdcPerCall,
    fetch: (async (url: any, init: any) => {
      const path = new URL(String(url)).pathname;
      const headers = init?.headers ?? {};
      const xp = headers["X-PAYMENT"] ? unb64(headers["X-PAYMENT"]) : null;
      captured.push({ url: String(url), method: init?.method, headers, body: init?.body ? JSON.parse(init.body) : undefined, xPayment: xp });
      if (!xp) {
        const accepts = opts.accepts ?? [offer(opts.price ?? "650000", path)];
        return new Response(JSON.stringify({ x402Version: 1, error: "Payment required", code: "PAYMENT_REQUIRED", accepts }), {
          status: 402,
          headers: { "Content-Type": "application/json" },
        });
      }
      const settlement = paid.settlement ?? { success: true, transaction: "0xtx", network: "arc-testnet", payer: PAYER };
      return new Response(JSON.stringify(paid.body), {
        status: paid.status,
        headers: { "Content-Type": "application/json", "X-PAYMENT-RESPONSE": b64(settlement) },
      });
    }) as typeof fetch,
  });
  return { agent, captured, signed };
}

const minimalLoad = {
  driverPhone: "+14155550111",
  pickups: [{ address: "1 A St", city: "Dallas", state: "TX", zip: "75201" }],
  deliveries: [{ address: "2 B St", city: "Houston", state: "TX", zip: "77002" }],
};

describe("wallet mode: construction", () => {
  it("requires exactly one of apiKey / wallet", () => {
    const { signer } = fakeSigner();
    expect(() => new PingPointAgent({} as any)).toThrow(/apiKey is required .* or pass wallet/);
    expect(() => new PingPointAgent({ apiKey: "sup_agent_x", wallet: signer, network: "arc-testnet" } as any)).toThrow(/not both/);
    expect(() => new PingPointAgent({ wallet: signer } as any)).toThrow(/network is required/);
    expect(() => new PingPointAgent({ wallet: { address: "nope" } as any, network: "arc-testnet" })).toThrow(/signTypedData/);
  });

  it("refuses unknown networks; all four built-in networks construct", () => {
    const { signer } = fakeSigner();
    expect(() => new PingPointAgent({ wallet: signer, network: "base" as any })).toThrow(/unknown network/);
    for (const key of ["arc-mainnet", "arc-testnet", "base-mainnet"] as const) {
      expect(new PingPointAgent({ wallet: signer, network: key }).authMode).toBe("wallet");
    }
    expect(X402_NETWORKS["arc-mainnet"]).toMatchObject({ vm: "evm", chainId: 5042, usdc: NET.usdc, eip712: { name: "USDC", version: "2" }, available: true });
    expect(X402_NETWORKS["arc-mainnet"].explorerTxUrl?.("0xabc")).toBe("https://explorer.arc.io/tx/0xabc");
  });

  it("arc-mainnet: picks its own offer out of four, signs the USDC/2 domain on chain 5042, links explorer.arc.io", async () => {
    const MAIN = X402_NETWORKS["arc-mainnet"];
    const TREASURY = "0x260fbe1ec46968ee02e5b972507d7bb7f09f82b0";
    const accepts = [
      offer("650000", "/api/internal/loads", { network: "arc-mainnet", payTo: TREASURY, asset: MAIN.usdc }),
      offer("650000", "/api/internal/loads", { network: "base-mainnet", payTo: TREASURY, asset: X402_NETWORKS["base-mainnet"].usdc, extra: { name: "USD Coin", version: "2" } }),
      offer("650000", "/api/internal/loads", { network: "solana-mainnet", payTo: "CBYMYxfMGdA98qkzrYqTzTiQhP3H2scU95EB4ZxoRxuM", asset: X402_NETWORKS["solana-mainnet"].usdc, extra: { feePayer: "EaCxdJ2fAZB6Ercv6RVKzRGaGDLxvmpSa4qeCMzUpPTw" } }),
      offer("650000", "/api/internal/loads"),
    ];
    const created = { loadId: "id1", loadNumber: "LD-2026-514214", trackingLink: "t", driverWebLink: "d", driverAppLink: "a", driverResolution: "bound" };
    const { agent, captured, signed } = walletAgent(
      { status: 201, body: created, settlement: { success: true, transaction: "0x0736f9bd", network: "arc-mainnet", payer: PAYER } },
      { accepts, network: "arc-mainnet" },
    );
    const res = await agent.createLoad(minimalLoad);
    expect(captured[1].xPayment.network).toBe("arc-mainnet");
    expect(captured[1].xPayment.payload.authorization.to).toBe(TREASURY);
    expect(signed[0].domain).toEqual({ name: "USDC", version: "2", chainId: 5042, verifyingContract: MAIN.usdc });
    expect(res.payment).toMatchObject({ network: "arc-mainnet", transaction: "0x0736f9bd", amountUsdc: "0.65", explorerUrl: "https://explorer.arc.io/tx/0x0736f9bd" });
  });

  it("defaults the base URL to the PingPoint host and reports the mode", () => {
    const { agent, captured } = walletAgent({ status: 200, body: {} });
    expect(agent.authMode).toBe("wallet");
    expect(agent.walletAddress).toBe(PAYER);
    return agent.getPosition("LD-1").then(() => {
      expect(captured[0].url).toBe("https://pingpoint.suverse.io/api/internal/loads/LD-1");
    });
  });
});

describe("wallet mode: 402 handshake", () => {
  it("createLoad: unpaid POST → 402 → signed TransferWithAuthorization → paid POST with the same body, receipt attached", async () => {
    const created = { loadId: "id1", loadNumber: "LD-1", trackingLink: "t", driverWebLink: "d", driverAppLink: "a", driverResolution: "bound" };
    const { agent, captured, signed } = walletAgent(
      { status: 201, body: created, settlement: { success: true, transaction: "0x9fad", network: "arc-testnet", payer: PAYER } },
    );
    const before = Math.floor(Date.now() / 1000);
    const res = await agent.createLoad(minimalLoad, { idempotencyKey: "retry-1" });

    expect(captured).toHaveLength(2);
    expect(captured[0].method).toBe("POST");
    expect(captured[0].url).toBe("https://pingpoint.suverse.io/api/internal/loads");
    expect(captured[0].headers.Authorization).toBeUndefined();
    expect(captured[0].headers["X-PAYMENT"]).toBeUndefined();
    expect(captured[1].body).toEqual(minimalLoad);
    expect(captured[1].headers["Idempotency-Key"]).toBe("retry-1");

    // X-PAYMENT payload = x402 v1 / exact / our network, authorization mirrors what was signed.
    const xp = captured[1].xPayment;
    expect(xp.x402Version).toBe(1);
    expect(xp.scheme).toBe("exact");
    expect(xp.network).toBe("arc-testnet");
    expect(xp.payload.signature).toBe(FAKE_SIG);
    const auth = xp.payload.authorization;
    expect(auth.from).toBe(PAYER);
    expect(auth.to).toBe(PAY_TO);
    expect(auth.value).toBe("650000");
    expect(auth.nonce).toMatch(/^0x[0-9a-f]{64}$/);
    expect(Number(auth.validAfter)).toBeLessThanOrEqual(before - 60);
    expect(Number(auth.validBefore)).toBeGreaterThanOrEqual(before + 300);
    expect(Number(auth.validBefore)).toBeLessThanOrEqual(before + 300 + 5);

    // What the signer was asked to sign: USDC/2 domain on Arc testnet, EIP-3009 types.
    expect(signed).toHaveLength(1);
    expect(signed[0].domain).toEqual({ name: "USDC", version: "2", chainId: 5042002, verifyingContract: NET.usdc });
    expect(signed[0].primaryType).toBe("TransferWithAuthorization");
    expect(signed[0].types.TransferWithAuthorization.map((f: any) => f.name)).toEqual(["from", "to", "value", "validAfter", "validBefore", "nonce"]);
    expect(signed[0].message.value).toBe(650000n);
    expect(signed[0].message.nonce).toBe(auth.nonce);

    expect(res.loadNumber).toBe("LD-1");
    expect(res.payment).toEqual({
      transaction: "0x9fad",
      network: "arc-testnet",
      payer: PAYER,
      amountUsdc: "0.65",
      explorerUrl: "https://testnet.arcscan.app/tx/0x9fad",
    });
  });

  it("getPosition and getTripStats use the x402 door paths and a fresh nonce each call", async () => {
    const { agent, captured } = walletAgent({ status: 200, body: { loadNumber: "LD-2026-000001", status: "IN_TRANSIT" } }, { price: "20000" });
    const pos = await agent.getPosition("LD-2026-000001");
    const stats = await agent.getTripStats("LD-2026/1");
    expect(captured.map((c) => c.url)).toEqual([
      "https://pingpoint.suverse.io/api/internal/loads/LD-2026-000001",
      "https://pingpoint.suverse.io/api/internal/loads/LD-2026-000001",
      "https://pingpoint.suverse.io/api/internal/loads/LD-2026%2F1/trip-stats",
      "https://pingpoint.suverse.io/api/internal/loads/LD-2026%2F1/trip-stats",
    ]);
    expect(captured[1].xPayment.payload.authorization.nonce).not.toBe(captured[3].xPayment.payload.authorization.nonce);
    expect(pos.payment?.amountUsdc).toBe("0.02");
    expect(stats.payment?.amountUsdc).toBe("0.02");
  });

  it("cancelLoad: zero-value authorization, no transaction in the receipt", async () => {
    const { agent, captured, signed } = walletAgent(
      { status: 200, body: { ok: true, loadNumber: "LD-1", status: "CANCELLED" }, settlement: { success: true, transaction: "", network: "arc-testnet", payer: PAYER } },
      { price: "0" },
    );
    const res = await agent.cancelLoad("LD-1");
    expect(captured[1].method).toBe("POST");
    expect(captured[1].url).toBe("https://pingpoint.suverse.io/api/internal/loads/LD-1/cancel");
    expect(captured[1].xPayment.payload.authorization.value).toBe("0");
    expect(signed[0].message.value).toBe(0n);
    expect(res.payment).toEqual({ transaction: "", network: "arc-testnet", payer: PAYER, amountUsdc: "0" });
  });

  it("a 2xx on the unpaid request is returned as-is (server without the x402 door)", async () => {
    const { signer, signed } = fakeSigner();
    const agent = new PingPointAgent({
      wallet: signer,
      network: "arc-testnet",
      fetch: (async () => new Response(JSON.stringify({ loadNumber: "LD-1" }), { status: 200 })) as typeof fetch,
    });
    expect(await agent.getPosition("LD-1")).toEqual({ loadNumber: "LD-1" });
    expect(signed).toHaveLength(0);
  });

  it("updateStatus fails locally with 501 without touching the network", async () => {
    const { agent, captured } = walletAgent({ status: 200, body: {} });
    await expect(agent.updateStatus("LD-1", "DELIVERED")).rejects.toMatchObject({ status: 501, body: { code: "OPERATION_NOT_AVAILABLE" } });
    expect(captured).toHaveLength(0);
  });

  it("getBalance throws WalletModeError naming the wallet and network", async () => {
    const { agent } = walletAgent({ status: 200, body: {} });
    const err = await agent.getBalance().catch((e) => e);
    expect(err).toBeInstanceOf(WalletModeError);
    expect(err.message).toContain(PAYER);
    expect(err.message).toContain("arc-testnet");
  });

  it("getPricing collects the 402 offers without signing anything", async () => {
    const { signer, signed } = fakeSigner();
    const seen: string[] = [];
    const agent = new PingPointAgent({
      wallet: signer,
      network: "arc-testnet",
      fetch: (async (url: any, init: any) => {
        const path = new URL(String(url)).pathname;
        seen.push(`${init.method} ${path}`);
        const price = path.endsWith("/trip-stats") ? "20000" : path === "/api/internal/loads" ? "650000" : "20000";
        return new Response(JSON.stringify({ x402Version: 1, error: "Payment required", accepts: [offer(price, path)] }), { status: 402 });
      }) as typeof fetch,
    });
    const pricing = await agent.getPricing();
    expect(pricing).toEqual({ currency: "USDC", network: "arc-testnet", prices: { load_create: 0.65, position_read: 0.02, trip_stats: 0.02, cancel: 0 } });
    expect(signed).toHaveLength(0);
    expect(seen.sort()).toEqual([
      "GET /api/internal/loads/LD-0000-000000",
      "GET /api/internal/loads/LD-0000-000000/trip-stats",
      "POST /api/internal/loads",
    ]);
  });
});

describe("wallet mode: refusals", () => {
  it("refuses to sign above maxUsdcPerCall (WalletModeError, nothing sent with X-PAYMENT)", async () => {
    const { agent, captured, signed } = walletAgent({ status: 201, body: {} }, { maxUsdcPerCall: 0.5 });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(WalletModeError);
    expect(err.message).toMatch(/0\.65 USDC .* maxUsdcPerCall=0\.5/);
    expect(signed).toHaveLength(0);
    expect(captured).toHaveLength(1);
  });

  it("no offer on our network → PaymentError PAYMENT_NETWORK_MISMATCH before signing", async () => {
    const { agent, signed } = walletAgent({ status: 201, body: {} }, { accepts: [offer("650000", "/x", { network: "base" })] });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.code).toBe("PAYMENT_NETWORK_MISMATCH");
    expect(err.message).toContain("offered: base");
    expect(signed).toHaveLength(0);
  });

  it("an offer for a different asset on our network is refused outright", async () => {
    const { agent, signed } = walletAgent({ status: 201, body: {} }, {
      accepts: [offer("650000", "/x", { asset: "0x1111111111111111111111111111111111111111" })],
    });
    await expect(agent.createLoad(minimalLoad)).rejects.toThrow(/refusing to sign/);
    expect(signed).toHaveLength(0);
  });

  it("402 after payment → PaymentError with the server's protocol code and offer", async () => {
    const body = { x402Version: 1, error: "payer has 0.01 USDC, needs 0.65", code: "INSUFFICIENT_BALANCE", accepts: [offer("650000", "/api/internal/loads")] };
    const { agent } = walletAgent({ status: 402, body });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(PaymentError);
    expect(err.status).toBe(402);
    expect(err.code).toBe("INSUFFICIENT_BALANCE");
    expect(err.message).toContain("needs 0.65");
    expect(err.offer).toMatchObject({ maxAmountRequired: "650000" });
  });

  it("429 X402_DAILY_LIMIT → RateLimitedError with the limit", async () => {
    const { agent } = walletAgent({ status: 429, body: { error: "x402 limit reached: 20 loads per 24 hours per wallet. Try again later.", code: "X402_DAILY_LIMIT", limit: 20 } });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect(err.code).toBe("X402_DAILY_LIMIT");
    expect(err.limit).toBe(20);
  });

  it("403 X402_NOT_OWNER → ForbiddenError (another wallet's load, nothing charged)", async () => {
    const { agent } = walletAgent({ status: 403, body: { error: "Forbidden: load belongs to another payer", code: "X402_NOT_OWNER" } });
    const err = await agent.getPosition("LD-1").catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
    expect(err.body.code).toBe("X402_NOT_OWNER");
  });

  it("503 X402_UNAVAILABLE → BillingUnavailableError (nothing charged, retry later)", async () => {
    const { agent } = walletAgent({ status: 503, body: { error: "x402 is temporarily unavailable", code: "X402_UNAVAILABLE" } });
    const err = await agent.getPosition("LD-1").catch((e) => e);
    expect(err).toBeInstanceOf(BillingUnavailableError);
    expect(err.status).toBe(503);
  });
});

describe("key mode is untouched", () => {
  it("a key client still sends Bearer and never signs; a 402 there is InsufficientFundsError", async () => {
    const { signer } = fakeSigner();
    void signer;
    const agent = new PingPointAgent({
      apiKey: "sup_agent_test",
      fetch: (async (_url: any, init: any) => {
        expect(init.headers.Authorization).toBe("Bearer sup_agent_test");
        return new Response(JSON.stringify({ error: "Insufficient funds", code: "INSUFFICIENT_FUNDS", balanceUsd: 0 }), { status: 402 });
      }) as typeof fetch,
    });
    expect(agent.authMode).toBe("key");
    expect(agent.walletAddress).toBeNull();
    const err = await agent.getPosition("LD-1").catch((e) => e);
    expect(err.name).toBe("InsufficientFundsError");
  });
});

describe("USDC helpers", () => {
  it("formatUsdc / parseUsdc round-trip without float drift", () => {
    expect(formatUsdc("650000", 6)).toBe("0.65");
    expect(formatUsdc(20000n, 6)).toBe("0.02");
    expect(formatUsdc("0", 6)).toBe("0");
    expect(formatUsdc("1000000", 6)).toBe("1");
    expect(parseUsdc(0.65, 6)).toBe(650000n);
    expect(parseUsdc("0.02", 6)).toBe(20000n);
    expect(parseUsdc(1, 6)).toBe(1000000n);
    expect(() => parseUsdc("0.0000001", 6)).toThrow(/decimals/);
  });
});
