import { describe, expect, it } from 'vitest';
import {
  AfricasTalkingSms,
  atDeliveryStatus,
  isQuiet,
  keywordOf,
  nextAllowed,
  sandboxDelivered,
  segments,
  SmsError,
  SmsGateway,
  smsSandboxFetch,
  SMS_SANDBOX_HOSTS,
  TwilioSms,
  twilioSignature,
  twilioStatus,
  verifyTwilio,
  withOptOut,
  type FetchFn,
  type SmsProvider,
} from '../src/index.js';

const reply =
  (status: number, body: unknown): FetchFn =>
  async () =>
    new Response(JSON.stringify(body), { status });
const refused: FetchFn = async () => {
  throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
};
const timeout: FetchFn = async () => {
  throw new DOMException('t', 'TimeoutError');
};
const msg = {
  to: '+237677777777',
  body: 'Hello from Mboa Foods (sample data)',
  messageId: 'm1',
  statusCallback: 'https://api.example/api/webhooks/sms/twilio',
};

describe('segments', () => {
  it('counts GSM-7 and UCS-2 segments, extension characters as two', () => {
    expect(segments('')).toMatchObject({ segments: 0 });
    expect(segments('a'.repeat(160))).toMatchObject({ encoding: 'GSM-7', segments: 1, remaining: 0 });
    expect(segments('a'.repeat(161))).toMatchObject({ segments: 2, remaining: 145 });
    expect(segments('€'.repeat(80))).toMatchObject({ encoding: 'GSM-7', units: 160, segments: 1 });
    expect(segments('Promo ✓')).toMatchObject({ encoding: 'UCS-2', segments: 1, remaining: 63 });
    expect(segments('ê'.repeat(71))).toMatchObject({ encoding: 'UCS-2', segments: 2, remaining: 63 });
    expect(segments('Café à Buéa')).toMatchObject({ encoding: 'GSM-7' });
    expect(segments('Fête à Buéa')).toMatchObject({ encoding: 'UCS-2' });
    expect(segments('Prix: 5 000 FCFA à Douala')).toMatchObject({ encoding: 'GSM-7' });
  });
});

describe('keywords and opt-out line', () => {
  it('recognises EN/FR keywords whatever the accents, case or punctuation', () => {
    expect(['STOP', ' stop ', 'Arrêt', 'ARRET!', 'désabonner', 'Unsubscribe', 'fin'].map(keywordOf)).toEqual(
      Array(7).fill('opt_out'),
    );
    expect(['START', 'oui', 'Reprendre'].map(keywordOf)).toEqual(['opt_in', 'opt_in', 'opt_in']);
    expect(keywordOf('aide')).toBe('help');
    expect(keywordOf('stop sending me the menu')).toBeNull();
    expect(keywordOf('')).toBeNull();
  });
  it('adds an opt-out line in the right language unless one is there', () => {
    expect(withOptOut('Promo', 'fr')).toBe('Promo\nARRET pour ne plus recevoir');
    expect(withOptOut('Promo', 'en')).toBe('Promo\nReply STOP to opt out');
    expect(withOptOut('Promo. Arrêt: répondez ARRÊT', 'fr')).toBe('Promo. Arrêt: répondez ARRÊT');
  });
});

describe('quiet hours (Africa/Douala, UTC+1)', () => {
  it('holds marketing between 21:00 and 08:00 local time', () => {
    expect(isQuiet(new Date('2026-12-12T19:59:00Z'))).toBe(false);
    expect(isQuiet(new Date('2026-12-12T20:00:00Z'))).toBe(true);
    expect(isQuiet(new Date('2026-12-13T06:59:00Z'))).toBe(true);
    expect(isQuiet(new Date('2026-12-13T07:00:00Z'))).toBe(false);
    expect(nextAllowed(new Date('2026-12-12T22:30:20Z')).toISOString()).toBe('2026-12-13T07:00:00.000Z');
    const day = new Date('2026-12-12T12:00:00Z');
    expect(nextAllowed(day)).toBe(day);
    expect(isQuiet(day, { start: '11:00', end: '14:00', tz: 'Africa/Douala' })).toBe(true);
    expect(isQuiet(day, { start: '09:00', end: '09:00', tz: 'Africa/Douala' })).toBe(false);
    expect(() => isQuiet(day, { start: '25:00', end: '08:00', tz: 'Africa/Douala' })).toThrow(RangeError);
  });
});

describe('Twilio', () => {
  const cfg = {
    accountSid: 'ACtest',
    keySid: 'SKtest',
    keySecret: 'secret',
    authToken: 'tok',
    messagingServiceSid: 'MGtest',
  };
  it('sends with Basic auth and the messaging service, mapping statuses', async () => {
    let seen: { url: string; init?: RequestInit } | null = null;
    const t = new TwilioSms({
      ...cfg,
      fetch: async (url, init) => (
        (seen = { url, init }),
        new Response(JSON.stringify({ sid: 'SM1', status: 'queued', price: '-0.317', price_unit: 'USD' }), {
          status: 201,
        })
      ),
    });
    expect(await t.send(msg)).toEqual({
      provider: 'twilio',
      providerRef: 'SM1',
      status: 'queued',
      cost: 'USD -0.317',
    });
    expect(seen!.url).toBe('https://api.twilio.com/2010-04-01/Accounts/ACtest/Messages.json');
    const form = new URLSearchParams(String(seen!.init!.body));
    expect(form.get('MessagingServiceSid')).toBe('MGtest');
    expect(form.get('StatusCallback')).toBe(msg.statusCallback);
    expect((seen!.init!.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from('SKtest:secret').toString('base64')}`,
    );
    const f = new TwilioSms({
      ...cfg,
      messagingServiceSid: undefined,
      from: 'DigiSol',
      fetch: reply(201, { sid: 'SM2', status: 'sent' }),
    });
    expect((await f.send({ ...msg, statusCallback: undefined })).status).toBe('sent');
    expect(() => new TwilioSms({ ...cfg, messagingServiceSid: undefined })).toThrow();
    await expect(new TwilioSms({ ...cfg, fetch: reply(201, {}) }).send(msg)).rejects.toMatchObject({
      kind: 'ambiguous',
    });
    await expect(
      new TwilioSms({ ...cfg, fetch: reply(400, { code: 21211 }) }).send(msg),
    ).rejects.toMatchObject({ kind: 'rejected', code: '21211' });
    await expect(new TwilioSms({ ...cfg, fetch: reply(401, {}) }).send(msg)).rejects.toMatchObject({
      kind: 'auth',
    });
    await expect(new TwilioSms({ ...cfg, fetch: reply(503, 'x') }).send(msg)).rejects.toMatchObject({
      kind: 'ambiguous',
    });
    await expect(
      new TwilioSms({ ...cfg, fetch: async () => new Response('not json', { status: 400 }) }).send(msg),
    ).rejects.toMatchObject({ code: '400' });
    expect(
      ['delivered', 'read', 'sent', 'undelivered', 'failed', 'canceled', 'accepted', undefined].map(
        twilioStatus,
      ),
    ).toEqual(['delivered', 'delivered', 'sent', 'undelivered', 'failed', 'failed', 'queued', 'queued']);
  });
  it('checks X-Twilio-Signature on callbacks (documented example)', () => {
    // Example from Twilio's security documentation
    const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
    const params = {
      CallSid: 'CA1234567890ABCDE',
      Caller: '+14158675310',
      Digits: '1234',
      From: '+14158675310',
      To: '+18005551212',
    };
    expect(twilioSignature('12345', url, params)).toBe('GvWf1cFY/Q7PnoempGyD5oXAezc=');
    expect(verifyTwilio('12345', url, params, 'GvWf1cFY/Q7PnoempGyD5oXAezc=')).toBe(true);
    expect(verifyTwilio('12345', url, params, 'wrong')).toBe(false);
    expect(verifyTwilio('', url, params, 'x')).toBe(false);
    const t = new TwilioSms({ ...cfg, fetch: refused });
    const form = { MessageSid: 'SM1', MessageStatus: 'undelivered', ErrorCode: '30005' };
    const cb = 'https://api.example/api/webhooks/sms/twilio';
    expect(t.parseStatus(cb, form, twilioSignature('tok', cb, form))).toEqual({
      provider: 'twilio',
      providerRef: 'SM1',
      status: 'undelivered',
      errorCode: '30005',
    });
    expect(() => t.parseStatus(cb, form, 'bad')).toThrow(SmsError);
    expect(() => t.parseStatus(cb, {}, twilioSignature('tok', cb, {}))).toThrow(SmsError);
    const inbound = { From: '+237677777777', To: '+15550001111', Body: 'ARRET', MessageSid: 'SM9' };
    expect(t.parseInbound(cb, inbound, twilioSignature('tok', cb, inbound))).toEqual({
      provider: 'twilio',
      from: '+237677777777',
      to: '+15550001111',
      text: 'ARRET',
      providerRef: 'SM9',
    });
    expect(() => t.parseInbound(cb, inbound, undefined)).toThrow(SmsError);
    expect(t.parseInbound(cb, {}, twilioSignature('tok', cb, {}))).toMatchObject({ from: '', text: '' });
  });
});

describe("Africa's Talking", () => {
  const ok = {
    SMSMessageData: {
      Message: 'Sent to 1/1 Total Cost: XAF 25',
      Recipients: [
        {
          statusCode: 101,
          number: '+237677777777',
          status: 'Success',
          cost: 'XAF 25.0000',
          messageId: 'ATXid_1',
        },
      ],
    },
  };
  it('sends with the apiKey header and reads per-recipient codes', async () => {
    let seen: RequestInit | undefined;
    const at = new AfricasTalkingSms({
      env: 'sandbox',
      username: 'sandbox',
      apiKey: 'k',
      from: 'DIGISOL',
      fetch: async (_u, i) => ((seen = i), new Response(JSON.stringify(ok), { status: 201 })),
    });
    expect(await at.send(msg)).toEqual({
      provider: 'africastalking',
      providerRef: 'ATXid_1',
      status: 'sent',
      cost: 'XAF 25.0000',
    });
    expect((seen!.headers as Record<string, string>).apiKey).toBe('k');
    expect(new URLSearchParams(String(seen!.body)).get('from')).toBe('DIGISOL');
    const queued = { SMSMessageData: { Recipients: [{ statusCode: 102, number: 'x', status: 'Queued' }] } };
    expect(
      await new AfricasTalkingSms({
        env: 'live',
        username: 'u',
        apiKey: 'k',
        fetch: reply(201, queued),
      }).send(msg),
    ).toMatchObject({ status: 'queued', providerRef: '' });
    const code = (c: number) =>
      new AfricasTalkingSms({
        env: 'live',
        username: 'u',
        apiKey: 'k',
        fetch: reply(201, { SMSMessageData: { Recipients: [{ statusCode: c, number: 'x', status: 's' }] } }),
      }).send(msg);
    await expect(code(407)).rejects.toMatchObject({ kind: 'not_accepted', code: 'could_not_route' });
    await expect(code(403)).rejects.toMatchObject({ kind: 'rejected', code: 'invalid_number' });
    await expect(code(999)).rejects.toMatchObject({ kind: 'rejected', code: 'status_999' });
    await expect(
      new AfricasTalkingSms({ env: 'live', username: 'u', apiKey: 'k', fetch: reply(201, {}) }).send(msg),
    ).rejects.toMatchObject({ kind: 'not_accepted' });
  });
  it('reads delivery reports and inbound messages', () => {
    const at = new AfricasTalkingSms({ env: 'sandbox', username: 'sandbox', apiKey: 'k', fetch: refused });
    expect(at.parseStatus({ id: 'ATXid_1', status: 'Failed', failureReason: 'UserInBlacklist' })).toEqual({
      provider: 'africastalking',
      providerRef: 'ATXid_1',
      status: 'failed',
      errorCode: 'UserInBlacklist',
    });
    expect(() => at.parseStatus({})).toThrow(SmsError);
    expect(at.parseInbound({ from: '+237699999999', to: '12345', text: 'STOP', id: 'in1' })).toEqual({
      provider: 'africastalking',
      from: '+237699999999',
      to: '12345',
      text: 'STOP',
      providerRef: 'in1',
    });
    expect(at.parseInbound({})).toMatchObject({ from: '', text: '' });
    expect(
      ['Success', 'Sent', 'Submitted', 'Buffered', 'Rejected', 'Failed', undefined].map(atDeliveryStatus),
    ).toEqual(['delivered', 'sent', 'sent', 'sent', 'undelivered', 'failed', 'queued']);
  });
});

describe('gateway failover', () => {
  const p = (id: 'twilio' | 'africastalking', send: SmsProvider['send']): SmsProvider => ({ id, send });
  const good = p('africastalking', async () => ({
    provider: 'africastalking',
    providerRef: 'A1',
    status: 'sent',
  }));
  it('moves on when not sent or not accepted, stops when ambiguous or rejected', async () => {
    const notSent = p('twilio', async () => {
      throw new SmsError('twilio', 'not_sent', 'unreachable');
    });
    expect((await new SmsGateway([notSent, good]).send(msg)).attempts).toEqual([
      { provider: 'twilio', outcome: 'not_sent', code: 'unreachable' },
      { provider: 'africastalking', outcome: 'sent' },
    ]);
    const notAcc = p('twilio', async () => {
      throw new SmsError('twilio', 'not_accepted', 'could_not_route');
    });
    expect((await new SmsGateway([notAcc, good]).send(msg)).result.providerRef).toBe('A1');
    let called = false;
    const spy = p('africastalking', async () => {
      called = true;
      return { provider: 'africastalking', providerRef: 'x', status: 'sent' };
    });
    await expect(
      new SmsGateway([
        p('twilio', async () => {
          throw new SmsError('twilio', 'ambiguous', 'no_response');
        }),
        spy,
      ]).send(msg),
    ).rejects.toMatchObject({ kind: 'ambiguous', attempts: [{ outcome: 'ambiguous' }] });
    expect(called).toBe(false);
    await expect(new SmsGateway([notSent, notAcc]).send(msg)).rejects.toMatchObject({ kind: 'not_accepted' });
    await expect(
      new SmsGateway([
        p('twilio', async () => {
          throw new Error('bug');
        }),
      ]).send(msg),
    ).rejects.toThrow('bug');
  });
  it('validates before sending', async () => {
    await expect(new SmsGateway([good]).send({ ...msg, to: '677777777' })).rejects.toMatchObject({
      code: 'invalid_number',
    });
    await expect(new SmsGateway([good]).send({ ...msg, body: '' })).rejects.toMatchObject({ code: 'empty' });
    await expect(
      new SmsGateway([good]).send({ ...msg, body: 'x'.repeat(153 * 6 + 1) }),
    ).rejects.toMatchObject({ code: 'too_long' });
    await expect(new SmsGateway([]).send(msg)).rejects.toMatchObject({ kind: 'not_sent' });
    await expect(new SmsGateway([]).send({ ...msg, to: 'x' })).rejects.toMatchObject({
      code: 'invalid_number',
    });
  });
  it('classifies transport failures', async () => {
    const t = (f: FetchFn) =>
      new TwilioSms({ accountSid: 'AC', keySid: 'SK', keySecret: 's', authToken: 't', from: 'X', fetch: f });
    await expect(t(refused).send(msg)).rejects.toMatchObject({ kind: 'not_sent' });
    await expect(t(timeout).send(msg)).rejects.toMatchObject({ kind: 'ambiguous' });
  });
});

describe('sandbox', () => {
  it('answers both providers and nothing else', async () => {
    const f = smsSandboxFetch();
    const tw = new TwilioSms({
      accountSid: 'AC',
      keySid: 'SK',
      keySecret: 's',
      authToken: 't',
      from: 'X',
      baseUrl: SMS_SANDBOX_HOSTS.twilio,
      fetch: f,
    });
    expect((await tw.send(msg)).providerRef).toMatch(/^SMsbx/);
    const at = new AfricasTalkingSms({
      env: 'sandbox',
      username: 'sandbox',
      apiKey: 'k',
      baseUrl: SMS_SANDBOX_HOSTS.africastalking,
      fetch: f,
    });
    expect((await at.send(msg)).status).toBe('sent');
    await expect(f('https://elsewhere.example/x')).rejects.toThrow('fetch failed');
    expect(sandboxDelivered('+237677777777')).toBe(true);
    expect(sandboxDelivered('+237677777770')).toBe(false);
  });
});
