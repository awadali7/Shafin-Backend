-- Device-based course licences (WEB_DEV_HANDOFF_GUIDE v1.0.0, Courses app v3.1.0).
--
-- - One Android phone per ACCOUNT (was: one per purchase). The app shows its
--   Device ID (DT-XXXX-XXXX-XXXX); the customer pastes it at checkout when
--   buying an Android licence.
-- - Checkout sells a Web licence, an Android licence, or both.
-- - Admin unbind / manual bind, with an audit log.
--
-- Run BEFORE deploying the backend that uses it (the server refuses to start
-- without it). Additive only: no rows are deleted, no access changes.
-- Safe to run twice. Undo: device_licences_rollback.sql

BEGIN;

-- 1. Web licence price ---------------------------------------------------------
-- NULL = not sold as a website-only licence. Android = app_price;
-- Web + Android = app_price + web_addon_price (unchanged).
ALTER TABLE courses ADD COLUMN IF NOT EXISTS web_price NUMERIC(10,2);
ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_web_price_nonnegative;
ALTER TABLE courses ADD CONSTRAINT courses_web_price_nonnegative
    CHECK (web_price IS NULL OR web_price >= 0);

-- 2. The account's Android phone -----------------------------------------------
-- bound_device_id: the app's Device ID as the customer sees it (shown to
--   admins, searchable). NULL for phones bound before this migration, whose
--   plain ID was never stored; it is filled in at that phone's next app login.
-- bound_device_hash: SHA-256 used for every comparison (sessions store the
--   same hash). One account per phone.
-- bound_android_id_hash: lets a reinstall on the same phone rebind by itself.
ALTER TABLE users ADD COLUMN IF NOT EXISTS bound_device_id VARCHAR(128);
ALTER TABLE users ADD COLUMN IF NOT EXISTS bound_device_hash VARCHAR(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS bound_android_id_hash VARCHAR(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS bound_device_model VARCHAR(150);
ALTER TABLE users ADD COLUMN IF NOT EXISTS device_bound_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_bound_device_hash
    ON users (bound_device_hash) WHERE bound_device_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_bound_device_id
    ON users (bound_device_id) WHERE bound_device_id IS NOT NULL;

-- 3. What each course order paid for -------------------------------------------
-- licence_type 'web' | 'android' | 'both'; device_id = the ID typed at checkout.
-- Orders before this migration were app (+ optional website) purchases.
ALTER TABLE course_orders ADD COLUMN IF NOT EXISTS includes_app_access BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE course_orders ADD COLUMN IF NOT EXISTS licence_type VARCHAR(10);
ALTER TABLE course_orders ADD COLUMN IF NOT EXISTS device_id VARCHAR(128);
ALTER TABLE course_orders ADD COLUMN IF NOT EXISTS web_price NUMERIC(10,2) NOT NULL DEFAULT 0;
UPDATE course_orders
SET licence_type = CASE WHEN includes_web_access THEN 'both' ELSE 'android' END
WHERE licence_type IS NULL AND kind = 'course';
ALTER TABLE course_orders DROP CONSTRAINT IF EXISTS course_orders_licence_type_check;
ALTER TABLE course_orders ADD CONSTRAINT course_orders_licence_type_check
    CHECK (licence_type IS NULL OR licence_type IN ('web', 'android', 'both'));

-- 4. Device history: bound / rebound / unbound / blocked -------------------------
CREATE TABLE IF NOT EXISTS device_audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id VARCHAR(128),                -- plain Device ID when known
    device_hash VARCHAR(64),
    android_id_hash VARCHAR(64),
    device_model VARCHAR(150),
    action VARCHAR(30) NOT NULL,
    source VARCHAR(20),                    -- 'checkout' | 'app_login' | 'playback' | 'admin' | 'migration'
    admin_id UUID REFERENCES users(id) ON DELETE SET NULL,
    note TEXT,
    limit_overridden BOOLEAN NOT NULL DEFAULT false,
    -- clock_timestamp: an unbind + bind in one transaction keep their order
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT device_audit_logs_action_check CHECK (action IN (
        'bound', 'rebound_same_phone', 'bound_by_admin', 'unbound_by_admin', 'blocked_attempt'
    ))
);
CREATE INDEX IF NOT EXISTS idx_device_audit_logs_user ON device_audit_logs (user_id, created_at DESC);
ALTER TABLE device_audit_logs ALTER COLUMN created_at SET DEFAULT clock_timestamp();

-- 5. Carry over phones bound per purchase (device_bindings) -----------------------
-- Each account keeps its most recently used phone. A phone already taken by
-- another account (two accounts on one phone) is left unbound for the later
-- account; that account binds again at its next app login.
WITH latest AS (
    SELECT DISTINCT ON (db.user_id)
        db.user_id, db.device_id_hash, db.android_id_hash, db.device_model, db.bound_at
    FROM device_bindings db
    JOIN users u ON u.id = db.user_id
    WHERE db.is_active AND u.bound_device_hash IS NULL
    ORDER BY db.user_id, db.last_seen_at DESC
),
claimable AS (
    SELECT l.*,
           ROW_NUMBER() OVER (PARTITION BY l.device_id_hash ORDER BY l.bound_at) AS rn
    FROM latest l
    WHERE NOT EXISTS (SELECT 1 FROM users o WHERE o.bound_device_hash = l.device_id_hash)
),
moved AS (
    UPDATE users u
    SET bound_device_hash = c.device_id_hash,
        bound_android_id_hash = c.android_id_hash,
        bound_device_model = c.device_model,
        device_bound_at = c.bound_at
    FROM claimable c
    WHERE c.rn = 1 AND u.id = c.user_id
    RETURNING u.id, c.device_id_hash, c.android_id_hash, c.device_model
)
INSERT INTO device_audit_logs (user_id, device_hash, android_id_hash, device_model, action, source, note)
SELECT id, device_id_hash, android_id_hash, device_model, 'bound', 'migration',
       'Carried over from the per-course device lock'
FROM moved;

-- 6. Setting text: the yearly limit now counts unbinds per account ----------------
UPDATE site_settings
SET description = 'How many times an admin can unbind the Android phone of one account in 12 months. 0 = no limit.'
WHERE setting_key = 'course_device_resets_per_year';

COMMIT;
