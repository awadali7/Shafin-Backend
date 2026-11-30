/**
 * Phone numbers on website accounts (users.phone), stored as E.164
 * (+919876543210) so "98765 43210", "098765-43210" and "+91 98765 43210" are
 * one number and the unique index catches them.
 *
 * Without a country code, a number is read as Indian. Indian mobiles must be
 * 10 digits starting 6-9.
 */
const DEFAULT_COUNTRY_CODE = "91";

const normalizePhone = (raw) => {
    if (raw === undefined || raw === null) return null;
    const text = String(raw).trim();
    if (!text) return null;

    const international = text.startsWith("+") || text.startsWith("00");
    let digits = text.replace(/\D/g, "");
    if (text.startsWith("00")) digits = digits.slice(2);

    let e164;
    if (international) {
        e164 = digits;
    } else if (digits.length === 10) {
        e164 = DEFAULT_COUNTRY_CODE + digits;
    } else if (digits.length === 11 && digits.startsWith("0")) {
        e164 = DEFAULT_COUNTRY_CODE + digits.slice(1);
    } else if (digits.length === 12 && digits.startsWith(DEFAULT_COUNTRY_CODE)) {
        e164 = digits;
    } else {
        return null;
    }

    if (!/^[1-9]\d{7,14}$/.test(e164)) return null;
    if (e164.startsWith("91") && !/^91[6-9]\d{9}$/.test(e164)) return null;
    return `+${e164}`;
};

/**
 * The account using a phone number, if any (optionally not this user).
 * @param {Function} run query(text, params)
 */
const findUserByPhone = async (run, normalizedPhone, columns = "id, email", excludeUserId = null) => {
    if (!normalizedPhone) return null;
    const result = await run(
        `SELECT ${columns} FROM users WHERE phone = $1${excludeUserId ? " AND id <> $2" : ""} LIMIT 1`,
        excludeUserId ? [normalizedPhone, excludeUserId] : [normalizedPhone]
    );
    return result.rows[0] || null;
};

// "johndoe@gmail.com" -> "jo*****@gmail.com" (shown when a code is sent)
const maskEmail = (email) => {
    const [local, domain] = String(email).split("@");
    if (!domain) return "***";
    return `${local.slice(0, 2)}${"*".repeat(Math.max(local.length - 2, 1))}@${domain}`;
};

module.exports = { normalizePhone, findUserByPhone, maskEmail };
