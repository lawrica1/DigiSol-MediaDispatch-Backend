import { assertPublishable, defaultAdapt, opt, probeHealth, sameText, validateWith } from '../base.js';
import { ConnectorError, kindFromStatus, retryAfterFrom } from '../errors.js';
import { redactUrl } from '../http.js';
import { issue } from '../rules.js';
import { firstLine, hashtags } from '../text.js';
import type { AdaptedPost, Connector, Issue } from '../types.js';
import { gcall, googleAuthorizeUrl, googleRefresh, googleToken } from './google.js';

const P = 'youtube' as const;
const API = 'https://www.googleapis.com/youtube/v3';
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
] as const;
/** Resumable upload chunks must be multiples of 256 KiB. */
const CHUNK = 32 * 256 * 1024;

function validate(post: AdaptedPost): Issue[] {
  return validateWith(post, (p) => {
    const out: Issue[] = [];
    if (typeof p.options.madeForKids !== 'boolean') {
      out.push(
        issue(
          'yt_made_for_kids',
          'blocker',
          'options.madeForKids',
          'Say whether this video is made for kids (YouTube and COPPA require it on every upload).',
          'Indiquez si la vidéo est destinée aux enfants (YouTube l’exige pour chaque envoi).',
        ),
      );
    }
    if (typeof p.options.paidPlacement !== 'boolean') {
      out.push(
        issue(
          'yt_paid_placement',
          'blocker',
          'options.paidPlacement',
          'Say whether the video contains paid product placement.',
          'Indiquez si la vidéo contient un placement de produit payant.',
        ),
      );
    }
    if (!['public', 'unlisted', 'private'].includes(String(p.options.privacy))) {
      out.push(
        issue(
          'yt_privacy',
          'blocker',
          'options.privacy',
          'Choose public, unlisted or private.',
          'Choisissez public, non répertorié ou privé.',
        ),
      );
    }
    if (Buffer.byteLength(p.body, 'utf8') > 5000) {
      out.push(
        issue(
          'yt_description_bytes',
          'blocker',
          'body',
          'YouTube descriptions can be 5,000 bytes at most (accented letters count double).',
          'Les descriptions YouTube font 5 000 octets au maximum (les lettres accentuées comptent double).',
          { fix: 'truncate_body' },
        ),
      );
    }
    if (/[<>]/.test(p.title ?? '') || /[<>]/.test(p.body)) {
      out.push(
        issue(
          'yt_angle_brackets',
          'blocker',
          'title',
          'YouTube does not accept < or > in titles or descriptions.',
          'YouTube n’accepte pas < ou > dans les titres et descriptions.',
        ),
      );
    }
    return out;
  });
}

export const youtube: Connector = {
  id: P,
  displayName: 'YouTube',
  connectFlow: 'oauth',
  requiredScopes: SCOPES,
  capabilities: {
    formats: ['video'],
    maxMedia: 1,
    altText: false,
    firstComment: false,
    auditGated: true,
    idempotentLookup: true,
  },

  authorizeUrl: (state, challenge, app) => googleAuthorizeUrl(SCOPES, state, challenge, app),

  async exchangeCode(code, verifier, ctx) {
    const t = await googleToken(P, code, verifier, ctx);
    const r = await gcall<{
      items?: {
        id: string;
        snippet: { title: string; customUrl?: string; thumbnails?: { default?: { url: string } } };
      }[];
    }>(P, ctx, `${API}/channels?part=snippet&mine=true`, t.accessToken);
    return (r.data.items ?? []).map((c) => ({
      name: c.snippet.title,
      handle: c.snippet.customUrl,
      avatarUrl: c.snippet.thumbnails?.default?.url,
      auth: { ...t, externalAccountId: c.id },
    }));
  },

  refresh: (auth, ctx) => googleRefresh(P, auth, ctx),

  adapt: (master, options) => {
    const p = defaultAdapt(P, master, options, () => 'video');
    p.title ??= firstLine(master.body).slice(0, 100);
    return p;
  },

  validate,

  async publish(post, auth, ctx) {
    assertPublishable(post, validate(post));
    const video = post.media[0]!;
    const meta = {
      snippet: {
        title: post.title,
        description: post.body,
        tags: hashtags(post.body).slice(0, 30),
        categoryId: String(post.options.categoryId ?? '22'),
        ...(post.options.language ? { defaultLanguage: post.options.language } : {}),
      },
      status: {
        privacyStatus: post.options.privacy,
        selfDeclaredMadeForKids: post.options.madeForKids,
        containsSyntheticMedia: !!opt<boolean>(post, 'aiGenerated'),
      },
      paidProductPlacementDetails: { hasPaidProductPlacement: post.options.paidPlacement },
    };
    const start = await gcall<unknown>(
      P,
      ctx,
      'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status,paidProductPlacementDetails',
      auth.accessToken,
      {
        json: meta,
        headers: { 'x-upload-content-length': String(video.bytes), 'x-upload-content-type': video.mime },
      },
    );
    const session = start.headers.get('location');
    if (!session) throw new ConnectorError(P, 'platform', 'no resumable session URL returned');

    let offset = 0;
    let result: { id: string } | undefined;
    for await (const chunk of ctx.media.chunks(video, CHUNK)) {
      const end = offset + chunk.byteLength - 1;
      let res: Response;
      try {
        res = await ctx.fetch(session, {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${auth.accessToken}`,
            'content-range': `bytes ${offset}-${end}/${video.bytes}`,
          },
          body: chunk as Uint8Array<ArrayBuffer>,
          redirect: 'manual',
          signal: AbortSignal.timeout(120_000),
        });
      } catch (e) {
        throw new ConnectorError(P, 'network', `upload chunk at ${offset}: ${(e as Error).message}`, {
          ambiguous: true,
        });
      }
      if (res.status === 308) {
        offset = end + 1;
        await res.arrayBuffer();
        continue;
      }
      if (res.ok) {
        result = (await res.json()) as { id: string };
        break;
      }
      const body = await res.text();
      throw new ConnectorError(
        P,
        kindFromStatus(res.status),
        `PUT ${redactUrl(session)} → ${res.status}: ${body.slice(0, 200)}`,
        {
          httpStatus: res.status,
          retryAfterMs: retryAfterFrom(res.headers),
        },
      );
    }
    if (!result)
      throw new ConnectorError(P, 'platform', 'upload ended without a video resource', { ambiguous: true });
    return { status: 'published', externalId: result.id, url: `https://youtu.be/${result.id}` };
  },

  /** Uses the uploads playlist (2 quota units) rather than search (100 units). */
  async findExisting(post, auth, since, ctx) {
    const ch = await gcall<{ items: { contentDetails: { relatedPlaylists: { uploads: string } } }[] }>(
      P,
      ctx,
      `${API}/channels?part=contentDetails&mine=true`,
      auth.accessToken,
    );
    const uploads = ch.data.items[0]?.contentDetails.relatedPlaylists.uploads;
    if (!uploads) return null;
    const r = await gcall<{
      items: { snippet: { title: string; publishedAt: string; resourceId: { videoId: string } } }[];
    }>(P, ctx, `${API}/playlistItems?part=snippet&maxResults=5&playlistId=${uploads}`, auth.accessToken);
    const hit = r.data.items.find(
      (i) =>
        Date.parse(i.snippet.publishedAt) >= since.getTime() - 60_000 &&
        sameText(i.snippet.title, post.title),
    );
    return hit
      ? {
          externalId: hit.snippet.resourceId.videoId,
          url: `https://youtu.be/${hit.snippet.resourceId.videoId}`,
        }
      : null;
  },

  health: (auth, ctx) =>
    probeHealth(() => gcall(P, ctx, `${API}/channels?part=id&mine=true`, auth.accessToken)),
};
