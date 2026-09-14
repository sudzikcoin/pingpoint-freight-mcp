// Solana wallet mode: the dependency-free transaction builder is checked
// against @solana/web3.js + @solana/spl-token (dev-only here), then the whole
// 402 handshake runs through PingPointAgent with a fake fetch that serves both
// the API and the JSON-RPC endpoint.
import { describe, expect, it } from "vitest";
import nacl from "tweetnacl";
import { Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PingPointAgent, X402_NETWORKS, WalletModeError } from "../src/index.js";
import {
  associatedTokenAddress,
  base58Decode,
  base58Encode,
  buildSolanaPaymentHeader,
  isOnCurve,
  splitTransaction,
  SOLANA_PROGRAMS,
  type X402SolanaSigner,
} from "../src/x402-solana.js";
import { selectOffer } from "../src/x402.js";

const NET = X402_NETWORKS["solana-mainnet"];
const MINT = new PublicKey(NET.usdc);
const RELAYER = Keypair.fromSeed(new Uint8Array(32).fill(1));
const PAYER = Keypair.fromSeed(new Uint8Array(32).fill(2));
const PAY_TO = Keypair.fromSeed(new Uint8Array(32).fill(3)).publicKey;
const BLOCKHASH = Keypair.fromSeed(new Uint8Array(32).fill(4)).publicKey.toBase58();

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

function offer(amount: string, over: Partial<Record<string, unknown>> = {}) {
  return {
    scheme: "exact" as const,
    network: "solana-mainnet",
    maxAmountRequired: amount,
    resource: "https://pingpoint.test/api/internal/loads",
    description: "test",
    mimeType: "application/json",
    payTo: PAY_TO.toBase58(),
    maxTimeoutSeconds: 300,
    asset: NET.usdc,
    extra: { feePayer: RELAYER.publicKey.toBase58() },
    ...over,
  };
}

/** Fake JSON-RPC: latest blockhash + treasury account presence. */
function rpcFetch(opts: { destinationExists?: boolean; calls?: string[] } = {}) {
  return async (_url: string, init?: { body?: string }) => {
    const req = JSON.parse(init?.body ?? "{}");
    opts.calls?.push(req.method);
    const result =
      req.method === "getLatestBlockhash"
        ? { value: { blockhash: BLOCKHASH, lastValidBlockHeight: 1 } }
        : req.method === "getAccountInfo"
          ? { value: opts.destinationExists === false ? null : { lamports: 2039280, owner: TOKEN_PROGRAM_ID.toBase58() } }
          : undefined;
    return { ok: true, status: 200, text: async () => JSON.stringify(result === undefined ? { jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "nope" } } : { jsonrpc: "2.0", id: req.id, result }) };
  };
}

function decodeHeader(header: string) {
  const payload = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
  const tx = VersionedTransaction.deserialize(Buffer.from(payload.payload.transaction, "base64"));
  return { payload, tx };
}

describe("solana primitives", () => {
  it("base58 matches web3.js; keypair pubkeys are on the curve, PDAs are not", () => {
    for (let i = 0; i < 8; i++) {
      const kp = Keypair.generate();
      expect(base58Encode(kp.publicKey.toBytes())).toBe(kp.publicKey.toBase58());
      expect(Array.from(base58Decode(kp.publicKey.toBase58()))).toEqual(Array.from(kp.publicKey.toBytes()));
      expect(isOnCurve(kp.publicKey.toBytes())).toBe(true);
      expect(PublicKey.isOnCurve(kp.publicKey.toBytes())).toBe(true);
      const pda = getAssociatedTokenAddressSync(MINT, kp.publicKey, true);
      expect(isOnCurve(pda.toBytes())).toBe(false);
      expect(PublicKey.isOnCurve(pda.toBytes())).toBe(false);
    }
    for (const id of Object.values(SOLANA_PROGRAMS)) expect(base58Decode(id)).toHaveLength(32);
    expect(SOLANA_PROGRAMS.associatedToken).toBe(ASSOCIATED_TOKEN_PROGRAM_ID.toBase58());
    expect(SOLANA_PROGRAMS.token).toBe(TOKEN_PROGRAM_ID.toBase58());
  });
  it("associatedTokenAddress equals spl-token's derivation", async () => {
    for (let i = 0; i < 6; i++) {
      const owner = Keypair.generate().publicKey;
      const ours = await associatedTokenAddress(owner.toBytes(), MINT.toBytes());
      expect(base58Encode(ours)).toBe(getAssociatedTokenAddressSync(MINT, owner, true).toBase58());
    }
    const pda = getAssociatedTokenAddressSync(MINT, PAY_TO, true);
    expect(base58Encode(await associatedTokenAddress(PAY_TO.toBytes(), MINT.toBytes()))).toBe(pda.toBase58());
  });
});

describe("buildSolanaPaymentHeader", () => {
  it("builds fee-payer=relayer, compute budget, TransferChecked of the exact amount to the treasury ATA, memo; payer signs", async () => {
    const calls: string[] = [];
    const header = await buildSolanaPaymentHeader(keypairSigner(PAYER), offer("650000"), { rpcUrl: NET.rpcUrl, fetch: rpcFetch({ calls }) as any, decimals: 6 });
    expect(calls.sort()).toEqual(["getAccountInfo", "getLatestBlockhash"]);
    const { payload, tx } = decodeHeader(header);
    expect(payload).toMatchObject({ x402Version: 1, scheme: "exact", network: "solana-mainnet" });
    const msg = tx.message;
    expect(msg.staticAccountKeys[0].equals(RELAYER.publicKey)).toBe(true);
    expect(msg.header.numRequiredSignatures).toBe(2);
    expect(msg.recentBlockhash).toBe(BLOCKHASH);
    expect(tx.signatures[0].every((b) => b === 0)).toBe(true);
    expect(nacl.sign.detached.verify(msg.serialize(), tx.signatures[1], PAYER.publicKey.toBytes())).toBe(true);
    const ixs = TransactionMessage.decompile(msg).instructions;
    expect(ixs).toHaveLength(4);
    expect(ixs[0].programId.toBase58()).toBe(SOLANA_PROGRAMS.computeBudget);
    expect(ixs[0].data[0]).toBe(2);
    expect(ixs[1].programId.toBase58()).toBe(SOLANA_PROGRAMS.computeBudget);
    expect(ixs[1].data[0]).toBe(3);
    const t = ixs[2];
    expect(t.programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
    expect(t.data[0]).toBe(12);
    expect(t.data.readBigUInt64LE(1)).toBe(650000n);
    expect(t.data[9]).toBe(6);
    expect(t.keys.map((k) => k.pubkey.toBase58())).toEqual([
      getAssociatedTokenAddressSync(MINT, PAYER.publicKey, true).toBase58(),
      MINT.toBase58(),
      getAssociatedTokenAddressSync(MINT, PAY_TO, true).toBase58(),
      PAYER.publicKey.toBase58(),
    ]);
    expect(t.keys.map((k) => [k.isSigner, k.isWritable])).toEqual([[false, true], [false, false], [false, true], [true, false]]);
    expect(ixs[3].programId.toBase58()).toBe(SOLANA_PROGRAMS.memo);
    expect(ixs[3].data.toString("utf8")).toMatch(/^[0-9a-f]{32}$/);
    // relayer never appears inside an instruction
    for (const ix of ixs) expect(ix.keys.some((k) => k.pubkey.equals(RELAYER.publicKey))).toBe(false);
    // fresh memo nonce per call
    const again = decodeHeader(await buildSolanaPaymentHeader(keypairSigner(PAYER), offer("650000"), { rpcUrl: NET.rpcUrl, fetch: rpcFetch() as any, decimals: 6 }));
    expect(TransactionMessage.decompile(again.tx.message).instructions[3].data.toString("utf8")).not.toBe(ixs[3].data.toString("utf8"));
  });
  it("adds a payer-funded createAssociatedTokenAccountIdempotent when the treasury has no USDC account", async () => {
    const header = await buildSolanaPaymentHeader(keypairSigner(PAYER), offer("20000"), { rpcUrl: NET.rpcUrl, fetch: rpcFetch({ destinationExists: false }) as any, decimals: 6 });
    const ixs = TransactionMessage.decompile(decodeHeader(header).tx.message).instructions;
    expect(ixs).toHaveLength(5);
    expect(ixs[2].programId.equals(ASSOCIATED_TOKEN_PROGRAM_ID)).toBe(true);
    expect(Array.from(ixs[2].data)).toEqual([1]);
    expect(ixs[2].keys[0].pubkey.equals(PAYER.publicKey)).toBe(true);
    expect(ixs[2].keys[0].isSigner).toBe(true);
    expect(ixs[2].keys[1].pubkey.equals(getAssociatedTokenAddressSync(MINT, PAY_TO, true))).toBe(true);
    expect(ixs[2].keys[2].pubkey.equals(PAY_TO)).toBe(true);
    expect(ixs[3].data[0]).toBe(12);
  });
  it("zero-value transfer (free operations) is built the same way", async () => {
    const { tx } = decodeHeader(await buildSolanaPaymentHeader(keypairSigner(PAYER), offer("0"), { rpcUrl: NET.rpcUrl, fetch: rpcFetch() as any, decimals: 6 }));
    expect(TransactionMessage.decompile(tx.message).instructions[2].data.readBigUInt64LE(1)).toBe(0n);
  });
  it("refuses a signer that does not sign or returns a different transaction, offers without feePayer, RPC errors", async () => {
    const noSign: X402SolanaSigner = { publicKey: PAYER.publicKey.toBase58(), signTransaction: async (b) => b };
    await expect(buildSolanaPaymentHeader(noSign, offer("1"), { rpcUrl: NET.rpcUrl, fetch: rpcFetch() as any, decimals: 6 })).rejects.toThrow(/did not add the payer's signature/);
    const swap: X402SolanaSigner = { publicKey: PAYER.publicKey.toBase58(), signTransaction: async (b) => { const c = Uint8Array.from(b); c[c.length - 1] ^= 1; return c; } };
    await expect(buildSolanaPaymentHeader(swap, offer("1"), { rpcUrl: NET.rpcUrl, fetch: rpcFetch() as any, decimals: 6 })).rejects.toThrow(/different transaction/);
    await expect(buildSolanaPaymentHeader(keypairSigner(PAYER), offer("1", { extra: {} }), { rpcUrl: NET.rpcUrl, fetch: rpcFetch() as any, decimals: 6 })).rejects.toThrow(/extra.feePayer/);
    await expect(buildSolanaPaymentHeader(keypairSigner(RELAYER), offer("1"), { rpcUrl: NET.rpcUrl, fetch: rpcFetch() as any, decimals: 6 })).rejects.toThrow(/cannot be the server's fee payer/);
    const dead = async () => { throw new Error("ECONNREFUSED"); };
    await expect(buildSolanaPaymentHeader(keypairSigner(PAYER), offer("1"), { rpcUrl: NET.rpcUrl, fetch: dead as any, decimals: 6 })).rejects.toThrow(/unreachable/);
  });
  it("selectOffer: Solana offers by key or CAIP-2, asset and feePayer checked", () => {
    expect(selectOffer([offer("1", { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" })], NET)?.network).toContain("solana:");
    expect(selectOffer([offer("1", { network: "base-mainnet" })], NET)).toBeNull();
    expect(() => selectOffer([offer("1", { asset: Keypair.generate().publicKey.toBase58() })], NET)).toThrow(/refusing to sign/);
    expect(() => selectOffer([offer("1", { extra: {} })], NET)).toThrow(/feePayer/);
    expect(() => selectOffer([offer("1", { payTo: "0x1111111111111111111111111111111111111111" })], NET)).toThrow(/payTo/);
  });
});

describe("PingPointAgent on solana-mainnet", () => {
  const API = "https://pingpoint.test";
  const RPC = "https://rpc.test";

  function fetchBoth(seen: any[], opts: { rejectCode?: string } = {}) {
    const rpc = rpcFetch();
    return async (url: string, init?: any) => {
      if (url === RPC) return rpc(url, init);
      const path = url.slice(API.length);
      const xPayment = init?.headers?.["X-PAYMENT"] ?? null;
      seen.push({ method: init?.method, path, xPayment });
      const isCancel = path.endsWith("/cancel");
      const amount = path === "/api/internal/loads" ? "650000" : isCancel ? "0" : "20000";
      const accepts = [
        { ...offer(amount), network: "arc-testnet", asset: "0x3600000000000000000000000000000000000000", payTo: "0xBB8D6ac3a71949d4e8baA22a4A4B78807395CE9B", extra: { name: "USDC", version: "2" } },
        offer(amount, { resource: API + path }),
      ];
      const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
        ({ ok: status < 300, status, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, text: async () => JSON.stringify(body) }) as any;
      if (!xPayment) return json(402, { x402Version: 1, error: "Payment required", code: "PAYMENT_REQUIRED", accepts });
      const { payload, tx } = decodeHeader(xPayment);
      if (opts.rejectCode) return json(402, { x402Version: 1, error: "nope", code: opts.rejectCode, accepts });
      const t = TransactionMessage.decompile(tx.message).instructions.find((ix) => ix.programId.equals(TOKEN_PROGRAM_ID))!;
      if (t.data.readBigUInt64LE(1).toString() !== amount) return json(402, { x402Version: 1, error: "amount", code: "INSUFFICIENT_AMOUNT", accepts });
      if (!tx.message.staticAccountKeys[0].equals(RELAYER.publicKey)) return json(402, { x402Version: 1, error: "fee payer", code: "WRONG_FEE_PAYER", accepts });
      const payer = t.keys[3].pubkey;
      if (!nacl.sign.detached.verify(tx.message.serialize(), tx.signatures[1], payer.toBytes())) return json(402, { x402Version: 1, error: "sig", code: "INVALID_SIGNATURE", accepts });
      const sig = amount === "0" ? "" : base58Encode(new Uint8Array(64).fill(seen.length));
      const resp = Buffer.from(JSON.stringify({ success: true, transaction: sig, network: payload.network, payer: payer.toBase58() })).toString("base64");
      const body = isCancel
        ? { ok: true, loadNumber: "LD-2026-000001", status: "CANCELLED" }
        : path === "/api/internal/loads"
          ? { loadNumber: "LD-2026-000001", trackingLink: "https://pingpoint.test/track/t", driverWebLink: "https://pingpoint.test/driver/d", driverResolution: "bound" }
          : { loadNumber: "LD-2026-000001", status: "PLANNED", stops: [], pingCount: 0 };
      return json(isCancel ? 200 : path === "/api/internal/loads" ? 201 : 200, body, { "x-payment-response": resp });
    };
  }

  it("construction: needs a Solana signer for solana-mainnet, an EVM signer for EVM networks", () => {
    const sol = keypairSigner(PAYER);
    const evm = { address: "0x0bD4E2e4789a593C5Aa907218f7B1A51f08C6FbA" as const, signTypedData: async () => "0x" as const };
    expect(() => new PingPointAgent({ wallet: evm as any, network: "solana-mainnet" })).toThrow(/Solana wallet/);
    expect(() => new PingPointAgent({ wallet: sol as any, network: "base-mainnet" })).toThrow(/EVM wallet/);
    const a = new PingPointAgent({ wallet: sol, network: "solana-mainnet", solanaRpcUrl: RPC });
    expect(a.authMode).toBe("wallet");
    expect(a.walletAddress).toBe(PAYER.publicKey.toBase58());
    const b = new PingPointAgent({ wallet: evm, network: "base-mainnet" });
    expect(b.walletAddress).toBe(evm.address);
    expect(X402_NETWORKS["base-mainnet"]).toMatchObject({ chainId: 8453, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", eip712: { name: "USD Coin", version: "2" } });
  });
  it("createLoad → 402 → Solana transaction → 201 with a solscan receipt; read and cancel likewise", async () => {
    const seen: any[] = [];
    const agent = new PingPointAgent({ wallet: keypairSigner(PAYER), network: "solana-mainnet", solanaRpcUrl: RPC, baseUrl: API, fetch: fetchBoth(seen) as any });
    const created = await agent.createLoad({ carrierName: "c", driverPhone: "+14155551234", pickups: [{ address: "a", city: "b", state: "CA", zip: "90001" }], deliveries: [{ address: "a", city: "b", state: "CA", zip: "90001" }] } as any);
    expect(created.loadNumber).toBe("LD-2026-000001");
    expect(created.payment).toMatchObject({ network: "solana-mainnet", payer: PAYER.publicKey.toBase58(), amountUsdc: "0.65" });
    expect(created.payment?.explorerUrl).toMatch(/^https:\/\/solscan\.io\/tx\//);
    expect(seen.map((s) => [s.method, s.path, !!s.xPayment])).toEqual([["POST", "/api/internal/loads", false], ["POST", "/api/internal/loads", true]]);
    const pos = await agent.getPosition("LD-2026-000001");
    expect(pos.payment?.amountUsdc).toBe("0.02");
    const cancelled = await agent.cancelLoad("LD-2026-000001");
    expect(cancelled.payment?.transaction).toBe("");
    expect(cancelled.payment?.explorerUrl).toBeUndefined();
  });
  it("server-side rejection after signing → PaymentError with the protocol code; cap refuses before signing", async () => {
    const seen: any[] = [];
    const agent = new PingPointAgent({ wallet: keypairSigner(PAYER), network: "solana-mainnet", solanaRpcUrl: RPC, baseUrl: API, fetch: fetchBoth(seen, { rejectCode: "SIMULATION_FAILED" }) as any });
    await expect(agent.getPosition("LD-2026-000001")).rejects.toMatchObject({ code: "SIMULATION_FAILED", status: 402 });
    const capped = new PingPointAgent({ wallet: keypairSigner(PAYER), network: "solana-mainnet", solanaRpcUrl: RPC, baseUrl: API, fetch: fetchBoth(seen) as any, maxUsdcPerCall: 0.01 });
    await expect(capped.getPosition("LD-2026-000001")).rejects.toBeInstanceOf(WalletModeError);
  });
});
