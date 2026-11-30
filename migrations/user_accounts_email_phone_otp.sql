-- Proper user accounts: one account per email and per phone, enforced by the
-- database, plus email codes (OTP) for sign-up, email verification and
-- password reset.
--
-- Run BEFORE deploying the backend that uses these columns (the server
-- refuses to start without them). Additive only: no rows are deleted or
-- changed. Safe to run twice. Undo: user_accounts_email_phone_otp_rollback.sql
--
-- Replaces migrations/users_email_lower_unique.sql (same index, now trimmed too).

BEGIN;

-- 0. Stop, changing nothing, if two accounts already share an email once
--    case and spaces are ignored. Resolve them first: `npm run audit:emails`
--    lists them with their courses and orders.
DO $$
DECLARE
    duplicates TEXT;
BEGIN
    SELECT string_agg(e, ', ') INTO duplicates
    FROM (
        SELECT LOWER(TRIM(email)) AS e
        FROM users
        GROUP BY 1
        HAVING COUNT(*) > 1
        ORDER BY 1
        LIMIT 20
    ) d;
    IF duplicates IS NOT NULL THEN
        RAISE EXCEPTION 'Emails used by more than one account: %. Nothing was changed. Run npm run audit:emails, merge or fix these accounts, then run this again.', duplicates;
    END IF;
END $$;

-- 1. One account per email (case-insensitive, trimmed) -------------------------
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_normalized
    ON users (LOWER(TRIM(email)));

-- 2. Optional phone, one account per phone -------------------------------------
-- Stored normalized as E.164 (+919876543210) by the server. Verified by SMS
-- code once an SMS provider is set up; until then phone_verified stays false.
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(16);
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_phone_format;
ALTER TABLE users ADD CONSTRAINT users_phone_format
    CHECK (phone IS NULL OR phone ~ '^\+[1-9][0-9]{7,14}$');
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone_unique
    ON users (phone) WHERE phone IS NOT NULL;

-- 3. One-time codes (sign-up, email verification, password reset) -------------------
-- Only a bcrypt hash of each code is stored. A pending sign-up keeps the
-- details in `payload` (names, phone, bcrypt password hash - never the
-- password) until the code is confirmed; the account is created then.
CREATE TABLE IF NOT EXISTS user_otps (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    purpose VARCHAR(20) NOT NULL
        CHECK (purpose IN ('signup', 'verify_email', 'reset_password')),
    channel VARCHAR(10) NOT NULL DEFAULT 'email'
        CHECK (channel IN ('email', 'sms')),
    destination VARCHAR(255) NOT NULL,     -- canonical email (or E.164 phone for SMS)
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    code_hash VARCHAR(100) NOT NULL,
    payload JSONB,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    consumed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_otps_pending
    ON user_otps (destination, purpose, created_at DESC) WHERE consumed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_otps_user ON user_otps (user_id);

COMMIT;
