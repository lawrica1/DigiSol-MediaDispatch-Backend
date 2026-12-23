-- Reverses 0003_timescale: copies hypertable rows back into a plain table.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
    CREATE TABLE metrics_plain (LIKE metrics INCLUDING ALL);
    INSERT INTO metrics_plain SELECT * FROM metrics;
    DROP TABLE metrics;
    ALTER TABLE metrics_plain RENAME TO metrics;
  END IF;
END $$;
