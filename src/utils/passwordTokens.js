const crypto = require("crypto");
const bcrypt = require("bcryptjs");

// How long an emailed password link stays valid
const RESET_TTL_HOURS = 1; // user asked from the login screen
const ADMIN_RESET_TTL_HOURS = 24; // admin sent it from the Users tab
const SETUP_TTL_HOURS = 72; // account created for the user by an admin

/**
 * Only this hash is stored in password_resets.token_hash. The raw token
 * exists only in the emailed link, so a database leak can't be used to
 * reset anyone's password.
 */
const hashToken = (token) =>
    crypto.createHash("sha256").update(String(token)).digest("hex");

/**
 * Create a single-use password link token for a user, replacing any earlier
 * one, and return the raw token to put in the email.
 *
 * @param {Function} run query(text, params): the pool's query or a client's
 */
const issuePasswordToken = async (run, userId, ttlHours) => {
    const token = crypto.randomBytes(32).toString("hex");
    await run("DELETE FROM password_resets WHERE user_id = $1", [userId]);
    await run(
        `INSERT INTO password_resets (user_id, token_hash, expires_at)
         VALUES ($1, $2, NOW() + make_interval(hours => $3))`,
        [userId, hashToken(token), ttlHours]
    );
    return token;
};

/**
 * Log the user out everywhere (after their password changes).
 */
const endAllSessions = (run, userId) =>
    run(
        `UPDATE user_sessions SET is_active = false
         WHERE user_id = $1 AND is_active = true`,
        [userId]
    );

/**
 * A real bcrypt hash of random bytes: no one knows a password that matches
 * it. Used for accounts an admin creates without a password; the user sets
 * their own from the emailed link.
 */
const unusablePasswordHash = () =>
    bcrypt.hash(crypto.randomBytes(32).toString("hex"), 12);

module.exports = {
    RESET_TTL_HOURS,
    ADMIN_RESET_TTL_HOURS,
    SETUP_TTL_HOURS,
    hashToken,
    issuePasswordToken,
    endAllSessions,
    unusablePasswordHash,
};
