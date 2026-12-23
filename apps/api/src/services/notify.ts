/**
 * Notifications (3.4): thin wrapper over the shared core in @md/publishing (the worker uses the same code). The API's
 * mailer queues email on the mail queue, so deliveries stay "queued" here until the worker sends them.
 */
import {
  notifyEvent as coreEvent,
  notifyMany as coreMany,
  type Notice,
  type NotifyDeps,
} from '@md/publishing';
import type { AppContext } from '../context.js';

export type { Notice };
type Ctx = Pick<AppContext, 'db' | 'log' | 'mailer' | 'redis' | 'now' | 'config'>;

const deps = (ctx: Ctx): NotifyDeps => ({
  db: ctx.db,
  log: ctx.log,
  mailer: ctx.mailer,
  redis: ctx.redis,
  now: ctx.now,
  publicWebUrl: ctx.config.PUBLIC_WEB_URL,
});

export const notifyMany = (ctx: Ctx, tenantId: string, userIds: string[], n: Notice) =>
  coreMany(deps(ctx), tenantId, userIds, n);

export const notifyEvent = (ctx: Ctx, tenantId: string, workspaceId: string, base: string[], n: Notice) =>
  coreEvent(deps(ctx), tenantId, workspaceId, base, n);
