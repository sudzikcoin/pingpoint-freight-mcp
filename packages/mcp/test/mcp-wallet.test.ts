// pingpoint-mcp in wallet mode (x402) against the contract mock: a real
// private key in a temp file, real EIP-712 signatures verified by the mock,
// no chain. Same tools, different payer.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
// @ts-expect-error — plain mjs helper without types
import { startMockApi } from "./mock-api.mjs";

const PAY_TO = "0xBB8D6ac3a71949d4e8baA22a4A4B78807395CE9B";

let mock: any;
let client: Client;
let dir: string;
let payer: `0x${string}`;

async function connect(env: Record<string, string>) {
  const c = new Client({ name: "test-client", version: "0.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: { ...(process.env as Record<string, string>), PINGPOINT_AGENT_KEY: "", ...env },
    stderr: "pipe",
  });
  await c.connect(transport);
  return c;
}

beforeAll(async () => {
  mock = await startMockApi({ x402: { payTo: PAY_TO } });
  dir = mkdtempSync(join(tmpdir(), "pp-mcp-wallet-"));
  const key = generatePrivateKey();
  payer = privateKeyToAccount(key).address;
  writeFileSync(join(dir, "wallet.key"), `${key}\n`, { mode: 0o600 });
  client = await connect({
    PINGPOINT_WALLET_KEY_FILE: join(dir, "wallet.key"),
    PINGPOINT_NETWORK: "arc-testnet",
    PINGPOINT_BASE_URL: `http://127.0.0.1:${mock.port}`,
    PINGPOINT_RPC_URL: `http://127.0.0.1:${mock.port}/`,
  });
}, 30000);

afterAll(async () => {
  await client?.close();
  mock?.server.close();
  rmSync(dir, { recursive: true, force: true });
});

function text(result: any): string {
  return result.content.map((c: any) => c.text).join("\n");
}

describe("pingpoint-mcp in wallet mode (x402 on Arc testnet, mocked server)", () => {
  it("exposes the same seven tools, priced in USDC", async () => {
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
    const create = tools.find((t) => t.name === "create_load")!;
    expect(create.description).toContain("0.65 USDC");
    expect(create.description).toContain("20 loads per 24 hours");
    expect(create.description).not.toContain("prepaid");
    const read = tools.find((t) => t.name === "get_load_position")!;
    expect(read.description).toContain("0.02 USDC");
    const balance = tools.find((t) => t.name === "get_balance")!;
    expect(balance.description).toContain("wallet");
  });

  it("create_load: unpaid 402, then a signed x402 payment the mock verifies; receipt in the answer", async () => {
    const before = mock.seen.length;
    const result = await client.callTool({
      name: "create_load",
      arguments: {
        driverPhone: "+14155550111",
        pickups: [{ address: "1 A St", city: "Dallas", state: "TX", zip: "75201" }],
        deliveries: [{ address: "2 B St", city: "Houston", state: "TX", zip: "77002" }],
        idempotencyKey: "wallet-1",
      },
    });
    expect(result.isError).toBeFalsy();
    const out = JSON.parse(text(result));
    expect(out.loadNumber).toBe("LD-2026-000001");
    expect(out.payment).toMatchObject({ network: "arc-testnet", payer, amountUsdc: "0.65" });
    expect(out.payment.transaction).toMatch(/^0x[0-9a-f]{64}$/);
    expect(out.payment.explorerUrl).toBe(`https://testnet.arcscan.app/tx/${out.payment.transaction}`);

    const calls = mock.seen.slice(before);
    expect(calls.map((c: any) => [c.method, c.url, !!c.xPayment])).toEqual([
      ["POST", "/api/internal/loads", false],
      ["POST", "/api/internal/loads", true],
    ]);
    expect(calls[0].auth).toBeUndefined();
    expect(calls[1].idem).toBe("wallet-1");
    expect(mock.payments.at(-1)).toMatchObject({ op: "load_create", payer, value: "650000" });
  });

  it("get_load_position and get_trip_stats pay 0.02 USDC each with fresh nonces", async () => {
    const pos = JSON.parse(text(await client.callTool({ name: "get_load_position", arguments: { loadNumber: "LD-2026-000001" } })));
    expect(pos.status).toBe("IN_TRANSIT");
    expect(pos.payment.amountUsdc).toBe("0.02");
    const stats = JSON.parse(text(await client.callTool({ name: "get_trip_stats", arguments: { loadNumber: "LD-2026-000001" } })));
    expect(stats.stats.estimatedDistanceMiles).toBe(486.591);
    expect(stats.payment.amountUsdc).toBe("0.02");
    const last = mock.payments.slice(-2);
    expect(last.map((p: any) => p.op)).toEqual(["position_read", "trip_stats"]);
  });

  it("another wallet's load answers 403 and the model is told it is not ours", async () => {
    const result = await client.callTool({ name: "get_load_position", arguments: { loadNumber: "LD-2026-000009" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("ForbiddenError (HTTP 403)");
    expect(text(result)).toContain("another payer");
  });

  it("cancel_load: zero-value authorization, no transaction", async () => {
    const result = await client.callTool({ name: "cancel_load", arguments: { loadNumber: "LD-2026-000001" } });
    expect(result.isError).toBeFalsy();
    const out = JSON.parse(text(result));
    expect(out.status).toBe("CANCELLED");
    expect(out.payment).toEqual({ transaction: "", network: "arc-testnet", payer, amountUsdc: "0" });
    expect(mock.payments.at(-1)).toMatchObject({ op: "cancel", value: "0", tx: "" });
  });

  it("update_load_status is refused locally (501) without a request", async () => {
    const before = mock.seen.length;
    const result = await client.callTool({ name: "update_load_status", arguments: { loadNumber: "LD-2026-000001", status: "DELIVERED" } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("HTTP 501");
    expect(mock.seen.length).toBe(before);
  });

  it("get_pricing reads the 402 offers in USDC without paying", async () => {
    const paid = mock.payments.length;
    const out = JSON.parse(text(await client.callTool({ name: "get_pricing", arguments: {} })));
    expect(out).toEqual({ currency: "USDC", network: "arc-testnet", prices: { load_create: 0.65, position_read: 0.02, trip_stats: 0.02, cancel: 0 } });
    expect(mock.payments.length).toBe(paid);
  });

  it("get_balance reads the wallet's USDC on-chain (mock RPC) and names the address", async () => {
    const out = JSON.parse(text(await client.callTool({ name: "get_balance", arguments: {} })));
    expect(out).toEqual({ currency: "USDC", network: "arc-testnet", address: payer, balanceUsdc: 5.5, loadsAffordable: 8 });
  });

  it("insufficient USDC → PaymentFailed with a funding hint naming the wallet", async () => {
    mock.server.close();
    mock = await startMockApi({ x402: { payTo: PAY_TO, insufficient: true } });
    const c = await connect({
      PINGPOINT_WALLET_KEY_FILE: join(dir, "wallet.key"),
      PINGPOINT_BASE_URL: `http://127.0.0.1:${mock.port}`,
    });
    try {
      const result = await c.callTool({ name: "get_load_position", arguments: { loadNumber: "LD-2026-000001" } });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("PaymentFailed (INSUFFICIENT_BALANCE)");
      expect(text(result)).toContain(payer);
      expect(text(result)).toContain("USDC on arc-testnet");
    } finally {
      await c.close();
    }
  }, 15000);

  it("daily limit → RateLimited, nothing charged", async () => {
    mock.server.close();
    mock = await startMockApi({ x402: { payTo: PAY_TO, dailyLimitHit: true } });
    const c = await connect({
      PINGPOINT_WALLET_KEY_FILE: join(dir, "wallet.key"),
      PINGPOINT_BASE_URL: `http://127.0.0.1:${mock.port}`,
    });
    try {
      const result = await c.callTool({
        name: "create_load",
        arguments: {
          driverPhone: "+14155550111",
          pickups: [{ address: "1 A St", city: "Dallas", state: "TX", zip: "75201" }],
          deliveries: [{ address: "2 B St", city: "Houston", state: "TX", zip: "77002" }],
        },
      });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("RateLimited (X402_DAILY_LIMIT)");
      expect(text(result)).toContain("20 loads per 24 hours");
    } finally {
      await c.close();
    }
  }, 15000);
});

describe("wallet mode: bootstrap refusals", () => {
  async function exitOf(env: Record<string, string>): Promise<string> {
    const { spawn } = await import("node:child_process");
    return new Promise((resolve) => {
      const p = spawn(process.execPath, ["dist/index.js"], { env: { ...process.env, PINGPOINT_AGENT_KEY: "", ...env } });
      let err = "";
      p.stderr.on("data", (d: Buffer) => (err += d));
      p.on("exit", (code: number | null) => resolve(`${code}:${err}`));
    });
  }

  it("both credentials → refuses", async () => {
    const out = await exitOf({ PINGPOINT_AGENT_KEY: "sup_agent_x", PINGPOINT_WALLET_KEY_FILE: join(dir, "wallet.key") });
    expect(out).toMatch(/^1:.*not both/s);
  });

  it("no credentials → explains both options", async () => {
    const out = await exitOf({});
    expect(out).toMatch(/^1:/);
    expect(out).toContain("PINGPOINT_AGENT_KEY");
    expect(out).toContain("PINGPOINT_WALLET_KEY_FILE");
  });

  it("bad key file → refuses without leaking it", async () => {
    writeFileSync(join(dir, "bad.key"), "not-a-key\n");
    const out = await exitOf({ PINGPOINT_WALLET_KEY_FILE: join(dir, "bad.key") });
    expect(out).toMatch(/^1:.*0x followed by 64 hex/s);
    expect(out).not.toContain("not-a-key");
  });

  it("unknown network → refuses and lists the known ones", async () => {
    const out = await exitOf({ PINGPOINT_WALLET_KEY_FILE: join(dir, "wallet.key"), PINGPOINT_NETWORK: "arc-sepolia" });
    expect(out).toMatch(/^1:.*unknown PINGPOINT_NETWORK "arc-sepolia"/s);
    expect(out).toContain("arc-mainnet");
  });

  it("arc-mainnet → starts in wallet mode with prices quoted on arc-mainnet", async () => {
    const c = await connect({
      PINGPOINT_WALLET_KEY_FILE: join(dir, "wallet.key"),
      PINGPOINT_NETWORK: "arc-mainnet",
      PINGPOINT_BASE_URL: `http://127.0.0.1:${mock.port}`,
    });
    try {
      const { tools } = await c.listTools();
      const create = tools.find((t) => t.name === "create_load")!;
      expect(create.description).toContain("0.65 USDC");
      expect(create.description).toContain("on arc-mainnet");
    } finally {
      await c.close();
    }
  }, 15000);
});
