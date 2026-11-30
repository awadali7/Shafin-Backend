const crypto = require("crypto");

/**
 * Device identity for the Android Courses app.
 *
 * The app generates a random UUID on first launch and keeps it in secure
 * storage (excluded from backup). It may also send ANDROID_ID, which survives
 * a reinstall on the same phone, so a reinstall can rebind without an admin
 * reset. Both are stored and compared only as SHA-256 hashes: a database
 * leak can't be used to impersonate a customer's phone.
 */

// Lengths the app may send: a UUID is 36 characters; ANDROID_ID is 16 hex
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{16,128}$/;
const ANDROID_ID_PATTERN = /^[A-Za-z0-9]{8,64}$/;

const hashWithPrefix = (prefix, value) =>
    crypto.createHash("sha256").update(`${prefix}:${value}`).digest("hex");

const hashDeviceId = (deviceId) => hashWithPrefix("device", String(deviceId).trim());
const hashAndroidId = (androidId) =>
    hashWithPrefix("android", String(androidId).trim().toLowerCase());

/**
 * The device fields of a login or register request, ready to store.
 * Returns null when the request has no device_id, i.e. a website login (or
 * an old app build, which is treated like the website).
 */
const readAppDevice = (body = {}) => {
    const deviceId = typeof body.device_id === "string" ? body.device_id.trim() : "";
    if (!deviceId) return null;

    const androidId = typeof body.android_id === "string" ? body.android_id.trim() : "";
    const model =
        typeof body.device_model === "string" ? body.device_model.trim().slice(0, 150) : "";

    return {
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
    ANDROID_ID_PATTERN,
    hashDeviceId,
    hashAndroidId,
    readAppDevice,
};
