import { extendZodWithOpenApi, OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { z, type ZodType } from 'zod';

extendZodWithOpenApi(z);

export const registry = new OpenAPIRegistry();
registry.registerComponent('securitySchemes', 'cookieAuth', {
  type: 'apiKey',
  in: 'cookie',
  name: '__Host-md_at',
});
registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
});

export const ErrorBody = z
  .object({
    error: z.object({
      code: z.string(),
      message: z.string(),
      fields: z.record(z.string(), z.string()).optional(),
      requestId: z.string(),
    }),
  })
  .openapi('Error');

const registered = new Set<string>();

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

interface RouteDef<B extends ZodType, Q extends ZodType, P extends ZodType, R extends ZodType> {
  method: Method;
  /** Express path, e.g. /workspaces/:id. Converted to OpenAPI {id} form automatically. */
  path: string;
  summary: string;
  tags: string[];
  body?: B;
  query?: Q;
  params?: P;
  response?: R;
  status?: number;
  auth?: boolean;
  middleware?: RequestHandler[];
  handler: (
    input: { body: z.infer<B>; query: z.infer<Q>; params: z.infer<P> },
    req: Request,
    res: Response,
  ) => Promise<z.infer<R> | void>;
}

/** Registers one endpoint in Express and in the OpenAPI document from the same Zod schemas. */
export function route<
  B extends ZodType = ZodType<unknown>,
  Q extends ZodType = ZodType<unknown>,
  P extends ZodType = ZodType<unknown>,
  R extends ZodType = ZodType<unknown>,
>(router: Router, prefix: string, def: RouteDef<B, Q, P, R>): void {
  const status = def.status ?? (def.response ? 200 : 204);
  const responses: Record<string, unknown> = {
    [status]: def.response
      ? { description: 'OK', content: { 'application/json': { schema: def.response } } }
      : { description: 'No content' },
    '4XX': { description: 'Client error', content: { 'application/json': { schema: ErrorBody } } },
  };
  const key = `${def.method} ${prefix}${def.path}`;
  if (!registered.has(key)) {
    registered.add(key);
    registry.registerPath({
      method: def.method,
      path: (prefix + def.path).replace(/:([A-Za-z]+)/g, '{$1}'),
      summary: def.summary,
      tags: def.tags,
      security: def.auth === false ? [] : [{ cookieAuth: [] }, { bearerAuth: [] }],
      request: {
        ...(def.body ? { body: { content: { 'application/json': { schema: def.body } } } } : {}),
        ...(def.query ? { query: def.query as never } : {}),
        ...(def.params ? { params: def.params as never } : {}),
      },
      responses: responses as never,
    });
  }
  const handler = async (req: Request, res: Response, _next: NextFunction) => {
    const input = {
      body: (def.body ? def.body.parse(req.body ?? {}) : undefined) as z.infer<B>,
      query: (def.query ? def.query.parse(req.query) : undefined) as z.infer<Q>,
      params: (def.params ? def.params.parse(req.params) : undefined) as z.infer<P>,
    };
    const out = await def.handler(input, req, res);
    if (res.headersSent) return;
    if (def.response) {
      res.status(status).json(def.response.parse(out));
    } else res.status(status).end();
  };
  // nosemgrep -- reviewed: def.method is the typed union get | post | put | patch | delete
  router[def.method](prefix + def.path, ...(def.middleware ?? []), handler);
}
