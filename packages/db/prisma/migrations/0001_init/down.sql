-- Reverses 0001_init. Destroys all data: run only on a database restored from backup or in test.
DROP SCHEMA public CASCADE;
CREATE SCHEMA public;
