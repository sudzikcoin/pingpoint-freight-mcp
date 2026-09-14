/**
 * x402 on Solana (scheme "exact", SVM) without dependencies.
 *
 * The 402 offer names the USDC mint (`asset`), the treasury owner (`payTo`)
 * and the server's relayer (`extra.feePayer`). The client builds a legacy
 * Solana transaction — fee payer = relayer, ComputeBudget limit + price,
 * an optional create-ATA for the treasury (paid by the payer), one SPL
 * `TransferChecked` of exactly the offered amount from the payer's USDC
 * token account to the treasury's, and a Memo with a random nonce — signs
 * it as the payer, and sends the partially-signed bytes base64-encoded in
 * `X-PAYMENT`. The server verifies, signs as fee payer, submits and waits
 * for confirmation; the caller pays no SOL.
 *
 * Everything below is plain byte work (base58, SHA-256 via Web Crypto, the
 * ed25519 on-curve test needed to derive associated token accounts, the
 * transaction wire format), so the package stays dependency-free. The only
 * network calls are two JSON-RPC reads: `getLatestBlockhash` and
 * `getAccountInfo` of the treasury token account.
 */

/** What the SDK needs from a Solana wallet: its public key and a transaction signer. */
export interface X402SolanaSigner {
  /** base58 public key of the paying wallet. */
  readonly publicKey: string;
  /**
   * Sign the serialized transaction (wire format; the fee payer's signature
   * slot is left empty) and return it serialized again with this wallet's
   * signature filled in. Wrap `@solana/web3.js`: deserialize with
   * `VersionedTransaction.deserialize`, `tx.sign([keypair])`, `tx.serialize()`.
   */
  signTransaction(transaction: Uint8Array): Promise<Uint8Array>;
}

// ---- base58 --------------------------------------------------------------

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_MAP = new Map<string, number>(Array.from(B58, (c, i) => [c, i]));

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (let i = 0; i < bytes.length; i++) n = (n << 8n) | BigInt(bytes[i]);
  let out = "";
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  return "1".repeat(zeros) + out;
}

export function base58Decode(text: string): Uint8Array {
  let zeros = 0;
  while (zeros < text.length && text[zeros] === "1") zeros++;
  let n = 0n;
  for (const c of text) {
    const v = B58_MAP.get(c);
    if (v === undefined) throw new Error(`invalid base58 character "${c}"`);
    n = n * 58n + BigInt(v);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 255n));
    n >>= 8n;
  }
  return Uint8Array.from([...new Array<number>(zeros).fill(0), ...body]);
}

export function isBase58Address(s: unknown): s is string {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return false;
  try {
    return base58Decode(s).length === 32;
  } catch {
    return false;
  }
}

// ---- crypto primitives ---------------------------------------------------

async function webcrypto(): Promise<Crypto> {
  let c: Crypto | undefined = (globalThis as any).crypto;
  if (!c?.subtle) {
    const mod = await import(/* @vite-ignore */ "node:" + "crypto").catch(() => undefined);
    c = mod?.webcrypto as Crypto | undefined;
  }
  if (!c?.subtle || !c.getRandomValues) throw new Error("PingPointAgent: Web Crypto (SHA-256 / random) is not available");
  return c;
}

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  const c = await webcrypto();
  const len = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    buf.set(p, off);
    off += p.length;
  }
  return new Uint8Array(await c.subtle.digest("SHA-256", buf));
}

// ed25519 field arithmetic for the "is this 32-byte string a curve point"
// test that program-derived addresses rely on (a PDA must NOT be on the curve).
const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;

function mod(a: bigint): bigint {
  const r = a % P;
  return r >= 0n ? r : r + P;
}
function pow(base: bigint, exp: bigint): bigint {
  let result = 1n;
  let b = mod(base);
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = mod(result * b);
    b = mod(b * b);
    e >>= 1n;
  }
  return result;
}

/** True when the 32 bytes decode to a point on ed25519 (RFC 8032 decompression succeeds). */
export function isOnCurve(bytes: Uint8Array): boolean {
  if (bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  const sign = (y >> 255n) & 1n;
  y &= (1n << 255n) - 1n;
  if (y >= P) return false;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  // x = (u/v)^((p+3)/8) = u v^3 (u v^7)^((p-5)/8)
  const v3 = mod(v * v * v);
  const v7 = mod(v3 * v3 * v);
  let x = mod(u * v3 * pow(u * v7, (P - 5n) / 8n));
  const vx2 = mod(v * x * x);
  if (vx2 === u) {
    // fine
  } else if (vx2 === mod(-u)) {
    x = mod(x * SQRT_M1);
  } else {
    return false;
  }
  if (x === 0n && sign === 1n) return false;
  return true;
}

// ---- program ids and derivations ----------------------------------------

export const SOLANA_PROGRAMS = {
  system: "11111111111111111111111111111111",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  associatedToken: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  computeBudget: "ComputeBudget111111111111111111111111111111",
  memo: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
} as const;

const PDA_MARKER = new TextEncoder().encode("ProgramDerivedAddress");

/** findProgramAddress: first bump (255 → 1) whose hash is off-curve. */
export async function findProgramAddress(seeds: Uint8Array[], programId: Uint8Array): Promise<Uint8Array> {
  for (let bump = 255; bump > 0; bump--) {
    const hash = await sha256(...seeds, Uint8Array.of(bump), programId, PDA_MARKER);
    if (!isOnCurve(hash)) return hash;
  }
  throw new Error("PingPointAgent: unable to find a program address (should never happen)");
}

/** Associated token account of `owner` for `mint` under the classic Token program. */
export async function associatedTokenAddress(owner: Uint8Array, mint: Uint8Array): Promise<Uint8Array> {
  return findProgramAddress([owner, base58Decode(SOLANA_PROGRAMS.token), mint], base58Decode(SOLANA_PROGRAMS.associatedToken));
}

// ---- wire format ---------------------------------------------------------

function compactU16(n: number): number[] {
  const out: number[] = [];
  let rem = n;
  for (;;) {
    let byte = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      out.push(byte);
      return out;
    }
    byte |= 0x80;
    out.push(byte);
  }
}
function u32le(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
}
function u64le(n: bigint): number[] {
  const out: number[] = [];
  let v = n;
  for (let i = 0; i < 8; i++) {
    out.push(Number(v & 255n));
    v >>= 8n;
  }
  return out;
}
function keyEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface AccountMeta {
  key: Uint8Array;
  signer: boolean;
  writable: boolean;
}
interface Instruction {
  programId: Uint8Array;
  accounts: AccountMeta[];
  data: Uint8Array;
}

/**
 * Compile instructions into a legacy Solana message: fee payer first, then
 * the other writable signers, read-only signers, writable non-signers and
 * read-only non-signers, each key once with its strongest flags.
 */
export function compileLegacyMessage(feePayer: Uint8Array, recentBlockhash: Uint8Array, instructions: Instruction[]): Uint8Array {
  const metas: AccountMeta[] = [{ key: feePayer, signer: true, writable: true }];
  const upsert = (m: AccountMeta) => {
    const cur = metas.find((x) => keyEq(x.key, m.key));
    if (cur) {
      cur.signer ||= m.signer;
      cur.writable ||= m.writable;
    } else metas.push({ ...m });
  };
  for (const ix of instructions) {
    for (const a of ix.accounts) upsert(a);
    upsert({ key: ix.programId, signer: false, writable: false });
  }
  const rank = (m: AccountMeta) => (keyEq(m.key, feePayer) ? 0 : m.signer && m.writable ? 1 : m.signer ? 2 : m.writable ? 3 : 4);
  const ordered = metas.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map((x) => x.m);
  const numRequiredSignatures = ordered.filter((m) => m.signer).length;
  const numReadonlySigned = ordered.filter((m) => m.signer && !m.writable).length;
  const numReadonlyUnsigned = ordered.filter((m) => !m.signer && !m.writable).length;
  const index = (key: Uint8Array) => {
    const i = ordered.findIndex((m) => keyEq(m.key, key));
    if (i < 0) throw new Error("PingPointAgent: account missing from message");
    return i;
  };
  const bytes: number[] = [numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned, ...compactU16(ordered.length)];
  for (const m of ordered) bytes.push(...m.key);
  bytes.push(...recentBlockhash);
  bytes.push(...compactU16(instructions.length));
  for (const ix of instructions) {
    bytes.push(index(ix.programId));
    bytes.push(...compactU16(ix.accounts.length));
    for (const a of ix.accounts) bytes.push(index(a.key));
    bytes.push(...compactU16(ix.data.length));
    bytes.push(...ix.data);
  }
  return Uint8Array.from(bytes);
}

/** Wire transaction: compact count + 64-byte signatures (zeros = unsigned) + message. */
export function serializeTransaction(message: Uint8Array, signatures: Uint8Array[]): Uint8Array {
  const out: number[] = [...compactU16(signatures.length)];
  for (const s of signatures) out.push(...s);
  out.push(...message);
  return Uint8Array.from(out);
}

/** Split a wire transaction back into signatures and message bytes. */
export function splitTransaction(tx: Uint8Array): { signatures: Uint8Array[]; message: Uint8Array } {
  let off = 0;
  let count = 0;
  let shift = 0;
  for (;;) {
    const b = tx[off++];
    count |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
    shift += 7;
  }
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    signatures.push(tx.subarray(off, off + 64));
    off += 64;
  }
  return { signatures, message: tx.subarray(off) };
}

// ---- JSON-RPC ------------------------------------------------------------

export type FetchLike = (input: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

async function rpc<T>(fetchImpl: FetchLike, url: string, method: string, params: unknown[]): Promise<T> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  } catch (err: any) {
    throw new Error(`PingPointAgent: Solana RPC ${url} unreachable: ${err?.message ?? err}`);
  }
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`PingPointAgent: Solana RPC ${method} returned non-JSON (HTTP ${res.status})`);
  }
  if (json?.error) throw new Error(`PingPointAgent: Solana RPC ${method} failed: ${json.error.message ?? JSON.stringify(json.error)}`);
  return json.result as T;
}

export interface SolanaPaymentOffer {
  network: string;
  maxAmountRequired: string;
  asset: string;
  payTo: string;
  extra?: { feePayer?: string };
}

export interface BuildSolanaPaymentOptions {
  rpcUrl: string;
  fetch: FetchLike;
  decimals: number;
  computeUnitLimit?: number;
  /** micro-lamports per compute unit; the server caps this at 5 000 000. */
  computeUnitPrice?: bigint;
}

/**
 * Build the partially-signed payment transaction for `offer`, sign it with
 * `signer` and return the `X-PAYMENT` header value.
 */
export async function buildSolanaPaymentHeader(signer: X402SolanaSigner, offer: SolanaPaymentOffer, opts: BuildSolanaPaymentOptions): Promise<string> {
  const feePayerB58 = offer.extra?.feePayer;
  if (!isBase58Address(feePayerB58)) throw new Error("PingPointAgent: 402 offer for Solana has no valid extra.feePayer");
  if (!isBase58Address(offer.payTo)) throw new Error(`PingPointAgent: 402 offer has a malformed payTo "${offer.payTo}"`);
  if (!isBase58Address(offer.asset)) throw new Error(`PingPointAgent: 402 offer has a malformed asset "${offer.asset}"`);
  if (!isBase58Address(signer.publicKey)) throw new Error("PingPointAgent: Solana signer.publicKey must be a base58 address");
  if (!/^\d+$/.test(String(offer.maxAmountRequired))) throw new Error(`PingPointAgent: 402 offer has a malformed amount "${offer.maxAmountRequired}"`);

  const feePayer = base58Decode(feePayerB58);
  const payer = base58Decode(signer.publicKey);
  const payTo = base58Decode(offer.payTo);
  const mint = base58Decode(offer.asset);
  if (keyEq(feePayer, payer)) throw new Error("PingPointAgent: the paying wallet cannot be the server's fee payer");
  const amount = BigInt(offer.maxAmountRequired);

  const [source, destination] = await Promise.all([associatedTokenAddress(payer, mint), associatedTokenAddress(payTo, mint)]);
  const [latest, destInfo] = await Promise.all([
    rpc<{ value: { blockhash: string } }>(opts.fetch, opts.rpcUrl, "getLatestBlockhash", [{ commitment: "confirmed" }]),
    rpc<{ value: unknown | null }>(opts.fetch, opts.rpcUrl, "getAccountInfo", [base58Encode(destination), { commitment: "confirmed", encoding: "base64" }]),
  ]);
  const blockhash = base58Decode(latest.value.blockhash);

  const P = SOLANA_PROGRAMS;
  const ro = (key: Uint8Array): AccountMeta => ({ key, signer: false, writable: false });
  const rw = (key: Uint8Array): AccountMeta => ({ key, signer: false, writable: true });
  const instructions: Instruction[] = [
    { programId: base58Decode(P.computeBudget), accounts: [], data: Uint8Array.from([2, ...u32le(opts.computeUnitLimit ?? 60_000)]) },
    { programId: base58Decode(P.computeBudget), accounts: [], data: Uint8Array.from([3, ...u64le(opts.computeUnitPrice ?? 100_000n)]) },
  ];
  if (destInfo.value === null) {
    // Treasury has no USDC account yet: create it (rent paid by the payer, ~0.002 SOL).
    instructions.push({
      programId: base58Decode(P.associatedToken),
      accounts: [{ key: payer, signer: true, writable: true }, rw(destination), ro(payTo), ro(mint), ro(base58Decode(P.system)), ro(base58Decode(P.token))],
      data: Uint8Array.of(1),
    });
  }
  instructions.push({
    programId: base58Decode(P.token),
    accounts: [rw(source), ro(mint), rw(destination), { key: payer, signer: true, writable: false }],
    data: Uint8Array.from([12, ...u64le(amount), opts.decimals]),
  });
  const nonce = new Uint8Array(16);
  (await webcrypto()).getRandomValues(nonce);
  instructions.push({
    programId: base58Decode(P.memo),
    accounts: [],
    data: new TextEncoder().encode(Array.from(nonce, (b) => b.toString(16).padStart(2, "0")).join("")),
  });

  const message = compileLegacyMessage(feePayer, blockhash, instructions);
  const unsigned = serializeTransaction(message, [new Uint8Array(64), new Uint8Array(64)]);
  const signed = await signer.signTransaction(unsigned);
  const parts = splitTransaction(signed);
  if (!keyEq(parts.message, message) || parts.signatures.length !== 2) {
    throw new Error("PingPointAgent: the Solana signer returned a different transaction");
  }
  if (parts.signatures[1].every((b) => b === 0)) throw new Error("PingPointAgent: the Solana signer did not add the payer's signature");

  let bin = "";
  for (let i = 0; i < signed.length; i++) bin += String.fromCharCode(signed[i]);
  const transaction = btoa(bin);
  const payload = JSON.stringify({ x402Version: 1, scheme: "exact", network: offer.network, payload: { transaction } });
  return btoa(Array.from(new TextEncoder().encode(payload), (b) => String.fromCharCode(b)).join(""));
}
