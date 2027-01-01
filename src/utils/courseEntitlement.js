/**
 * Who may play a course's paid lessons, and where.
 *
 * - Website session: needs an active purchase with web_access.
 * - App session: needs an active purchase with app_access, on the account's
 *   bound Android phone (users.bound_device_hash, see utils/deviceBinding.js).
 *   One phone per account.
 * - Admins may play everything; the course's introduction (its first lesson
 *   by position, see utils/lessonAccess.js) is a free preview everywhere.
 * - Free courses (courses.is_free): every lesson, for everyone, anywhere.
 *
 * A session is an app session only if it was created by an app login that
 * sent a device_id (user_sessions.client = 'app'). Old app builds that send
 * none are treated as the website, so existing purchases (web_access = true)
 * keep playing in them.
 */

const { getAccountDevice } = require("./deviceBinding");

// The Courses app shows this as "Account already linked to another device"
const ACCOUNT_LINKED_MESSAGE =
    "This account is already linked to another device. Please contact support.";
const DEVICE_MISMATCH_MESSAGE = ACCOUNT_LINKED_MESSAGE;

const ALLOW = Object.freeze({ allowed: true });

// The Courses app (mobile checklist v2) shows its "device locked" screen for
// error_code DEVICE_LIMIT_EXCEEDED with data.bound_device_model/support_phone.
// `code` keeps this server's name; `error_code` is what the app reads.
const APP_ERROR_CODES = { DEVICE_MISMATCH: "DEVICE_LIMIT_EXCEEDED" };

const supportPhone = () => process.env.SUPPORT_PHONE || "+91 87143 88741";

/**
 * Response body for a refused device/playback check.
 * @param {object|null} binding the purchase's device (for DEVICE_MISMATCH)
 */
const deviceErrorBody = (code, message, binding = null, extraData = {}) => ({
    success: false,
    code,
    error_code: APP_ERROR_CODES[code] || code,
    message,
    ...(code === "DEVICE_MISMATCH"
        ? {
              data: {
                  bound_device_model: binding?.device_model || null,
                  bound_at: binding?.bound_at || null,
                  support_phone: supportPhone(),
                  ...extraData,
              },
          }
        : {}),
});

const deny = (status, code, message) => ({ allowed: false, status, code, message });

/**
 * Pure decision (unit tested).
 * @param {object} p
 * @param {boolean} p.isAdmin
 * @param {boolean} p.isPreview   the course's introduction (free preview)
 * @param {boolean} p.isFree      the course is free
 * @param {object|null} p.access  active course_access row (app_access, web_access)
 * @param {'web'|'app'} p.client
 * @param {object|null} p.binding the account's bound phone (deviceBinding.toBinding), app only
 * @param {string|null} p.deviceIdHash  this session's device
 * @param {string|null} p.androidIdHash this session's ANDROID_ID hash
 * @param {'match'|'mismatch'|'missing'} p.deviceHeader X-Device-Id vs the session's device
 */
const decideContentAccess = ({
    isAdmin = false,
    isPreview = false,
    isFree = false,
    access = null,
    client = "web",
    binding = null,
    deviceIdHash = null,
    androidIdHash = null,
    deviceHeader = "missing",
}) => {
    if (isAdmin || isPreview || isFree) return ALLOW;
    if (!access) return deny(403, "NO_ACCESS", "You don't have access to this course.");

    if (client === "app") {
        if (!access.app_access) {
            return deny(403, "NO_APP_ACCESS", "This purchase doesn't include the Android app.");
        }
        if (deviceHeader === "missing") {
            return deny(400, "DEVICE_ID_REQUIRED", "Update the DiagTools app to watch this course.");
        }
        if (deviceHeader !== "match" && deviceHeader !== "grace") {
            return deny(403, "DEVICE_MISMATCH", DEVICE_MISMATCH_MESSAGE);
        }
        if (!binding) {
            return deny(409, "NOT_ACTIVATED", "Activate this course on this device first.");
        }
        if (deviceIdHash && binding.device_id_hash === deviceIdHash) return ALLOW;
        // Same phone after a reinstall (new Device ID, same ANDROID_ID): the
        // next app login rebinds without an admin
        if (androidIdHash && binding.android_id_hash && binding.android_id_hash === androidIdHash) {
            return deny(409, "NOT_ACTIVATED", "Log in to the app again to use this phone.");
        }
        return deny(403, "DEVICE_MISMATCH", DEVICE_MISMATCH_MESSAGE);
    }

    if (!access.web_access) {
        return deny(
            403,
            "WEB_ACCESS_REQUIRED",
            "This course plays in the DiagTools Android app. Website access is an optional add-on."
        );
    }
    return ALLOW;
};

/**
 * 'app' (with its device) or 'web', from the session authenticate() loaded.
 */
const sessionChannel = (user) =>
    user?.session?.client === "app"
        ? {
              client: "app",
              deviceId: user.session.deviceId || null,
              deviceIdHash: user.session.deviceIdHash || null,
              androidIdHash: user.session.androidIdHash || null,
              deviceHeader: user.session.deviceHeader || "missing",
          }
        : {
              client: "web",
              deviceId: null,
              deviceIdHash: null,
              androidIdHash: null,
              deviceHeader: "not_applicable",
          };

/**
 * The user's current purchase of a course, or null.
 * @param {Function} run query(text, params): pool or transaction client
 */
const getActiveCourseAccess = async (run, userId, courseId, { forUpdate = false } = {}) => {
    const result = await run(
        `SELECT id, user_id, course_id, access_start, access_end, app_access, web_access
         FROM course_access
         WHERE user_id = $1 AND course_id = $2 AND is_active = true
           AND CURRENT_TIMESTAMP BETWEEN access_start AND access_end
         ORDER BY access_end DESC
         LIMIT 1${forUpdate ? " FOR UPDATE" : ""}`,
        [userId, courseId]
    );
    return result.rows[0] || null;
};

/** 'web' | 'android' | 'both' for a purchase, null without one. */
const licenceTypeOf = (access) => {
    if (!access) return null;
    if (access.app_access && access.web_access) return "both";
    if (access.app_access) return "android";
    if (access.web_access) return "web";
    return null;
};

/**
 * Everything a lesson endpoint needs to decide what to send this caller for
 * a course's paid lessons.
 * @param {object} [options]
 * @param {boolean} [options.isFree] the course is free (everything plays)
 */
const resolveCourseAccess = async (run, user, courseId, { isFree = false } = {}) => {
    const channel = sessionChannel(user);
    const isAdmin = user?.role === "admin";
    const access = user ? await getActiveCourseAccess(run, user.id, courseId) : null;
    const binding =
        access && channel.client === "app" ? await getAccountDevice(run, user.id) : null;
    const decision = decideContentAccess({
        isAdmin,
        isPreview: false,
        isFree,
        access,
        client: channel.client,
        binding,
        deviceIdHash: channel.deviceIdHash,
        androidIdHash: channel.androidIdHash,
        deviceHeader: channel.deviceHeader,
    });
    return { channel, isAdmin, isFree, access, binding, decision };
};

/**
 * Access summary returned with lesson lists, so clients can explain a lock
 * ("plays in the app", "activate on this device") instead of guessing.
 */
const accessSummary = ({ access, binding, channel, decision, isFree = false }) => ({
    has_access: Boolean(access),
    is_free: Boolean(isFree),
    access_status: courseAccessStatus({ isFree, access, client: channel.client }),
    licence_type: licenceTypeOf(access),
    app_access: Boolean(access?.app_access),
    web_access: Boolean(access?.web_access),
    can_play_here: decision.allowed,
    reason: decision.allowed ? null : decision.code,
    client: channel.client,
    device_activated: channel.client === "app" ? Boolean(binding) : undefined,
});

/**
 * What a course list shows for a course (course list badges):
 *   'free'          free course, everything open to everyone
 *   'purchased'     bought, and the purchase plays here (website or app)
 *   'intro_only'    bought for the other platform (e.g. an Android licence
 *                   seen on the website): only the introduction plays here
 *   'not_purchased' not bought: the introduction is a free preview
 * @param {object} p
 * @param {boolean} p.isFree
 * @param {object|null} p.access the active purchase (app_access, web_access)
 * @param {'web'|'app'} p.client
 */
const courseAccessStatus = ({ isFree = false, access = null, client = "web" }) => {
    if (isFree) return "free";
    if (!access) return "not_purchased";
    const playsHere = client === "app" ? access.app_access : access.web_access;
    return playsHere ? "purchased" : "intro_only";
};

/**
 * The user's active purchase of each course, by course id (the same row
 * getActiveCourseAccess picks: latest access_end).
 * @returns {Promise<Map<string, object>>}
 */
const getActiveAccessByCourse = async (run, userId) => {
    const result = await run(
        `SELECT DISTINCT ON (course_id) course_id, app_access, web_access
         FROM course_access
         WHERE user_id = $1 AND is_active = true
           AND CURRENT_TIMESTAMP BETWEEN access_start AND access_end
         ORDER BY course_id, access_end DESC`,
        [userId]
    );
    return new Map(result.rows.map((row) => [row.course_id, row]));
};

module.exports = {
    ACCOUNT_LINKED_MESSAGE,
    DEVICE_MISMATCH_MESSAGE,
    licenceTypeOf,
    deviceErrorBody,
    supportPhone,
    decideContentAccess,
    sessionChannel,
    getActiveCourseAccess,
    resolveCourseAccess,
    accessSummary,
    courseAccessStatus,
    getActiveAccessByCourse,
};
