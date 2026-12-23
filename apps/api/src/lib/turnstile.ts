/** Cloudflare Turnstile server-side verification (https://developers.cloudflare.com/turnstile/get-started/server-side-validation/). */
export interface BotCheck {
  verify(token: string | undefined, ip: string | undefined): Promise<boolean>;
}

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export class TurnstileBotCheck implements BotCheck {
  constructor(
    private readonly secret: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 5_000,
  ) {}

  async verify(token: string | undefined, ip: string | undefined): Promise<boolean> {
    if (!token || token.length > 2048) return false;
    const body = new URLSearchParams({ secret: this.secret, response: token });
    if (ip) body.set('remoteip', ip);
    try {
      const res = await this.fetchImpl(VERIFY_URL, {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { success?: boolean };
      return data.success === true;
    } catch {
      // Fail closed: if Cloudflare cannot be reached, protected actions are refused and the user is asked to retry.
      return false;
    }
  }
}

/** Used when TURNSTILE_ENABLED=false (local development and automated tests only; refused in production). */
export class AllowAllBotCheck implements BotCheck {
  async verify(): Promise<boolean> {
    return true;
  }
}
