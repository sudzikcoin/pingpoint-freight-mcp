import { describe, expect, it } from "vitest";
import {
  ApiError,
  BillingUnavailableError,
  LoadAlreadyDeliveredError,
  TooManyStopsError,
  ForbiddenError,
  InsufficientFundsError,
  InvalidDriverPhoneError,
  MissingFieldsError,
  NotFoundError,
  PingPointAgent,
  UnknownBrokerError,
} from "../src/index.js";

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

function mockAgent(status: number, responseBody: unknown) {
  const captured: Captured[] = [];
  const agent = new PingPointAgent({
    apiKey: "sup_agent_test",
    fetch: (async (url: any, init: any) => {
      captured.push({
        url: String(url),
        method: init?.method,
        headers: init?.headers ?? {},
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify(responseBody), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
  });
  return { agent, captured };
}

const minimalLoad = {
  driverPhone: "+14155550111",
  pickups: [{ address: "1 A St", city: "Dallas", state: "TX", zip: "75201" }],
  deliveries: [{ address: "2 B St", city: "Houston", state: "TX", zip: "77002" }],
};

describe("request shapes", () => {
  it("createLoad: POST /v1/agent/loads with bearer auth and verbatim body", async () => {
    const { agent, captured } = mockAgent(201, {
      success: true,
      loadId: "id1",
      loadNumber: "LD-1",
      trackingLink: "t",
      driverWebLink: "d",
      driverAppLink: "a",
      driverResolution: "bound",
    });
    const res = await agent.createLoad(minimalLoad, { idempotencyKey: "retry-1" });

    expect(captured[0].url).toBe("https://api.suverse.io/v1/agent/loads");
    expect(captured[0].method).toBe("POST");
    expect(captured[0].headers.Authorization).toBe("Bearer sup_agent_test");
    expect(captured[0].headers["Idempotency-Key"]).toBe("retry-1");
    expect(captured[0].body).toEqual(minimalLoad);
    expect(res.loadNumber).toBe("LD-1");
    expect(res.driverResolution).toBe("bound");
  });

  it("baseUrl override + trailing slash normalization", async () => {
    const captured: Captured[] = [];
    const agent = new PingPointAgent({
      apiKey: "sup_agent_test",
      baseUrl: "http://localhost:9999/",
      fetch: (async (url: any, init: any) => {
        captured.push({ url: String(url), method: init?.method, headers: init?.headers, body: undefined });
        return new Response(JSON.stringify({ currency: "USD", prices: { load_create: 0.65 } }), { status: 200 });
      }) as typeof fetch,
    });
    await agent.getPricing();
    expect(captured[0].url).toBe("http://localhost:9999/v1/agent/pricing");
  });

  it("getPosition: GET with encoded load number", async () => {
    const { agent, captured } = mockAgent(200, { loadNumber: "LD-1", gpsTrack: [], stops: [], pingCount: 0 });
    await agent.getPosition("LD 1/x");
    expect(captured[0].url).toBe("https://api.suverse.io/v1/agent/loads/LD%201%2Fx");
    expect(captured[0].method).toBe("GET");
    expect(captured[0].body).toBeUndefined();
  });

  it("updateStatus: PATCH …/status with {status}", async () => {
    const { agent, captured } = mockAgent(200, { ok: true, loadNumber: "LD-1", status: "IN_TRANSIT" });
    const res = await agent.updateStatus("LD-1", "IN_TRANSIT");
    expect(captured[0].url).toBe("https://api.suverse.io/v1/agent/loads/LD-1/status");
    expect(captured[0].method).toBe("PATCH");
    expect(captured[0].body).toEqual({ status: "IN_TRANSIT" });
    expect(res.status).toBe("IN_TRANSIT");
  });

  it("cancelLoad: POST …/cancel with an empty body, returns the cancellation record", async () => {
    const { agent, captured } = mockAgent(200, {
      ok: true,
      loadNumber: "LD-1",
      previousStatus: "IN_TRANSIT",
      status: "CANCELLED",
      cancelledAt: "2026-08-21T04:49:21.654Z",
      trackingEndedAt: "2026-08-21T04:49:21.654Z",
    });
    const res = await agent.cancelLoad("LD-1");
    expect(captured[0].url).toBe("https://api.suverse.io/v1/agent/loads/LD-1/cancel");
    expect(captured[0].method).toBe("POST");
    expect(captured[0].body).toEqual({});
    expect(res.status).toBe("CANCELLED");
    expect(res.previousStatus).toBe("IN_TRANSIT");
  });

  it("cancelLoad: a repeat call is idempotent", async () => {
    const { agent } = mockAgent(200, { ok: true, idempotent: true, loadNumber: "LD-1", status: "CANCELLED" });
    const res = await agent.cancelLoad("LD-1");
    expect(res.idempotent).toBe(true);
  });

  it("getTripStats: GET …/trip-stats with encoded load number", async () => {
    const { agent, captured } = mockAgent(200, {
      loadNumber: "LD-1",
      loadId: "id1",
      stats: { dataPoints: 4785, estimatedDistanceMiles: 486.591, firstAt: "2026-08-18T16:53:25.000Z", lastAt: "2026-08-19T12:08:54.000Z" },
    });
    const res = await agent.getTripStats("LD 1/x");
    expect(captured[0].url).toBe("https://api.suverse.io/v1/agent/loads/LD%201%2Fx/trip-stats");
    expect(captured[0].method).toBe("GET");
    expect(captured[0].body).toBeUndefined();
    expect(res.stats.dataPoints).toBe(4785);
  });

  it("getBalance: GET /v1/agent/balance", async () => {
    const { agent, captured } = mockAgent(200, { currency: "USD", balanceUsd: 12.5 });
    const res = await agent.getBalance();
    expect(captured[0].url).toBe("https://api.suverse.io/v1/agent/balance");
    expect(res.balanceUsd).toBe(12.5);
  });

  it("dedup answer (200 + deduplicated) comes back typed", async () => {
    const { agent } = mockAgent(200, {
      ok: true,
      loadId: "id1",
      loadNumber: "LD-1",
      trackingLink: "t",
      driverWebLink: "d",
      driverAppLink: "a",
      deduplicated: true,
    });
    const res = await agent.createLoad(minimalLoad);
    expect(res.deduplicated).toBe(true);
  });
});

describe("error mapping (server bodies verbatim from the live contract)", () => {
  it("400 fields[] → MissingFieldsError with the field list", async () => {
    const { agent } = mockAgent(400, { error: "Missing or invalid fields", fields: ["driverPhone", "pickups.0.zip"] });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(MissingFieldsError);
    expect(err.fields).toEqual(["driverPhone", "pickups.0.zip"]);
    expect(err.status).toBe(400);
  });

  it("400 INVALID_DRIVER_PHONE → InvalidDriverPhoneError", async () => {
    const { agent } = mockAgent(400, {
      error: "driverPhone must be a valid phone number (E.164, e.g. +14155551234).",
      code: "INVALID_DRIVER_PHONE",
    });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidDriverPhoneError);
  });

  it("402 INSUFFICIENT_FUNDS → InsufficientFundsError with numbers", async () => {
    const { agent } = mockAgent(402, {
      error: "Not enough balance to create this load.",
      code: "INSUFFICIENT_FUNDS",
      balanceUsd: 0.35,
      priceUsd: 0.65,
      operationType: "load_create",
      billingUrl: "/app/billing",
    });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(InsufficientFundsError);
    expect(err.balanceUsd).toBe(0.35);
    expect(err.priceUsd).toBe(0.65);
    expect(err.billingUrl).toBe("/app/billing");
  });

  it("403 → ForbiddenError", async () => {
    const { agent } = mockAgent(403, { error: "Forbidden: load belongs to another broker" });
    const err = await agent.updateStatus("LD-1", "CANCELLED").catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenError);
  });

  it("404 → NotFoundError", async () => {
    const { agent } = mockAgent(404, { error: "Load not found", loadNumber: "LD-404" });
    const err = await agent.getPosition("LD-404").catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundError);
  });

  it("422 UNKNOWN_BROKER → UnknownBrokerError with brokerEmail", async () => {
    const { agent } = mockAgent(422, {
      error: "Broker x@y.z is not registered on PingPoint.",
      code: "UNKNOWN_BROKER",
      brokerEmail: "x@y.z",
    });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(UnknownBrokerError);
    expect(err.brokerEmail).toBe("x@y.z");
  });

  it("409 LOAD_ALREADY_DELIVERED → LoadAlreadyDeliveredError with current status", async () => {
    const { agent } = mockAgent(409, {
      error: "Delivered loads cannot be cancelled",
      code: "LOAD_ALREADY_DELIVERED",
      loadNumber: "LD-1",
      status: "DELIVERED",
    });
    const err = await agent.cancelLoad("LD-1").catch((e: any) => e);
    expect(err).toBeInstanceOf(LoadAlreadyDeliveredError);
    expect(err.loadStatus).toBe("DELIVERED");
  });

  it("400 TOO_MANY_STOPS → TooManyStopsError carrying limits and received", async () => {
    const { agent } = mockAgent(400, {
      error: "Too many pickups: 3. A load may have at most 2 pickups.",
      code: "TOO_MANY_STOPS",
      limits: { pickups: 2, deliveries: 3 },
      received: { pickups: 3, deliveries: 1 },
    });
    const err = await agent.createLoad(minimalLoad).catch((e: any) => e);
    expect(err).toBeInstanceOf(TooManyStopsError);
    expect(err.limits).toEqual({ pickups: 2, deliveries: 3 });
    expect(err.received).toEqual({ pickups: 3, deliveries: 1 });
  });

  it("gateway-wrapped create errors are unwrapped: upstreamCode wins over UPSTREAM_ERROR", async () => {
    const { agent } = mockAgent(400, {
      code: "UPSTREAM_ERROR",
      error: "PingPoint could not create the load.",
      upstreamCode: "TOO_MANY_STOPS",
      upstream: {
        error: "Too many deliveries: 4. A load may have at most 3 deliveries.",
        code: "TOO_MANY_STOPS",
        limits: { pickups: 2, deliveries: 3 },
        received: { pickups: 1, deliveries: 4 },
      },
    });
    const err = await agent.createLoad(minimalLoad).catch((e: any) => e);
    expect(err).toBeInstanceOf(TooManyStopsError);
    expect(err.received).toEqual({ pickups: 1, deliveries: 4 });
  });

  it("503 BILLING_UNAVAILABLE → BillingUnavailableError", async () => {
    const { agent } = mockAgent(503, {
      error: "Billing is temporarily unavailable. Please try again in a moment.",
      code: "BILLING_UNAVAILABLE",
    });
    const err = await agent.createLoad(minimalLoad).catch((e) => e);
    expect(err).toBeInstanceOf(BillingUnavailableError);
  });

  it("unexpected status → ApiError with raw body kept", async () => {
    const { agent } = mockAgent(418, { error: "teapot" });
    const err = await agent.getPricing().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.body).toEqual({ error: "teapot" });
  });

  it("network failure → ApiError with status 0", async () => {
    const agent = new PingPointAgent({
      apiKey: "sup_agent_test",
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
    });
    const err = await agent.getPricing().catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(0);
    expect(err.message).toContain("ECONNREFUSED");
  });

  it("missing apiKey throws synchronously", () => {
    expect(() => new PingPointAgent({ apiKey: "" as any })).toThrow(/apiKey is required/);
  });
});
