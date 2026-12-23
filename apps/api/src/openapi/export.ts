/** Writes the OpenAPI document to docs/openapi/openapi.json (used in CI and the docs). */
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createApp } from '../app.js';
import { buildOpenApi } from './document.js';
import { testContext } from '../testing/context.js';

const ctx = await testContext();
createApp(ctx); // registers every route
const out = resolve(process.argv[2] ?? '../../docs/openapi/openapi.json');
mkdirSync(resolve(out, '..'), { recursive: true });
writeFileSync(out, JSON.stringify(buildOpenApi('https://api.mediadispatch.example'), null, 2));
console.log(`OpenAPI written to ${out}`);
await ctx.db.$disconnect();
await ctx.sysDb.$disconnect();
