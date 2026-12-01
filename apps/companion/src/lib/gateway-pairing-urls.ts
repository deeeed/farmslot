import { isTailnetGatewayUrl } from '@farmslot/protocol';

export function sortPairingExchangeUrls(urls: string[]): string[] {
  return [...urls].sort((a, b) => pairingExchangeUrlRank(a) - pairingExchangeUrlRank(b));
}

function pairingExchangeUrlRank(url: string): number {
  const isSecure = url.startsWith('wss://');
  const isTailnet = isTailnetGatewayUrl(url);
  if (isSecure) return isTailnet ? 0 : 1;
  return isTailnet ? 2 : 3;
}
