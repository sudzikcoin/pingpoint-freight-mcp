import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
// @ts-expect-error — plain mjs helper without types
import { startMockApi } from "./mock-api.mjs";

let mock: any;
let client: Client;

beforeAll(async () => {
  mock = await startMockApi();
  client = new Client({ name: "test-client", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: {
      ...(process.env as Record<string, string>),
      PINGPOINT_AGENT_KEY: mock.apiKey,
      PINGPOINT_BASE_URL: `http://127.0.0.1:${mock.port}`,
    },
  });
  await client.connect(transport);
}, 30000);

afterAll(async () => {
  await client?.close();
  mock?.server.close();
});

function text(result: any): string {
  return result.content.map((c: any) => c.text).join("\n");
}

describe("pingpoint-mcp over stdio against the contract mock", () => {
  it("exposes exactly the seven contract tools with model-facing descriptions", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "cancel_load",
      "create_load",
      "get_balance",
      "get_load_position",
      "get_pricing",
      "get_trip_stats",
      "update_load_status",
    ]);
    const create = tools.find((t) => t.name === "create_load")!;
    expect(create.description).toContain("$0.65");
    expect(create.description).toContain("driverPhone");
    const read = tools.find((t) => t.name === "get_load_position")!;
    expect(read.description).toContain("$0.02");
    expect(read.description).toContain("Do not poll");
    const trip = tools.find((t) => t.name === "get_trip_stats")!;
    expect(trip.description).toContain("$0.02");
    expect(trip.description).toContain("get_load_position");
  });

  it("create_load: SDK call reaches the API with bearer auth and idempotency key", async () => {
    const result = await client.callTool({
      name: "create_load",
      arguments: {
        driverPhone: "+14155550111",
        pickups: [{ address: "1 A St", city: "Dallas", state: "TX", zip: "75201" }],
        deliveries: [{ address: "2 B St", city: "Houston", state: "TX", zip: "77002" }],
        idempotencyKey: "test-retry-1",
      },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("LD-2026-000001");
    const call = mock.seen.find((r: any) => r.method === "POST" && r.url === "/v1/agent/loads");
    expect(call.auth).toBe(`Bearer ${mock.apiKey}`);
    expect(call.idem).toBe("test-retry-1");
    expect(call.body.pickups).toHaveLength(1);
    expect(call.body.idempotencyKey).toBeUndefined();
  });

  it("get_load_position returns the position payload", async () => {
    const result = await client.callTool({
      name: "get_load_position",
      arguments: { loadNumber: "LD-2026-000001" },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("IN_TRANSIT");
    expect(text(result)).toContain("gpsTrack");
  });

  it("get_trip_stats returns the trip summary", async () => {
    const result = await client.callTool({
      name: "get_trip_stats",
      arguments: { loadNumber: "LD-2026-000001" },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("estimatedDistanceMiles");
    expect(text(result)).toContain("486.591");
    const call = mock.seen.find((r: any) => r.method === "GET" && r.url === "/v1/agent/loads/LD-2026-000001/trip-stats");
    expect(call.auth).toBe(`Bearer ${mock.apiKey}`);
  });

  it("update_load_status passes the enum through", async () => {
    const result = await client.callTool({
      name: "update_load_status",
      arguments: { loadNumber: "LD-2026-000001", status: "DELIVERED" },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("DELIVERED");
  });

  it("cancel_load: cancels a live load and reports what it was before", async () => {
    const result = await client.callTool({
      name: "cancel_load",
      arguments: { loadNumber: "LD-2026-000001" },
    });
    expect(result.isError).toBeFalsy();
    expect(text(result)).toContain("CANCELLED");
    expect(text(result)).toContain("IN_TRANSIT");
  });

  it("cancel_load on a delivered load returns the do-not-retry guidance", async () => {
    const result = await client.callTool({
      name: "cancel_load",
      arguments: { loadNumber: "LD-2026-000002" },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Do NOT retry");
    expect(text(result)).toContain("DELIVERED");
  });

  it("get_pricing and get_balance work without arguments", async () => {
    const pricing = await client.callTool({ name: "get_pricing", arguments: {} });
    expect(text(pricing)).toContain("0.65");
    const balance = await client.callTool({ name: "get_balance", arguments: {} });
    expect(text(balance)).toContain("41.27");
  });

  it("missing required field is rejected by the schema before any HTTP call", async () => {
    const before = mock.seen.length;
    const result = await client
      .callTool({
        name: "create_load",
        arguments: {
          pickups: [{ address: "1 A St", city: "Dallas", state: "TX", zip: "75201" }],
          deliveries: [{ address: "2 B St", city: "Houston", state: "TX", zip: "77002" }],
        },
      })
      .catch((e) => e);
    const failed =
      result instanceof Error || result.isError === true;
    expect(failed).toBe(true);
    expect(mock.seen.length).toBe(before);
  });
});
