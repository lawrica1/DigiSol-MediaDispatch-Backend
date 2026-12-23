/**
 * Sends through the first provider and moves to the next only when the message was certainly not taken: the request
 * never left (not_sent) or the provider refused the route (not_accepted). Ambiguous failures stop, so a person does
 * not get the same text twice.
 */
import { SmsError, type SmsProvider, type SmsResult, type SmsSend } from './types.js';
import { MAX_SEGMENTS, segments } from './text.js';

export interface SendOutcome {
  result: SmsResult;
  attempts: { provider: string; outcome: string; code?: string | undefined }[];
}

export class SmsGateway {
  constructor(readonly providers: SmsProvider[]) {}

  async send(m: SmsSend): Promise<SendOutcome> {
    if (!/^\+\d{8,15}$/.test(m.to))
      throw new SmsError(this.providers[0]?.id ?? 'twilio', 'rejected', 'invalid_number');
    const seg = segments(m.body);
    if (seg.segments === 0) throw new SmsError(this.providers[0]?.id ?? 'twilio', 'rejected', 'empty');
    if (seg.segments > MAX_SEGMENTS)
      throw new SmsError(this.providers[0]?.id ?? 'twilio', 'rejected', 'too_long');
    if (!this.providers.length) throw new SmsError('twilio', 'not_sent', 'no_provider');
    const attempts: SendOutcome['attempts'] = [];
    let last: SmsError | null = null;
    for (const p of this.providers) {
      try {
        const result = await p.send(m);
        attempts.push({ provider: p.id, outcome: 'sent' });
        return { result, attempts };
      } catch (e) {
        if (!(e instanceof SmsError)) throw e;
        last = e;
        attempts.push({ provider: p.id, outcome: e.kind, code: e.code });
        if (e.kind === 'not_sent' || e.kind === 'not_accepted') continue;
        throw Object.assign(e, { attempts });
      }
    }
    throw Object.assign(last!, { attempts });
  }
}
