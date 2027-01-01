/**
 * The banks Linq's offramp pays into (its docs, 1 Jan 2027), by name. The rider's Wheelers wallet account is a
 * Paystack account at Titan (Paystack-Titan MFB) or Wema, both on the list, so Swap → wallet pays into it.
 */
export const LINQ_BANKS: ReadonlyArray<{ code: string; name: string }> = [
  { code: '044', name: 'Access Bank' },
  { code: '023', name: 'Citibank' },
  { code: '063', name: 'Diamond Bank' },
  { code: '050', name: 'Ecobank' },
  { code: '060002', name: 'FBNQuest Merchant Bank' },
  { code: '214', name: 'FCMB' },
  { code: '070', name: 'Fidelity Bank' },
  { code: '011', name: 'First Bank' },
  { code: '501', name: 'FSDH Merchant Bank' },
  { code: '060004', name: 'Greenwich Merchant Bank' },
  { code: '058', name: 'GTBank' },
  { code: '030', name: 'Heritage Bank' },
  { code: '301', name: 'Jaiz Bank' },
  { code: '082', name: 'Keystone Bank' },
  { code: '090267', name: 'Kuda' },
  { code: '090405', name: 'Moniepoint' },
  { code: '100004', name: 'OPay' },
  { code: '100033', name: 'PalmPay' },
  { code: '100039', name: 'Paystack-Titan' },
  { code: '076', name: 'Polaris Bank' },
  { code: '101', name: 'Providus Bank' },
  { code: '502', name: 'Rand Merchant Bank' },
  { code: '090286', name: 'Safe Haven MFB' },
  { code: '039', name: 'Stanbic IBTC' },
  { code: '068', name: 'Standard Chartered' },
  { code: '232', name: 'Sterling Bank' },
  { code: '100', name: 'Suntrust Bank' },
  { code: '033', name: 'UBA' },
  { code: '032', name: 'Union Bank' },
  { code: '215', name: 'Unity Bank' },
  { code: '035', name: 'Wema Bank' },
  { code: '057', name: 'Zenith Bank' },
];

export function linqBank(code: unknown): { code: string; name: string } | null {
  return typeof code === 'string' ? LINQ_BANKS.find((b) => b.code === code) ?? null : null;
}

/** The Linq code for the bank behind a rider's Wheelers account (Paystack names it "Titan Paystack" or "Wema Bank"). */
export function walletBankCode(bankName: string | null | undefined): string | null {
  const n = (bankName ?? '').toLowerCase();
  if (n.includes('titan')) return '100039';
  if (n.includes('wema')) return '035';
  return null;
}
