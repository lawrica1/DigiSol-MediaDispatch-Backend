import writeXlsxFile from 'write-excel-file/node';

/**
 * Analytics & Reports: roll-ups and report files. One report model feeds the screen, the XLSX/CSV files and the
 * printable HTML that the worker turns into a PDF with headless Chromium (research D8).
 */

export interface MetricRow {
  day: string; // YYYY-MM-DD
  platform: string;
  name: string;
  value: number;
}

/** Metric names stored by the insight sync (Facebook uses media views since 15 Jun 2026, research F2). */
export const METRICS = [
  'views',
  'reach',
  'engagements',
  'clicks',
  'followers',
  'video_views',
  'spend_minor',
] as const;
export type MetricName = (typeof METRICS)[number];

export interface Totals {
  views: number;
  engagements: number;
  clicks: number;
  followersGained: number;
  engagementRate: number | null;
}

export function totals(rows: MetricRow[]): Totals {
  const sum = (n: string) => rows.filter((r) => r.name === n).reduce((a, r) => a + r.value, 0);
  const views = sum('views');
  const engagements = sum('engagements');
  return {
    views,
    engagements,
    clicks: sum('clicks'),
    followersGained: sum('followers'),
    engagementRate: views > 0 ? engagements / views : null,
  };
}

/** Change against the previous period, as a fraction (null when the previous value is 0). */
export function change(current: number, previous: number): number | null {
  return previous === 0 ? null : (current - previous) / previous;
}

/** Per-day series for one metric, filling missing days with 0 so charts do not skip. */
export function series(
  rows: MetricRow[],
  name: string,
  from: string,
  to: string,
): { day: string; value: number }[] {
  const byDay = new Map<string, number>();
  for (const r of rows) if (r.name === name) byDay.set(r.day, (byDay.get(r.day) ?? 0) + r.value);
  const out: { day: string; value: number }[] = [];
  for (
    let d = new Date(`${from}T00:00:00Z`);
    d.toISOString().slice(0, 10) <= to;
    d = new Date(d.getTime() + 86_400_000)
  ) {
    const day = d.toISOString().slice(0, 10);
    out.push({ day, value: byDay.get(day) ?? 0 });
  }
  return out;
}

export function byPlatform(rows: MetricRow[]): { platform: string; totals: Totals }[] {
  const groups = new Map<string, MetricRow[]>();
  for (const r of rows) groups.set(r.platform, [...(groups.get(r.platform) ?? []), r]);
  return [...groups.entries()]
    .map(([platform, rs]) => ({ platform, totals: totals(rs) }))
    .sort((a, b) => b.totals.views - a.totals.views || a.platform.localeCompare(b.platform));
}

// ── Report files ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface ReportTable {
  title: string;
  columns: { key: string; label: string; kind?: 'text' | 'number' | 'percent' | 'money' | 'date' }[];
  rows: Record<string, string | number | null>[];
}

export interface ReportModel {
  title: string;
  subtitle: string;
  workspace: string;
  period: { from: string; to: string };
  generatedAt: Date;
  locale: 'en' | 'fr';
  currency: string;
  kpis: { label: string; value: string; change?: string }[];
  tables: ReportTable[];
  notes: string[];
}

/** Excel limits sheet names to 31 characters and forbids []:*?/\ */
export function sheetName(s: string, used: Set<string>): string {
  const base =
    s
      .replace(/[[\]:*?/\\]/g, ' ')
      .trim()
      .slice(0, 31) || 'Sheet';
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${base.slice(0, 28)} ${i}`;
  used.add(name.toLowerCase());
  return name;
}

/** Spreadsheet-formula injection guard: text that a spreadsheet would run is prefixed with an apostrophe. */
export function safeCell(v: string): string {
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

export async function reportXlsx(m: ReportModel): Promise<Buffer> {
  const used = new Set<string>();
  const summary = [
    [{ value: m.title, fontWeight: 'bold' as const }],
    [safeCell(m.subtitle)],
    [`${m.period.from} – ${m.period.to}`],
    [],
    ...m.kpis.map((k) => [k.label, k.value, k.change ?? '']),
    [],
    ...m.notes.map((n) => [safeCell(n)]),
  ];
  const sheets = [
    {
      data: summary,
      sheet: sheetName(m.locale === 'fr' ? 'Résumé' : 'Summary', used),
      columns: [{ width: 34 }, { width: 18 }, { width: 12 }],
    },
    ...m.tables.map((t) => ({
      sheet: sheetName(t.title, used),
      columns: t.columns.map((c) => ({ width: Math.min(48, Math.max(10, c.label.length + 4)) })),
      data: [
        t.columns.map((c) => ({ value: c.label, fontWeight: 'bold' as const })),
        ...t.rows.map((r) =>
          t.columns.map((c) => {
            const v = r[c.key];
            if (v === null || v === undefined) return null;
            if (typeof v === 'number') {
              if (c.kind === 'percent') return { value: v, format: '0.0%' };
              if (c.kind === 'money') return { value: v, format: '#,##0' };
              return { value: v };
            }
            return { value: safeCell(String(v)) };
          }),
        ),
      ],
    })),
  ];
  // write-excel-file's typings describe each sheet loosely; the shape above follows its README.
  const out = await (writeXlsxFile as unknown as (s: unknown) => { toBuffer(): Promise<Buffer> })(
    sheets,
  ).toBuffer();
  return out;
}

const csvCell = (v: unknown) => {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'number' ? String(v) : safeCell(String(v));
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const BOM = '\uFEFF';

/** CSV of one table (UTF-8 with BOM so Excel opens French accents correctly). */
export function tableCsv(t: ReportTable): string {
  const lines = [
    t.columns.map((c) => csvCell(c.label)).join(','),
    ...t.rows.map((r) => t.columns.map((c) => csvCell(r[c.key])).join(',')),
  ];
  return `${BOM}${lines.join('\r\n')}\r\n`;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function formatValue(
  v: string | number | null | undefined,
  kind: ReportTable['columns'][number]['kind'],
  locale: 'en' | 'fr',
  currency: string,
): string {
  if (v === null || v === undefined || v === '') return '–';
  if (typeof v !== 'number') return String(v);
  const tag = locale === 'fr' ? 'fr-FR' : 'en-GB';
  if (kind === 'percent')
    return new Intl.NumberFormat(tag, { style: 'percent', maximumFractionDigits: 1 }).format(v);
  if (kind === 'money')
    return new Intl.NumberFormat(tag, { style: 'currency', currency, maximumFractionDigits: 0 }).format(v);
  return new Intl.NumberFormat(tag).format(v);
}

/** Printable, self-contained HTML (no external requests) for the PDF renderer. DigiSol navy headers. */
export function reportHtml(m: ReportModel): string {
  const fmt = (v: string | number | null | undefined, k: ReportTable['columns'][number]['kind']) =>
    esc(formatValue(v, k, m.locale, m.currency));
  const tables = m.tables
    .map(
      (t) =>
        `<section><h2>${esc(t.title)}</h2><table><thead><tr>${t.columns.map((c) => `<th${c.kind && c.kind !== 'text' ? ' class="n"' : ''}>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${
          t.rows.length
            ? t.rows
                .map(
                  (r) =>
                    `<tr>${t.columns.map((c) => `<td${c.kind && c.kind !== 'text' ? ' class="n"' : ''}>${fmt(r[c.key], c.kind)}</td>`).join('')}</tr>`,
                )
                .join('')
            : `<tr><td colspan="${t.columns.length}">${m.locale === 'fr' ? 'Aucune donnée pour cette période.' : 'No data for this period.'}</td></tr>`
        }</tbody></table></section>`,
    )
    .join('');
  return `<!DOCTYPE html><html lang="${m.locale}"><head><meta charset="utf-8"><title>${esc(m.title)}</title><style>
@page{size:A4;margin:16mm 14mm}body{font-family:'IBM Plex Sans',Arial,sans-serif;color:#20262e;font-size:10.5pt}
header{border-bottom:3px solid #3d3d7b;padding-bottom:8px;margin-bottom:14px}h1{color:#3d3d7b;font-family:Poppins,Arial,sans-serif;font-size:20pt;margin:0}
.sub{color:#5f6873;margin-top:4px}.kpis{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0}.kpi{border:1px solid #d9dde3;border-radius:6px;padding:8px 10px;min-width:120px}
.kpi b{display:block;font-size:14pt;color:#3d3d7b}.kpi span{color:#5f6873;font-size:9pt}h2{font-size:12pt;color:#3d3d7b;margin:16px 0 6px}
table{width:100%;border-collapse:collapse;page-break-inside:auto}th{background:#3d3d7b;color:#fff;text-align:left;padding:5px 6px;font-weight:600}
td{border-bottom:1px solid #e4e7eb;padding:4px 6px}.n{text-align:right}tr{page-break-inside:avoid}footer{margin-top:16px;color:#5f6873;font-size:8.5pt}
</style></head><body><header><h1>${esc(m.title)}</h1><div class="sub">${esc(m.workspace)} · ${esc(m.subtitle)} · ${esc(m.period.from)} – ${esc(m.period.to)}</div></header>
<div class="kpis">${m.kpis.map((k) => `<div class="kpi"><span>${esc(k.label)}</span><b>${esc(k.value)}</b>${k.change ? `<span>${esc(k.change)}</span>` : ''}</div>`).join('')}</div>
${tables}<footer>${m.notes.map((n) => `<p>${esc(n)}</p>`).join('')}<p>DigiSol MediaDispatch · ${esc(m.generatedAt.toISOString().slice(0, 16).replace('T', ' '))} UTC</p></footer></body></html>`;
}
