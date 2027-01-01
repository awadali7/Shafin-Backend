-- Course category, languages and free courses (client feedback, January 2027).
--
-- - category: one per course, typed by the admin (e.g. "ECU Programming").
--   The app and the website filter courses by it.
-- - languages: the languages a course is taught in (e.g. {Malayalam,English}).
-- - is_free: every lesson and PDF of the course is open to everyone, logged
--   in or not. No purchase, KYC or device lock. Its prices are kept at 0.
--
-- Run BEFORE deploying the backend that uses it (the server refuses to start
-- without it). Additive only: no rows are deleted, no purchase changes.
-- Safe to run twice. Undo: course_category_language_free_rollback.sql

BEGIN;

ALTER TABLE courses ADD COLUMN IF NOT EXISTS category VARCHAR(100);
ALTER TABLE courses ADD COLUMN IF NOT EXISTS languages TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE courses ADD COLUMN IF NOT EXISTS is_free BOOLEAN NOT NULL DEFAULT false;

-- A course priced ₹0 everywhere could never be bought (payments start at ₹1):
-- it was meant to be free, so mark it free.
UPDATE courses
SET is_free = true, updated_at = CURRENT_TIMESTAMP
WHERE is_free = false
  AND COALESCE(app_price, price, 0) = 0
  AND COALESCE(web_price, 0) = 0
  AND COALESCE(web_addon_price, 0) = 0;

COMMIT;
