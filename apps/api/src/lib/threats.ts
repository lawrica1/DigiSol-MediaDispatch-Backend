import type { Request } from 'express';
import type { AppContext } from '../context.js';
import { audit } from '../services/audit.js';

/**
 * Records refused requests (rate limit, bot check, CSRF) as threat events in the audit log. One event per
 * address and kind per minute carries the count of refusals folded into it, so a flood cannot flood the log.
 */
export function threatRecorder(ctx: AppContext, windowMs = 60_000, maxKeys = 10_000) {
  const seen = new Map<string, { at: number; count: number }>();
  return (code: string, req: Request) => {
    const key = `${code}:${req.ip ?? '-'}`;
    const now = Date.now();
    const s = seen.get(key);
    if (s && now - s.at < windowMs) {
      s.count++;
      return;
    }
    if (seen.size >= maxKeys) for (const [k, v] of seen) if (now - v.at >= windowMs) seen.delete(k);
    const folded = s ? s.count : 0;
    seen.set(key, { at: now, count: 0 });
    void audit(ctx.sysDb, ctx.log, {
      tenantId: req.auth?.tid ?? null,
      actorId: req.auth?.via === 'api_key' ? null : (req.auth?.sub ?? null),
      actorType: req.auth?.via === 'api_key' ? 'api_key' : 'user',
      action: `threat.${code}`,
      ip: req.ip,
      userAgent: req.get('user-agent'),
      requestId: String(req.id),
      data: { path: req.path.slice(0, 200), method: req.method, count: 1 + folded },
    });
  };
}
