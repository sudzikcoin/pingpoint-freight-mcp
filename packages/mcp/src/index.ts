/**
 * MCP server for the PingPoint Agent API.
 *
 * One implementation of the contract: every tool call goes through
 * @suverselabs/pingpoint-sdk — this file contains zero HTTP code.
 * Tool descriptions are written for the calling MODEL: what it does, when to
 * use it, what it costs, what is required.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  PingPointAgent,
  PingPointAgentError,
  DeliveryNotReadyError,
  InsufficientFundsError,
} from "@suverselabs/pingpoint-sdk";

const apiKey = process.env.PINGPOINT_AGENT_KEY;
if (!apiKey) {
  console.error(
    "pingpoint-mcp: PINGPOINT_AGENT_KEY is not set.\n" +
      "Get your sup_agent_… key from the PingPoint cabinet (Integrations → Agent API) " +
      "and put it in the env of this MCP server's config entry.",
  );
  process.exit(1);
}

const agent = new PingPointAgent({
  apiKey,
  baseUrl: process.env.PINGPOINT_BASE_URL || undefined,
});

const server = new McpServer({ name: "pingpoint", version: "0.3.0" });

const stopSchema = z.object({
  address: z.string().describe("Street address"),
  city: z.string(),
  state: z.string().describe("Two-letter US state code, e.g. TX"),
  zip: z.string().describe("ZIP code"),
  facilityName: z.string().optional().describe("Facility name shown to the driver; defaults to the street address"),
  date: z.string().optional().describe("Planned window start, ISO 8601"),
  lat: z.number().optional().describe("Pre-geocoded latitude (only used together with lng)"),
  lng: z.number().optional().describe("Pre-geocoded longitude (only used together with lat)"),
});

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown) {
  if (err instanceof DeliveryNotReadyError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text:
            `DeliveryNotReady: the load is not at its delivery stop yet (current status: ${err.loadStatus ?? "unknown"}). ` +
            "Do NOT retry — the load completes automatically when the truck departs the delivery zone.",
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
      "Create a freight load under the broker account tied to your key and get a public tracking link plus a driver app link. " +
      "Costs $0.65 from the broker's prepaid balance. Use when the user wants to dispatch or register a new shipment. " +
      "Required: driverPhone (E.164 — the driver link is sent to this number by PingPoint), pickups and deliveries arrays; " +
      "every stop needs address, city, state, zip (facilityName optional). A load may have several pickups and several deliveries. " +
      "Optional: shipperName, carrierName, equipmentType, customerRef (dedup key — re-sending the same customerRef returns the " +
      "existing load instead of creating a duplicate), rate, miles, weight, truckNumber. " +
      "Never call twice for the same shipment; when retrying after a failure pass the same idempotencyKey.",
    inputSchema: {
      driverPhone: z.string().describe("Driver's phone in E.164, e.g. +14155551234. The load link is sent here."),
      pickups: z.array(stopSchema).min(1).describe("Pickup stops in order"),
      deliveries: z.array(stopSchema).min(1).describe("Delivery stops in order"),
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
      "on-time flag and distance covered over the full track (miles). Costs $0.02 per call from the broker's prepaid balance. " +
      "Use when the user asks where a load is or how it is progressing. Do not poll in a loop — every call is billed.",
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
      "and GPS coverage, plus first/last ping timestamps (UTC). Costs $0.02 per call from the broker's prepaid balance. " +
      "Use for a COMPLETED (DELIVERED) load — when the user asks how a trip went, wants post-trip scoring, CO2/fuel " +
      "estimation or detention evidence; on an in-progress load it returns the trip so far. " +
      "Do NOT use this to find where the truck is right now — that is get_load_position ($0.02), which returns the live " +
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
    title: "Update load status (closed — statuses are GPS-verified)",
    description:
      "Deliberately closed: every call returns 410 STATUS_DOOR_CLOSED. PingPoint owns the load lifecycle — " +
      "statuses advance automatically from driver GPS and geofence events (PLANNED → AT_PICKUP → IN_TRANSIT → DELIVERED), " +
      "so a status can never be hand-set or spoofed: every status you read from get_load_position is backed by the " +
      "truck's recorded position. Do not call this to move a load along. When the BOL is in hand, use confirm_delivery; " +
      "anything else is done by the broker in the PingPoint cabinet.",
    inputSchema: {
      loadNumber: z.string(),
      status: z.enum(["PLANNED", "AT_PICKUP", "IN_TRANSIT", "DELIVERED", "CANCELLED"]),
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
  "confirm_delivery",
  {
    title: "Confirm delivery (BOL received)",
    description:
      "Confirm delivery for a load that is at its delivery stop: flips it to DELIVERED and records the BOL timestamp. Free. " +
      "Idempotent: confirming an already-DELIVERED load just records the timestamp. " +
      "Use when the user reports the BOL (proof of delivery) is in hand. " +
      "If it fails with DeliveryNotReady, do not retry — the load completes automatically when the truck departs the delivery zone.",
    inputSchema: {
      loadNumber: z.string(),
      bolReceivedAt: z.string().optional().describe("When the BOL was received, ISO 8601. Defaults to now."),
    },
  },
  async ({ loadNumber, bolReceivedAt }) => {
    try {
      return ok(await agent.confirmDelivery(loadNumber, { bolReceivedAt }));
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
      "Current USD price list for agent operations (load_create, position_read, trip_stats, status_update, delivery_confirm). Free. " +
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
    title: "Get prepaid balance",
    description:
      "The broker's prepaid USD balance that pays for load creation ($0.65) and position/trip-stats reads ($0.02). Free. " +
      "Check it before creating loads if funds are in doubt, or when the user asks about the balance.",
    inputSchema: {},
  },
  async () => {
    try {
      return ok(await agent.getBalance());
    } catch (err) {
      return fail(err);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("pingpoint-mcp: connected over stdio");
