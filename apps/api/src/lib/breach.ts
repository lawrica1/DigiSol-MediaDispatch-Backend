import { createHash } from 'node:crypto';

/** Breached-password check (ASVS 5.0 V6.2.12) via the HIBP k-anonymity range API: only 5 hash chars leave the server. */
export interface PasswordBreachCheck {
  isBreached(password: string): Promise<boolean>;
}

export class HibpBreachCheck implements PasswordBreachCheck {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}
  async isBreached(password: string): Promise<boolean> {
    const h = createHash('sha1').update(password).digest('hex').toUpperCase();
    const prefix = h.slice(0, 5);
    const suffix = h.slice(5);
    try {
      const res = await this.fetchImpl(`https://api.pwnedpasswords.com/range/${prefix}`, {
        headers: { 'Add-Padding': 'true' },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) return false;
      const body = await res.text();
      return body.split('\n').some((line) => {
        const [s, count] = line.trim().split(':');
        return s === suffix && Number(count) > 0;
      });
    } catch {
      // Availability over strictness: a failed lookup does not block sign-up; the common-password list still applies.
      return false;
    }
  }
}

/** Small local list of the most common passwords, checked even when HIBP is disabled or unreachable. */
const COMMON = new Set([
  'password1234',
  '123456789012',
  'qwertyuiop12',
  'motdepasse123',
  'azertyuiop12',
  'iloveyou1234',
  'administrator',
  'password12345',
  'welcome12345',
  'cameroun2026',
  'cameroon2026',
  'mediadispatch',
]);

export class LocalBreachCheck implements PasswordBreachCheck {
  constructor(private readonly next?: PasswordBreachCheck) {}
  async isBreached(password: string): Promise<boolean> {
    if (COMMON.has(password.toLowerCase())) return true;
    return this.next ? this.next.isBreached(password) : false;
  }
}
