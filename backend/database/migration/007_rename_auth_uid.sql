-- Local password tokens and Firebase tokens both use the existing identity
-- column so all modules continue to resolve users by the verified subject.
-- The historic filename is retained for installations that already track it.
CREATE UNIQUE INDEX IF NOT EXISTS users_firebase_uid_unique
    ON users (firebase_uid);
