-- Password reset / set-password links: store only a SHA-256 hash of the token.
--
-- The backend also adds the column at startup (ensureRequiredSchema), so the
-- order against the deploy doesn't matter. This file is the record, and it
-- removes the old plain-text tokens, which the new code no longer accepts
-- (they lasted one hour anyway).

BEGIN;

ALTER TABLE password_resets ADD COLUMN IF NOT EXISTS token_hash VARCHAR(64);
ALTER TABLE password_resets ALTER COLUMN token DROP NOT NULL;

DELETE FROM password_resets WHERE token_hash IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_password_resets_token_hash
    ON password_resets(token_hash);
CREATE INDEX IF NOT EXISTS idx_password_resets_user_id
    ON password_resets(user_id);

COMMIT;

-- Later, once no old backend is running, the plain-text column can go:
-- ALTER TABLE password_resets DROP COLUMN IF EXISTS token;
