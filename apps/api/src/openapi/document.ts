import { OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { registry } from './route.js';

/** OpenAPI 3.1 document generated from the same Zod schemas that validate requests. */
export function buildOpenApi(serverUrl: string): ReturnType<OpenApiGeneratorV31['generateDocument']> {
  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'DigiSol MediaDispatch API',
      version: '1.0.0',
      description:
        'Multi-tenant social publishing API. Cookie sessions for the web app; bearer tokens for the desktop app and API keys.',
    },
    servers: [{ url: serverUrl }],
  });
}
