-- Reverses 0009_client_contact.
ALTER TABLE "workspaces"
  DROP COLUMN IF EXISTS "client_email",
  DROP COLUMN IF EXISTS "client_phone",
  DROP COLUMN IF EXISTS "client_address";
