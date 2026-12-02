// SWAP TEST: round-trip simulation through real quoters (eth_call, read-only, nothing is signed or sent).
// Buy the token with a quote asset worth $X, sell everything back, compare. The loss includes LP fees, price impact
// and whatever a v4 hook takes. Every call is returned so anyone can reproduce it.
//   v4 on Uniswap's shared PoolManager → Uniswap V4Quoter.
//   v4 on a launchpad's own PoolManager (BOXA, Kleos, ElysPump, ELYXA, Eleos) → the same V4Quoter code, run through an
//      eth_call state override with its PoolManager address swapped for that launchpad's (no deployment, read-only).
//   v3 → the QuoterV2 of that pool's factory.   v2 → Uniswap V2 Router getAmountsOut.
const { keccak256, selector, rpc, ethCall, toBig } = require("./rpc");
const { ZERO, QUOTES, POOL_MANAGERS, UNI, V3_FACTORIES, lc } = require("./chain");

const word = (v) => { let b = BigInt(v); if (b < 0n) b = (1n << 256n) + b; return b.toString(16).padStart(64, "0"); };
const addr = (a) => String(a || ZERO).toLowerCase().replace(/^0x/, "").padStart(64, "0");
const bool = (b) => word(b ? 1 : 0);
const isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""));
const SIG = {
  v4quote: "quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))",
  v3quote: "quoteExactInputSingle((address,address,uint256,uint24,uint160))",
  v2amounts: "getAmountsOut(uint256,address[])",
};
const FAKE_QUOTER = "0x00000000000000000000000000000000000e1a51";

// ---------- v4 hook permissions live in the low 14 bits of the hook address ----------
const HOOK_BITS = [
  [13, "beforeInitialize"], [12, "afterInitialize"], [11, "beforeAddLiquidity"], [10, "afterAddLiquidity"],
  [9, "beforeRemoveLiquidity"], [8, "afterRemoveLiquidity"], [7, "beforeSwap"], [6, "afterSwap"],
  [5, "beforeDonate"], [4, "afterDonate"], [3, "beforeSwapReturnsDelta"], [2, "afterSwapReturnsDelta"],
  [1, "afterAddLiquidityReturnsDelta"], [0, "afterRemoveLiquidityReturnsDelta"],
];
function hookFlags(hooks) {
  if (!isAddr(hooks) || lc(hooks) === ZERO) return { hooked: false, flags: [], canTaxSwaps: false, canBlockExit: false };
  const low = Number(BigInt(hooks) & 0x3fffn);
  const flags = HOOK_BITS.filter(([b]) => low & (1 << b)).map(([, n]) => n);
  return { hooked: true, flags, canTaxSwaps: flags.includes("beforeSwapReturnsDelta") || flags.includes("afterSwapReturnsDelta"), canBlockExit: flags.includes("beforeSwap") || flags.includes("beforeRemoveLiquidity") };
}

const decCache = new Map();
async function decimals(token) {
  if (!isAddr(token) || lc(token) === ZERO) return 18;
  const k = lc(token);
  if (QUOTES[k]) return QUOTES[k].dec;
  if (decCache.has(k)) return decCache.get(k);
  let d = 18;
  try { const r = await ethCall(token, "0x313ce567"); if (r && r !== "0x") d = Number(toBig(r)); } catch { /* keep 18 */ }
  decCache.set(k, d);
  return d;
}

// V4Quoter bytecode with the shared PoolManager swapped for another one (cached per PoolManager)
let quoterCode = null; const patched = new Map();
async function quoterFor(pm) {
  pm = lc(pm);
  if (pm === POOL_MANAGERS.shared) return { to: UNI.v4Quoter, overrides: null };
  if (!patched.has(pm)) {
    if (!quoterCode) quoterCode = await rpc("eth_getCode", [UNI.v4Quoter, "latest"]);
    const from = POOL_MANAGERS.shared.slice(2), code = String(quoterCode).toLowerCase();
    if (!code.includes(from)) throw new Error("quoter bytecode has no PoolManager reference to patch");
    patched.set(pm, code.split(from).join(pm.slice(2)));
  }
  return { to: FAKE_QUOTER, overrides: { [FAKE_QUOTER]: { code: patched.get(pm) } } };
}
function v4QuoteData(p, zeroForOne, amount) {
  return selector(SIG.v4quote) + word(0x20) + addr(p.c0) + addr(p.c1) + word(p.fee) + word(p.tickSpacing) + addr(p.hook) + bool(zeroForOne) + word(amount) + word(0x100) + word(0);
}
async function v4Quote(p, zeroForOne, amount) {
  const q = await quoterFor(p.pm), data = v4QuoteData(p, zeroForOne, amount);
  const out = await ethCall(q.to, data, "latest", q.overrides);
  return { out: toBig("0x" + out.slice(2, 66)), call: { to: q.overrides ? `${UNI.v4Quoter} (code, PoolManager → ${p.pm}) via state override` : q.to, data } };
}
async function v3Quote(quoter, tokenIn, tokenOut, fee, amount) {
  const data = selector(SIG.v3quote) + addr(tokenIn) + addr(tokenOut) + word(amount) + word(fee) + word(0);
  const out = await ethCall(quoter, data);
  return { out: toBig("0x" + out.slice(2, 66)), call: { to: quoter, data } };
}
async function v2Quote(tokenIn, tokenOut, amount) {
  const data = selector(SIG.v2amounts) + word(amount) + word(0x40) + word(2) + addr(tokenIn) + addr(tokenOut);
  const out = (await ethCall(UNI.v2Router, data)).replace(/^0x/, "");
  return { out: toBig("0x" + out.slice(64 * 3, 64 * 4)), call: { to: UNI.v2Router, data } };
}

/**
 * Round trip for one pool (scanner.poolCard shape). usd = trade size, quoteUsd = USD price of the pool's quote asset.
 */
async function roundTrip(p, usd, quoteUsd) {
  const res = { pool: p.id, venue: p.venue, kind: p.kind, token: p.sym, quote: p.quoteSym, usd, calls: [] };
  const qDec = await decimals(p.quote);
  // native HYPE inside a v3/v2 path is WHYPE
  const qAddr = p.kind !== "v4" && lc(p.quote) === ZERO ? "0xba876237b0f021a6c6d852d6c26e107997cc5e81" : p.quote;
  const amountIn = BigInt(Math.max(1, Math.floor((usd / Math.max(quoteUsd, 1e-9)) * 10 ** Math.min(qDec, 18)))) * 10n ** BigInt(Math.max(0, qDec - 18));
  res.amountIn = amountIn.toString();
  if (p.kind === "v4") {
    res.hook = hookFlags(p.hook);
    const qIs0 = !p.tokenIs0;
    const buy = await v4Quote(p, qIs0, amountIn); res.calls.push({ step: "buy", ...buy.call });
    const sell = await v4Quote(p, !qIs0, buy.out); res.calls.push({ step: "sell back", ...sell.call });
    res.tokenOut = buy.out.toString(); res.back = sell.out.toString();
    res.lpFeePct = p.dynamicFee ? null : p.fee / 1e4;
  } else if (p.kind === "v3") {
    const f = V3_FACTORIES[lc(p.factory)] || {};
    if (!f.quoter) throw new Error(`no quoter known for ${f.name || "this V3 factory"}`);
    const buy = await v3Quote(f.quoter, qAddr, p.token, p.fee, amountIn); res.calls.push({ step: "buy", ...buy.call });
    const sell = await v3Quote(f.quoter, p.token, qAddr, p.fee, buy.out); res.calls.push({ step: "sell back", ...sell.call });
    res.tokenOut = buy.out.toString(); res.back = sell.out.toString(); res.lpFeePct = p.fee / 1e4; res.hook = hookFlags(ZERO);
  } else {
    if (lc(p.factory || "") !== UNI.v2Factory) throw new Error("only Uniswap V2 pairs can be quoted");
    const buy = await v2Quote(qAddr, p.token, amountIn); res.calls.push({ step: "buy", ...buy.call });
    const sell = await v2Quote(p.token, qAddr, buy.out); res.calls.push({ step: "sell back", ...sell.call });
    res.tokenOut = buy.out.toString(); res.back = sell.out.toString(); res.lpFeePct = 0.3; res.hook = hookFlags(ZERO);
  }
  if (BigInt(res.tokenOut) === 0n) throw new Error("buy quote returned 0 tokens");
  const back = Number((BigInt(res.back) * 1000000n) / (amountIn || 1n)) / 1e6;
  res.backUsd = usd * back;
  res.lossPct = Math.max(0, (1 - back) * 100);
  // plain AMM expectation for this size: two LP fees + two-way impact on the pool's virtual reserves
  const lp = res.lpFeePct != null ? res.lpFeePct : 1, Rv = Math.max(1, (p.liqUsd || 0) / 2), impact = (usd / (Rv + usd)) * 2 * 100;
  res.expectedPct = 2 * lp + impact;
  res.hookTaxPct = res.hook && res.hook.hooked ? Math.max(0, res.lossPct - res.expectedPct) : 0;
  res.verdict = res.lossPct >= 50 ? "HOOK TRAP" : res.hookTaxPct >= 10 ? "HOOK TAX" : res.lossPct >= 10 ? "EXPENSIVE" : "CLEAN";
  if (!res.hook.hooked && res.lossPct >= 50) res.verdict = "NO EXIT";
  return res;
}

module.exports = { roundTrip, hookFlags, v4QuoteData, quoterFor, keccak256, rpc, SIG };
