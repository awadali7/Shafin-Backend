const crypto = require("crypto");
const bcrypt = require("bcryptjs");

/**
 * One-time codes for website accounts (table user_otps): sign-up, email
 * verification and password reset. 6 digits, 10 minutes, 5 tries, one new
 * code per minute per address. Only a bcrypt hash is stored; codes are never
 * logged, in any environment.
 */
const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_SECONDS = 60;

class OtpError extends Error {
    constructor(status, code, message, extra = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

const generateCode = () => crypto.randomInt(0, 1000000).toString().padStart(6, "0");

/**
 * Create a code for (destination, purpose), replacing any unused one.
 * Throws OtpError 429 OTP_COOLDOWN if one was sent less than a minute ago.
 * @param {Function} run query(text, params)
 * @returns {Promise<{challengeId: string, code: string}>}
 */
const issueOtp = async (run, { purpose, destination, userId = null, payload = null, channel = "email" }) => {
    const recent = await run(
        `SELECT EXTRACT(EPOCH FROM (NOW() - created_at))::int AS age
         FROM user_otps
         WHERE destination = $1 AND purpose = $2 AND consumed_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1`,
        [destination, purpose]
    );
    const age = recent.rows[0]?.age;
    if (age !== undefined && age !== null && age < OTP_RESEND_SECONDS) {
        const retryAfter = OTP_RESEND_SECONDS - age;
        throw new OtpError(
            429,
            "OTP_COOLDOWN",
            `Please wait ${retryAfter} seconds before asking for a new code.`,
            { retry_after_seconds: retryAfter }
        );
    }

    await run(
        "DELETE FROM user_otps WHERE destination = $1 AND purpose = $2 AND consumed_at IS NULL",
        [destination, purpose]
    );

    const code = generateCode();
    const codeHash = await bcrypt.hash(code, 10);
    const inserted = await run(
        `INSERT INTO user_otps (purpose, channel, destination, user_id, code_hash, payload, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW() + make_interval(mins => $7))
         RETURNING id`,
        [purpose, channel, destination, userId, codeHash, payload ? JSON.stringify(payload) : null, OTP_TTL_MINUTES]
    );
    return { challengeId: inserted.rows[0].id, code };
};

/**
 * Check a code. Every try counts (atomically, outside any transaction, so a
 * rollback can't undo it). On success the code is used up and its row
 * returned (destination, user_id, payload).
 * @param {Function} run query(text, params) - use the pool, not a transaction
 */
const verifyOtp = async (run, { challengeId, purpose, code, userId = null }) => {
    const counted = await run(
        `UPDATE user_otps
         SET attempts = attempts + 1
         WHERE id = $1 AND purpose = $2 AND consumed_at IS NULL
           AND expires_at > NOW() AND attempts < $3
         RETURNING id, destination, user_id, payload, code_hash, attempts`,
        [challengeId, purpose, OTP_MAX_ATTEMPTS]
    );
    const row = counted.rows[0];

    if (!row) {
        const state = await run(
            "SELECT attempts, expires_at <= NOW() AS expired, consumed_at IS NOT NULL AS used FROM user_otps WHERE id = $1 AND purpose = $2",
            [challengeId, purpose]
        );
        const s = state.rows[0];
        if (s && !s.used && s.expired) {
            throw new OtpError(400, "CODE_EXPIRED", "This code has expired. Ask for a new one.");
        }
        if (s && !s.used && s.attempts >= OTP_MAX_ATTEMPTS) {
            throw new OtpError(429, "TOO_MANY_ATTEMPTS", "Too many wrong codes. Ask for a new one.");
        }
        throw new OtpError(400, "INVALID_CODE", "That code isn't right. Check the email and try again.");
    }

    const matches =
        (!userId || row.user_id === userId) &&
        (await bcrypt.compare(String(code || ""), row.code_hash));
    if (!matches) {
        const attemptsLeft = Math.max(OTP_MAX_ATTEMPTS - row.attempts, 0);
        throw new OtpError(
            400,
            "INVALID_CODE",
            attemptsLeft > 0
                ? `That code isn't right. ${attemptsLeft} ${attemptsLeft === 1 ? "try" : "tries"} left.`
                : "Too many wrong codes. Ask for a new one.",
            { attempts_left: attemptsLeft }
        );
    }

    const used = await run(
        "UPDATE user_otps SET consumed_at = NOW() WHERE id = $1 AND consumed_at IS NULL RETURNING id",
        [row.id]
    );
    if (used.rows.length === 0) {
        throw new OtpError(400, "INVALID_CODE", "This code was already used. Ask for a new one.");
    }

    return { destination: row.destination, userId: row.user_id, payload: row.payload };
};

/**
 * Send an OtpError as the response.
 */
const sendOtpError = (res, error) =>
    res.status(error.status).json({
        success: false,
        code: error.code,
        message: error.message,
        ...error.extra,
    });

module.exports = {
    OTP_TTL_MINUTES,
    OTP_MAX_ATTEMPTS,
    OTP_RESEND_SECONDS,
    OtpError,
    issueOtp,
    verifyOtp,
    sendOtpError,
};
