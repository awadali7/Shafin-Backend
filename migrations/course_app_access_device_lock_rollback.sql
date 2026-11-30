-- Undo course_app_access_device_lock.sql.
-- Deploy the previous backend FIRST: the new backend needs these columns.
-- Loses: device bindings and their reset history, which purchases were app-only,
-- add-on prices, and session client types. Course prices fall back to courses.price.

BEGIN;

DELETE FROM site_settings WHERE setting_key = 'course_device_resets_per_year';

DROP INDEX IF EXISTS idx_user_sessions_user_client;
ALTER TABLE user_sessions DROP CONSTRAINT IF EXISTS user_sessions_client_check;
ALTER TABLE user_sessions DROP COLUMN IF EXISTS device_model;
ALTER TABLE user_sessions DROP COLUMN IF EXISTS android_id_hash;
ALTER TABLE user_sessions DROP COLUMN IF EXISTS device_id_hash;
ALTER TABLE user_sessions DROP COLUMN IF EXISTS client;

DROP TABLE IF EXISTS device_bindings;

ALTER TABLE course_orders DROP CONSTRAINT IF EXISTS course_orders_kind_check;
ALTER TABLE course_orders DROP COLUMN IF EXISTS includes_web_access;
ALTER TABLE course_orders DROP COLUMN IF EXISTS web_addon_price;
ALTER TABLE course_orders DROP COLUMN IF EXISTS app_price;
ALTER TABLE course_orders DROP COLUMN IF EXISTS kind;

ALTER TABLE course_access DROP COLUMN IF EXISTS web_access;
ALTER TABLE course_access DROP COLUMN IF EXISTS app_access;

ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_web_addon_price_nonnegative;
ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_app_price_nonnegative;
UPDATE courses SET price = app_price;
ALTER TABLE courses DROP COLUMN IF EXISTS web_addon_price;
ALTER TABLE courses DROP COLUMN IF EXISTS app_price;

COMMIT;
