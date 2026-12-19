import { createWalletPageToken, WALLET_PAGE_TOKEN_TTL_SECONDS } from '../auth/local';

/**
 * The crypto wallet page's link for one rider (the WhatsApp bot sends it,
 * step 5). The token rides in the #fragment, which browsers never send to a
 * server; it lives 30 minutes and opens only the crypto wallet.
 */
export function cryptoPageUrl(appBaseUrl: string, userId: string, jwtSecret: string): string {
  const token = createWalletPageToken(userId, 'crypto', jwtSecret, WALLET_PAGE_TOKEN_TTL_SECONDS);
  return `${appBaseUrl.replace(/\/+$/, '')}/widget/wallet/crypto.html#t=${encodeURIComponent(token)}`;
}
