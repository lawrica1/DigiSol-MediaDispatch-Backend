/** Currencies with no minor unit. */
const ZERO_DECIMAL = new Set(['XAF', 'XOF', 'JPY', 'KRW']);
export const decimals = (currency: string) => (ZERO_DECIMAL.has(currency.toUpperCase()) ? 0 : 2);

/** Tax on a subtotal, rounded half-up to the minor unit. rate is a percentage (19.25 = 19.25 %). */
export function taxOf(subtotalMinor: number, ratePercent: number): number {
  if (ratePercent <= 0) return 0;
  return Math.round((subtotalMinor * Math.round(ratePercent * 100)) / 10_000);
}

export function formatMoney(minor: number, currency: string, locale = 'en'): string {
  const d = decimals(currency);
  const loc = locale.startsWith('fr') ? 'fr-CM' : 'en-CM';
  return new Intl.NumberFormat(loc, {
    style: 'currency',
    currency,
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  }).format(minor / 10 ** d);
}

/** Mobile money takes whole XAF only, from 100 XAF (Fapshi minimum; Campay rejects decimals with ER201). */
export function validMobileAmount(amountMinor: number, currency: string): boolean {
  return currency === 'XAF' && Number.isInteger(amountMinor) && amountMinor >= 100;
}

/** Cameroon mobile numbers: +237 6XXXXXXXX (9 digits after the country code). */
export function normaliseCmPhone(input: string): string | null {
  const d = input.replace(/[\s().-]/g, '');
  const m = /^(?:\+?237|00237)?(6\d{8})$/.exec(d);
  return m ? `+237${m[1]}` : null;
}

/** MTN numbers start 67, 650–654, 680–684; Orange 69, 655–659, 685–689 (prefix plan as published by the regulator). */
export function operatorOf(e164: string): 'mtn_momo' | 'orange_money' | null {
  const n = e164.replace('+237', '');
  if (/^(67|65[0-4]|68[0-4])/.test(n)) return 'mtn_momo';
  if (/^(69|65[5-9]|68[5-9])/.test(n)) return 'orange_money';
  return null;
}

export const maskPhone = (e164: string) => e164.replace(/^(\+237\d{2})\d{4}(\d{3})$/, '$1••••$2');
