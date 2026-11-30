-- Courses play in the Android app; website playback is an optional paid add-on;
-- app playback is locked to one device per purchase.
--
-- Run BEFORE deploying the backend that uses these columns. Additive only: no
-- rows are deleted. Existing purchases keep website playback (web_access = true).
-- Safe to run twice. Undo: course_app_access_device_lock_rollback.sql
--
-- "Purchase" = a course_access row (the entitlement every playback check reads;
-- payments, admin grants and approved requests all create one).

BEGIN;

-- 1. Course prices -----------------------------------------------------------
-- app_price: the Android app version (required). courses.price is kept as a
-- copy of app_price so course cards and older app builds keep working.
ALTER TABLE courses ADD COLUMN IF NOT EXISTS app_price NUMERIC(10,2);
UPDATE courses SET app_price = price WHERE app_price IS NULL;
ALTER TABLE courses ALTER COLUMN app_price SET DEFAULT 0;
ALTER TABLE courses ALTER COLUMN app_price SET NOT NULL;

-- web_addon_price: NULL = no website option; 0 = website included free;
-- > 0 = optional add-on at checkout
ALTER TABLE courses ADD COLUMN IF NOT EXISTS web_addon_price NUMERIC(10,2);

ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_app_price_nonnegative;
ALTER TABLE courses ADD CONSTRAINT courses_app_price_nonnegative CHECK (app_price >= 0);
ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_web_addon_price_nonnegative;
ALTER TABLE courses ADD CONSTRAINT courses_web_addon_price_nonnegative
    CHECK (web_addon_price IS NULL OR web_addon_price >= 0);

-- 2. Entitlements on the purchase ---------------------------------------------
-- ADD COLUMN ... DEFAULT true fills every existing row with true; the default
-- then changes so new grants are app-only unless website access is bought/given.
ALTER TABLE course_access ADD COLUMN IF NOT EXISTS app_access BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE course_access ADD COLUMN IF NOT EXISTS web_access BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE course_access ALTER COLUMN web_access SET DEFAULT false;

-- 3. What each course order paid for -------------------------------------------
-- kind 'course' = the course (+ optional add-on); 'web_addon' = website access
-- bought later by someone who already owns the app version.
ALTER TABLE course_orders ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'course';
ALTER TABLE course_orders ADD COLUMN IF NOT EXISTS app_price NUMERIC(10,2);
ALTER TABLE course_orders ADD COLUMN IF NOT EXISTS web_addon_price NUMERIC(10,2) NOT NULL DEFAULT 0;
-- Existing orders were website purchases, so they included website access
ALTER TABLE course_orders ADD COLUMN IF NOT EXISTS includes_web_access BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE course_orders ALTER COLUMN includes_web_access SET DEFAULT false;
UPDATE course_orders SET app_price = course_price WHERE app_price IS NULL;

ALTER TABLE course_orders DROP CONSTRAINT IF EXISTS course_orders_kind_check;
ALTER TABLE course_orders ADD CONSTRAINT course_orders_kind_check
    CHECK (kind IN ('course', 'web_addon'));

-- 4. One device per purchase (history kept) ---------------------------------------
-- One active row per purchase. A reset ends the row (who, when, why); a new
-- device then gets a new row. Resets per year = ended rows with
-- end_reason = 'admin_reset' in the last 12 months.
CREATE TABLE IF NOT EXISTS device_bindings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    course_access_id UUID NOT NULL REFERENCES course_access(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id_hash VARCHAR(64) NOT NULL,   -- SHA-256 of the app's device UUID
    android_id_hash VARCHAR(64),           -- SHA-256 of ANDROID_ID, if the app sent it
    device_model VARCHAR(150),
    bound_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_active BOOLEAN NOT NULL DEFAULT true,
    ended_at TIMESTAMPTZ,
    ended_by UUID REFERENCES users(id) ON DELETE SET NULL,
    end_reason VARCHAR(30),                -- 'admin_reset' | 'same_phone_reinstall'
    end_note TEXT,
    limit_overridden BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT device_bindings_end_reason_check
        CHECK (end_reason IS NULL OR end_reason IN ('admin_reset', 'same_phone_reinstall'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_bindings_one_active
    ON device_bindings (course_access_id) WHERE is_active;
CREATE INDEX IF NOT EXISTS idx_device_bindings_user ON device_bindings (user_id);
CREATE INDEX IF NOT EXISTS idx_device_bindings_resets
    ON device_bindings (course_access_id, ended_at) WHERE end_reason = 'admin_reset';

-- 5. Sessions know whether they are the website or the app -------------------------
-- One website session + one app session per account (a new login replaces only
-- the same kind). App sessions carry the device they logged in from.
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS client VARCHAR(10) NOT NULL DEFAULT 'web';
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS device_id_hash VARCHAR(64);
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS android_id_hash VARCHAR(64);
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS device_model VARCHAR(150);
ALTER TABLE user_sessions DROP CONSTRAINT IF EXISTS user_sessions_client_check;
ALTER TABLE user_sessions ADD CONSTRAINT user_sessions_client_check CHECK (client IN ('web', 'app'));
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_client
    ON user_sessions (user_id, client) WHERE is_active;

-- 6. Admin-editable reset limit (Admin -> Settings) --------------------------------
INSERT INTO site_settings (setting_key, setting_value, setting_type, description)
VALUES (
    'course_device_resets_per_year',
    '2',
    'text',
    'How many times an admin can reset the app device of one course purchase in 12 months. 0 = no limit.'
)
ON CONFLICT (setting_key) DO NOTHING;

COMMIT;
