-- Persistent account-scoped revocation version for local password tokens.
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS local_token_version integer NOT NULL DEFAULT 0;
