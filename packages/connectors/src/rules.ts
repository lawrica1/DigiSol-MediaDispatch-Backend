/** Generic checks of an adapted post against a platform's limits. Connectors add their own rules on top. */
import { LIMITS, type ImageRule, type VideoRule } from './limits.js';
import { codePoints, hashtags, mentions, xWeightedLength } from './text.js';
import type { AdaptedPost, FixAction, Issue, MediaItem, PlatformId, Severity } from './types.js';

export const PLATFORM_NAMES: Record<PlatformId, string> = {
  facebook: 'Facebook',
  instagram: 'Instagram',
  whatsapp: 'WhatsApp',
  x: 'X',
  tiktok: 'TikTok',
  linkedin: 'LinkedIn',
  youtube: 'YouTube',
  threads: 'Threads',
  pinterest: 'Pinterest',
  telegram: 'Telegram',
  google_business: 'Google Business Profile',
};

export function issue(
  code: string,
  severity: Severity,
  field: string,
  en: string,
  fr: string,
  extra: { params?: Issue['params']; fix?: FixAction['id']; source?: string } = {},
): Issue {
  const i: Issue = { code, severity, field, message: { en, fr } };
  if (extra.params) i.params = extra.params;
  if (extra.fix) i.fix = { id: extra.fix };
  if (extra.source) i.source = extra.source;
  return i;
}

const mb = (b: number) => `${Math.round((b / 1024 / 1024) * 10) / 10} MB`;
const secs = (s: number) => (s >= 60 ? `${Math.round((s / 60) * 10) / 10} min` : `${s} s`);
const ratio = (r: number) =>
  r >= 1 ? `${Math.round(r * 100) / 100}:1` : `1:${Math.round((1 / r) * 100) / 100}`;

export function measureBody(platform: PlatformId, body: string): number {
  return LIMITS[platform].text.measure === 'x' ? xWeightedLength(body) : codePoints(body);
}

export function bodyLimit(post: AdaptedPost): number {
  const t = LIMITS[post.platform].text;
  return post.media.length > 0 && t.maxWithMedia ? t.maxWithMedia : t.max;
}

export function checkLimits(post: AdaptedPost): Issue[] {
  const L = LIMITS[post.platform];
  const name = PLATFORM_NAMES[post.platform];
  const src = L.sources[0];
  const out: Issue[] = [];

  const max = bodyLimit(post);
  const len = measureBody(post.platform, post.body);
  if (len > max) {
    out.push(
      issue(
        'body_too_long',
        'blocker',
        'body',
        `${name} allows ${max} characters here; this text has ${len}.`,
        `${name} accepte ${max} caractères ici ; ce texte en compte ${len}.`,
        { params: { max, len }, fix: 'truncate_body', source: src },
      ),
    );
  }

  if (L.title) {
    const t = (post.title ?? '').trim();
    if (L.title.required && !t) {
      out.push(
        issue('title_required', 'blocker', 'title', `${name} needs a title.`, `${name} exige un titre.`, {
          fix: 'title_from_body',
          source: src,
        }),
      );
    } else if (codePoints(t) > L.title.max) {
      out.push(
        issue(
          'title_too_long',
          'blocker',
          'title',
          `${name} titles can have ${L.title.max} characters at most.`,
          `Les titres ${name} font ${L.title.max} caractères au maximum.`,
          { params: { max: L.title.max }, source: src },
        ),
      );
    }
  }

  if (L.hashtags !== undefined) {
    const n = hashtags(post.body).length;
    if (n > L.hashtags)
      out.push(
        issue(
          'too_many_hashtags',
          'blocker',
          'body',
          `${name} allows ${L.hashtags} hashtags; this post has ${n}.`,
          `${name} accepte ${L.hashtags} hashtags ; ce post en a ${n}.`,
          { params: { max: L.hashtags, n }, fix: 'trim_hashtags', source: src },
        ),
      );
  }
  if (L.mentions !== undefined) {
    const n = mentions(post.body).length;
    if (n > L.mentions)
      out.push(
        issue(
          'too_many_mentions',
          'blocker',
          'body',
          `${name} allows ${L.mentions} @mentions; this post has ${n}.`,
          `${name} accepte ${L.mentions} mentions @ ; ce post en a ${n}.`,
          { params: { max: L.mentions, n }, fix: 'trim_mentions', source: src },
        ),
      );
  }

  const m = L.media;
  if (post.media.length < m.min) {
    out.push(
      issue(
        'media_required',
        'blocker',
        'media',
        `${name} needs at least ${m.min} photo or video.`,
        `${name} exige au moins ${m.min} photo ou vidéo.`,
        { params: { min: m.min }, source: src },
      ),
    );
  }
  if (post.media.length > m.max) {
    out.push(
      issue(
        'too_many_media',
        'blocker',
        'media',
        `${name} takes ${m.max} media item(s) at most; ${post.media.length} are attached.`,
        `${name} accepte ${m.max} média(s) au maximum ; ${post.media.length} sont joints.`,
        { params: { max: m.max, n: post.media.length }, fix: 'drop_extra_media', source: src },
      ),
    );
  }
  const kinds = new Set(post.media.map((x) => x.kind));
  if (!m.mixed && kinds.size > 1) {
    out.push(
      issue(
        'media_mixed',
        'blocker',
        'media',
        `${name} cannot mix photos and videos in one post.`,
        `${name} ne mélange pas photos et vidéos dans une publication.`,
        { source: src },
      ),
    );
  }

  post.media.forEach((item, i) => out.push(...checkMedia(post, item, i)));
  return out;
}

function checkMedia(post: AdaptedPost, item: MediaItem, i: number): Issue[] {
  const L = LIMITS[post.platform];
  const name = PLATFORM_NAMES[post.platform];
  const src = L.sources[0];
  const field = `media.${i}`;
  const out: Issue[] = [];
  const n = i + 1;

  if (item.isPlaceholder) {
    out.push(
      issue(
        'placeholder_media',
        'blocker',
        field,
        `Media ${n} is a placeholder photo. Replace it with a real, consented photo before publishing.`,
        `Le média ${n} est une photo provisoire. Remplacez-la par une vraie photo autorisée avant de publier.`,
      ),
    );
  }
  if (item.kind === 'image' && !item.altText?.trim() && post.platform !== 'whatsapp') {
    out.push(
      issue(
        'alt_text_missing',
        'tip',
        field,
        `Add alt text to media ${n} so people using screen readers (and search) understand it.`,
        `Ajoutez un texte alternatif au média ${n} pour les lecteurs d’écran (et la recherche).`,
      ),
    );
  }

  const rule: ImageRule | VideoRule | undefined =
    item.kind === 'image'
      ? L.media.image
      : item.kind === 'video'
        ? (L.media.videoByFormat?.[post.format] ?? L.media.video)
        : undefined;
  if (!rule) {
    out.push(
      issue(
        'media_kind_unsupported',
        'blocker',
        field,
        `${name} does not accept ${item.kind === 'image' ? 'photos' : item.kind === 'video' ? 'videos' : 'documents'} here.`,
        `${name} n’accepte pas ${item.kind === 'image' ? 'les photos' : item.kind === 'video' ? 'les vidéos' : 'les documents'} ici.`,
        { source: src },
      ),
    );
    return out;
  }
  if (!rule.mimes.includes(item.mime)) {
    const allowed = rule.mimes.map((x) => x.split('/')[1]!.toUpperCase()).join(', ');
    out.push(
      issue(
        'media_type_unsupported',
        'blocker',
        field,
        `Media ${n} is ${item.mime}; ${name} accepts ${allowed}. Export it again from Creative Studio in a supported format.`,
        `Le média ${n} est au format ${item.mime} ; ${name} accepte ${allowed}. Réexportez-le depuis Creative Studio.`,
        { params: { mime: item.mime, allowed }, source: src },
      ),
    );
  }
  if (item.bytes > rule.maxBytes) {
    out.push(
      issue(
        'media_too_large',
        'blocker',
        field,
        `Media ${n} is ${mb(item.bytes)}; ${name} accepts up to ${mb(rule.maxBytes)}. Use a Lite export.`,
        `Le média ${n} pèse ${mb(item.bytes)} ; ${name} accepte ${mb(rule.maxBytes)} au maximum. Utilisez un export Lite.`,
        { params: { bytes: item.bytes, max: rule.maxBytes }, source: src },
      ),
    );
  }
  if ('minBytes' in rule && rule.minBytes && item.bytes < rule.minBytes) {
    out.push(
      issue(
        'media_too_small_file',
        'blocker',
        field,
        `Media ${n} is smaller than ${name}'s minimum file size.`,
        `Le média ${n} est plus petit que la taille minimale de ${name}.`,
        { source: src },
      ),
    );
  }

  const { width: w, height: h } = item;
  if (w && h) {
    const ar = w / h;
    if ((rule.minWidth && w < rule.minWidth) || (rule.minHeight && h < rule.minHeight)) {
      out.push(
        issue(
          'media_resolution_low',
          'blocker',
          field,
          `Media ${n} is ${w}×${h}; ${name} needs at least ${rule.minWidth ?? 0}×${rule.minHeight ?? 0}.`,
          `Le média ${n} fait ${w}×${h} ; ${name} exige au moins ${rule.minWidth ?? 0}×${rule.minHeight ?? 0}.`,
          { params: { w, h }, source: src },
        ),
      );
    }
    if ((rule.minAspect && ar < rule.minAspect - 0.005) || (rule.maxAspect && ar > rule.maxAspect + 0.005)) {
      out.push(
        issue(
          'media_aspect',
          'blocker',
          field,
          `Media ${n} has aspect ratio ${ratio(ar)}; ${name} accepts ${ratio(rule.minAspect ?? 0.01)} to ${ratio(rule.maxAspect ?? 100)}. Use “Get all sizes” in Creative Studio.`,
          `Le média ${n} a un ratio ${ratio(ar)} ; ${name} accepte de ${ratio(rule.minAspect ?? 0.01)} à ${ratio(rule.maxAspect ?? 100)}. Utilisez « Toutes les tailles » dans Creative Studio.`,
          { params: { ratio: Math.round(ar * 1000) / 1000 }, source: src },
        ),
      );
    }
    if ('maxPixels' in rule && rule.maxPixels && w * h > rule.maxPixels) {
      out.push(
        issue(
          'media_too_many_pixels',
          'blocker',
          field,
          `Media ${n} has too many pixels for ${name}.`,
          `Le média ${n} a trop de pixels pour ${name}.`,
          {
            source: src,
          },
        ),
      );
    }
    if ('maxSumWH' in rule && rule.maxSumWH && w + h > rule.maxSumWH) {
      out.push(
        issue(
          'media_dimensions_sum',
          'blocker',
          field,
          `Media ${n}: width plus height must not exceed ${rule.maxSumWH} on ${name}.`,
          `Média ${n} : largeur plus hauteur ne doit pas dépasser ${rule.maxSumWH} sur ${name}.`,
          { source: src },
        ),
      );
    }
    if ('softMaxLongEdge' in rule && rule.softMaxLongEdge && Math.max(w, h) > rule.softMaxLongEdge) {
      out.push(
        issue(
          'media_resolution_high',
          'warning',
          field,
          `Media ${n} is larger than ${name} recommends (${rule.softMaxLongEdge}px long edge). It may be rejected or recompressed.`,
          `Le média ${n} dépasse la taille conseillée par ${name} (${rule.softMaxLongEdge} px). Il peut être refusé ou recompressé.`,
          { source: src },
        ),
      );
    }
  } else {
    out.push(
      issue(
        'media_dimensions_unknown',
        'warning',
        field,
        `The size of media ${n} is not known yet, so ${name}'s size rules could not be checked.`,
        `Les dimensions du média ${n} sont inconnues ; les règles de ${name} n’ont pas pu être vérifiées.`,
      ),
    );
  }

  if (item.kind === 'video' && 'minSec' in rule) {
    const d = item.durationMs === undefined ? undefined : item.durationMs / 1000;
    if (d === undefined) {
      out.push(
        issue(
          'video_duration_unknown',
          'warning',
          field,
          `The length of video ${n} is not known yet.`,
          `La durée de la vidéo ${n} est inconnue.`,
        ),
      );
    } else if (d < rule.minSec || d > rule.maxSec) {
      out.push(
        issue(
          'video_duration',
          'blocker',
          field,
          `Video ${n} lasts ${secs(Math.round(d * 10) / 10)}; ${name} accepts ${secs(rule.minSec)} to ${secs(rule.maxSec)}.`,
          `La vidéo ${n} dure ${secs(Math.round(d * 10) / 10)} ; ${name} accepte de ${secs(rule.minSec)} à ${secs(rule.maxSec)}.`,
          { params: { sec: d, min: rule.minSec, max: rule.maxSec }, source: src },
        ),
      );
    }
    if (
      item.fps !== undefined &&
      ((rule.minFps && item.fps < rule.minFps) || (rule.maxFps && item.fps > rule.maxFps))
    ) {
      out.push(
        issue(
          'video_fps',
          'blocker',
          field,
          `Video ${n} runs at ${item.fps} fps; ${name} accepts ${rule.minFps ?? 1}–${rule.maxFps ?? 120} fps.`,
          `La vidéo ${n} est à ${item.fps} i/s ; ${name} accepte ${rule.minFps ?? 1} à ${rule.maxFps ?? 120} i/s.`,
          { params: { fps: item.fps }, source: src },
        ),
      );
    }
  }
  return out;
}
