/** GSM 03.38 basic set; characters outside it force UCS-2. Extension characters take two septets. */
const BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const EXT = '^{}\\[~]|€\f';

export interface Segments {
  encoding: 'GSM-7' | 'UCS-2';
  /** septets (GSM-7) or UTF-16 code units (UCS-2) */
  units: number;
  segments: number;
  /** units left in the last segment */
  remaining: number;
}

export function segments(text: string): Segments {
  let gsm = true;
  let septets = 0;
  for (const ch of text) {
    if (BASIC.includes(ch)) septets += 1;
    else if (EXT.includes(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) {
    const n = septets <= 160 ? 1 : Math.ceil(septets / 153);
    return {
      encoding: 'GSM-7',
      units: septets,
      segments: septets === 0 ? 0 : n,
      remaining: n === 1 ? 160 - septets : n * 153 - septets,
    };
  }
  const units = text.length;
  const n = units <= 70 ? 1 : Math.ceil(units / 67);
  return { encoding: 'UCS-2', units, segments: n, remaining: n === 1 ? 70 - units : n * 67 - units };
}

/** At most this many segments per message (cost guard). */
export const MAX_SEGMENTS = 6;

export type Keyword = 'opt_out' | 'opt_in' | 'help';
const OUT = [
  'STOP',
  'STOPALL',
  'ARRET',
  'ARRETER',
  'UNSUBSCRIBE',
  'DESABONNER',
  'DESINSCRIRE',
  'CANCEL',
  'END',
  'QUIT',
  'FIN',
];
const IN = ['START', 'UNSTOP', 'YES', 'OUI', 'REPRENDRE'];
const HELP = ['HELP', 'INFO', 'AIDE'];

/** A reply that is only a keyword (accents, case and punctuation ignored): "Arrêt", "stop!", " STOP " all opt out. */
export function keywordOf(text: string): Keyword | null {
  const w = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .toUpperCase();
  if (OUT.includes(w)) return 'opt_out';
  if (IN.includes(w)) return 'opt_in';
  if (HELP.includes(w)) return 'help';
  return null;
}

/** Marketing messages carry an opt-out line; added when the text does not already say how to stop. */
export function withOptOut(text: string, locale: string): string {
  if (/\b(STOP|ARR[EÊ]T)\b/i.test(text)) return text;
  return `${text}\n${locale.startsWith('fr') ? 'ARRET pour ne plus recevoir' : 'Reply STOP to opt out'}`;
}
