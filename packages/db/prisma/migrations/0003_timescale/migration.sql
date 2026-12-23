-- 0003_timescale · metrics as a TimescaleDB hypertable when the extension is available (production image),
-- plain table otherwise (still correct, just without automatic chunking/compression).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb') THEN
    CREATE EXTENSION IF NOT EXISTS timescaledb;
    PERFORM create_hypertable('metrics', by_range('time', INTERVAL '7 days'), if_not_exists => TRUE, migrate_data => TRUE);
  ELSE
    RAISE NOTICE 'timescaledb not available: metrics stays a regular table';
  END IF;
END $$;
