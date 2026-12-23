import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/client.js';

export type Db = PrismaClient;
/** Transaction-scoped client handed to code running inside a tenant context. */
export type TenantTx = Omit<PrismaClient, '$connect' | '$disconnect' | '$on' | '$transaction' | '$extends'>;

export interface DbOptions {
  /** Connection string. Use the md_app role for request handling, md_system for workers and auth lookups. */
  url: string;
  /** Pool size per process. */
  max?: number;
  /** Statement timeout in ms applied to every connection (guards against runaway queries). */
  statementTimeoutMs?: number;
}

export function createDb(opts: DbOptions): Db {
  const adapter = new PrismaPg({
    connectionString: opts.url,
    max: opts.max ?? 10,
    statement_timeout: opts.statementTimeoutMs ?? 15_000,
  });
  return new PrismaClient({ adapter });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in one transaction with `app.tenant_id` set for that transaction only (SET LOCAL semantics),
 * so PostgreSQL Row-Level Security limits every statement to the tenant. The setting cannot leak to another
 * request because it ends with the transaction.
 */
export async function withTenant<T>(
  db: Db,
  tenantId: string,
  fn: (tx: TenantTx) => Promise<T>,
  opts: { timeoutMs?: number } = {},
): Promise<T> {
  if (!UUID_RE.test(tenantId)) throw new TypeError('withTenant: tenantId must be a UUID');
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return fn(tx);
    },
    { timeout: opts.timeoutMs ?? 15_000, maxWait: 5_000 },
  );
}
