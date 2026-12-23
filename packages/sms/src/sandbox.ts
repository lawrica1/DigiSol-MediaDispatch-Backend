/**
 * Sandbox SMS: answers for the Twilio and Africa's Talking APIs in process (SMS_MODE=sandbox, refused in production).
 * Numbers ending in 0 are reported undelivered; everything else is delivered. Nothing is sent.
 */
import type { FetchFn } from './types.js';

export const SMS_SANDBOX_HOSTS = {
  twilio: 'https://twilio.sandbox.invalid',
  africastalking: 'https://at.sandbox.invalid',
} as const;

export function smsSandboxFetch(): FetchFn {
  let n = 0;
  return async (input, init) => {
    const url = new URL(input);
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
    n += 1;
    if (url.origin === SMS_SANDBOX_HOSTS.twilio && url.pathname.endsWith('/Messages.json')) {
      return new Response(
        JSON.stringify({
          sid: `SMsbx${Date.now().toString(36)}${n}`,
          status: 'queued',
          price: null,
          to: form.get('To'),
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.origin === SMS_SANDBOX_HOSTS.africastalking && url.pathname === '/version1/messaging') {
      const to = form.get('to') ?? '';
      return new Response(
        JSON.stringify({
          SMSMessageData: {
            Message: 'Sent to 1/1',
            Recipients: [
              {
                statusCode: 101,
                number: to,
                status: 'Success',
                cost: 'XAF 0.0000',
                messageId: `ATXid_sbx${n}`,
              },
            ],
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  };
}

/** Sandbox delivery outcome for a number (used by the worker to post a delivery report back to itself). */
export const sandboxDelivered = (to: string) => !/0$/.test(to);
