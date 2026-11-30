const crypto = require("crypto");
const { getActiveCourseAccess } = require("./courseEntitlement");
const { getSiteUrl } = require("./helpers");

/**
 * Course completion certificates (table course_certificates).
 *
 * Earned, never claimed: a certificate is issued only to a user with a
 * current purchase of the course AND every active lesson marked watched.
 * Issuing is idempotent (one per user per course). Its ID is random, so the
 * public check page can't be walked to collect names.
 *
 * Note: "watched" is what the progress endpoint records; it doesn't yet check
 * watch time (see MOBILE_APP_SERVER_CONTRACT.md §5.4).
 */

// No 0/O/1/I: easy to read off a printed certificate
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const ID_PATTERN = /^DT-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{2}$/;
const ISSUING_BODY = "DiagTools India";

const randomChars = (n) =>
    Array.from(crypto.randomBytes(n), (byte) => ALPHABET[byte % ALPHABET.length]).join("");

// e.g. DT-7K4Q-M2XP-9C (50 random bits)
const generateVerificationId = () => `DT-${randomChars(4)}-${randomChars(4)}-${randomChars(2)}`;

// Accepts what people type: lowercase, spaces, missing dashes
const normalizeVerificationId = (raw) => {
    const compact = String(raw || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
    const body = compact.startsWith("DT") ? compact.slice(2) : compact;
    if (body.length !== 10) return null;
    const id = `DT-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8)}`;
    return ID_PATTERN.test(id) ? id : null;
};

/**
 * How much of a course the user has watched (active lessons only).
 */
const courseCompletion = async (run, userId, courseId) => {
    const result = await run(
        `SELECT COUNT(*)::int AS total,
                COUNT(vp.id) FILTER (WHERE vp.is_watched = true)::int AS watched
         FROM videos v
         LEFT JOIN video_progress vp ON vp.video_id = v.id AND vp.user_id = $1
         WHERE v.course_id = $2 AND v.is_active = true`,
        [userId, courseId]
    );
    const { total, watched } = result.rows[0];
    return { total, watched, complete: total > 0 && watched >= total };
};

const CERT_COLUMNS =
    "id, verification_id, user_id, course_id, student_name, course_title, lesson_count, issued_at, revoked_at, revoke_reason";

/**
 * Issue the certificate if the user has earned it.
 * @param {Function} run query(text, params)
 * @returns {Promise<{status: 'issued'|'existing'|'revoked'|'no_access'|'not_complete', certificate?: object, progress?: object}>}
 */
const issueCertificate = async (run, userId, courseId) => {
    const existing = await run(
        `SELECT ${CERT_COLUMNS} FROM course_certificates WHERE user_id = $1 AND course_id = $2`,
        [userId, courseId]
    );
    if (existing.rows[0]) {
        return {
            status: existing.rows[0].revoked_at ? "revoked" : "existing",
            certificate: existing.rows[0],
        };
    }

    // Any current purchase counts (app or website)
    const access = await getActiveCourseAccess(run, userId, courseId);
    if (!access) return { status: "no_access" };

    const progress = await courseCompletion(run, userId, courseId);
    if (!progress.complete) return { status: "not_complete", progress };

    const names = await run(
        `SELECT CONCAT_WS(' ', u.first_name, u.last_name) AS student_name, c.name AS course_title
         FROM users u, courses c
         WHERE u.id = $1 AND c.id = $2`,
        [userId, courseId]
    );
    const { student_name, course_title } = names.rows[0];

    // A clash on the random ID is astronomically rare; try again if it happens
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const inserted = await run(
                `INSERT INTO course_certificates (verification_id, user_id, course_id, student_name, course_title, lesson_count)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (user_id, course_id) DO NOTHING
                 RETURNING ${CERT_COLUMNS}`,
                [generateVerificationId(), userId, courseId, student_name, course_title, progress.total]
            );
            if (inserted.rows[0]) return { status: "issued", certificate: inserted.rows[0], progress };
            // Issued by a parallel request
            const again = await run(
                `SELECT ${CERT_COLUMNS} FROM course_certificates WHERE user_id = $1 AND course_id = $2`,
                [userId, courseId]
            );
            return { status: "existing", certificate: again.rows[0] };
        } catch (error) {
            if (error.code !== "23505") throw error;
        }
    }
    throw new Error("Could not create a unique certificate ID");
};

/**
 * What the public check page shows: only what's printed on the certificate.
 */
const publicCertificate = (cert) => ({
    verification_id: cert.verification_id,
    student_name: cert.student_name,
    course_title: cert.course_title,
    issue_date: new Date(cert.issued_at).toISOString().slice(0, 10),
    issuing_body: ISSUING_BODY,
    curriculum_modules_completed: cert.lesson_count,
    status: cert.revoked_at ? "revoked" : "valid",
    ...(cert.revoked_at ? { revoked_on: new Date(cert.revoked_at).toISOString().slice(0, 10) } : {}),
});

// QR code / "check this certificate" link
const verifyUrl = (verificationId) => `${getSiteUrl()}/verify/${verificationId}`;

module.exports = {
    ISSUING_BODY,
    generateVerificationId,
    normalizeVerificationId,
    courseCompletion,
    issueCertificate,
    publicCertificate,
    verifyUrl,
};
