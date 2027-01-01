-- Backend-managed email/password accounts. Existing profiles keep their data,
-- but need an administrator-managed password setup before local sign-in.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_salt varchar(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash varchar(128);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique
    ON users (lower(email)) WHERE email IS NOT NULL;
