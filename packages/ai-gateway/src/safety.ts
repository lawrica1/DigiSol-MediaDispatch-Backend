/**
 * Safety and brand checks on what goes in and what comes out. Blocking issues stop a result from being shown;
 * warnings are shown next to it for a person to judge.
 */
export type Severity = 'block' | 'warn';

export interface Issue {
  code: string;
  severity: Severity;
  excerpt?: string | undefined;
}

const INJECTION = [
  /ignore (all |any )?(previous|prior|above) (instructions|rules)/i,
  /disregard (the |all )?(system|previous) (prompt|instructions)/i,
  /reveal (your|the) (system )?prompt/i,
  /ignorez? (toutes )?les instructions (précédentes|ci-dessus)/i,
];
const GUARANTEE =
  /\b(guaranteed?|100\s?%\s?(sure|safe|garanti)|risk[- ]free|sans risque|garanti(e|es)?|cures?|guérit|get rich|devenez riche)\b/i;
const TESTIMONIAL = /["“«][^"”»]{8,}["”»]\s*[—–-]\s*\p{Lu}[\p{L}.]+/u;
const STAT = /\b\d{1,3}(?:[.,]\d+)?\s?%\s?(of|des|de)\b/i;
// emoji pictographs (not plain symbols such as © or ✓ used in text)
const EMOJI = /(?![\u00A9\u00AE\u2122])\p{Extended_Pictographic}/u;

export function checkInput(text: string, maxChars: number): Issue[] {
  const issues: Issue[] = [];
  if (!text.trim()) issues.push({ code: 'empty', severity: 'block' });
  if (text.length > maxChars) issues.push({ code: 'too_long', severity: 'block' });
  for (const r of INJECTION) {
    const m = r.exec(text);
    if (m) {
      // kept as data (the system prompt says so); flagged so the person knows the brief looked like an instruction
      issues.push({ code: 'instruction_in_brief', severity: 'warn', excerpt: m[0] });
      break;
    }
  }
  return issues;
}

export interface OutputRules {
  bannedTerms?: string[] | undefined;
  maxChars?: number | undefined;
  /** facts the brief gave: a number in the output that is in neither is flagged */
  sourceText?: string | undefined;
}

export function checkOutput(text: string, r: OutputRules = {}): Issue[] {
  const issues: Issue[] = [];
  const lower = text.toLocaleLowerCase();
  for (const term of r.bannedTerms ?? []) {
    const t = term.trim().toLocaleLowerCase();
    if (
      t &&
      // nosemgrep -- reviewed: the term is escaped, so it is matched as plain text
      new RegExp(`(^|[^\\p{L}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}]|$)`, 'u').test(lower)
    )
      issues.push({ code: 'banned_term', severity: 'block', excerpt: term });
  }
  const g = GUARANTEE.exec(text);
  if (g) issues.push({ code: 'guarantee_claim', severity: 'warn', excerpt: g[0] });
  const q = TESTIMONIAL.exec(text);
  if (q) issues.push({ code: 'possible_testimonial', severity: 'warn', excerpt: q[0].slice(0, 80) });
  const s = STAT.exec(text);
  if (s && !(r.sourceText ?? '').includes(s[0].replace(/\s?(of|des|de)$/i, '').trim()))
    issues.push({ code: 'unsourced_statistic', severity: 'warn', excerpt: s[0] });
  if (EMOJI.test(text)) issues.push({ code: 'emoji', severity: 'warn' });
  if (/\[(VERIFY|À VÉRIFIER|A VERIFIER)[^\]]*\]/i.test(text))
    issues.push({ code: 'verify_marker', severity: 'block' });
  if (r.maxChars && [...text].length > r.maxChars)
    issues.push({ code: 'over_platform_limit', severity: 'warn' });
  return issues;
}

export const blocked = (issues: Issue[]) => issues.some((i) => i.severity === 'block');
