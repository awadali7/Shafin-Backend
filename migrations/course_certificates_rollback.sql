-- Undo course_certificates.sql. Deploy the previous backend FIRST.
-- Loses every issued certificate: their QR links stop verifying.

BEGIN;
DROP TABLE IF EXISTS course_certificates;
COMMIT;
