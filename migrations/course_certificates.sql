-- Course completion certificates, with a public QR check page
-- (https://diagtools.in/verify/<verification_id>).
--
-- Run BEFORE deploying the backend that uses it (the server refuses to start
-- without it). Additive only. Safe to run twice.
-- Undo: course_certificates_rollback.sql

BEGIN;

CREATE TABLE IF NOT EXISTS course_certificates (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    -- Random and unguessable (e.g. DT-7K4Q-M2XP-9C), so nobody can walk
    -- through IDs to collect students' names. Printed and in the QR link.
    verification_id VARCHAR(20) NOT NULL UNIQUE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Kept if the course is ever removed: the certificate stays checkable
    course_id UUID REFERENCES courses(id) ON DELETE SET NULL,
    -- What the certificate says, frozen when it was issued
    student_name VARCHAR(255) NOT NULL,
    course_title VARCHAR(255) NOT NULL,
    lesson_count INTEGER NOT NULL,
    issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ,
    revoked_by UUID REFERENCES users(id) ON DELETE SET NULL,
    revoke_reason TEXT,
    CONSTRAINT course_certificates_one_per_course UNIQUE (user_id, course_id),
    CONSTRAINT course_certificates_id_format
        CHECK (verification_id ~ '^DT-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{2}$')
);
CREATE INDEX IF NOT EXISTS idx_course_certificates_user ON course_certificates (user_id);

COMMIT;
