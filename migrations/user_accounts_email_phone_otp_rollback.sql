-- Undo user_accounts_email_phone_otp.sql.
-- Deploy the previous backend FIRST. Loses: phone numbers, phone_verified,
-- and pending codes (sign-ups not yet confirmed must start again).

BEGIN;

DROP TABLE IF EXISTS user_otps;

DROP INDEX IF EXISTS idx_users_phone_unique;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_phone_format;
ALTER TABLE users DROP COLUMN IF EXISTS phone_verified;
ALTER TABLE users DROP COLUMN IF EXISTS phone;

DROP INDEX IF EXISTS idx_users_email_normalized;

COMMIT;
