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
 *   PINGPOINT_WALLET_KEY_FILE — path to a file holding an EVM private key
 *                               (0x + 64 hex); paid calls are settled per
 *                               call in USDC on Arc via x402, no account
 *                               needed. PINGPOINT_NETWORK picks the chain
 *                               (arc-testnet today).
 */
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createPublicClient, formatUnits, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arcTestnet } from "viem/chains";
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
  type X402NetworkKey,
} from "@suverselabs/pingpoint-sdk";

const apiKey = process.env.PINGPOINT_AGENT_KEY;
const walletKeyFile = process.env.PINGPOINT_WALLET_KEY_FILE;
const networkKey = (process.env.PINGPOINT_NETWORK || "arc-testnet").trim() as X402NetworkKey;
const baseUrl = process.env.PINGPOINT_BASE_URL || undefined;

if (apiKey && walletKeyFile) {
  console.error("pingpoint-mcp: set either PINGPOINT_AGENT_KEY or PINGPOINT_WALLET_KEY_FILE, not both.");
  process.exit(1);
}
if (!apiKey && !walletKeyFile) {
  console.error(
    "pingpoint-mcp: no credentials.\n" +
      "Either PINGPOINT_AGENT_KEY — get your sup_agent_… key from the PingPoint cabinet (Integrations → Agent API) —\n" +
      "or PINGPOINT_WALLET_KEY_FILE — a file with an EVM private key (0x + 64 hex) holding USDC on Arc, to pay per call (x402).\n" +
      "Put it in the env of this MCP server's config entry.",
  );
  process.exit(1);
}

let agent: PingPointAgent;
let wallet: ReturnType<typeof privateKeyToAccount> | null = null;
if (walletKeyFile) {
  let key = "";
  try {
    key = readFileSync(walletKeyFile, "utf8").trim();
  } catch (err) {
    console.error(`pingpoint-mcp: cannot read PINGPOINT_WALLET_KEY_FILE (${walletKeyFile}): ${(err as Error).message}`);
    process.exit(1);
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    console.error("pingpoint-mcp: PINGPOINT_WALLET_KEY_FILE must contain one EVM private key: 0x followed by 64 hex characters.");
    process.exit(1);
  }
  try {
    wallet = privateKeyToAccount(key as `0x${string}`);
    agent = new PingPointAgent({ wallet, network: networkKey, baseUrl });
  } catch (err) {
    console.error(`pingpoint-mcp: ${(err as Error).message}`);
    process.exit(1);
  }
} else {
  agent = new PingPointAgent({ apiKey: apiKey!, baseUrl });
}
const walletMode = wallet !== null;
const network = walletMode ? X402_NETWORKS[networkKey] : null;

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

const server = new McpServer({ name: "pingpoint", version: "0.5.0" });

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
        ? ` Fund the wallet ${wallet?.address ?? ""} with USDC on ${networkKey} and try again.`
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

const ERC20_BALANCE_OF = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

async function walletBalance() {
  if (!wallet || !network) throw new WalletModeError("no wallet configured");
  const rpcUrl = process.env.PINGPOINT_RPC_URL || arcTestnet.rpcUrls.default.http[0];
  const client = createPublicClient({ chain: arcTestnet, transport: http(rpcUrl) });
  const raw = (await client.readContract({ address: network.usdc, abi: ERC20_BALANCE_OF, functionName: "balanceOf", args: [wallet.address] })) as bigint;
  const balanceUsdc = Number(formatUnits(raw, network.decimals));
  return {
    currency: "USDC" as const,
    network: network.key,
    address: wallet.address,
    balanceUsdc,
    loadsAffordable: Math.floor(balanceUsdc / 0.65),
  };
}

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

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(
  walletMode
    ? `pingpoint-mcp: connected over stdio — wallet mode, payer ${wallet!.address} on ${networkKey} (x402)`
    : "pingpoint-mcp: connected over stdio — API key mode",
);
