const crypto = require("crypto");

/**
 * Device identity for the Android Courses app.
 *
 * App v3.1.0+ makes a persistent Device ID shaped DT-XXXX-XXXX-XXXX, shows it
 * to the customer (who pastes it at checkout for an Android licence) and sends
 * it at login and as X-Device-Id. Older builds sent a random UUID. The app may
 * also send ANDROID_ID, which survives a reinstall on the same phone, so a
 * reinstall can rebind without an admin.
 *
 * Comparisons use SHA-256 hashes (sessions only store the hash). The account's
 * bound Device ID is also kept in plain text (users.bound_device_id), since
 * the customer and admins need to see and search it.
 */

// Lengths the app may send: a DT ID is 17 characters, a UUID 36; ANDROID_ID is 16 hex
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;
const ANDROID_ID_PATTERN = /^[A-Za-z0-9]{8,64}$/;

// DT- + 3 groups of 4 letters/digits. The handoff guide's alphabet leaves out
// 0/O/1/I, but its own example (DT-9F4K-72MP-8X1Q) has a 1, so any letter or
// digit is accepted: refusing a real ID would block a paying customer. The
// "has this phone logged in to your account" check (deviceBinding.js) is
// what catches typos.
const DT_GROUP = "[A-Z0-9]{4}";
const DT_DEVICE_ID_PATTERN = new RegExp(`^DT-${DT_GROUP}-${DT_GROUP}-${DT_GROUP}$`);

/**
 * One stored form per Device ID: trimmed; DT IDs upper-case, so a pasted
 * "dt-9f4k-72mp-8x1q" is the same phone. Other (UUID) IDs are kept as sent.
 */
const normalizeDeviceId = (raw) => {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim();
    return /^dt-/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
};

/**
 * A Device ID typed or pasted at checkout / by an admin: spaces removed,
 * upper-case, must be the app's DT-XXXX-XXXX-XXXX form. Returns null if not.
 */
const parseDtDeviceId = (raw) => {
    if (typeof raw !== "string") return null;
    const compact = raw.replace(/\s+/g, "").toUpperCase();
    return DT_DEVICE_ID_PATTERN.test(compact) ? compact : null;
};

const hashWithPrefix = (prefix, value) =>
    crypto.createHash("sha256").update(`${prefix}:${value}`).digest("hex");

const hashDeviceId = (deviceId) => hashWithPrefix("device", normalizeDeviceId(String(deviceId)));
const hashAndroidId = (androidId) =>
    hashWithPrefix("android", String(androidId).trim().toLowerCase());

/**
 * The device fields of a login or register request, ready to store.
 * Returns null when the request has no device_id, i.e. a website login (or
 * an old app build, which is treated like the website).
 */
const readAppDevice = (body = {}) => {
    const deviceId = normalizeDeviceId(body.device_id);
    if (!deviceId) return null;

    const androidId = typeof body.android_id === "string" ? body.android_id.trim() : "";
    const model =
        typeof body.device_model === "string" ? body.device_model.trim().slice(0, 150) : "";

    return {
        deviceId,
        deviceIdHash: hashDeviceId(deviceId),
        androidIdHash: androidId ? hashAndroidId(androidId) : null,
        deviceModel: model || null,
    };
};

/**
 * App builds made before X-Device-Id existed don't send it. Until the date in
 * DEVICE_HEADER_GRACE_UNTIL (e.g. 2027-01-15) a missing header is accepted
 * for app sessions; after it, or when unset, the header is required. A header
 * that names a different device is always refused.
 */
const deviceHeaderGraceActive = (now = new Date()) => {
    const until = Date.parse(process.env.DEVICE_HEADER_GRACE_UNTIL || "");
    return Number.isFinite(until) && now.getTime() < until;
};

module.exports = {
    deviceHeaderGraceActive,
    DEVICE_ID_PATTERN,
    DT_DEVICE_ID_PATTERN,
    normalizeDeviceId,
    parseDtDeviceId,
    ANDROID_ID_PATTERN,
    hashDeviceId,
    hashAndroidId,
    readAppDevice,
};
