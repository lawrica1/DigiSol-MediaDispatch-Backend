/**
 * Live status (Server-Sent Events). The browser opens one stream per workspace; the worker and API publish small
 * change notices on Redis (md:events:{tenant}) and we forward those for the requested workspace only. Notices
 * carry ids and statuses, never content: the page re-fetches what changed through the normal RLS-checked API.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { eventsChannel, type LiveEvent } from '@md/publishing';
import { AppError, isUuid } from '@md/core';
import type { AppContext } from '../context.js';
import { authenticate, requireMfa, requirePermission, tenantScope } from '../http/middleware/core.js';

const HEARTBEAT_MS = 25_000;

/** EventSource cannot send headers: the workspace comes in the query and is checked like the header. */
function workspaceFromQuery(req: Request, _res: Response, next: NextFunction) {
  const ws = req.query.workspace;
  if (typeof ws !== 'string' || !isUuid(ws))
    throw new AppError('validation_failed', 'workspace', { workspace: 'required' });
  req.headers['x-workspace-id'] = ws;
  next();
}

export function eventsRouter(ctx: AppContext): Router {
  const r = Router();
  r.get(
    '/api/events',
    workspaceFromQuery,
    authenticate(ctx),
    requireMfa(),
    tenantScope(ctx),
    requirePermission('post:view', { workspace: true }),
    async (req, res) => {
      const tenantId = req.scope!.tenantId;
      const workspaceId = req.scope!.workspaceId!;
      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      res.write('retry: 5000\n\n');

      const sub = ctx.subscriber();
      const channel = eventsChannel(tenantId);
      const onMessage = (ch: string, msg: string) => {
        if (ch !== channel) return;
        let e: LiveEvent;
        try {
          e = JSON.parse(msg) as LiveEvent;
        } catch {
          return;
        }
        if (e.workspaceId !== workspaceId) return;
        res.write(`event: ${e.type}\ndata: ${JSON.stringify({ id: e.id, status: e.status ?? null })}\n\n`);
      };
      sub.on('message', onMessage);
      try {
        await sub.subscribe(channel);
      } catch (err) {
        ctx.log.warn({ err }, 'live events unavailable');
        res.write('event: unavailable\ndata: {}\n\n');
      }
      const beat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
      beat.unref();
      req.on('close', () => {
        clearInterval(beat);
        void sub
          .unsubscribe(channel)
          .catch(() => undefined)
          .finally(() => void sub.quit().catch(() => undefined));
      });
    },
  );
  return r;
}
