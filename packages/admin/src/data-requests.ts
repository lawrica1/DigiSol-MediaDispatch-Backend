/**
 * Data export and deletion (Security › Data Export & Deletion; Cameroon Law 2024/017 and GDPR for EU contacts).
 *
 * Export: a zip of JSON files, one per table, with secrets left out, kept for 7 days behind a presigned link.
 * Deletion of a person or contact: their personal data in this organisation is erased or anonymised; content they
 * made for the organisation stays, with their name removed. Deletion of the whole organisation runs after a
 * 7-day cooling-off period and removes every row and file it owns, except the records listed in RETAINED
 * (audit and access trail, accounting ledgers, the data requests themselves); the certificate names each one and why.
 * Each deletion ends with a certificate (PDF) whose SHA-256 is stored and written to the audit log.
 */
import { createHash } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { withTenant, type Db, type TenantTx } from '@md/db';

export interface DataDeps {
  db: Db;
  /** md_system: only for the global users table (a person's account outside any one organisation) */
  sysDb: Db;
  storage: {
    put(key: string, body: Buffer, contentType: string): Promise<void>;
    deletePrefix(prefix: string): Promise<number>;
  };
  pdf: (html: string) => Promise<Buffer>;
  now: () => Date;
  log: { info(o: object, m: string): void; error(o: object, m: string): void };
  audit: (e: {
    tenantId: string;
    action: string;
    entityId: string;
    data: Record<string, unknown>;
  }) => Promise<void>;
  /** called when a request finishes, e.g. to send the data_request.completed webhook and notify the requester */
  onDone?: (tenantId: string, requestId: string) => Promise<void>;
}

export const EXPORT_LINK_DAYS = 7;
export const DELETION_DUE_DAYS = 30;
export const COOLING_OFF_DAYS = 7;
const DAY = 86_400_000;

/** Kept after an organisation is deleted, with the reason printed on the certificate. */
export const RETAINED: Readonly<Record<string, string>> = {
  audit_log: 'Security audit trail, kept 2 years (append-only)',
  invoices: 'Accounting records required by tax law',
  payments: 'Accounting records required by tax law',
  payment_events: 'Accounting records required by tax law',
  ai_credits: 'Credit ledger behind invoices, kept with the accounting records (append-only)',
  generation_charges: 'Usage charges behind invoices, kept with the accounting records (append-only)',
  ad_spend_entries:
    'Advertising spend ledger behind invoices, kept with the accounting records (append-only)',
  post_events: 'Publishing delivery trail, kept 2 years with the security audit trail (append-only)',
  impersonations:
    'Record of DigiSol staff access to the organisation, kept 2 years with the security audit trail',
  data_requests: 'Proof that this request was carried out',
  tenants: 'Organisation record, closed and kept for the records above',
};
/** Never exported: key material. */
const NEVER_EXPORT = new Set([
  'tenant_keys',
  'channel_tokens',
  'ai_provider_keys',
  'api_keys',
  'webhooks_out',
]);
const SECRET_COL = /(_enc|_hash|secret|token|ciphertext|^iv$|auth_tag|encrypted|password|challenge)/;
/** Object-storage areas that hold an organisation's files (invoices are kept, see RETAINED). */
const FILE_AREAS = [
  'media',
  'thumbs',
  'exports',
  'quarantine',
  'pending',
  'reports',
  'video',
  'data-exports',
];

const ident = (t: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(t)) throw new Error(`bad table name ${t}`);
  return `"${t}"`;
};

async function tenantTables(tx: TenantTx): Promise<string[]> {
  const rows = await tx.$queryRaw<{ t: string }[]>`
    SELECT DISTINCT c.table_name AS t FROM information_schema.columns c
    JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name
    WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND x.table_type = 'BASE TABLE'
    ORDER BY 1`;
  return rows.map((r) => r.t);
}

async function tablesWith(tx: TenantTx, column: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ t: string }[]>`
    SELECT DISTINCT c.table_name AS t FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.column_name = ${column}
      AND c.table_name IN (SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id')
    ORDER BY 1`;
  return rows.map((r) => r.t);
}

const scrub = (row: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(row).filter(
      ([k, v]) =>
        !SECRET_COL.test(k) &&
        !(v && typeof v === 'object' && 'type' in v && (v as { type: string }).type === 'Buffer'),
    ),
  );

async function rowsOf(tx: TenantTx, table: string, where = 'TRUE', params: unknown[] = []) {
  const rows = await tx.$queryRawUnsafe<{ j: Record<string, unknown> }[]>(
    `SELECT to_jsonb(t) AS j FROM ${ident(table)} t WHERE ${where}`,
    ...params,
  );
  return rows.map((r) => scrub(r.j));
}

type Req = NonNullable<Awaited<ReturnType<TenantTx['dataRequest']['findUnique']>>>;

/** Gathers the files of an export: table name -> rows. */
async function collect(d: DataDeps, r: Req): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  if (r.subjectType === 'user') {
    const u = await d.sysDb.user.findUniqueOrThrow({
      where: { id: r.subjectId! },
      select: {
        id: true,
        email: true,
        name: true,
        locale: true,
        timezone: true,
        dateFormat: true,
        phoneE164: true,
        createdAt: true,
        lastLoginAt: true,
      },
    });
    out.profile = [u];
  }
  await withTenant(d.db, r.tenantId, async (tx) => {
    if (r.subjectType === 'tenant') {
      for (const t of await tenantTables(tx)) if (!NEVER_EXPORT.has(t)) out[t] = await rowsOf(tx, t);
      return;
    }
    const col =
      r.subjectType === 'user'
        ? ['created_by', 'user_id', 'actor_id', 'author_id', 'requested_by']
        : ['contact_id'];
    for (const c of col)
      for (const t of await tablesWith(tx, c)) {
        if (NEVER_EXPORT.has(t)) continue;
        const rows = await rowsOf(tx, t, `${ident(c)} = $1::uuid`, [r.subjectId]);
        if (rows.length) out[`${t}.by_${c}`] = rows;
      }
    if (r.subjectType === 'contact')
      out.contacts = await rowsOf(tx, 'contacts', `id = $1::uuid`, [r.subjectId]);
  });
  return out;
}

function zip(files: Record<string, unknown[]>, readme: string): Buffer {
  const entries: Record<string, Uint8Array> = { 'README.txt': strToU8(readme) };
  for (const [name, rows] of Object.entries(files))
    entries[`${name}.json`] = strToU8(JSON.stringify(rows, null, 2));
  return Buffer.from(zipSync(entries, { level: 6 }));
}

async function setStatus(
  d: DataDeps,
  r: Req,
  data: Parameters<TenantTx['dataRequest']['update']>[0]['data'],
) {
  await withTenant(d.db, r.tenantId, (tx) => tx.dataRequest.update({ where: { id: r.id }, data }));
}

/** Runs one request if it is due. Returns its new status. */
export async function runDataRequest(d: DataDeps, tenantId: string, requestId: string): Promise<string> {
  const r = await withTenant(d.db, tenantId, (tx) => tx.dataRequest.findUnique({ where: { id: requestId } }));
  if (!r || !['pending', 'cooling_off'].includes(r.status)) return r?.status ?? 'missing';
  if (r.notBefore && r.notBefore > d.now()) return r.status;
  await setStatus(d, r, { status: 'processing' });
  try {
    if (r.kind === 'export') await runExport(d, r);
    else await runDeletion(d, r);
    await d.onDone?.(tenantId, requestId);
    return 'done';
  } catch (err) {
    d.log.error({ err, requestId }, 'data request failed');
    await setStatus(d, r, { status: 'failed', error: (err as Error).message.slice(0, 300) });
    return 'failed';
  }
}

async function runExport(d: DataDeps, r: Req) {
  const files = await collect(d, r);
  const now = d.now();
  const readme = [
    'DigiSol MediaDispatch · data export',
    `Request: ${r.id}`,
    `Subject: ${r.subjectLabel} (${r.subjectType})`,
    `Made: ${now.toISOString()}`,
    '',
    'One JSON file per table. Passwords, keys, tokens and other secrets are left out.',
    `This download expires ${EXPORT_LINK_DAYS} days after it was made.`,
  ].join('\n');
  const body = zip(files, readme);
  const key = `data-exports/${r.tenantId}/${r.id}.zip`;
  await d.storage.put(key, body, 'application/zip');
  const counts = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.length]));
  await setStatus(d, r, {
    status: 'done',
    resultKey: key,
    resultExpiresAt: new Date(now.getTime() + EXPORT_LINK_DAYS * DAY),
    summary: { files: counts, bytes: body.length },
    completedAt: now,
  });
  await d.audit({
    tenantId: r.tenantId,
    action: 'data.export_completed',
    entityId: r.id,
    data: { subjectType: r.subjectType, bytes: body.length },
  });
}

/** Erases a person's account if they belong to no other organisation; returns what was done. */
async function eraseUserAccount(
  d: DataDeps,
  userId: string,
): Promise<'anonymised' | 'kept_other_memberships'> {
  const others = await d.sysDb.membership.count({ where: { userId } });
  if (others > 0) return 'kept_other_memberships';
  await d.sysDb.$transaction([
    d.sysDb.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: d.now() } }),
    d.sysDb.webauthnCredential.deleteMany({ where: { userId } }),
    d.sysDb.recoveryCode.deleteMany({ where: { userId } }),
    d.sysDb.oAuthIdentity.deleteMany({ where: { userId } }),
    d.sysDb.authToken.deleteMany({ where: { userId } }),
    d.sysDb.user.update({
      where: { id: userId },
      data: {
        email: `deleted-${userId}@deleted.invalid`,
        name: 'Deleted person',
        passwordHash: null,
        phoneE164: null,
        totpSecretEnc: null,
        totpEnabledAt: null,
        isSuperAdmin: false,
        quietHours: undefined,
        deletedAt: d.now(),
      },
    }),
  ]);
  return 'anonymised';
}

async function runDeletion(d: DataDeps, r: Req) {
  const deleted: Record<string, number> = {};
  const notes: string[] = [];
  let files = 0;
  if (r.subjectType === 'user') {
    const uid = r.subjectId!;
    await withTenant(d.db, r.tenantId, async (tx) => {
      deleted.memberships = (await tx.membership.deleteMany({ where: { userId: uid } })).count;
      deleted.notification_prefs =
        await tx.$executeRaw`DELETE FROM notification_prefs WHERE user_id = ${uid}::uuid`;
      deleted.notifications = await tx.$executeRaw`DELETE FROM notifications WHERE user_id = ${uid}::uuid`;
      deleted.api_keys = (await tx.apiKey.deleteMany({ where: { userId: uid } })).count;
    });
    const s = await d.sysDb.session.updateMany({
      where: { userId: uid, tenantId: r.tenantId, revokedAt: null },
      data: { revokedAt: d.now() },
    });
    deleted.sessions_signed_out = s.count;
    const account = await eraseUserAccount(d, uid);
    notes.push(
      account === 'anonymised'
        ? 'The account belonged to no other organisation and was anonymised: name, email, phone, password and second factors removed.'
        : 'The person also belongs to another organisation, so their sign-in account stays; this organisation no longer holds their data.',
    );
    notes.push('Posts and designs they made for the organisation stay, without their name.');
  } else if (r.subjectType === 'contact') {
    const cid = r.subjectId!;
    await withTenant(d.db, r.tenantId, async (tx) => {
      deleted.sms_messages_erased =
        await tx.$executeRaw`UPDATE sms_messages SET to_e164 = 'erased', contact_id = NULL WHERE contact_id = ${cid}::uuid`;
      deleted.consents = await tx.$executeRaw`DELETE FROM consents WHERE contact_id = ${cid}::uuid`;
      deleted.contact_list_members =
        await tx.$executeRaw`DELETE FROM contact_list_members WHERE contact_id = ${cid}::uuid`;
      deleted.contacts = (await tx.contact.deleteMany({ where: { id: cid } })).count;
    });
    notes.push('Message history keeps counts for reports; the phone number on each message was erased.');
  } else {
    const owner = await d.sysDb.tenant.findUniqueOrThrow({
      where: { id: r.tenantId },
      select: { isPlatformOwner: true },
    });
    if (owner.isPlatformOwner) throw new Error('the platform owner organisation cannot be deleted');
    const members = await d.sysDb.membership.findMany({
      where: { tenantId: r.tenantId },
      select: { userId: true },
    });
    for (const area of FILE_AREAS) files += await d.storage.deletePrefix(`${area}/${r.tenantId}/`);
    await withTenant(
      d.db,
      r.tenantId,
      async (tx) => {
        let left = (await tenantTables(tx)).filter((t) => !(t in RETAINED) && t !== 'feature_flags');
        // Delete in passes: a table whose rows are still referenced is retried after its children are gone.
        for (let pass = 0; left.length && pass < 20; pass++) {
          const retry: string[] = [];
          for (const t of left) {
            await tx.$executeRawUnsafe('SAVEPOINT del');
            try {
              deleted[t] = (deleted[t] ?? 0) + (await tx.$executeRawUnsafe(`DELETE FROM ${ident(t)}`));
              await tx.$executeRawUnsafe('RELEASE SAVEPOINT del');
            } catch {
              await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT del');
              retry.push(t);
            }
          }
          if (retry.length === left.length) throw new Error(`could not delete: ${retry.join(', ')}`);
          left = retry;
        }
      },
      { timeoutMs: 120_000 },
    );
    // Flag overrides are platform settings (the app role cannot write them); they hold no personal data.
    const flags = await d.sysDb.featureFlag.deleteMany({ where: { tenantId: r.tenantId } });
    if (flags.count) deleted.feature_flags = flags.count;
    await d.sysDb.session.updateMany({
      where: { tenantId: r.tenantId, revokedAt: null },
      data: { revokedAt: d.now() },
    });
    let anonymised = 0;
    for (const m of new Set(members.map((x) => x.userId)))
      if ((await eraseUserAccount(d, m)) === 'anonymised') anonymised++;
    await d.sysDb.tenant.update({
      where: { id: r.tenantId },
      data: { status: 'closed', deletedAt: d.now() },
    });
    notes.push(
      `${files} stored files removed. ${anonymised} sign-in accounts that belonged only to this organisation were anonymised.`,
    );
  }
  for (const k of Object.keys(deleted)) if (!deleted[k]) delete deleted[k];
  const done = d.now();
  const tenant = await d.sysDb.tenant.findUniqueOrThrow({
    where: { id: r.tenantId },
    select: { name: true },
  });
  const html = certificateHtml({
    request: r,
    organisation: tenant.name,
    completedAt: done,
    deleted,
    notes,
    retained:
      r.subjectType === 'tenant'
        ? RETAINED
        : { audit_log: RETAINED.audit_log!, data_requests: RETAINED.data_requests! },
  });
  const pdf = await d.pdf(html);
  const sha = createHash('sha256').update(pdf).digest('hex');
  // Certificates live outside the organisation's file areas so they survive its deletion.
  const key = `certificates/${r.tenantId}/${r.id}.pdf`;
  await d.storage.put(key, pdf, 'application/pdf');
  await setStatus(d, r, {
    status: 'done',
    certificateKey: key,
    certificateSha256: sha,
    summary: { deleted, files, notes },
    completedAt: done,
  });
  await d.audit({
    tenantId: r.tenantId,
    action: 'data.deletion_completed',
    entityId: r.id,
    data: { subjectType: r.subjectType, certificateSha256: sha, deleted },
  });
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function certificateHtml(p: {
  request: Pick<Req, 'id' | 'subjectType' | 'subjectLabel' | 'createdAt' | 'reason'>;
  organisation: string;
  completedAt: Date;
  deleted: Record<string, number>;
  notes: string[];
  retained: Record<string, string>;
}): string {
  const subject =
    { user: 'Person', contact: 'Contact', tenant: 'Whole organisation' }[p.request.subjectType] ??
    p.request.subjectType;
  const rows = Object.entries(p.deleted)
    .map(([k, v]) => `<tr><td>${esc(k.replace(/_/g, ' '))}</td><td class="n">${v}</td></tr>`)
    .join('');
  const kept = Object.entries(p.retained)
    .map(([k, v]) => `<tr><td>${esc(k.replace(/_/g, ' '))}</td><td>${esc(v)}</td></tr>`)
    .join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Certificate of data deletion</title><style>
@page{size:A4;margin:18mm}body{font:10.5pt/1.5 Poppins,Arial,sans-serif;color:#1d2733}h1{color:#14284b;font-size:20pt;margin:0 0 2mm}
.bar{height:3mm;background:#14284b;margin-bottom:6mm}.sub{color:#5f6873;margin-bottom:6mm}table{width:100%;border-collapse:collapse;margin:3mm 0 6mm}
th{background:#14284b;color:#fff;text-align:left;padding:2mm}td{border-bottom:1px solid #d9dee5;padding:1.6mm 2mm}.n{text-align:right}
dl{display:grid;grid-template-columns:45mm 1fr;gap:1mm 4mm}dt{color:#5f6873}h2{font-size:12pt;color:#14284b;margin:6mm 0 1mm}.foot{margin-top:10mm;color:#5f6873;font-size:9pt}
</style></head><body><div class="bar"></div><h1>Certificate of data deletion</h1>
<div class="sub">DigiSol MediaDispatch · issued under Cameroon Law No. 2024/017 on personal data protection${p.request.subjectType === 'tenant' ? '' : ' and, for people in the EU, GDPR Article 17'}</div>
<dl><dt>Certificate number</dt><dd>${esc(p.request.id)}</dd><dt>Organisation</dt><dd>${esc(p.organisation)}</dd>
<dt>Subject</dt><dd>${esc(subject)}: ${esc(p.request.subjectLabel)}</dd><dt>Requested</dt><dd>${p.request.createdAt.toISOString().replace('T', ' ').slice(0, 16)} UTC</dd>
<dt>Completed</dt><dd>${p.completedAt.toISOString().replace('T', ' ').slice(0, 16)} UTC</dd>${p.request.reason ? `<dt>Reason given</dt><dd>${esc(p.request.reason)}</dd>` : ''}</dl>
<h2>Deleted or anonymised</h2><table><tr><th>Records</th><th class="n">Count</th></tr>${rows || '<tr><td colspan="2">No records held</td></tr>'}</table>
${p.notes.map((n) => `<p>${esc(n)}</p>`).join('')}
<h2>Kept, and why</h2><table><tr><th>Records</th><th>Reason</th></tr>${kept}</table>
<div class="foot">The SHA-256 fingerprint of this PDF is stored with the request and in the organisation's audit log, so a copy can be checked against it. Backups that still hold these records expire on their normal 35-day cycle and are not restored except to recover from a disaster, after which this deletion is applied again.</div>
</body></html>`;
}

export function dueDate(kind: 'export' | 'deletion', from: Date): Date {
  return new Date(from.getTime() + (kind === 'export' ? 1 : DELETION_DUE_DAYS) * DAY);
}
export const coolingOffEnd = (from: Date) => new Date(from.getTime() + COOLING_OFF_DAYS * DAY);
