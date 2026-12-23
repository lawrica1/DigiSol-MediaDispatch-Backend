/** Auto-fixes: pure functions from a post to a corrected post. Every fix is shown to the user before saving. */
import {
  bodyLimit,
  firstLine,
  keepHashtags,
  keepMentions,
  LIMITS,
  measureBody,
  truncate,
  urls,
  type AdaptedPost,
  type FixAction,
} from '@md/connectors';

export function applyFix(post: AdaptedPost, fix: FixAction['id']): AdaptedPost {
  const L = LIMITS[post.platform];
  const next: AdaptedPost = { ...post, options: { ...post.options }, media: [...post.media] };
  switch (fix) {
    case 'truncate_body': {
      const max = post.platform === 'youtube' ? Math.min(bodyLimit(post), 5000) : bodyLimit(post);
      let body = truncate(post.body, max, (t) => measureBody(post.platform, t));
      if (post.platform === 'youtube')
        while (Buffer.byteLength(body, 'utf8') > 5000) body = truncate(body, [...body].length - 50);
      next.body = body;
      break;
    }
    case 'trim_hashtags':
      next.body = keepHashtags(post.body, L.hashtags ?? 30);
      break;
    case 'trim_mentions':
      next.body = keepMentions(post.body, L.mentions ?? 20);
      break;
    case 'drop_extra_media':
      next.media = post.media.slice(0, L.media.max);
      break;
    case 'title_from_body':
      next.title = truncate(firstLine(post.body), L.title?.max ?? 100);
      break;
    case 'remove_link': {
      let body = post.body;
      for (const u of urls(body)) body = body.replace(u, '');
      next.body = body
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      delete next.link;
      break;
    }
    case 'switch_to_inbox':
      next.options.mode = 'inbox';
      break;
  }
  return next;
}

export function fixLabel(fix: FixAction['id']): { en: string; fr: string } {
  const L: Record<FixAction['id'], { en: string; fr: string }> = {
    truncate_body: { en: 'Shorten the text', fr: 'Raccourcir le texte' },
    trim_hashtags: { en: 'Keep the allowed number of hashtags', fr: 'Garder le nombre autorisé de hashtags' },
    trim_mentions: { en: 'Keep the allowed number of mentions', fr: 'Garder le nombre autorisé de mentions' },
    drop_extra_media: { en: 'Remove the extra media', fr: 'Retirer les médias en trop' },
    title_from_body: { en: 'Use the first line as the title', fr: 'Utiliser la première ligne comme titre' },
    remove_link: { en: 'Remove the link', fr: 'Retirer le lien' },
    switch_to_inbox: { en: 'Send to the TikTok inbox as a draft', fr: 'Envoyer en brouillon dans TikTok' },
  };
  return L[fix];
}
