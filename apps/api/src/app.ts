import express, { type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import type { AppContext } from './context.js';
import { errorHandler, notFound } from './http/errors.js';
import { threatRecorder } from './lib/threats.js';
import { originCheck, requestId } from './http/middleware/core.js';
import { authRouter } from './routes/auth.js';
import { teamRouter } from './routes/team.js';
import { publishingRouter } from './routes/publishing.js';
import { webhooksRouter } from './routes/webhooks.js';
import { eventsRouter } from './routes/events.js';
import { studioRouter } from './routes/studio.js';
import { engageRouter } from './routes/engage.js';
import { growthRouter } from './routes/growth.js';
import { adminRouter } from './routes/admin.js';
import { buildOpenApi } from './openapi/document.js';

export function createApp(ctx: AppContext): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', ctx.config.TRUST_PROXY);
  app.set('query parser', 'simple');

  app.use(requestId());
  app.use(
    pinoHttp({
      logger: ctx.log,
      genReqId: (req) => (req as express.Request).id,
      autoLogging: { ignore: (req) => req.url === '/api/healthz' },
      customProps: (req) => ({ tenantId: (req as express.Request).auth?.tid }),
    }),
  );
  // API responses are JSON only: the strictest CSP; the docs UI gets its own policy below.
  app.use(
    helmet({
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'same-site' },
      strictTransportSecurity: { maxAge: 63_072_000, includeSubDomains: true, preload: true },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use(
    cors({
      origin: ctx.config.CORS_ORIGINS.split(',').map((s) => s.trim()),
      credentials: true,
      allowedHeaders: [
        'content-type',
        'x-csrf-token',
        'x-workspace-id',
        'x-request-id',
        'x-client',
        'authorization',
        'accept-language',
      ],
      maxAge: 600,
    }),
  );
  app.use(cookieParser());
  // Platform webhooks need the raw body for signatures and come from other origins: before the JSON parser and the origin check.
  app.use(webhooksRouter(ctx));
  app.use(express.json({ limit: '1mb' }));
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const routers = [
    authRouter(ctx),
    teamRouter(ctx),
    publishingRouter(ctx),
    studioRouter(ctx),
    engageRouter(ctx),
    growthRouter(ctx),
    adminRouter(ctx),
    eventsRouter(ctx),
  ];
  const doc = buildOpenApi(ctx.config.PUBLIC_API_URL);
  app.get('/api/openapi.json', (_req, res) => {
    res.json(doc);
  });
  app.use(
    '/api/docs',
    helmet.contentSecurityPolicy({
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
      },
    }),
    swaggerUi.serve,
    swaggerUi.setup(doc, { customSiteTitle: 'DigiSol MediaDispatch API' }),
  );

  app.use(originCheck(ctx));
  for (const r of routers) app.use(r);

  app.use(notFound());
  app.use(errorHandler(ctx.log, threatRecorder(ctx)));
  return app;
}
