/**
 * MCP server for the PingPoint Agent API.
 *
 * One implementation of the contract: every tool call goes through
 * @suverselabs/pingpoint-sdk — this file contains zero HTTP code.
 * Tool descriptions are written for the calling MODEL: what it does, when to
 * use it, what it costs, what is required.
 *
 * Two ways to authenticate, exactly one of them:
 *   PINGPOINT_AGENT_KEY       — sup_agent_… key; paid calls debit the broker's
 *                               prepaid USD balance (cabinet → Billing).
 *   PINGPOINT_WALLET_KEY_FILE — path to a file holding the paying wallet's
 *                               private key; paid calls are settled per call
 *                               in USDC via x402, no account needed.
 *                               PINGPOINT_NETWORK picks the chain:
 *                               arc-testnet (default) / arc-mainnet /
 *                               base-mainnet — the file holds an EVM key
 *                               (0x + 64 hex);
 *                               solana-mainnet — the file holds a Solana
 *                               secret key (64-byte JSON array as written by
 *                               solana-keygen, or base58).
 *   PINGPOINT_RPC_URL         — optional JSON-RPC endpoint for that chain
 *                               (get_balance; on Solana also the blockhash
 *                               read needed to build a payment).
 *
 * Hosted mode: PINGPOINT_HTTP_PORT serves MCP Streamable HTTP (stateless) on
 * POST /mcp instead of stdio. The server holds NO credentials then — every
 * client sends its own `Authorization: Bearer sup_agent_…`, and each request
 * gets a fresh client + server bound to that key. initialize / tools/list
 * work without a key (discovery); tools/call without one answers 401.
 * PINGPOINT_HTTP_HOST defaults to 127.0.0.1 (meant to sit behind nginx).
 */
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createPublicClient, defineChain, formatUnits, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arc, arcTestnet, base } from "viem/chains";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import {
  PingPointAgent,
  PingPointAgentError,
  LoadAlreadyDeliveredError,
  TooManyStopsError,
  InsufficientFundsError,
  PaymentError,
  RateLimitedError,
  WalletModeError,
  X402_NETWORKS,
  associatedTokenAddress,
  base58Decode,
  base58Encode,
  type X402AnySigner,
  type X402NetworkKey,
  type X402SolanaSigner,
} from "@suverselabs/pingpoint-sdk";

const apiKey = process.env.PINGPOINT_AGENT_KEY;
const walletKeyFile = process.env.PINGPOINT_WALLET_KEY_FILE;
const networkKey = (process.env.PINGPOINT_NETWORK || "arc-testnet").trim() as X402NetworkKey;
const baseUrl = process.env.PINGPOINT_BASE_URL || undefined;
const httpPort = process.env.PINGPOINT_HTTP_PORT ? Number(process.env.PINGPOINT_HTTP_PORT) : null;

if (httpPort !== null) {
  if (!Number.isInteger(httpPort) || httpPort <= 0 || httpPort > 65535) {
    console.error(`pingpoint-mcp: PINGPOINT_HTTP_PORT must be a TCP port, got "${process.env.PINGPOINT_HTTP_PORT}".`);
    process.exit(1);
  }
  // A hosted server must never pay for anonymous callers with its own credentials.
  if (apiKey || walletKeyFile) {
    console.error("pingpoint-mcp: HTTP mode takes credentials from each request (Authorization: Bearer) — unset PINGPOINT_AGENT_KEY / PINGPOINT_WALLET_KEY_FILE.");
    process.exit(1);
  }
} else if (apiKey && walletKeyFile) {
  console.error("pingpoint-mcp: set either PINGPOINT_AGENT_KEY or PINGPOINT_WALLET_KEY_FILE, not both.");
  process.exit(1);
}
if (httpPort === null && !apiKey && !walletKeyFile) {
  console.error(
    "pingpoint-mcp: no credentials.\n" +
      "Either PINGPOINT_AGENT_KEY — get your sup_agent_… key from the PingPoint cabinet (Integrations → Agent API) —\n" +
      "or PINGPOINT_WALLET_KEY_FILE — a file with the paying wallet's private key (EVM: 0x + 64 hex for arc-mainnet / arc-testnet / base-mainnet; Solana: solana-keygen JSON or base58 for solana-mainnet), to pay per call in USDC (x402).\n" +
      "Put it in the env of this MCP server's config entry.",
  );
  process.exit(1);
}

/** Solana secret key file → Keypair: solana-keygen JSON array (64 bytes) or base58. */
function solanaKeypairFromFile(raw: string): Keypair {
  let bytes: Uint8Array;
  if (raw.startsWith("[")) {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) throw new Error("JSON array must hold bytes 0..255");
    bytes = Uint8Array.from(arr as number[]);
  } else {
    bytes = base58Decode(raw);
  }
  if (bytes.length !== 64) throw new Error(`secret key must be 64 bytes, got ${bytes.length}`);
  return Keypair.fromSecretKey(bytes);
}

/** The SDK's Solana signer contract over a local Keypair. */
function keypairSigner(kp: Keypair): X402SolanaSigner {
  return {
    publicKey: kp.publicKey.toBase58(),
    async signTransaction(bytes) {
      const tx = VersionedTransaction.deserialize(bytes);
      tx.sign([kp]);
      return tx.serialize();
    },
  };
}

let agent: PingPointAgent | null = null;
let wallet: X402AnySigner | null = null;
let walletAddress = "";
const networkEntry = (X402_NETWORKS as Record<string, (typeof X402_NETWORKS)[X402NetworkKey] | undefined>)[networkKey];
if (walletKeyFile) {
  let key = "";
  try {
    key = readFileSync(walletKeyFile, "utf8").trim();
  } catch (err) {
    console.error(`pingpoint-mcp: cannot read PINGPOINT_WALLET_KEY_FILE (${walletKeyFile}): ${(err as Error).message}`);
    process.exit(1);
  }
  if (!networkEntry) {
    console.error(`pingpoint-mcp: unknown PINGPOINT_NETWORK "${networkKey}" — use one of ${Object.keys(X402_NETWORKS).join(", ")}.`);
    process.exit(1);
  }
  if (networkEntry.vm === "svm") {
    try {
      const kp = solanaKeypairFromFile(key);
      wallet = keypairSigner(kp);
      walletAddress = kp.publicKey.toBase58();
    } catch (err) {
      console.error(`pingpoint-mcp: PINGPOINT_WALLET_KEY_FILE must contain one Solana secret key for ${networkKey} (solana-keygen JSON array of 64 bytes, or base58): ${(err as Error).message}`);
      process.exit(1);
    }
  } else {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
      console.error(`pingpoint-mcp: PINGPOINT_WALLET_KEY_FILE must contain one EVM private key for ${networkKey}: 0x followed by 64 hex characters.`);
      process.exit(1);
    }
    const account = privateKeyToAccount(key as `0x${string}`);
    wallet = account;
    walletAddress = account.address;
  }
  try {
    agent = new PingPointAgent({ wallet, network: networkKey, baseUrl, solanaRpcUrl: process.env.PINGPOINT_RPC_URL || undefined });
  } catch (err) {
    console.error(`pingpoint-mcp: ${(err as Error).message}`);
    process.exit(1);
  }
} else if (apiKey) {
  agent = new PingPointAgent({ apiKey, baseUrl });
}
const walletMode = wallet !== null;
const network = walletMode ? networkEntry! : null;

// Wording of prices in tool descriptions depends on who pays.
const COST = walletMode
  ? {
      create: `Costs 0.65 USDC, paid from your wallet on ${networkKey} per call (x402; the tx hash comes back in \`payment\`).`,
      read: `Costs 0.02 USDC per call from your wallet on ${networkKey} (x402).`,
      readShort: "0.02 USDC",
      createShort: "0.65 USDC",
    }
  : {
      create: "Costs $0.65 from the broker's prepaid balance.",
      read: "Costs $0.02 per call from the broker's prepaid balance.",
      readShort: "$0.02",
      createShort: "$0.65",
    };


const stopSchema = z.object({
  address: z.string().describe("Street address"),
  city: z.string(),
  state: z.string().describe("Two-letter US state code, e.g. TX"),
  zip: z.string().describe("ZIP code"),
  facilityName: z.string().optional().describe("Facility name shown to the driver; defaults to the street address"),
  date: z.string().optional().describe("Window START, ISO 8601"),
  dateTo: z
    .string()
    .optional()
    .describe(
      "Window END, ISO 8601. onTime and delayMinutes are measured against the dateTo of the LAST delivery stop — " +
        "without it both stay null. Must not be earlier than date.",
    ),
  lat: z.number().optional().describe("Pre-geocoded latitude (only used together with lng)"),
  lng: z.number().optional().describe("Pre-geocoded longitude (only used together with lat)"),
});

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  if (err instanceof LoadAlreadyDeliveredError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            `LoadAlreadyDelivered: the load is already ${err.loadStatus ?? "DELIVERED"} and cannot be cancelled. ` +
            "Do NOT retry — delivered is final.",
        },
      ],
    };
  }
  if (err instanceof TooManyStopsError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            "TooManyStops: a load takes at most 2 pickups and 3 deliveries " +
            `(this request had ${err.received?.pickups ?? "?"} pickups and ${err.received?.deliveries ?? "?"} deliveries). ` +
            "Nothing was created and nothing was charged — split the shipment across loads.",
        },
      ],
    };
  }
  if (err instanceof InsufficientFundsError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            `InsufficientFunds: the broker's prepaid balance cannot cover this operation` +
            (err.balanceUsd !== undefined ? ` (balance $${err.balanceUsd}` : "") +
            (err.priceUsd !== undefined ? `, price $${err.priceUsd})` : err.balanceUsd !== undefined ? ")" : "") +
            ". Ask the user to top up in the PingPoint cabinet (Billing) and try again.",
        },
      ],
    };
  }
  if (err instanceof PaymentError) {
    const hint =
      err.code === "INSUFFICIENT_BALANCE"
        ? ` Fund the wallet ${walletAddress} with USDC on ${networkKey} and try again.`
        : err.code === "PAYMENT_NETWORK_MISMATCH"
          ? " The server does not accept payment on this network — check PINGPOINT_NETWORK."
          : err.code === "SETTLEMENT_FAILED" || err.code === "RPC_UNAVAILABLE"
            ? " The transfer did not happen and nothing was charged; try again in a minute."
            : " Nothing was charged.";
    return {
      isError: true,
      content: [{ type: "text" as const, text: `PaymentFailed (${err.code}): ${err.message}.${hint}` }],
    };
  }
  if (err instanceof RateLimitedError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            `RateLimited (${err.code ?? "429"}): ${err.message} ` +
            "Nothing was created and nothing was charged. Do not retry in a loop — tell the user and wait.",
        },
      ],
    };
  }
  if (err instanceof WalletModeError) {
    return { isError: true, content: [{ type: "text" as const, text: `NotAvailableInWalletMode: ${err.message}` }] };
  }
  if (err instanceof PingPointAgentError) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: `${err.name} (HTTP ${err.status}): ${err.message}` }],
    };
  }
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Unexpected error: ${(err as Error)?.message ?? String(err)}` }],
  };
}

const ERC20_BALANCE_OF = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

// viem ships `arc` (chain 5042) without an RPC URL or explorer — fill them in.
const arcMainnet = defineChain({
  ...arc,
  rpcUrls: { default: { http: ["https://rpc.mainnet.arc.io"] } },
  blockExplorers: { default: { name: "Arc Explorer", url: "https://explorer.arc.io" } },
});
const EVM_CHAINS = { "arc-mainnet": arcMainnet, "arc-testnet": arcTestnet, "base-mainnet": base } as const;

/** Solana: USDC held in the wallet's associated token account (0 when it does not exist yet). */
async function solanaUsdcBalance(rpcUrl: string, owner: string, mint: string, decimals: number): Promise<bigint> {
  const ata = base58Encode(await associatedTokenAddress(base58Decode(owner), base58Decode(mint)));
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTokenAccountBalance", params: [ata, { commitment: "confirmed" }] }),
  });
  const json: any = await res.json();
  if (json?.error) {
    // "could not find account" = no token account yet = 0 USDC.
    if (/could not find account|Invalid param/i.test(String(json.error.message))) return 0n;
    throw new Error(json.error.message ?? JSON.stringify(json.error));
  }
  const amount = json?.result?.value?.amount;
  if (typeof amount !== "string") throw new Error("unexpected getTokenAccountBalance reply");
  if (json.result.value.decimals !== decimals) throw new Error(`token account has ${json.result.value.decimals} decimals, expected ${decimals}`);
  return BigInt(amount);
}

async function walletBalance() {
  if (!wallet || !network) throw new WalletModeError("no wallet configured");
  let raw: bigint;
  if (network.vm === "svm") {
    raw = await solanaUsdcBalance(process.env.PINGPOINT_RPC_URL || network.rpcUrl, walletAddress, network.usdc, network.decimals);
  } else {
    const chain = EVM_CHAINS[network.key as keyof typeof EVM_CHAINS] ?? arcTestnet;
    const rpcUrl = process.env.PINGPOINT_RPC_URL || chain.rpcUrls.default.http[0];
    const client = createPublicClient({ chain, transport: http(rpcUrl) });
    raw = (await client.readContract({ address: network.usdc, abi: ERC20_BALANCE_OF, functionName: "balanceOf", args: [walletAddress as `0x${string}`] })) as bigint;
  }
  const balanceUsdc = Number(formatUnits(raw, network.decimals));
  return {
    currency: "USDC" as const,
    network: network.key,
    address: walletAddress,
    balanceUsdc,
    loadsAffordable: Math.floor(balanceUsdc / 0.65),
  };
}

/** One MCP server bound to one PingPoint client: stdio builds it once, HTTP once per request. */
function createServer(agent: PingPointAgent): McpServer {
  const server = new McpServer({ name: "pingpoint", version: "0.5.2" });

  server.registerTool(
    "create_load",
    {
      title: "Create a freight load",
      description:
        (walletMode
          ? "Create a freight load owned by your wallet and get a public tracking link plus a driver app link. "
          : "Create a freight load under the broker account tied to your key and get a public tracking link plus a driver app link. ") +
        `${COST.create} Use when the user wants to dispatch or register a new shipment. ` +
        "Required: driverPhone (E.164 — the driver link is sent to this number by PingPoint), pickups and deliveries arrays; " +
        "every stop needs address, city, state, zip (facilityName optional). A load takes 1-2 pickups and 1-3 deliveries; " +
        "array order is the stop sequence and stops cannot be added later. Per stop, date is the window start and dateTo the " +
        "window end — onTime is measured against the dateTo of the last delivery. " +
        "Optional: shipperName, carrierName, equipmentType, customerRef (dedup key — re-sending the same customerRef returns the " +
        "existing load instead of creating a duplicate), rate, miles, weight, truckNumber. " +
        "Never call twice for the same shipment; when retrying after a failure pass the same idempotencyKey." +
        (walletMode ? " Limit: 20 loads per 24 hours per wallet (RateLimited X402_DAILY_LIMIT beyond that)." : ""),
      inputSchema: {
        driverPhone: z.string().describe("Driver's phone in E.164, e.g. +14155551234. The load link is sent here."),
        pickups: z.array(stopSchema).min(1).max(2).describe("Pickup stops in order. 1-2 per load."),
        deliveries: z.array(stopSchema).min(1).max(3).describe("Delivery stops in order. 1-3 per load."),
        shipperName: z.string().optional(),
        carrierName: z.string().optional(),
        equipmentType: z.string().optional().describe("e.g. VAN, REEFER, FLATBED"),
        customerRef: z.string().optional().describe("Your reference (PO number). Also the dedup key."),
        rate: z.number().optional().describe("Rate in USD, informational"),
        miles: z.number().optional(),
        weight: z.number().optional().describe("Cargo weight in pounds"),
        truckNumber: z.string().optional().describe("Bind to a known truck as fallback driver resolution"),
        idempotencyKey: z.string().optional().describe("Pass the same value on retries so the balance is charged at most once"),
      },
    },
    async ({ idempotencyKey, ...input }) => {
      try {
        return ok(await agent.createLoad(input, { idempotencyKey }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_load_position",
    {
      title: "Get load position",
      description:
        "Read a load's live state by load number: current status, GPS track (the 500 most recent points, oldest first; " +
        "speed in mph, heading in degrees 0-359), stops with arrival/departure timestamps, " +
        "on-time flag, distance covered over the full track (miles) and an ETA block for the next stop. " +
        "Also shows the driver's side: driverTracking = NOT_BOUND (link never opened in the app), BOUND_SILENT (app bound, " +
        "no position yet), DECLINED (driver refused location sharing, see declinedAt), REPORTING (positions arriving), " +
        "PAUSED_BY_DRIVER (sharing paused from the app), null when no driver; plus inviteSentAt (driver-link SMS) and " +
        "linkOpenedAt (link opened in a browser). Use these to explain a silent load instead of guessing from an empty track. " +
        `${COST.read} ` +
        (walletMode ? "Only loads created by this wallet are readable (another wallet's load answers 403). " : "") +
        "Use when the user asks where a load is, how it is progressing, or whether the driver is sharing. " +
        "Do not poll in a loop — every call is billed.",
      inputSchema: {
        loadNumber: z.string().describe("PingPoint load number, e.g. LD-2026-123456"),
      },
    },
    async ({ loadNumber }) => {
      try {
        return ok(await agent.getPosition(loadNumber));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_trip_stats",
    {
      title: "Get trip summary stats",
      description:
        "Aggregated summary of a load's whole GPS trip, computed over every recorded ping: distance (miles), duration, " +
        "average/max speed (mph), hard-acceleration and hard-braking counts, city/highway/parked/night shares (percent) " +
        `and GPS coverage, plus first/last ping timestamps (UTC). ${COST.read} ` +
        "Use for a COMPLETED (DELIVERED) load — when the user asks how a trip went, wants post-trip scoring, CO2/fuel " +
        "estimation or detention evidence; on an in-progress load it returns the trip so far. " +
        `Do NOT use this to find where the truck is right now — that is get_load_position (${COST.readShort}), which returns the live ` +
        "position and ETA; get_trip_stats returns totals over the finished journey.",
      inputSchema: {
        loadNumber: z.string().describe("PingPoint load number, e.g. LD-2026-123456"),
      },
    },
    async ({ loadNumber }) => {
      try {
        return ok(await agent.getTripStats(loadNumber));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "update_load_status",
    {
      title: "Update load status (not available — statuses are GPS-verified)",
      description:
        "Not part of the API: every call returns 501 OPERATION_NOT_AVAILABLE. PingPoint owns the load lifecycle — " +
        "statuses advance automatically from driver GPS and geofence events (PLANNED → AT_PICKUP → IN_TRANSIT → " +
        "AT_DELIVERY → DELIVERED), so a status can never be hand-set or spoofed: every status you read from " +
        "get_load_position is backed by the truck's recorded position. Do not call this to move a load along. " +
        "To stop a load the user no longer needs, use cancel_load.",
      inputSchema: {
        loadNumber: z.string(),
        status: z.enum(["PLANNED", "AT_PICKUP", "IN_TRANSIT", "AT_DELIVERY", "DELIVERED", "CANCELLED"]),
      },
    },
    async ({ loadNumber, status }) => {
      try {
        return ok(await agent.updateStatus(loadNumber, status));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "cancel_load",
    {
      title: "Cancel a load",
      description:
        "Cancel a load the user no longer needs: the status becomes CANCELLED and tracking stops — further driver pings " +
        "are refused and the load leaves the driver app. Free" +
        (walletMode ? " (the wallet signs a zero-value authorization to prove ownership; no transaction)" : "") +
        ". Nothing is deleted: the load, its stops and the GPS track " +
        "recorded so far stay readable. Money already spent on creating the load and on position reads is NOT refunded, " +
        "so say that plainly if the user expects one. Idempotent: cancelling an already-cancelled load changes nothing. " +
        "A DELIVERED load cannot be cancelled — that answers LoadAlreadyDelivered and retrying will not help.",
      inputSchema: {
        loadNumber: z.string(),
      },
    },
    async ({ loadNumber }) => {
      try {
        return ok(await agent.cancelLoad(loadNumber));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_pricing",
    {
      title: "Get operation prices",
      description:
        (walletMode
          ? `Current USDC price list on ${networkKey} for agent operations (load_create, position_read, trip_stats, cancel), read from the server's x402 offers. Free — nothing is signed. `
          : "Current USD price list for agent operations (load_create, position_read, trip_stats, cancel). Free. ") +
        "Use when the user asks what an action costs, or before cost-sensitive bulk work.",
      inputSchema: {},
    },
    async () => {
      try {
        return ok(await agent.getPricing());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_balance",
    {
      title: walletMode ? "Get wallet USDC balance" : "Get prepaid balance",
      description: walletMode
        ? `USDC held by the paying wallet on ${networkKey} — this is what pays for load creation (${COST.createShort}) and position/trip-stats reads (${COST.readShort}). ` +
          "Free (one RPC read, nothing signed). Check it before creating loads if funds are in doubt, or when the user asks about the balance; " +
          "returns the wallet address so the user knows where to send USDC."
        : `The broker's prepaid USD balance that pays for load creation (${COST.createShort}) and position/trip-stats reads (${COST.readShort}). Free. ` +
          "Check it before creating loads if funds are in doubt, or when the user asks about the balance.",
      inputSchema: {},
    },
    async () => {
      try {
        return ok(walletMode ? await walletBalance() : await agent.getBalance());
      } catch (err) {
        if (walletMode && !(err instanceof PingPointAgentError)) {
          return { isError: true, content: [{ type: "text" as const, text: `RpcError: could not read the USDC balance on ${networkKey}: ${(err as Error)?.message ?? err}` }] };
        }
        return fail(err);
      }
    },
  );

  return server;
}

/** Bearer token from the Authorization header, or null. */
function bearerKey(req: IncomingMessage): string | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "");
  return m ? m[1] : null;
}

const MAX_BODY_BYTES = 1024 * 1024;

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("body is not valid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function jsonRpcError(res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
};

async function handleHttp(req: IncomingMessage, res: ServerResponse) {
  for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/healthz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, transport: "streamable-http", version: "0.5.2" }));
    return;
  }
  if (path !== "/mcp") return jsonRpcError(res, 404, -32601, "Not found — the MCP endpoint is POST /mcp");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  // Stateless server: no sessions to resume (GET) or terminate (DELETE).
  if (req.method !== "POST") return jsonRpcError(res, 405, -32000, "Method not allowed — this server is stateless, use POST", { Allow: "POST, OPTIONS" });

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return jsonRpcError(res, (err as any).status ?? 400, -32700, `Parse error: ${(err as Error).message}`);
  }
  const key = bearerKey(req);
  const messages = Array.isArray(body) ? body : [body];
  const callsTool = messages.some((m: any) => m?.method === "tools/call");
  if (callsTool && !key) {
    return jsonRpcError(
      res,
      401,
      -32001,
      "Unauthorized: send your PingPoint agent key as `Authorization: Bearer sup_agent_…` (cabinet → Integrations → Agent API).",
    );
  }

  // Discovery without a key still needs a client to build the server; it is never called.
  const client = new PingPointAgent({ apiKey: key ?? "sup_agent_discovery", baseUrl });
  const server = createServer(client);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

if (httpPort !== null) {
  const host = process.env.PINGPOINT_HTTP_HOST || "127.0.0.1";
  createHttpServer((req, res) => {
    handleHttp(req, res).catch((err) => {
      console.error(`pingpoint-mcp: ${req.method} ${req.url} failed: ${(err as Error)?.message ?? err}`);
      if (!res.headersSent) jsonRpcError(res, 500, -32603, "Internal error");
      else res.end();
    });
  }).listen(httpPort, host, () => {
    console.error(`pingpoint-mcp: Streamable HTTP on http://${host}:${httpPort}/mcp — API key per request (Authorization: Bearer)`);
  });
} else {
  const server = createServer(agent!);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    walletMode
      ? `pingpoint-mcp: connected over stdio — wallet mode, payer ${walletAddress} on ${networkKey} (x402)`
      : "pingpoint-mcp: connected over stdio — API key mode",
  );
}
