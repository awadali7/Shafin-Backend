-- Undo course_category_language_free.sql. Deploy the previous backend FIRST:
-- the new one refuses to start without these columns.
--
-- Loses: every course's category, languages and free setting. Free courses
-- go back to ₹0 courses that can't be bought (only the first lesson plays).

BEGIN;

ALTER TABLE courses DROP COLUMN IF EXISTS is_free;
ALTER TABLE courses DROP COLUMN IF EXISTS languages;
ALTER TABLE courses DROP COLUMN IF EXISTS category;

COMMIT;
