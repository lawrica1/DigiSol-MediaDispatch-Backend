import type { Db } from '@md/db';
import type { Logger } from '../logger.js';

export interface AuditEntry {
  tenantId?: string | null;
  workspaceId?: string | null;
  actorId?: string | null;
  actorType: 'user' | 'guest' | 'system' | 'api_key' | 'super_admin';
  action: string;
  entityType?: string;
  entityId?: string;
  ip?: string | undefined;
  userAgent?: string | undefined;
  requestId?: string | undefined;
  data?: Record<string, unknown>;
}

/**
 * Writes to the append-only audit_log (through md_system so it also covers pre-login events with no tenant)
 * and to the structured log stream (`audit: true`), which Loki indexes for LogQL search and alerting.
 * An audit failure is logged at error level but never hides the outcome of the user's action.
 */
export async function audit(sysDb: Db, log: Logger, e: AuditEntry): Promise<void> {
  log.info({ audit: true, ...e }, `audit ${e.action}`);
  try {
    await sysDb.auditLog.create({
      data: {
        tenantId: e.tenantId ?? null,
        workspaceId: e.workspaceId ?? null,
        actorId: e.actorId ?? null,
        actorType: e.actorType,
        action: e.action,
        entityType: e.entityType ?? null,
        entityId: e.entityId ?? null,
        ip: e.ip ?? null,
        userAgent: e.userAgent?.slice(0, 512) ?? null,
        requestId: e.requestId ?? null,
        data: (e.data ?? {}) as object,
      },
    });
  } catch (err) {
    log.error({ err, action: e.action }, 'audit write failed');
  }
}
