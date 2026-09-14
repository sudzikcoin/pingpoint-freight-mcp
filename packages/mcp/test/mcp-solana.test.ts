// pingpoint-mcp in wallet mode on Solana (x402 exact/SVM) against the
// contract mock: a real Solana keypair in a temp file (solana-keygen JSON),
// real partially-signed transactions the mock deserializes and verifies, no
// chain. Same tools as the EVM wallet mode.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
// @ts-expect-error — plain mjs helper without types
import { startMockApi } from "./mock-api.mjs";

const PAY_TO = Keypair.fromSeed(new Uint8Array(32).fill(3)).publicKey.toBase58();
const RELAYER = Keypair.fromSeed(new Uint8Array(32).fill(1)).publicKey.toBase58();

let mock: any;
let client: Client;
let dir: string;
let payer: string;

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
  mock = await startMockApi({ x402: { network: "solana-mainnet", payTo: PAY_TO, feePayer: RELAYER }, balanceUsdc: "3.25" });
  dir = mkdtempSync(join(tmpdir(), "pp-mcp-solana-"));
  const kp = Keypair.generate();
  payer = kp.publicKey.toBase58();
  writeFileSync(join(dir, "wallet.json"), JSON.stringify(Array.from(kp.secretKey)) + "\n", { mode: 0o600 });
  client = await connect({
    PINGPOINT_WALLET_KEY_FILE: join(dir, "wallet.json"),
    PINGPOINT_NETWORK: "solana-mainnet",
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

const load = {
  carrierName: "Felix Transport",
  driverPhone: "+14155551234",
  pickups: [{ address: "1 Main St", city: "Chicago", state: "IL", zip: "60601" }],
  deliveries: [{ address: "2 Main St", city: "Dallas", state: "TX", zip: "75201" }],
};

describe("pingpoint-mcp in wallet mode on solana-mainnet (mocked server)", () => {
  it("lists the tools priced in USDC on solana-mainnet", async () => {
    const tools = await client.listTools();
    const create = tools.tools.find((t) => t.name === "create_load")!;
    expect(create.description).toContain("0.65 USDC");
    expect(create.description).toContain("solana-mainnet");
  });
  it("create_load: unpaid 402, then a partially-signed Solana transaction the mock verifies; solscan receipt", async () => {
    const r = await client.callTool({ name: "create_load", arguments: load });
    const out = text(r);
    expect(r.isError).toBeFalsy();
    expect(out).toContain("LD-2026-000001");
    const parsed = JSON.parse(out);
    expect(parsed.payment).toMatchObject({ network: "solana-mainnet", payer, amountUsdc: "0.65" });
    expect(parsed.payment.explorerUrl).toMatch(/^https:\/\/solscan\.io\/tx\//);
    const paid = mock.seen.filter((s: any) => s.url === "/api/internal/loads" && s.xPayment);
    expect(paid).toHaveLength(1);
    expect(mock.payments.at(-1)).toMatchObject({ op: "load_create", payer, value: "650000" });
    expect(mock.payments.at(-1).memo).toMatch(/^[0-9a-f]{32}$/);
  });
  it("get_load_position pays 0.02 USDC with a fresh transaction; cancel_load signs a zero-value transfer (no tx)", async () => {
    const pos = await client.callTool({ name: "get_load_position", arguments: { loadNumber: "LD-2026-000001" } });
    expect(pos.isError).toBeFalsy();
    expect(JSON.parse(text(pos)).payment.amountUsdc).toBe("0.02");
    const cancel = await client.callTool({ name: "cancel_load", arguments: { loadNumber: "LD-2026-000001" } });
    expect(cancel.isError).toBeFalsy();
    expect(JSON.parse(text(cancel)).payment.transaction).toBe("");
    const last = mock.payments.slice(-2);
    expect(last.map((p: any) => p.value)).toEqual(["20000", "0"]);
    expect(new Set(mock.payments.map((p: any) => p.memo)).size).toBe(mock.payments.length);
  });
  it("another wallet's load → 403, told it is not ours", async () => {
    const r = await client.callTool({ name: "get_load_position", arguments: { loadNumber: "LD-2026-999999" } });
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/Forbidden|another/i);
  });
  it("get_balance reads the wallet's USDC token account over JSON-RPC and names the base58 address", async () => {
    const r = await client.callTool({ name: "get_balance", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(text(r))).toMatchObject({ currency: "USDC", network: "solana-mainnet", address: payer, balanceUsdc: 3.25, loadsAffordable: 5 });
  });
  it("get_pricing reads the 402 offers in USDC without paying", async () => {
    const before = mock.payments.length;
    const r = await client.callTool({ name: "get_pricing", arguments: {} });
    expect(JSON.parse(text(r))).toMatchObject({ currency: "USDC", network: "solana-mainnet", prices: { load_create: 0.65, position_read: 0.02, trip_stats: 0.02, cancel: 0 } });
    expect(mock.payments.length).toBe(before);
  });
});

describe("solana wallet mode: bootstrap refusals", () => {
  async function exitOf(env: Record<string, string>): Promise<string> {
    return new Promise((resolve) => {
      const p = spawn(process.execPath, ["dist/index.js"], { env: { ...process.env, PINGPOINT_AGENT_KEY: "", ...env } });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("exit", () => resolve(err));
    });
  }
  it("an EVM key with solana-mainnet → refuses, naming the expected format", async () => {
    const d = mkdtempSync(join(tmpdir(), "pp-mcp-solana-bad-"));
    writeFileSync(join(d, "evm.key"), `0x${"ab".repeat(32)}\n`);
    const err = await exitOf({ PINGPOINT_WALLET_KEY_FILE: join(d, "evm.key"), PINGPOINT_NETWORK: "solana-mainnet" });
    expect(err).toMatch(/Solana secret key/);
    expect(err).not.toContain("abababab");
    rmSync(d, { recursive: true, force: true });
  });
  it("a Solana key with arc-testnet → refuses (needs an EVM key)", async () => {
    const d = mkdtempSync(join(tmpdir(), "pp-mcp-solana-bad2-"));
    writeFileSync(join(d, "sol.json"), JSON.stringify(Array.from(Keypair.generate().secretKey)));
    const err = await exitOf({ PINGPOINT_WALLET_KEY_FILE: join(d, "sol.json"), PINGPOINT_NETWORK: "arc-testnet" });
    expect(err).toMatch(/EVM private key/);
    rmSync(d, { recursive: true, force: true });
  });
  it("unknown network → refuses listing the supported ones", async () => {
    const d = mkdtempSync(join(tmpdir(), "pp-mcp-solana-bad3-"));
    writeFileSync(join(d, "sol.json"), JSON.stringify(Array.from(Keypair.generate().secretKey)));
    const err = await exitOf({ PINGPOINT_WALLET_KEY_FILE: join(d, "sol.json"), PINGPOINT_NETWORK: "solana-devnet" });
    expect(err).toMatch(/unknown PINGPOINT_NETWORK/);
    expect(err).toContain("solana-mainnet");
    rmSync(d, { recursive: true, force: true });
  });
});
