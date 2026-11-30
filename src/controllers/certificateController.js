const { query } = require("../config/database");
const {
    issueCertificate,
    normalizeVerificationId,
    publicCertificate,
    verifyUrl,
} = require("../utils/certificates");

const ownCertificate = (cert) => ({
    ...publicCertificate(cert),
    course_id: cert.course_id,
    issued_at: cert.issued_at,
    verify_url: verifyUrl(cert.verification_id),
});

/**
 * POST /api/certificates/courses/:courseId   (also POST /api/certificates/claim { course_id })
 * Issue (or return) the user's certificate for a course they own and have
 * fully watched. The app prints the returned verification_id and QR link.
 */
const claimCertificate = async (req, res, next) => {
    try {
        const courseId = req.params.courseId || req.body.course_id;
        const result = await issueCertificate(query, req.user.id, courseId);

        switch (result.status) {
            case "issued":
            case "existing":
                return res.status(result.status === "issued" ? 201 : 200).json({
                    success: true,
                    message:
                        result.status === "issued" ? "Certificate issued." : "Certificate already issued.",
                    data: ownCertificate(result.certificate),
                });
            case "not_complete":
                return res.status(403).json({
                    success: false,
                    code: "COURSE_NOT_COMPLETE",
                    error_code: "COURSE_NOT_COMPLETE",
                    message: `Watch every lesson to get the certificate (${result.progress.watched} of ${result.progress.total} done).`,
                    data: { watched: result.progress.watched, total: result.progress.total },
                });
            case "revoked":
                return res.status(403).json({
                    success: false,
                    code: "CERTIFICATE_REVOKED",
                    error_code: "CERTIFICATE_REVOKED",
                    message: "This certificate was withdrawn. Contact support.",
                });
            default:
                return res.status(403).json({
                    success: false,
                    code: "NO_ACCESS",
                    error_code: "NO_ACCESS",
                    message: "You don't have access to this course.",
                });
        }
    } catch (error) {
        next(error);
    }
};

/**
 * GET /api/certificates/mine
 */
const getMyCertificates = async (req, res, next) => {
    try {
        const result = await query(
            `SELECT id, verification_id, user_id, course_id, student_name, course_title, lesson_count,
                    issued_at, revoked_at, revoke_reason
             FROM course_certificates
             WHERE user_id = $1
             ORDER BY issued_at DESC`,
            [req.user.id]
        );
        res.json({ success: true, data: result.rows.map(ownCertificate) });
    } catch (error) {
        next(error);
    }
};

/**
 * GET /api/certificates/verify/:verificationId (public, behind the QR code)
 * Shows only what is printed on the certificate. Never the email or phone.
 */
const verifyCertificate = async (req, res, next) => {
    try {
        const id = normalizeVerificationId(req.params.verificationId);
        const result = id
            ? await query(
                  `SELECT verification_id, student_name, course_title, lesson_count, issued_at, revoked_at
                   FROM course_certificates WHERE verification_id = $1`,
                  [id]
              )
            : { rows: [] };

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                is_valid: false,
                message: "No certificate has this ID. Check it against the certificate.",
            });
        }

        const cert = result.rows[0];
        res.json({
            success: true,
            is_valid: !cert.revoked_at,
            certificate: publicCertificate(cert),
        });
    } catch (error) {
        next(error);
    }
};

/**
 * GET /api/admin/certificates?search=&page=&limit=
 */
const adminListCertificates = async (req, res, next) => {
    try {
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 25, 1), 100);
        const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
        const params = [];
        let where = "";
        if (search) {
            params.push(`%${search}%`);
            where = `WHERE cc.verification_id ILIKE $1 OR cc.student_name ILIKE $1 OR cc.course_title ILIKE $1 OR u.email ILIKE $1`;
        }
        const total = await query(
            `SELECT COUNT(*)::int AS n FROM course_certificates cc JOIN users u ON u.id = cc.user_id ${where}`,
            params
        );
        const rows = await query(
            `SELECT cc.id, cc.verification_id, cc.student_name, cc.course_title, cc.lesson_count,
                    cc.issued_at, cc.revoked_at, cc.revoke_reason, u.email AS user_email
             FROM course_certificates cc
             JOIN users u ON u.id = cc.user_id
             ${where}
             ORDER BY cc.issued_at DESC
             LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, (page - 1) * limit]
        );
        res.json({
            success: true,
            data: {
                certificates: rows.rows,
                pagination: { page, limit, total: total.rows[0].n, pages: Math.ceil(total.rows[0].n / limit) },
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/admin/certificates/:id/revoke { reason }
 * Withdraw a certificate (e.g. issued by mistake). Its QR page then says
 * "withdrawn"; the record is kept.
 */
const adminRevokeCertificate = async (req, res, next) => {
    try {
        const result = await query(
            `UPDATE course_certificates
             SET revoked_at = NOW(), revoked_by = $2, revoke_reason = $3
             WHERE id = $1 AND revoked_at IS NULL
             RETURNING verification_id`,
            [req.params.id, req.user.id, req.body.reason || null]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Certificate not found, or already withdrawn.",
            });
        }
        res.json({
            success: true,
            message: `Certificate ${result.rows[0].verification_id} withdrawn.`,
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    claimCertificate,
    getMyCertificates,
    verifyCertificate,
    adminListCertificates,
    adminRevokeCertificate,
};
