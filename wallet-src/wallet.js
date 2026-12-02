// Hexwatch wallet module: @wagmi/core + viem, bundled locally (no CDN at runtime).
// Connectors: every injected wallet found through EIP-6963 (MetaMask, Rabby, OKX, Phantom…), WalletConnect (QR / mobile
// wallets, needs a free project id from cloud.reown.com) and Coinbase Wallet. The page loads this file only when needed.
import { createConfig, createStorage, http, connect, disconnect, reconnect, getAccount, watchAccount, signMessage, switchChain, getConnectors, watchConnectors } from '@wagmi/core';
import { injected, walletConnect, coinbaseWallet } from '@wagmi/connectors';
import { defineChain } from 'viem';

let config = null, chain = null;
export function init({ projectId = '', rpc = 'https://rpc.elysium.kinetiq.xyz', explorer = 'https://elysium.kinetiq.xyz/explorer', chainId = 99901, name = 'Hexwatch' } = {}) {
  if (config) return config;
  chain = defineChain({ id: Number(chainId), name: 'Elysium', nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 }, rpcUrls: { default: { http: [rpc] } }, blockExplorers: { default: { name: 'Elysium explorer', url: explorer } } });
  const icon = location.origin + '/apple-touch-icon.png';
  const connectors = [injected({ shimDisconnect: true })];
  if (projectId) connectors.push(walletConnect({ projectId, showQrModal: true, metadata: { name, description: 'Launch intelligence for Elysium', url: location.origin, icons: [icon] } }));
  connectors.push(coinbaseWallet({ appName: name, appLogoUrl: icon }));
  config = createConfig({ chains: [chain], connectors, multiInjectedProviderDiscovery: true, transports: { [chain.id]: http(rpc) }, storage: createStorage({ storage: window.localStorage, key: 'hexwatch.wagmi' }) });
  return config;
}
const view = (c) => ({ uid: c.uid, id: c.id, name: c.name, icon: c.icon || '', type: c.type });
// the generic "Injected" entry is dropped when EIP-6963 already announced the real wallets
export function list() {
  const all = getConnectors(config), named = all.filter((c) => c.type === 'injected' && c.id !== 'injected');
  return all.filter((c) => !(c.id === 'injected' && (named.length || !window.ethereum))).map(view);
}
export async function connectWith(uid) {
  const c = getConnectors(config).find((x) => x.uid === uid); if (!c) throw new Error('wallet not found');
  const r = await connect(config, { connector: c }); return r.accounts[0];
}
export function account() { const a = getAccount(config); return { address: a.address ? a.address.toLowerCase() : '', status: a.status, wallet: a.connector ? a.connector.name : '', chainId: a.chainId }; }
export function onAccount(cb) { return watchAccount(config, { onChange: (a, prev) => cb({ address: a.address ? a.address.toLowerCase() : '', status: a.status, wallet: a.connector ? a.connector.name : '', chainId: a.chainId }, prev && prev.address ? prev.address.toLowerCase() : '') }); }
export function onConnectors(cb) { return watchConnectors(config, { onChange: () => cb(list()) }); }
export const sign = (message) => signMessage(config, { message });     // EIP-191 personal_sign of the UTF-8 text
export const toElysium = () => switchChain(config, { chainId: chain.id, addEthereumChainParameter: { chainName: 'Elysium', nativeCurrency: chain.nativeCurrency, rpcUrls: chain.rpcUrls.default.http, blockExplorerUrls: [chain.blockExplorers.default.url] } });
export const restore = () => reconnect(config);
export const bye = () => disconnect(config);
