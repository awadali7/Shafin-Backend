-- Undo device_licences.sql. Deploy the previous backend FIRST: the new one
-- refuses to start without these columns.
--
-- Loses: web licence prices, account phone bindings made since the
-- migration, licence type/Device ID on orders, and the device audit log.
-- Course access rows are untouched (web-only purchases keep app_access =
-- false, so they stay website-only under the old backend too).

BEGIN;

DROP TABLE IF EXISTS device_audit_logs;

ALTER TABLE course_orders DROP CONSTRAINT IF EXISTS course_orders_licence_type_check;
ALTER TABLE course_orders DROP COLUMN IF EXISTS web_price;
ALTER TABLE course_orders DROP COLUMN IF EXISTS device_id;
ALTER TABLE course_orders DROP COLUMN IF EXISTS licence_type;
ALTER TABLE course_orders DROP COLUMN IF EXISTS includes_app_access;

DROP INDEX IF EXISTS idx_users_bound_device_id;
DROP INDEX IF EXISTS idx_users_bound_device_hash;
ALTER TABLE users DROP COLUMN IF EXISTS device_bound_at;
ALTER TABLE users DROP COLUMN IF EXISTS bound_device_model;
ALTER TABLE users DROP COLUMN IF EXISTS bound_android_id_hash;
ALTER TABLE users DROP COLUMN IF EXISTS bound_device_hash;
ALTER TABLE users DROP COLUMN IF EXISTS bound_device_id;

ALTER TABLE courses DROP CONSTRAINT IF EXISTS courses_web_price_nonnegative;
ALTER TABLE courses DROP COLUMN IF EXISTS web_price;

UPDATE site_settings
SET description = 'How many times an admin can reset the app device of one course purchase in 12 months. 0 = no limit.'
WHERE setting_key = 'course_device_resets_per_year';

COMMIT;
