-- 0009_client_contact · Clients › Client Accounts: contact email, phone and address of a client workspace.
ALTER TABLE "workspaces"
  ADD COLUMN "client_email" TEXT,
  ADD COLUMN "client_phone" TEXT,
  ADD COLUMN "client_address" TEXT;
