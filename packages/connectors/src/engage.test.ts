/** Engagement adapters: insights, inbox items and replies against the sandbox and documented fixtures. */
import { describe, expect, it } from 'vitest';
import { ENGAGE, engageFor, whatsappWebhookItems } from './engage.js';
import { ConnectorError } from './errors.js';
import { FixtureFetch, MemoryMedia, TEST_APP } from './testing/fixture-fetch.js';
import { sandboxFetch } from './testing/sandbox.js';
import type { ChannelAuth, ConnectorContext } from './types.js';

const ctx: ConnectorContext = { fetch: sandboxFetch, app: TEST_APP, media: new MemoryMedia() };
const since = new Date(Date.now() - 7 * 86_400_000);
const until = new Date();
const auth = (id: string): ChannelAuth => ({ accessToken: 'sbx-token', externalAccountId: id });

describe('insights', () => {
  it('Facebook: page media views (not deprecated reach) and per-post metrics', async () => {
    const s = await ENGAGE.facebook!.insights!(auth('pg-mboa-1'), ctx, {
      since,
      until,
      posts: ['pg-mboa-1_9'],
    });
    const names = new Set(s.map((x) => x.name));
    expect(names).toEqual(new Set(['views', 'engagements', 'followers', 'clicks']));
    expect(s.filter((x) => !x.externalPostId && x.name === 'views').length).toBe(7);
    expect(s.some((x) => x.externalPostId === 'pg-mboa-1_9')).toBe(true);
    expect(s.every((x) => x.value >= 0)).toBe(true);
  });
  it('Instagram, LinkedIn, YouTube and X return samples', async () => {
    const ig = await ENGAGE.instagram!.insights!(auth('ig-mboa-1'), ctx, { since, until, posts: ['m-1'] });
    expect(ig.some((x) => x.name === 'reach' && x.externalPostId === 'm-1')).toBe(true);
    const li = await ENGAGE.linkedin!.insights!(auth('urn:li:organization:9900001'), ctx, {
      since,
      until,
      posts: ['urn:li:share:1'],
    });
    expect(li.map((x) => x.name).sort()).toEqual(['clicks', 'engagements', 'views']);
    expect(
      await ENGAGE.linkedin!.insights!(auth('urn:li:organization:9900001'), ctx, { since, until, posts: [] }),
    ).toEqual([]);
    const yt = await ENGAGE.youtube!.insights!(auth('UC-mboa-demo'), ctx, { since, until, posts: [] });
    expect(yt.filter((x) => x.name === 'views').length).toBeGreaterThanOrEqual(7);
    const x = await ENGAGE.x!.insights!(auth('x-user-1'), ctx, { since, until, posts: ['111', '222'] });
    expect(x).toHaveLength(4);
    expect(await ENGAGE.x!.insights!(auth('x-user-1'), ctx, { since, until, posts: [] })).toEqual([]);
  });
});

describe('inbox', () => {
  it('Facebook: comments with replies grouped by thread, plus Messenger conversations', async () => {
    const items = await ENGAGE.facebook!.inbox!(auth('pg-mboa-1'), ctx, { since, posts: ['pg-mboa-1_9'] });
    const comments = items.filter((i) => i.kind === 'comment');
    expect(comments).toHaveLength(3);
    const reply = comments.find((c) => c.text.includes('wan know'))!;
    expect(reply.threadId).toBe('cm-pg-mboa-1_9-1');
    expect(reply.objectId).toBe('pg-mboa-1_9');
    const dms = items.filter((i) => i.kind === 'direct_message');
    expect(dms.length).toBe(2);
    expect(dms[0]).toMatchObject({ authorName: 'Amina N.', authorId: 'cust-amina', fromBusiness: false });
  });
  it('Instagram, LinkedIn, YouTube and X items', async () => {
    const ig = await ENGAGE.instagram!.inbox!(auth('ig-mboa-1'), ctx, { since, posts: ['m-1'] });
    expect(ig.filter((i) => i.kind === 'comment')[0]!.authorName).toBe('Ebot T.');
    const li = await ENGAGE.linkedin!.inbox!(auth('urn:li:organization:9900001'), ctx, {
      since,
      posts: ['urn:li:share:1'],
    });
    expect(li[0]).toMatchObject({
      kind: 'comment',
      objectId: 'urn:li:share:1',
      text: 'Do you install in Kumba too?',
    });
    const yt = await ENGAGE.youtube!.inbox!(auth('UC-mboa-demo'), ctx, { since, posts: [] });
    expect(yt[0]).toMatchObject({ threadId: 'ytc-thread-1', objectId: 'yt-demo' });
    const x = await ENGAGE.x!.inbox!(auth('x-user-1'), ctx, { since, posts: [] });
    expect(x[0]).toMatchObject({ kind: 'mention', authorName: '@buea_foodie' });
  });
  it('filters out items older than `since`', async () => {
    const items = await ENGAGE.facebook!.inbox!(auth('pg-mboa-1'), ctx, { since: new Date(), posts: ['p'] });
    expect(items).toEqual([]);
  });
});

describe('replies', () => {
  it('sends to the right endpoints and returns platform ids', async () => {
    expect(
      (
        await ENGAGE.facebook!.reply!(auth('pg-mboa-1'), ctx, {
          kind: 'comment',
          threadId: 't',
          replyTo: 'cm-1',
          text: 'Merci !',
        })
      ).externalId,
    ).toMatch(/^cr-/);
    expect(
      (
        await ENGAGE.facebook!.reply!(auth('pg-mboa-1'), ctx, {
          kind: 'direct_message',
          threadId: 'c',
          replyTo: 'cust',
          text: 'Oui',
          humanAgent: true,
        })
      ).externalId,
    ).toMatch(/^mid\./);
    expect(
      (
        await ENGAGE.instagram!.reply!(auth('ig-mboa-1'), ctx, {
          kind: 'comment',
          threadId: 't',
          replyTo: 'cm-1',
          text: 'Thanks',
        })
      ).externalId,
    ).toMatch(/^cr-/);
    expect(
      (
        await ENGAGE.instagram!.reply!(auth('ig-mboa-1'), ctx, {
          kind: 'direct_message',
          threadId: 'c',
          replyTo: 'cust',
          text: 'Hi',
        })
      ).externalId,
    ).toMatch(/^mid\./);
    expect(
      (
        await ENGAGE.whatsapp!.reply!(auth('wa-phone-1'), ctx, {
          kind: 'whatsapp',
          threadId: '2376',
          replyTo: '237600000000',
          text: 'Yes',
        })
      ).externalId,
    ).toMatch(/^wamid\./);
    expect(
      (
        await ENGAGE.linkedin!.reply!(auth('urn:li:organization:9900001'), ctx, {
          kind: 'comment',
          threadId: 'urn:li:share:1',
          replyTo: 'urn:li:comment:(urn:li:share:1,1)',
          text: 'Yes',
        })
      ).externalId,
    ).toMatch(/urn:li:comment/);
    expect(
      (
        await ENGAGE.youtube!.reply!(auth('UC-mboa-demo'), ctx, {
          kind: 'comment',
          threadId: 'ytc-thread-1',
          replyTo: 'ytc-1',
          text: 'At our Buea shop',
        })
      ).externalId,
    ).toMatch(/^ytr-/);
    expect(
      (
        await ENGAGE.x!.reply!(auth('x-user-1'), ctx, {
          kind: 'mention',
          threadId: 'c',
          replyTo: '123',
          text: 'Yes, 9 to 2',
        })
      ).externalId,
    ).toBeTruthy();
  });
  it('builds the documented request bodies (WhatsApp template, Messenger human-agent tag, LinkedIn nested reply)', async () => {
    const f = new FixtureFetch([
      {
        method: 'POST',
        url: '/wa-phone-1/messages',
        json: { messages: [{ id: 'wamid.T' }] },
        source: 'developers.facebook.com WhatsApp Cloud API messages',
      },
      { method: 'POST', url: '/pg-1/messages', json: { message_id: 'mid.1' }, source: 'Messenger Send API' },
      {
        method: 'POST',
        url: '/socialActions/',
        json: { commentUrn: 'urn:li:comment:(a,2)' },
        source: 'LinkedIn Comments API',
      },
    ]);
    const c: ConnectorContext = { ...ctx, fetch: f.fetch };
    await ENGAGE.whatsapp!.reply!(auth('wa-phone-1'), c, {
      kind: 'whatsapp',
      threadId: '2376',
      replyTo: '2376',
      text: '',
      template: { name: 'order_update', language: 'fr' },
    });
    expect(f.calls[0]!.body).toMatchObject({
      type: 'template',
      template: { name: 'order_update', language: { code: 'fr' } },
    });
    await ENGAGE.facebook!.reply!(auth('pg-1'), c, {
      kind: 'direct_message',
      threadId: 'c',
      replyTo: 'psid',
      text: 'Hi',
      humanAgent: true,
    });
    expect(f.calls[1]!.body).toMatchObject({
      messaging_type: 'MESSAGE_TAG',
      tag: 'HUMAN_AGENT',
      recipient: { id: 'psid' },
    });
    await ENGAGE.linkedin!.reply!(auth('urn:li:organization:1'), c, {
      kind: 'comment',
      threadId: 'urn:li:share:1',
      replyTo: 'urn:li:comment:(urn:li:share:1,1)',
      text: 'Yes',
    });
    expect(f.calls[2]!.body).toMatchObject({
      object: 'urn:li:share:1',
      parentComment: 'urn:li:comment:(urn:li:share:1,1)',
    });
    expect(f.calls[2]!.headers['linkedin-version']).toBe('202605');
  });
});

describe('WhatsApp webhooks and unsupported platforms', () => {
  it('turns Cloud API webhooks into inbox items', () => {
    const items = whatsappWebhookItems({
      entry: [
        {
          changes: [
            {
              field: 'messages',
              value: {
                metadata: { phone_number_id: 'wa-phone-1' },
                contacts: [{ wa_id: '237670000001', profile: { name: 'Mme Fon' } }],
                messages: [
                  {
                    id: 'wamid.A',
                    from: '237670000001',
                    timestamp: '1799999999',
                    type: 'text',
                    text: { body: 'Est-ce que le pack famille est disponible ?' },
                  },
                  {
                    id: 'wamid.B',
                    from: '237670000002',
                    timestamp: '1799999999',
                    type: 'image',
                    image: { caption: 'Photo of receipt' },
                  },
                  { id: 'wamid.C', from: '237670000002', timestamp: '1799999999', type: 'sticker' },
                ],
              },
            },
            { field: 'statuses', value: {} },
            { field: 'messages', value: { messages: [] } },
          ],
        },
      ],
    });
    expect(items).toHaveLength(3);
    expect(items[0]!.item).toMatchObject({
      kind: 'whatsapp',
      threadId: '237670000001',
      authorName: 'Mme Fon',
      fromBusiness: false,
    });
    expect(items[1]!.item.authorName).toBe('+237670000002');
    expect(items[1]!.item.text).toBe('Photo of receipt');
    expect(items[2]!.item.text).toBe('[sticker]');
    expect(whatsappWebhookItems({})).toEqual([]);
  });
  it('says clearly when a platform has no such API', () => {
    expect(() => engageFor('tiktok', 'inbox')).toThrow(ConnectorError);
    expect(() => engageFor('whatsapp', 'insights')).toThrow(/no insights API/);
    expect(engageFor('facebook', 'reply')).toBe(ENGAGE.facebook);
  });
});
