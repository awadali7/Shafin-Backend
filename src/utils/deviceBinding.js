/**
 * The account's Android phone (one per account): who holds it, binding,
 * the checkout Device ID check, and the device audit log.
 *
 * Rules (WEB_DEV_HANDOFF_GUIDE v1.0.0, Courses app v3.1.0):
 * - A phone is bound when an Android licence is paid for with its Device ID
 *   (checkout), or, for an account that has an Android licence but no phone
 *   (old purchases, admin grants, after an admin unbind), at the next app
 *   login / sync / first play on a phone.
 * - Another phone is refused at login and on every app request (403
 *   DEVICE_LIMIT_EXCEEDED) until an admin unbinds.
 * - A reinstall on the same phone (same ANDROID_ID, new Device ID) rebinds.
 * - One account per phone.
 *
 * Functions that write expect `run` to be a transaction client's query: the
 * binding is wrapped in a SAVEPOINT so "phone taken by another account"
 * (unique index) doesn't abort the caller's transaction (e.g. a payment).
 */

const { hashDeviceId, parseDtDeviceId } = require("./deviceIdentity");

const ACCOUNT_DEVICE_COLUMNS = `bound_device_id, bound_device_hash, bound_android_id_hash,
                                bound_device_model, device_bound_at`;

/**
 * The account's phone in the shape the playback check uses, or null.
 * device_id is null for phones bound before Device IDs were stored in plain.
 */
const toBinding = (row) =>
    row && row.bound_device_hash
        ? {
              device_id: row.bound_device_id || null,
              device_id_hash: row.bound_device_hash,
              android_id_hash: row.bound_android_id_hash || null,
              device_model: row.bound_device_model || null,
              bound_at: row.device_bound_at || null,
          }
        : null;

const getAccountDevice = async (run, userId, { forUpdate = false } = {}) => {
    const result = await run(
        `SELECT id, ${ACCOUNT_DEVICE_COLUMNS} FROM users WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`,
        [userId]
    );
    return toBinding(result.rows[0]);
};

/**
 * Pure: how a phone relates to the account's bound phone.
 * @returns {'unbound'|'match'|'same_phone'|'mismatch'}
 */
const compareDevice = (binding, device) => {
    if (!binding) return "unbound";
    if (device?.deviceIdHash && binding.device_id_hash === device.deviceIdHash) return "match";
    if (
        device?.androidIdHash &&
        binding.android_id_hash &&
        binding.android_id_hash === device.androidIdHash
    ) {
        return "same_phone";
    }
    return "mismatch";
};

const logDeviceEvent = (
    run,
    { userId, deviceId = null, deviceHash = null, androidIdHash = null, deviceModel = null, action, source = null, adminId = null, note = null, limitOverridden = false }
) =>
    run(
        `INSERT INTO device_audit_logs (user_id, device_id, device_hash, android_id_hash, device_model,
                                        action, source, admin_id, note, limit_overridden)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [userId, deviceId, deviceHash, androidIdHash, deviceModel, action, source, adminId, note, limitOverridden]
    );

/**
 * Bind (or re-bind) the account to a phone.
 * @param {object} device { deviceId?, deviceIdHash, androidIdHash?, deviceModel? }
 * @returns {Promise<'bound'|'in_use'>} in_use = the phone belongs to another account
 */
const bindAccountDevice = async (
    run,
    userId,
    device,
    { action = "bound", source = null, adminId = null, note = null, limitOverridden = false } = {}
) => {
    await run("SAVEPOINT bind_account_device");
    try {
        await run(
            `UPDATE users
             SET bound_device_id = $2, bound_device_hash = $3, bound_android_id_hash = $4,
                 bound_device_model = $5, device_bound_at = NOW()
             WHERE id = $1`,
            [userId, device.deviceId || null, device.deviceIdHash, device.androidIdHash || null, device.deviceModel || null]
        );
    } catch (error) {
        await run("ROLLBACK TO SAVEPOINT bind_account_device");
        if (error.code === "23505") return "in_use";
        throw error;
    }
    await run("RELEASE SAVEPOINT bind_account_device");
    await logDeviceEvent(run, {
        userId,
        deviceId: device.deviceId || null,
        deviceHash: device.deviceIdHash,
        androidIdHash: device.androidIdHash || null,
        deviceModel: device.deviceModel || null,
        action,
        source,
        adminId,
        note,
        limitOverridden,
    });
    return "bound";
};

/**
 * The bound phone logged in again: store its plain Device ID if it was bound
 * before those were kept, and its model / ANDROID_ID if they were missing.
 */
const refreshAccountDevice = (run, userId, device) =>
    run(
        `UPDATE users
         SET bound_device_id = COALESCE(bound_device_id, $2),
             bound_android_id_hash = COALESCE(bound_android_id_hash, $3),
             bound_device_model = COALESCE($4, bound_device_model)
         WHERE id = $1 AND bound_device_hash = $5`,
        [userId, device.deviceId || null, device.androidIdHash || null, device.deviceModel || null, device.deviceIdHash]
    );

const hasActiveAppLicence = async (run, userId) => {
    const result = await run(
        `SELECT 1 FROM course_access
         WHERE user_id = $1 AND is_active = true AND app_access = true
           AND CURRENT_TIMESTAMP BETWEEN access_start AND access_end
         LIMIT 1`,
        [userId]
    );
    return result.rows.length > 0;
};

/** Sign the account's app out everywhere (next app request: 401). */
const endAppSessions = (run, userId) =>
    run(
        `UPDATE user_sessions SET is_active = false
         WHERE user_id = $1 AND client = 'app' AND is_active = true`,
        [userId]
    );

/**
 * App login on a phone (inside a transaction).
 * @returns {Promise<{allowed: boolean, status: string, binding: object|null}>}
 *   status: 'match' | 'rebound' | 'bound' | 'in_use' | 'unbound' | 'mismatch'
 */
const resolveAppLogin = async (run, userId, device) => {
    const binding = await getAccountDevice(run, userId, { forUpdate: true });
    const relation = compareDevice(binding, device);

    if (relation === "mismatch") {
        await logDeviceEvent(run, {
            userId,
            deviceId: device.deviceId,
            deviceHash: device.deviceIdHash,
            androidIdHash: device.androidIdHash,
            deviceModel: device.deviceModel,
            action: "blocked_attempt",
            source: "app_login",
        });
        return { allowed: false, status: "mismatch", binding };
    }

    if (relation === "match") {
        await refreshAccountDevice(run, userId, device);
        return { allowed: true, status: "match", binding: await getAccountDevice(run, userId) };
    }

    if (relation === "same_phone") {
        // Reinstall: the app made a new Device ID on the same phone
        const result = await bindAccountDevice(
            run,
            userId,
            { ...device, deviceModel: device.deviceModel || binding.device_model },
            { action: "rebound_same_phone", source: "app_login" }
        );
        return {
            allowed: result === "bound",
            status: result === "bound" ? "rebound" : "in_use",
            binding: result === "bound" ? await getAccountDevice(run, userId) : binding,
        };
    }

    // No phone yet: bind this one only if there's something to play on it
    if (!(await hasActiveAppLicence(run, userId))) {
        return { allowed: true, status: "unbound", binding: null };
    }
    const result = await bindAccountDevice(run, userId, device, { source: "app_login" });
    return {
        allowed: true,
        status: result,
        binding: result === "bound" ? await getAccountDevice(run, userId) : null,
    };
};

/**
 * An app session on an account with an Android licence but no phone yet
 * (admin grant while logged in, purchase without a Device ID): bind this
 * phone, as login would have. Used by "Sync purchases", first play and
 * activate. Returns the account's binding afterwards.
 *
 * @param {Function} getClient database getClient (opens its own transaction)
 */
const bindAppSessionIfUnbound = async (getClient, user, source) => {
    const session = user?.session;
    if (session?.client !== "app" || !session.deviceIdHash) return null;
    if (session.deviceHeader !== "match" && session.deviceHeader !== "grace") return null;

    const client = await getClient();
    const run = client.query.bind(client);
    try {
        await run("BEGIN");
        let binding = await getAccountDevice(run, user.id, { forUpdate: true });
        if (!binding && (await hasActiveAppLicence(run, user.id))) {
            const model = await run(
                "SELECT device_model FROM user_sessions WHERE session_token = $1",
                [user.sessionId]
            );
            const result = await bindAccountDevice(
                run,
                user.id,
                {
                    deviceId: session.deviceId || null,
                    deviceIdHash: session.deviceIdHash,
                    androidIdHash: session.androidIdHash,
                    deviceModel: model.rows[0]?.device_model || null,
                },
                { source }
            );
            if (result === "bound") binding = await getAccountDevice(run, user.id);
        }
        await run("COMMIT");
        return binding;
    } catch (error) {
        await run("ROLLBACK").catch(() => {});
        throw error;
    } finally {
        client.release();
    }
};

const CHECKOUT_DEVICE_MESSAGES = {
    DEVICE_ID_REQUIRED:
        "Enter your Android Device ID. Open the DiagTools app → Profile & Device ID → Copy Device ID.",
    INVALID_DEVICE_ID:
        "That isn't a DiagTools Device ID. It looks like DT-XXXX-XXXX-XXXX: copy it from the app's Profile & Device ID screen.",
    DEVICE_ID_DIFFERENT:
        "Your account is already linked to another Android phone. Android courses play only on that phone; contact support to change it.",
    DEVICE_IN_USE:
        "This Device ID is linked to another DiagTools account. Check you copied it from your own phone, or contact support.",
    DEVICE_NOT_SEEN:
        "This Device ID hasn't logged in to your account yet. Log in to the DiagTools app on that phone with this account, then copy the Device ID shown there.",
};

/**
 * Checkout / pre-check: may this account buy an Android licence for this
 * Device ID? Already-bound accounts may leave it empty (their phone is used).
 *
 * @returns {Promise<{ok: true, status: 'bound_to_you'|'will_bind', device: object|null, binding: object|null}
 *                  | {ok: false, code: string, message: string, binding: object|null}>}
 */
const checkCheckoutDevice = async (run, userId, rawDeviceId) => {
    const binding = await getAccountDevice(run, userId);
    const provided = typeof rawDeviceId === "string" && rawDeviceId.trim() !== "";
    const fail = (code) => ({ ok: false, code, message: CHECKOUT_DEVICE_MESSAGES[code], binding });

    if (!provided) {
        return binding
            ? { ok: true, status: "bound_to_you", device: null, binding }
            : fail("DEVICE_ID_REQUIRED");
    }

    const deviceId = parseDtDeviceId(rawDeviceId);
    if (!deviceId) return fail("INVALID_DEVICE_ID");
    const deviceIdHash = hashDeviceId(deviceId);

    if (binding) {
        return binding.device_id_hash === deviceIdHash
            ? { ok: true, status: "bound_to_you", device: { deviceId, deviceIdHash }, binding }
            : fail("DEVICE_ID_DIFFERENT");
    }

    const owner = await run("SELECT id FROM users WHERE bound_device_hash = $1 AND id <> $2", [
        deviceIdHash,
        userId,
    ]);
    if (owner.rows.length > 0) return fail("DEVICE_IN_USE");

    // The app shows the ID only after logging in, so a real one has an app
    // session on this account. This catches typos and other people's IDs.
    const seen = await run(
        `SELECT android_id_hash, device_model FROM user_sessions
         WHERE user_id = $1 AND client = 'app' AND device_id_hash = $2
         ORDER BY created_at DESC LIMIT 1`,
        [userId, deviceIdHash]
    );
    if (seen.rows.length === 0) return fail("DEVICE_NOT_SEEN");

    return {
        ok: true,
        status: "will_bind",
        device: {
            deviceId,
            deviceIdHash,
            androidIdHash: seen.rows[0].android_id_hash || null,
            deviceModel: seen.rows[0].device_model || null,
        },
        binding: null,
    };
};

/** What the website / admin may show about a binding (never the hashes). */
const publicBinding = (binding) =>
    binding
        ? {
              bound: true,
              bound_device_id: binding.device_id,
              bound_device_model: binding.device_model,
              device_bound_at: binding.bound_at,
          }
        : { bound: false, bound_device_id: null, bound_device_model: null, device_bound_at: null };

module.exports = {
    toBinding,
    getAccountDevice,
    compareDevice,
    logDeviceEvent,
    bindAccountDevice,
    refreshAccountDevice,
    hasActiveAppLicence,
    endAppSessions,
    resolveAppLogin,
    bindAppSessionIfUnbound,
    checkCheckoutDevice,
    publicBinding,
    CHECKOUT_DEVICE_MESSAGES,
};
