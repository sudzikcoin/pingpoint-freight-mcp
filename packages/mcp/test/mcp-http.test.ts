import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
// @ts-expect-error — plain mjs helper without types
import { startMockApi } from "./mock-api.mjs";

let mock: any;
let proc: ChildProcess;
const port = 39000 + Math.floor(Math.random() * 1000);
const url = `http://127.0.0.1:${port}/mcp`;

beforeAll(async () => {
  mock = await startMockApi();
  const env = { ...(process.env as Record<string, string>), PINGPOINT_HTTP_PORT: String(port), PINGPOINT_BASE_URL: `http://127.0.0.1:${mock.port}` };
  delete env.PINGPOINT_AGENT_KEY;
  delete env.PINGPOINT_WALLET_KEY_FILE;
  proc = spawn(process.execPath, ["dist/index.js"], { env, stdio: ["ignore", "ignore", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    proc.stderr!.on("data", (d) => String(d).includes("Streamable HTTP") && resolve());
    proc.on("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
}, 30000);

afterAll(() => {
  proc?.kill();
  mock?.server.close();
});

async function connect(key?: string) {
  const client = new Client({ name: "http-test", version: "0.0.0" });
  const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}

describe("pingpoint-mcp over Streamable HTTP", () => {
  it("lists the seven tools without a key (discovery)", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "cancel_load",
      "create_load",
      "get_balance",
      "get_load_position",
      "get_pricing",
      "get_trip_stats",
      "update_load_status",
    ]);
    await client.close();
  });

  it("refuses tools/call without a key with 401", async () => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_pricing", arguments: {} } }),
    });
    expect(res.status).toBe(401);
    expect((await res.json()).error.message).toContain("Authorization: Bearer");
  });

  it("calls tools with the caller's bearer key", async () => {
    const client = await connect(mock.apiKey);
    const result: any = await client.callTool({ name: "get_balance", arguments: {} });
    expect(result.isError).toBeFalsy();
    await client.close();
  });

  it("passes a wrong key through to the API as an auth error", async () => {
    const client = await connect("sup_agent_wrong");
    const result: any = await client.callTool({ name: "get_balance", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("401");
    await client.close();
  });

  it("answers 405 to GET and serves /healthz", async () => {
    expect((await fetch(url)).status).toBe(405);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(await health.json()).toMatchObject({ ok: true, transport: "streamable-http" });
  });
});
