import { defineConfig } from 'prisma/config';

// `prisma generate` needs no database, so the URL is only required by the commands that connect (migrate, db).
// The owner role's URL comes from the environment and is never committed.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations', seed: 'node dist/seed/run.js' },
  datasource: { url: process.env.DATABASE_MIGRATION_URL || 'postgresql://unset@localhost:5432/unset' },
});
