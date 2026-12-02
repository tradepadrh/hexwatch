// Elysium mainnet constants (Kinetiq's Arbitrum Orbit L2 that settles to HyperEVM, gas in HYPE).
// Sources: Uniswap deployments (github.com/Uniswap/contracts/deployments/99901.md), Ascend developer docs
// (mainnet contracts), Bitquery Elysium docs, and public community registries of Elysium launchpads.
// Everything here can be overridden with environment variables.
const env = (k, d) => (process.env[k] == null || process.env[k] === "" ? d : process.env[k]);
const lc = (s) => String(s || "").toLowerCase();

const CHAIN = {
  id: +env("CHAIN_ID", 99901),
  name: env("CHAIN_NAME", "Elysium"),
  rpc: env("RPC_URL", "https://rpc.elysium.kinetiq.xyz"),
  publicRpc: env("PUBLIC_RPC_URL", "https://rpc.elysium.kinetiq.xyz"),
  explorer: env("EXPLORER_URL", "https://elysium.kinetiq.xyz/explorer").replace(/\/$/, ""),
  // Blockscout-style API used as a fallback for holder lists and contract creators
  explorerApi: env("BLOCKSCOUT_API", "https://elysium.kinetiq.xyz").replace(/\/$/, ""),
  blockMs: +env("BLOCK_MS", 100), // ~100 ms canonical blocks
  native: "HYPE",
};

const ZERO = "0x0000000000000000000000000000000000000000";

// quote assets: a pool's "token" is the side that is not one of these
const QUOTES = {
  [ZERO]: { sym: "HYPE", dec: 18, kind: "hype" },
  "0xba876237b0f021a6c6d852d6c26e107997cc5e81": { sym: "WHYPE", dec: 18, kind: "hype" },
  "0xa27c79491bac6e20e2b18c0b21feb8dedd8caa41": { sym: "WHYPE", dec: 18, kind: "hype" }, // BOXA Genesis WHYPE
  "0x0269031ace34a7821e9d9980d087c35ce7c19eef": { sym: "WHYPE", dec: 18, kind: "hype" }, // KleosSwap WHYPE
  "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65": { sym: "USDC", dec: 6, kind: "usd" },
  "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0": { sym: "KNTQ", dec: 18, kind: "kntq" },
};
try { for (const [a, q] of Object.entries(JSON.parse(env("QUOTES_JSON", "{}")))) QUOTES[lc(a)] = q; } catch (e) { console.warn("QUOTES_JSON ignored:", e.message); }
const WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81";
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65";
const KNTQ = "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0";

// Uniswap v4 PoolManager singletons. "shared" is Uniswap's own; the rest belong to launchpads.
const POOL_MANAGERS = {
  shared: "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1",
  boxa: "0x06c63714fbf1f5753017123e2fcfdede4540b2c4",
  kleos: "0xb308b5df891c300a5f5a5b8fdbc30108ba842490",
  elyspump: "0x5fb015a49f5b35073f9ce01c2adb287a75f89600",
  elyxa: "0x3564d7defdb26abe3f0953ee57d93953ec94fa25",
  eleos: "0x5c54a7293d96b11a29a0256ee8dfdbc3059637da",
};
try { Object.assign(POOL_MANAGERS, JSON.parse(env("POOL_MANAGERS_JSON", "{}"))); } catch (e) { console.warn("POOL_MANAGERS_JSON ignored:", e.message); }

// Uniswap (official) periphery on Elysium
const UNI = {
  v2Factory: "0xbbbcc62853a5fa27b93d6bab3e6f7ce841e25df2",
  v2Router: env("V2_ROUTER", "0xe783de89a7f0408687f051e3e6d0beb62719ebad"),
  v3Factory: "0x1707327f626496a7b5b3872e7e4d2879df7d7a9f",
  v3Quoter: env("V3_QUOTER", "0x204faca1764b154221e35c0d20abb3c525710498"), // QuoterV2
  v4Quoter: env("V4_QUOTER", "0x379f556c5a748bd7cc9baf0f7a344094ac1814f5"),
  stateView: "0x27ed73ae0652fdcf71d6793412a7525f32be9dfe",
  positionManager: "0x1d1c51b9d07fd27d36412a2b66cc23d19eb3e518",
  universalRouter: "0x1b341fdd55d56f8e08409a2c25ddfad93eb03c1a",
  permit2: "0x000000000022d473030f116ddee9f6b43ac78ba3",
};

// Uniswap-V3 style factories (launchpads and DEXes). quoter = QuoterV2-compatible contract for that factory.
const V3_FACTORIES = {
  "0x1707327f626496a7b5b3872e7e4d2879df7d7a9f": { name: "Uniswap V3", pad: "dex", quoter: UNI.v3Quoter },
  "0xf460854da9a40ad833c27996c749c1b8baaf3b86": { name: "Uniswap V3 (alt)", pad: "dex" },
  "0x8c60243181370bda9a7d1a45b1249a8263da0158": { name: "Kalos V3", pad: "dex" },
  "0xe83aabbd2e326ceaae3bdcb605b3af94ac3cf883": { name: "BOXA Genesis V3", pad: "boxa", quoter: "0x93900d707a3b283ccd2e998d233d2db6a326b73f" },
  "0xd5a7c10820446c58868a204b8979b8cc9cb2a1a3": { name: "BOXA V3", pad: "boxa", quoter: "0x4f7dc08e8cc4579763bdec97dd9753086e4f1e3f" },
  "0x809ff79945fffbf9b8df33bb3b62872ceb2efaf1": { name: "KleosSwap V3", pad: "kleos", quoter: "0x18c139815b72f06a89e5e7f811427cd96b61caff" },
  "0x367f85886af509e364c8190862bc714555fefc3e": { name: "ElysPump V3", pad: "elyspump", quoter: "0x3e6158ef8ee2087b210a59939a1fff6d20c3dd7e" },
  "0x4f66184a9ffabb7f7071d590c2c48dedf41676f4": { name: "StockiumSwap", pad: "stockium", quoter: "0x1947918b6bf36112f7ba8aa983e8d94ce574163a" },
  "0x24e21e3f2b0bb0c166ec3eaff1e615ab14cdd85f": { name: "Ronspad V3", pad: "rons" },
  "0x4f6cf2793119141c886544a4bca617ec906635b1": { name: "Chainzy V3", pad: "chainzy" },
  "0xc098a2ee0cd4292751b4f7cfbb63e89207d45615": { name: "Chainzy V3 v2", pad: "chainzy" },
  "0x3f8dde9d2a179a8c1272033368e0f22d63e340ec": { name: "Olympad V3", pad: "olympad" },
  "0x9f9169a859a940882452449db0f041c426d907b6": { name: "Supercolony V3", pad: "supercolony" },
};
try { for (const [a, f] of Object.entries(JSON.parse(env("V3_FACTORIES_JSON", "{}")))) V3_FACTORIES[lc(a)] = f; } catch (e) { console.warn("V3_FACTORIES_JSON ignored:", e.message); }

// HYPE price: the deepest USDC/WHYPE pool (Kalos V3), then Hyperliquid's public mid price, then HYPE_USD.
const PRICE = {
  usdcWhypePool: env("HYPE_USDC_POOL", "0xbce6ce62ef0bad529e5674a64fb23ce79df70e67"),
  kntqWhypePool: env("KNTQ_HYPE_POOL", "0xc0f0d079a8e0d1d421f6e916683f6f86a26c6c4d"),
  hyperliquidApi: env("HYPERLIQUID_API", "https://api.hyperliquid.xyz/info"),
  fallbackUsd: +env("HYPE_USD", 0) || null,
};

module.exports = { CHAIN, ZERO, QUOTES, WHYPE, USDC, KNTQ, POOL_MANAGERS, UNI, V3_FACTORIES, PRICE, lc };
