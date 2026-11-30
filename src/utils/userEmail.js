const validator = require("validator");

/**
 * The one stored form of a website account email (users.email).
 *
 * Same rules register/login have always applied through express-validator's
 * normalizeEmail(): lowercase everything, and for Gmail drop dots and "+tags"
 * (John.Doe+course@Gmail.com -> johndoe@gmail.com, which is the same inbox).
 * Every website signup is already stored this way, so using it everywhere
 * keeps existing logins working.
 *
 * Returns null for anything that is not a valid email address.
 */
const canonicalEmail = (raw) => {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || !validator.isEmail(trimmed)) return null;
    return validator.normalizeEmail(trimmed) || null;
};

/**
 * Website users that an email belongs to, best match first.
 *
 * Matches the canonical form, and also the address exactly as typed (ignoring
 * case) for rows saved before the admin panel normalized emails, e.g. an
 * admin-created "John.Doe@gmail.com". Once `npm run audit:emails -- --apply`
 * has rewritten those rows, the canonical match alone finds everyone.
 *
 * @param {Function} run  query(text, params): the pool's query or a client's
 * @param {string} raw    the email as entered
 * @param {string} columns columns to select from users
 */
const findUsersByEmail = async (run, raw, columns = "id, email") => {
    const canonical = canonicalEmail(raw);
    if (!canonical) return [];
    const typed = raw.trim().toLowerCase();
    const result = await run(
        `SELECT ${columns} FROM users
         WHERE email = $1 OR LOWER(email) = $1 OR LOWER(email) = $2
         ORDER BY (email = $1) DESC, created_at ASC`,
        [canonical, typed]
    );
    return result.rows;
};

module.exports = { canonicalEmail, findUsersByEmail };
