/**
 * Preflight (SDD): every platform version is checked before it can be scheduled or published.
 * Platform rules come from the connector; this engine adds the checks that need workspace context:
 * channel token and permissions, quotas, X budget, brand banned words, ad-policy risk words, links,
 * duplicates and timing. Blockers disable Publish; warnings and tips explain and, where possible, offer an
 * Auto-fix.
 *
 * Not in 3.2 (need later modules): spelling and grammar and the SEO score (AI Hub, 3.5); text safe zones and
 * image text contrast (Creative Studio renders, 3.3).
 */
import {
  connector,
  issue,
  PLATFORM_NAMES,
  urls,
  type AdaptedPost,
  type ChannelHealth,
  type Issue,
} from '@md/connectors';

export interface ChannelState {
  health: ChannelHealth;
  /** ISO time the token stops working, if the platform says. */
  tokenExpiresAt?: string | null;
  scopes?: string[];
}

export interface PreflightContext {
  channel: ChannelState;
  /** Posts already made in the platform's window vs. the planning budget. */
  quota?: { used: number; max: number; window: string };
  /** X monthly spend so far and the tenant's cap (USD). */
  xBudget?: { spentUsd: number; capUsd: number };
  brand?: { bannedWords: string[] };
  /** Texts sent on this channel in the last 30 days. */
  recentBodies?: string[];
  /** When the post will go out (now if absent). */
  runAt?: Date;
  now?: Date;
  /** AI helped write or make the content: platforms that ask for disclosure get a tip. */
  aiAssisted?: boolean;
}

export interface PreflightResult {
  platform: AdaptedPost['platform'];
  ok: boolean;
  issues: Issue[];
  counts: { blocker: number; warning: number; tip: number };
}

const DAY = 86_400_000;

/** Words that often trigger ad and community-policy review (health, money, before/after), EN and FR. */
const POLICY_RISK: { re: RegExp; en: string; fr: string }[] = [
  {
    re: /\b(cures?|guéri[rt]?|miracle|heals?)\b/iu,
    en: 'health or cure claim',
    fr: 'allégation de santé ou de guérison',
  },
  {
    re: /\b(lose|perdre)\s+\d+\s*(kg|kilos?|lbs?)\b/iu,
    en: 'weight-loss promise',
    fr: 'promesse de perte de poids',
  },
  {
    re: /\b(guaranteed|garanti[es]?)\s+(returns?|income|profits?|revenus?|gains?|bénéfices?)\b/iu,
    en: 'financial promise',
    fr: 'promesse financière',
  },
  {
    re: /\b(get rich|devenez riche|double your money|doublez votre argent)\b/iu,
    en: 'financial promise',
    fr: 'promesse financière',
  },
  {
    re: /\b(before and after|avant[- ]après|avant et après)\b/iu,
    en: 'before/after comparison',
    fr: 'comparaison avant/après',
  },
];

function words(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2),
  );
}

/** Jaccard similarity of word sets: 1 = same words. */
export function similarity(a: string, b: string): number {
  const A = words(a);
  const B = words(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

function channelIssues(post: AdaptedPost, ctx: PreflightContext, now: Date, runAt: Date): Issue[] {
  const name = PLATFORM_NAMES[post.platform];
  const c = ctx.channel;
  const out: Issue[] = [];
  switch (c.health) {
    case 'reconnect_needed':
      out.push(
        issue(
          'channel_reconnect',
          'blocker',
          'channel',
          `The ${name} connection has expired or was revoked. Reconnect it in Channels.`,
          `La connexion ${name} a expiré ou a été révoquée. Reconnectez-la dans Canaux.`,
        ),
      );
      break;
    case 'permission_missing':
      out.push(
        issue(
          'channel_permission',
          'blocker',
          'channel',
          `MediaDispatch lost a ${name} permission it needs to post. Reconnect and accept all permissions.`,
          `MediaDispatch a perdu une autorisation ${name} nécessaire. Reconnectez et acceptez toutes les autorisations.`,
        ),
      );
      break;
    case 'rate_limited':
      out.push(
        issue(
          'channel_rate_limited',
          'warning',
          'channel',
          `${name} is limiting requests right now. The post will wait in the queue and go out when allowed.`,
          `${name} limite les requêtes en ce moment. Le post attendra dans la file et partira dès que possible.`,
        ),
      );
      break;
    case 'platform_outage':
      out.push(
        issue(
          'channel_outage',
          'warning',
          'channel',
          `${name} is having problems. The post will retry automatically.`,
          `${name} rencontre des problèmes. Le post sera réessayé automatiquement.`,
        ),
      );
      break;
    default:
      break;
  }
  if (c.tokenExpiresAt) {
    const exp = Date.parse(c.tokenExpiresAt);
    if (exp <= runAt.getTime()) {
      out.push(
        issue(
          'token_expires_before_run',
          'blocker',
          'channel',
          `The ${name} connection expires before this post is due. Reconnect it first.`,
          `La connexion ${name} expire avant l’heure de ce post. Reconnectez-la d’abord.`,
        ),
      );
    } else if (exp - now.getTime() < 7 * DAY) {
      const days = Math.max(1, Math.ceil((exp - now.getTime()) / DAY));
      out.push(
        issue(
          'token_expiring',
          'warning',
          'channel',
          `The ${name} connection expires in ${days} day(s). Reconnect soon.`,
          `La connexion ${name} expire dans ${days} jour(s). Reconnectez-la bientôt.`,
          { params: { days } },
        ),
      );
    }
  }
  if (c.scopes) {
    const missing = connector(post.platform).requiredScopes.filter((s) => !c.scopes!.includes(s));
    if (missing.length) {
      out.push(
        issue(
          'scope_missing',
          'blocker',
          'channel',
          `${name} permissions missing: ${missing.join(', ')}. Reconnect and accept them.`,
          `Autorisations ${name} manquantes : ${missing.join(', ')}. Reconnectez et acceptez-les.`,
          { params: { missing: missing.join(',') } },
        ),
      );
    }
  }
  return out;
}

export function preflight(post: AdaptedPost, ctx: PreflightContext): PreflightResult {
  const now = ctx.now ?? new Date();
  const runAt = ctx.runAt ?? now;
  const name = PLATFORM_NAMES[post.platform];
  const issues: Issue[] = [
    ...connector(post.platform).validate(post),
    ...channelIssues(post, ctx, now, runAt),
  ];

  if (!post.body.trim() && !post.media.length && post.format !== 'handoff') {
    issues.push(
      issue(
        'empty_post',
        'blocker',
        'body',
        'Write some text or add media.',
        'Écrivez un texte ou ajoutez un média.',
      ),
    );
  }

  if (ctx.quota && ctx.quota.used >= ctx.quota.max) {
    issues.push(
      issue(
        'quota_reached',
        'warning',
        'channel',
        `${name} allows ${ctx.quota.max} posts per ${ctx.quota.window}; this account has used them. The post will wait for the next window.`,
        `${name} autorise ${ctx.quota.max} posts par ${ctx.quota.window} ; ce compte les a utilisés. Le post attendra la prochaine période.`,
        { params: ctx.quota },
      ),
    );
  }

  if (post.platform === 'x' && ctx.xBudget) {
    const cost = urls(post.body).length ? 0.2 : 0.015;
    if (ctx.xBudget.spentUsd + cost > ctx.xBudget.capUsd) {
      issues.push(
        issue(
          'x_budget',
          'blocker',
          'channel',
          `This would pass your monthly X budget ($${ctx.xBudget.capUsd}). Raise the cap in Billing or wait for next month.`,
          `Ceci dépasserait votre budget X mensuel (${ctx.xBudget.capUsd} $). Augmentez le plafond dans Facturation ou attendez le mois prochain.`,
          { params: { capUsd: ctx.xBudget.capUsd } },
        ),
      );
    }
  }

  const text = `${post.title ?? ''}\n${post.body}`;
  for (const w of ctx.brand?.bannedWords ?? []) {
    if (
      w.trim() &&
      // nosemgrep -- reviewed: the word is escaped, so it is matched as plain text
      new RegExp(`(^|[^\\p{L}])${w.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'iu').test(
        text,
      )
    ) {
      issues.push(
        issue(
          'brand_banned_word',
          'blocker',
          'body',
          `“${w}” is on the Brand Kit’s banned list.`,
          `« ${w} » figure dans la liste des mots interdits du Brand Kit.`,
          { params: { word: w } },
        ),
      );
    }
  }

  const risks = new Set(POLICY_RISK.filter((r) => r.re.test(text)).map((r) => `${r.en}|${r.fr}`));
  for (const r of risks) {
    const [en, fr] = r.split('|') as [string, string];
    issues.push(
      issue(
        'policy_risk',
        'warning',
        'body',
        `Possible ${en}: platforms often restrict these. Check the claim can be proven.`,
        `Possible ${fr} : les plateformes les limitent souvent. Vérifiez que l’affirmation est prouvable.`,
        { params: { kind: en } },
      ),
    );
  }

  for (const u of [...urls(post.body), ...(post.link ? [post.link] : [])]) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(u);
    } catch {
      parsed = undefined;
    }
    if (!parsed || !parsed.hostname.includes('.')) {
      issues.push(
        issue(
          'link_malformed',
          'blocker',
          'link',
          `This link is not valid: ${u}`,
          `Ce lien n’est pas valide : ${u}`,
          { params: { url: u } },
        ),
      );
    } else if (parsed.protocol === 'http:') {
      issues.push(
        issue(
          'link_insecure',
          'warning',
          'link',
          `This link is not secure (http). Use https if the site supports it.`,
          `Ce lien n’est pas sécurisé (http). Utilisez https si possible.`,
          { params: { url: u } },
        ),
      );
    }
  }

  const dup = (ctx.recentBodies ?? []).some((b) => similarity(b, post.body) >= 0.9);
  if (dup && post.body.trim().length > 20) {
    issues.push(
      issue(
        'duplicate_recent',
        'warning',
        'body',
        `Almost the same text went to this ${name} account in the last 30 days. Platforms may hide repeated posts.`,
        `Un texte presque identique a été publié sur ce compte ${name} ces 30 derniers jours. Les plateformes masquent souvent les répétitions.`,
      ),
    );
  }

  if (runAt.getTime() < now.getTime() - 60_000) {
    issues.push(
      issue(
        'schedule_past',
        'blocker',
        'schedule',
        'The scheduled time is in the past.',
        'L’heure programmée est passée.',
      ),
    );
  } else if (runAt.getTime() - now.getTime() > 365 * DAY) {
    issues.push(
      issue(
        'schedule_far',
        'warning',
        'schedule',
        'This is scheduled more than a year ahead. Tokens and platform rules may change before then.',
        'Programmé à plus d’un an. Les jetons et règles des plateformes peuvent changer d’ici là.',
      ),
    );
  }

  if (
    ctx.aiAssisted &&
    (post.platform === 'tiktok' || post.platform === 'youtube') &&
    !post.options.aiGenerated
  ) {
    issues.push(
      issue(
        'ai_disclosure',
        'tip',
        'options.aiGenerated',
        `AI helped make this. ${name} asks creators to label realistic AI-generated content.`,
        `L’IA a aidé à le créer. ${name} demande d’indiquer les contenus réalistes générés par IA.`,
      ),
    );
  }

  const counts = { blocker: 0, warning: 0, tip: 0 };
  for (const i of issues) counts[i.severity]++;
  const order = { blocker: 0, warning: 1, tip: 2 } as const;
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  return { platform: post.platform, ok: counts.blocker === 0, issues, counts };
}
