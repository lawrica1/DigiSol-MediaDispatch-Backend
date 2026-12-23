import { assertPublishable, defaultAdapt, opt, probeHealth, validateWith } from '../base.js';
import { ConnectorError, isConnectorError } from '../errors.js';
import { call } from '../http.js';
import { issue } from '../rules.js';
import type {
  AdaptedPost,
  ChannelAuth,
  Connector,
  ConnectedAccount,
  ConnectorContext,
  PublishResult,
} from '../types.js';
import { classifyMeta, facebookAuthorizeUrl, facebookUserToken, GRAPH, graph } from './meta.js';

const P = 'whatsapp' as const;
const SCOPES = [
  'whatsapp_business_management',
  'whatsapp_business_messaging',
  'business_management',
] as const;

/** E.164 digits without "+", Cameroon numbers are 237 + 9 digits. */
const E164 = /^[1-9]\d{7,14}$/;

function validate(post: AdaptedPost) {
  return validateWith(post, (p) => {
    const out = [];
    if (p.format === 'template') {
      if (!opt<string>(p, 'templateName')) {
        out.push(
          issue(
            'wa_template_required',
            'blocker',
            'options.templateName',
            'Choose an approved WhatsApp message template.',
            'Choisissez un modèle de message WhatsApp approuvé.',
          ),
        );
      }
      const r = opt<string[]>(p, 'recipients') ?? [];
      if (!r.length) {
        out.push(
          issue(
            'wa_no_recipients',
            'blocker',
            'options.recipients',
            'No opted-in contacts in the chosen list. WhatsApp broadcasts only go to people who agreed to receive them.',
            'Aucun contact consentant dans la liste. Les diffusions WhatsApp ne vont qu’aux personnes qui ont accepté.',
          ),
        );
      }
      const bad = r.filter((n) => !E164.test(n));
      if (bad.length) {
        out.push(
          issue(
            'wa_bad_numbers',
            'blocker',
            'options.recipients',
            `${bad.length} phone number(s) are not in international format.`,
            `${bad.length} numéro(s) ne sont pas au format international.`,
            { params: { n: bad.length } },
          ),
        );
      }
    }
    return out;
  });
}

async function broadcast(
  post: AdaptedPost,
  auth: ChannelAuth,
  ctx: ConnectorContext,
  components: Record<string, unknown>[],
  from: number,
  acc: { first?: string | undefined; sent: number; failed: number; unconfirmed?: number },
): Promise<PublishResult> {
  const recipients = opt<string[]>(post, 'recipients') ?? [];
  for (let i = from; i < recipients.length; i++) {
    try {
      const r = await graph<{ messages: { id: string }[] }>(
        P,
        ctx,
        `/${auth.externalAccountId}/messages`,
        auth.accessToken,
        {
          json: {
            messaging_product: 'whatsapp',
            to: recipients[i],
            type: 'template',
            template: {
              name: opt<string>(post, 'templateName'),
              language: { code: opt<string>(post, 'language') ?? 'en' },
              components,
            },
          },
        },
      );
      acc.first ??= r.data.messages[0]!.id;
      acc.sent++;
    } catch (e) {
      if (isConnectorError(e) && e.kind === 'validation') {
        acc.failed++; // one bad recipient (not on WhatsApp, blocked) does not stop the broadcast
        continue;
      }
      if (isConnectorError(e) && e.retryable) {
        // A dropped connection may have delivered this message: skip this recipient on resume (never send twice)
        // and count it as unconfirmed. A rate limit or outage answer means it was not sent: resume at it.
        const unconfirmed = (acc.unconfirmed ?? 0) + (e.ambiguous ? 1 : 0);
        return {
          status: 'processing',
          pending: {
            step: 'broadcast',
            ref: String(e.ambiguous ? i + 1 : i),
            data: {
              components: JSON.stringify(components),
              sent: String(acc.sent),
              failed: String(acc.failed),
              unconfirmed: String(unconfirmed),
              ...(acc.first ? { first: acc.first } : {}),
            },
          },
          retryInMs: e.retryAfterMs ?? 60_000,
        };
      }
      throw e;
    }
  }
  if (!acc.first) {
    if (acc.unconfirmed)
      throw new ConnectorError(P, 'network', `delivery unconfirmed for ${acc.unconfirmed} recipient(s)`, {
        ambiguous: true,
      });
    throw new ConnectorError(P, 'validation', `no message accepted (${acc.failed} rejected)`);
  }
  return {
    status: 'published',
    externalId: acc.first,
    detail: { sent: acc.sent, failed: acc.failed, unconfirmed: acc.unconfirmed ?? 0 },
  };
}

export const whatsapp: Connector = {
  id: P,
  displayName: 'WhatsApp Business',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  capabilities: {
    formats: ['template', 'handoff'],
    maxMedia: 1,
    altText: false,
    firstComment: false,
    auditGated: false,
    idempotentLookup: false,
  },

  authorizeUrl: (state, challenge, app) => facebookAuthorizeUrl(SCOPES, state, challenge, app),

  async exchangeCode(code, verifier, ctx) {
    const user = await facebookUserToken(P, code, verifier, ctx);
    const appToken = `${ctx.app.clientId}|${ctx.app.clientSecret}`;
    const dbg = await call<{ data: { granular_scopes?: { scope: string; target_ids?: string[] }[] } }>(
      P,
      ctx,
      `${GRAPH}/debug_token?input_token=${encodeURIComponent(user.access_token)}`,
      { headers: { authorization: `Bearer ${appToken}` }, classify: classifyMeta },
    );
    const wabas =
      dbg.data.data.granular_scopes?.find((g) => g.scope === 'whatsapp_business_management')?.target_ids ??
      [];
    const out: ConnectedAccount[] = [];
    for (const waba of wabas) {
      const r = await graph<{ data: { id: string; display_phone_number: string; verified_name: string }[] }>(
        P,
        ctx,
        `/${waba}/phone_numbers?fields=id,display_phone_number,verified_name`,
        user.access_token,
      );
      for (const n of r.data.data) {
        out.push({
          name: n.verified_name,
          handle: n.display_phone_number,
          auth: {
            accessToken: user.access_token,
            externalAccountId: n.id,
            scopes: [...SCOPES],
            extra: { wabaId: waba },
          },
        });
      }
    }
    return out;
  },

  adapt: (master, options) => {
    const p = defaultAdapt(P, master, options, () => 'template');
    if (options?.handoff) p.format = 'handoff';
    return p;
  },

  validate,

  async publish(post, auth, ctx) {
    assertPublishable(post, validate(post));
    if (post.format === 'handoff') {
      const target = opt<string>(post, 'handoff') === 'channel' ? 'whatsapp_channel' : 'whatsapp_status';
      return { status: 'handoff', instructions: target, deepLink: 'https://wa.me/' };
    }
    const media = post.media[0];
    const components: Record<string, unknown>[] = [];
    if (media) {
      const type = media.kind === 'video' ? 'video' : 'image';
      components.push({ type: 'header', parameters: [{ type, [type]: { link: media.url } }] });
    }
    const params = opt<string[]>(post, 'bodyParams') ?? [];
    if (params.length)
      components.push({ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) });

    return broadcast(post, auth, ctx, components, 0, { sent: 0, failed: 0 });
  },

  /** A broadcast interrupted by a rate limit or outage continues from where it stopped: nobody gets it twice. */
  async resume(pending, auth, ctx, post) {
    const d = pending.data ?? {};
    return broadcast(
      post,
      auth,
      ctx,
      JSON.parse(d.components ?? '[]') as Record<string, unknown>[],
      Number(pending.ref),
      {
        first: d.first,
        sent: Number(d.sent ?? 0),
        failed: Number(d.failed ?? 0),
        unconfirmed: Number(d.unconfirmed ?? 0),
      },
    );
  },

  health: (auth, ctx) =>
    probeHealth(() => graph(P, ctx, `/${auth.externalAccountId}?fields=id,quality_rating`, auth.accessToken)),
};
