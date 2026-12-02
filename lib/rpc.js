// RPC client + keccak-256 (no dependencies).
// Two lanes: RPC_URL serves calls; eth_getLogs goes to LOGS_RPC_URL (Alchemy's free tier caps eth_getLogs at 10 blocks,
// so with an Alchemy key logs default to Kinetiq's public endpoint). A private endpoint that fails falls back to the public one.
const { CHAIN } = require("./chain");

// ---------- keccak-256 (Ethereum flavour), no dependencies ----------
const RC = [1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n];
const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const M64 = (1n << 64n) - 1n;
const rotl = (x, n) => (n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & M64);
function keccakF(s) {
  for (let r = 0; r < 24; r++) {
    const C = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) { const d = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1); for (let y = 0; y < 25; y += 5) s[x + y] ^= d; }
    const B = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = B[x + 5 * y] ^ (~B[((x + 1) % 5) + 5 * y] & M64 & B[((x + 2) % 5) + 5 * y]);
    s[0] ^= RC[r];
  }
}
function keccak256(input) {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  const rate = 136, padLen = rate - (bytes.length % rate), msg = Buffer.concat([bytes, Buffer.alloc(padLen)]);
  msg[bytes.length] ^= 0x01; msg[msg.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < msg.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) { let v = 0n; for (let b = 7; b >= 0; b--) v = (v << 8n) | BigInt(msg[off + i * 8 + b]); s[i] ^= v; }
    keccakF(s);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out[i * 8 + b] = Number((s[i] >> BigInt(8 * b)) & 0xffn);
  return "0x" + out.toString("hex");
}
const selector = (sig) => keccak256(sig).slice(0, 10);

const LOGS_RPC = process.env.LOGS_RPC_URL || (/alchemy\.com/i.test(CHAIN.rpc) ? CHAIN.publicRpc : CHAIN.rpc);
let rpcId = 1;
const stats = { calls: 0, errors: 0, fallbacks: 0, lastError: null };
async function rpcAt(url, method, params) {
  stats.calls++;
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }), signal: AbortSignal.timeout(15000) });
  if (res.status === 429) throw new Error("Too Many Requests");
  const j = await res.json();
  if (j.error) { const e = new Error(j.error.message || "rpc error"); e.data = j.error.data; throw e; }
  return j.result;
}
async function rpc(method, params) {
  const url = method === "eth_getLogs" ? LOGS_RPC : CHAIN.rpc;
  try { return await rpcAt(url, method, params); }
  catch (e) {
    stats.errors++; stats.lastError = method + ": " + String(e.message || e).slice(0, 160);
    if (url !== CHAIN.publicRpc && /too many|429|quota|capacity|free tier|upgrade|fetch failed|timeout|aborted|ECONN|ENOTFOUND|unauthor|must be authenticated|invalid api key/i.test(String(e.message || e))) { stats.fallbacks++; return rpcAt(CHAIN.publicRpc, method, params); }
    throw e;
  }
}
// several calls in one HTTP request; returns one entry per call: the result, or null when that call failed.
// Throws only when the whole request fails (rate limit, network), so callers can tell "failed" from "empty".
async function rpcBatchAt(url, calls) {
  stats.calls++;
  const body = calls.map(([method, params], i) => ({ jsonrpc: "2.0", id: i, method, params }));
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (res.status === 429) throw new Error("Too Many Requests");
  const j = await res.json();
  if (!Array.isArray(j)) throw new Error((j && j.error && j.error.message) || "batch not supported");
  const out = new Array(calls.length).fill(null);
  for (const r of j) if (r && r.id != null && !r.error) out[r.id] = r.result;
  return out;
}
async function rpcBatch(calls) {
  try { return await rpcBatchAt(CHAIN.rpc, calls); }
  catch (e) {
    stats.errors++; stats.lastError = "batch: " + String(e.message || e).slice(0, 160);
    if (CHAIN.rpc !== CHAIN.publicRpc) { stats.fallbacks++; return rpcBatchAt(CHAIN.publicRpc, calls); }
    throw e;
  }
}
const ethCall = (to, data, block = "latest", overrides) => rpc("eth_call", overrides ? [{ to, data }, block, overrides] : [{ to, data }, block]);
const hexToInt = (h) => parseInt(h, 16);
const toHex = (n) => "0x" + n.toString(16);
const addrOf = (word) => "0x" + String(word).replace(/^0x/, "").slice(-40).toLowerCase();
const words = (log) => [...log.topics.slice(1), ...((log.data || "0x").slice(2).match(/.{64}/g) || []).map((w) => "0x" + w)];
const toBig = (hex) => BigInt(hex && hex !== "0x" ? hex : "0x0");
const signed = (hex, bits = 256) => { let v = toBig(hex); const m = 1n << BigInt(bits); v &= m - 1n; return v >= m >> 1n ? v - m : v; };

module.exports = { keccak256, selector, rpc, rpcAt, rpcBatch, ethCall, hexToInt, toHex, addrOf, words, toBig, signed, stats, LOGS_RPC };
