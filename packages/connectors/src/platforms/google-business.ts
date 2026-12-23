import { assertPublishable, defaultAdapt, opt, probeHealth, sameText, validateWith } from '../base.js';
import { ConnectorError } from '../errors.js';
import { issue } from '../rules.js';
import type { AdaptedPost, Connector, ConnectedAccount, Issue } from '../types.js';
import { gcall, googleAuthorizeUrl, googleRefresh, googleToken } from './google.js';

const P = 'google_business' as const;
const SCOPES = ['https://www.googleapis.com/auth/business.manage'] as const;
export const GBP_CTA = ['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL'] as const;

interface DateParts {
  year: number;
  month: number;
  day: number;
}
const toDate = (iso: string): DateParts => {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return { year: y!, month: m!, day: d! };
};

function validate(post: AdaptedPost): Issue[] {
  return validateWith(post, (p) => {
    const out: Issue[] = [];
    const cta = opt<string>(p, 'cta');
    if (cta && !(GBP_CTA as readonly string[]).includes(cta)) {
      out.push(
        issue(
          'gbp_cta',
          'blocker',
          'options.cta',
          'Choose a supported button: Book, Order, Shop, Learn more, Sign up or Call.',
          'Choisissez un bouton pris en charge : Réserver, Commander, Acheter, En savoir plus, S’inscrire ou Appeler.',
        ),
      );
    }
    if (cta && cta !== 'CALL' && !p.link) {
      out.push(
        issue('gbp_cta_link', 'blocker', 'link', 'This button needs a link.', 'Ce bouton exige un lien.'),
      );
    }
    if (p.format === 'event' || p.format === 'offer') {
      if (!p.title?.trim())
        out.push(
          issue(
            'gbp_title',
            'blocker',
            'title',
            'Events and offers need a title.',
            'Les événements et offres exigent un titre.',
          ),
        );
      const s = opt<string>(p, 'startDate');
      const e = opt<string>(p, 'endDate');
      if (!s || !e || e < s)
        out.push(
          issue(
            'gbp_dates',
            'blocker',
            'options.startDate',
            'Set a start and end date (end on or after start).',
            'Indiquez des dates de début et de fin (fin après le début).',
          ),
        );
    }
    return out;
  });
}

export const googleBusiness: Connector = {
  id: P,
  displayName: 'Google Business Profile',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  capabilities: {
    formats: ['update', 'event', 'offer'],
    maxMedia: 1,
    altText: false,
    firstComment: false,
    auditGated: false,
    idempotentLookup: true,
  },

  authorizeUrl: (state, challenge, app) => googleAuthorizeUrl(SCOPES, state, challenge, app),

  async exchangeCode(code, verifier, ctx) {
    const t = await googleToken(P, code, verifier, ctx);
    const accts = await gcall<{ accounts?: { name: string; accountName: string }[] }>(
      P,
      ctx,
      'https://mybusinessaccountmanagement.googleapis.com/v1/accounts',
      t.accessToken,
    );
    const out: ConnectedAccount[] = [];
    for (const a of accts.data.accounts ?? []) {
      const l = await gcall<{
        locations?: { name: string; title: string; storefrontAddress?: { locality?: string } }[];
      }>(
        P,
        ctx,
        `https://mybusinessbusinessinformation.googleapis.com/v1/${a.name}/locations?readMask=name,title,storefrontAddress&pageSize=100`,
        t.accessToken,
      );
      for (const loc of l.data.locations ?? []) {
        out.push({
          name: loc.title,
          handle: loc.storefrontAddress?.locality,
          // v4 localPosts addresses a location as accounts/{a}/locations/{l}
          auth: { ...t, externalAccountId: `${a.name}/${loc.name}` },
        });
      }
    }
    return out;
  },

  refresh: (auth, ctx) => googleRefresh(P, auth, ctx),

  adapt: (master, options) =>
    defaultAdapt(P, master, options, () =>
      options?.topic === 'EVENT' ? 'event' : options?.topic === 'OFFER' ? 'offer' : 'update',
    ),

  validate,

  async publish(post, auth, ctx) {
    assertPublishable(post, validate(post));
    const cta = opt<string>(post, 'cta');
    const body: Record<string, unknown> = {
      languageCode: opt<string>(post, 'language') ?? 'en',
      summary: post.body,
      topicType: post.format === 'event' ? 'EVENT' : post.format === 'offer' ? 'OFFER' : 'STANDARD',
    };
    if (cta)
      body.callToAction = cta === 'CALL' ? { actionType: 'CALL' } : { actionType: cta, url: post.link };
    if (post.media[0]) body.media = [{ mediaFormat: 'PHOTO', sourceUrl: post.media[0].url }];
    if (post.format === 'event' || post.format === 'offer') {
      body.event = {
        title: post.title,
        schedule: {
          startDate: toDate(opt<string>(post, 'startDate')!),
          endDate: toDate(opt<string>(post, 'endDate')!),
        },
      };
    }
    if (post.format === 'offer') {
      body.offer = {
        ...(opt<string>(post, 'couponCode') ? { couponCode: opt<string>(post, 'couponCode') } : {}),
        ...(post.link ? { redeemOnlineUrl: post.link } : {}),
        ...(opt<string>(post, 'terms') ? { termsConditions: opt<string>(post, 'terms') } : {}),
      };
    }
    const r = await gcall<{ name: string; searchUrl?: string; state?: string }>(
      P,
      ctx,
      `https://mybusiness.googleapis.com/v4/${auth.externalAccountId}/localPosts`,
      auth.accessToken,
      {
        json: body,
      },
    );
    if (r.data.state === 'REJECTED')
      throw new ConnectorError(P, 'policy', 'Google rejected the post (content policy)');
    return {
      status: 'published',
      externalId: r.data.name,
      ...(r.data.searchUrl ? { url: r.data.searchUrl } : {}),
    };
  },

  async findExisting(post, auth, since, ctx) {
    const r = await gcall<{
      localPosts?: { name: string; summary?: string; createTime: string; searchUrl?: string }[];
    }>(
      P,
      ctx,
      `https://mybusiness.googleapis.com/v4/${auth.externalAccountId}/localPosts?pageSize=10`,
      auth.accessToken,
    );
    const hit = (r.data.localPosts ?? []).find(
      (p) => Date.parse(p.createTime) >= since.getTime() - 60_000 && sameText(p.summary, post.body),
    );
    return hit ? { externalId: hit.name, ...(hit.searchUrl ? { url: hit.searchUrl } : {}) } : null;
  },

  health: (auth, ctx) =>
    probeHealth(() =>
      gcall(
        P,
        ctx,
        `https://mybusiness.googleapis.com/v4/${auth.externalAccountId}/localPosts?pageSize=1`,
        auth.accessToken,
      ),
    ),
};
