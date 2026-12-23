import { pino, type Logger } from 'pino';

/**
 * Structured JSON logs (shipped to Loki by promtail/alloy in production). Secrets and personal data in known
 * fields are redacted before they leave the process.
 */
export function createLogger(level: string, base: Record<string, unknown> = {}): Logger {
  return pino({
    level,
    base: { service: 'md-api', ...base },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        '*.password',
        '*.passwordHash',
        '*.token',
        '*.refreshToken',
        '*.secret',
        '*.code',
      ],
      censor: '[redacted]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
export type { Logger };
