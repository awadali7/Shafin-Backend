const { query, getClient } = require("../config/database");
const {
    DEVICE_MISMATCH_MESSAGE,
    deviceErrorBody,
    sessionChannel,
    getActiveCourseAccess,
    licenceTypeOf,
} = require("../utils/courseEntitlement");
const {
    getAccountDevice,
    bindAccountDevice,
    bindAppSessionIfUnbound,
    logDeviceEvent,
    endAppSessions,
    publicBinding,
} = require("../utils/deviceBinding");
const { hashDeviceId, parseDtDeviceId } = require("../utils/deviceIdentity");

/**
 * The account's Android phone (one per account, utils/deviceBinding.js):
 * the app's activate call, and the admin side (unbind, manual bind, history,
 * purchases and licences).
 */

// Admin -> Settings: course_device_resets_per_year (0 = no limit). Counts
// admin unbinds per account in the last 12 months.
const RESET_LIMIT_SETTING = "course_device_resets_per_year";
const DEFAULT_RESET_LIMIT = 2;

const getResetLimit = async (run) => {
    const result = await run("SELECT setting_value FROM site_settings WHERE setting_key = $1", [
        RESET_LIMIT_SETTING,
    ]);
    const value = parseInt(result.rows[0]?.setting_value, 10);
    return Number.isInteger(value) && value >= 0 ? value : DEFAULT_RESET_LIMIT;
};

const countUnbindsLastYear = async (run, userId) => {
    const result = await run(
        `SELECT COUNT(*)::int AS n FROM device_audit_logs
         WHERE user_id = $1 AND action = 'unbound_by_admin'
           AND created_at > NOW() - INTERVAL '365 days'`,
        [userId]
    );
    return result.rows[0]?.n || 0;
};

const limitMessage = (used, limit) =>
    `This account's phone has been unbound ${used} time${used === 1 ? "" : "s"} in the last 12 months (limit ${limit}). Tick "override" and give a reason to do it anyway.`;

/**
 * Free the account's phone, inside the caller's transaction (user row
 * locked). Signs the app out (its next request gets 401), so the next phone
 * that logs in with an Android licence becomes the account's phone.
 *
 * @returns {Promise<{status: 'not_bound'|'limit'|'unbound', used: number, limit: number, overLimit?: boolean}>}
 */
const unbindAccount = async (run, userId, { adminId, reason = "", override = false }) => {
    const binding = await getAccountDevice(run, userId, { forUpdate: true });
    const limit = await getResetLimit(run);
    const used = await countUnbindsLastYear(run, userId);
    if (!binding) return { status: "not_bound", used, limit };

    const overLimit = limit > 0 && used >= limit;
    if (overLimit && !override) return { status: "limit", used, limit };

    await run(
        `UPDATE users
         SET bound_device_id = NULL, bound_device_hash = NULL, bound_android_id_hash = NULL,
             bound_device_model = NULL, device_bound_at = NULL
         WHERE id = $1`,
        [userId]
    );
    await logDeviceEvent(run, {
        userId,
        deviceId: binding.device_id,
        deviceHash: binding.device_id_hash,
        androidIdHash: binding.android_id_hash,
        deviceModel: binding.device_model,
        action: "unbound_by_admin",
        source: "admin",
        adminId,
        note: reason || null,
        limitOverridden: overLimit,
    });
    // Per-course bindings from before account phones: end them too, so the
    // old history table never disagrees
    await run(
        `UPDATE device_bindings
         SET is_active = false, ended_at = NOW(), ended_by = $2, end_reason = 'admin_reset', end_note = $3
         WHERE user_id = $1 AND is_active = true`,
        [userId, adminId, reason || null]
    );
    await endAppSessions(run, userId);
    return { status: "unbound", used: used + 1, limit, overLimit };
};

const inTransaction = async (work) => {
    const client = await getClient();
    const run = client.query.bind(client);
    try {
        await run("BEGIN");
        const result = await work(run);
        await run(result?.rollback ? "ROLLBACK" : "COMMIT");
        return result;
    } catch (error) {
        await run("ROLLBACK").catch(() => {});
        throw error;
    } finally {
        client.release();
    }
};

const sendUnbindResult = (res, result) => {
    if (result.status === "not_found") {
        return res.status(404).json({ success: false, message: "User not found" });
    }
    if (result.status === "not_bound") {
        return res.status(409).json({
            success: false,
            code: "NOT_BOUND",
            message: "This account isn't linked to an Android phone.",
        });
    }
    if (result.status === "limit") {
        return res.status(409).json({
            success: false,
            code: "RESET_LIMIT_REACHED",
            message: limitMessage(result.used, result.limit),
            data: { resets_used: result.used, limit: result.limit },
        });
    }
    return res.json({
        success: true,
        message:
            "Phone unbound. The app on it is signed out within seconds; the next phone that logs in with this account becomes its phone.",
        data: { resets_used: result.used, limit: result.limit, limit_overridden: result.overLimit },
    });
};

/**
 * POST /api/courses/:id/activate (Android app session)
 *
 * Kept for app builds that call it. Phones are per account now: this binds
 * the account to this phone if it has none yet, and says whether this
 * course plays here.
 */
const activateCourse = async (req, res, next) => {
    try {
        const channel = sessionChannel(req.user);
        if (channel.client !== "app" || !channel.deviceIdHash) {
            return res.status(400).json({
                success: false,
                code: "APP_SESSION_REQUIRED",
                message: "Log in from the DiagTools Android app to activate this course.",
            });
        }
        if (channel.deviceHeader === "missing") {
            return res
                .status(400)
                .json(deviceErrorBody("DEVICE_ID_REQUIRED", "Update the DiagTools app to watch this course."));
        }
        if (channel.deviceHeader === "mismatch") {
            return res.status(403).json(deviceErrorBody("DEVICE_MISMATCH", DEVICE_MISMATCH_MESSAGE));
        }

        const access = await getActiveCourseAccess(query, req.user.id, req.params.id);
        if (!access) {
            return res.status(403).json({
                success: false,
                code: "NO_ACCESS",
                message: "You don't have access to this course.",
            });
        }
        if (!access.app_access) {
            return res.status(403).json({
                success: false,
                code: "NO_APP_ACCESS",
                message: "This purchase doesn't include the Android app.",
            });
        }

        const before = await getAccountDevice(query, req.user.id);
        const binding = before || (await bindAppSessionIfUnbound(getClient, req.user, "app_sync"));
        if (!binding || binding.device_id_hash !== channel.deviceIdHash) {
            return res.status(403).json(deviceErrorBody("DEVICE_MISMATCH", DEVICE_MISMATCH_MESSAGE, binding));
        }

        const status = before ? "already_activated" : "activated";
        return res.status(before ? 200 : 201).json({
            success: true,
            message: before ? "Course is active on this device." : "Course activated on this device.",
            data: { status, bound_at: binding.bound_at, device_model: binding.device_model },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * GET /api/admin/course-access
 * Every purchase (paid, admin-granted or approved request) with its licence
 * and the account's phone. Query: page, limit (max 100), search (user,
 * course or Device ID), user_id.
 */
const listCourseAccess = async (req, res, next) => {
    try {
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 25, 1), 100);
        const offset = (page - 1) * limit;
        const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
        const userId = typeof req.query.user_id === "string" ? req.query.user_id.trim() : "";

        const params = [];
        let where = "WHERE 1=1";
        if (search) {
            params.push(`%${search}%`);
            where += ` AND (u.email ILIKE $${params.length}
                        OR CONCAT_WS(' ', u.first_name, u.last_name) ILIKE $${params.length}
                        OR c.name ILIKE $${params.length}
                        OR u.bound_device_id ILIKE $${params.length})`;
        }
        if (/^[0-9a-f-]{36}$/i.test(userId)) {
            params.push(userId);
            where += ` AND ca.user_id = $${params.length}`;
        }

        const fromClause = `
            FROM course_access ca
            JOIN users u ON u.id = ca.user_id
            JOIN courses c ON c.id = ca.course_id`;

        const totalResult = await query(`SELECT COUNT(*) AS total ${fromClause} ${where}`, params);
        const total = parseInt(totalResult.rows[0].total);

        const result = await query(
            `SELECT
                ca.id,
                ca.user_id,
                u.email AS user_email,
                u.first_name AS user_first_name,
                u.last_name AS user_last_name,
                ca.course_id,
                c.name AS course_name,
                ca.access_start,
                ca.access_end,
                ca.is_active,
                ca.app_access,
                ca.web_access,
                ca.created_at,
                CASE
                    WHEN ca.request_id IS NOT NULL THEN 'request'
                    WHEN last_order.order_id IS NOT NULL THEN 'purchase'
                    ELSE 'admin_grant'
                END AS source,
                last_order.licence_type AS order_licence_type,
                last_order.device_id AS order_device_id,
                last_order.order_id,
                u.bound_device_id,
                u.bound_device_model AS device_model,
                u.device_bound_at,
                (u.bound_device_hash IS NOT NULL) AS device_bound,
                (SELECT COUNT(*)::int FROM device_audit_logs r
                  WHERE r.user_id = ca.user_id AND r.action = 'unbound_by_admin'
                    AND r.created_at > NOW() - INTERVAL '365 days') AS resets_last_year,
                last_reset.created_at AS last_reset_at,
                last_reset.reset_by_email AS last_reset_by
             ${fromClause}
             LEFT JOIN LATERAL (
                SELECT co.order_id, co.licence_type, co.device_id
                FROM course_orders co
                JOIN orders o ON o.id = co.order_id
                WHERE o.user_id = ca.user_id AND co.course_id = ca.course_id
                  AND o.status IN ('paid', 'shipped', 'dispatched', 'delivered')
                ORDER BY o.created_at DESC
                LIMIT 1
             ) last_order ON true
             LEFT JOIN LATERAL (
                SELECT r.created_at, a.email AS reset_by_email
                FROM device_audit_logs r
                LEFT JOIN users a ON a.id = r.admin_id
                WHERE r.user_id = ca.user_id AND r.action = 'unbound_by_admin'
                ORDER BY r.created_at DESC
                LIMIT 1
             ) last_reset ON true
             ${where}
             ORDER BY ca.created_at DESC
             LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset]
        );

        res.json({
            success: true,
            data: {
                access: result.rows.map((row) => ({ ...row, licence_type: licenceTypeOf(row) })),
                reset_limit: await getResetLimit(query),
                pagination: { page, limit, total, pages: Math.ceil(total / limit) },
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * GET /api/admin/users/:id/device
 * The account's phone, its history (bound / unbound / blocked attempts) and
 * its licences.
 */
const getUserDevice = async (req, res, next) => {
    try {
        const userResult = await query(
            "SELECT id, email, first_name, last_name, bound_device_hash FROM users WHERE id = $1",
            [req.params.id]
        );
        if (userResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        const [binding, history, licences, limit, used, lastApp] = await Promise.all([
            getAccountDevice(query, req.params.id),
            query(
                `SELECT l.id, l.action, l.source, l.device_id, l.device_model, l.note,
                        l.limit_overridden, l.created_at, a.email AS admin_email
                 FROM device_audit_logs l
                 LEFT JOIN users a ON a.id = l.admin_id
                 WHERE l.user_id = $1
                 ORDER BY l.created_at DESC
                 LIMIT 50`,
                [req.params.id]
            ),
            query(
                `SELECT ca.id, ca.course_id, c.name AS course_name, ca.app_access, ca.web_access,
                        ca.is_active, ca.access_start, ca.access_end,
                        (ca.is_active AND CURRENT_TIMESTAMP BETWEEN ca.access_start AND ca.access_end) AS has_valid_access
                 FROM course_access ca
                 JOIN courses c ON c.id = ca.course_id
                 WHERE ca.user_id = $1
                 ORDER BY ca.created_at DESC`,
                [req.params.id]
            ),
            getResetLimit(query),
            countUnbindsLastYear(query, req.params.id),
            query(
                `SELECT device_model, last_activity, is_active
                 FROM user_sessions
                 WHERE user_id = $1 AND client = 'app'
                 ORDER BY last_activity DESC NULLS LAST
                 LIMIT 1`,
                [req.params.id]
            ),
        ]);

        const user = userResult.rows[0];
        res.json({
            success: true,
            data: {
                user: { id: user.id, email: user.email, first_name: user.first_name, last_name: user.last_name },
                device: {
                    ...publicBinding(binding),
                    // Bound before plain Device IDs were stored: shown after its next login
                    device_id_unknown: Boolean(binding && !binding.device_id),
                },
                last_app_session: lastApp.rows[0] || null,
                history: history.rows,
                licences: licences.rows.map((row) => ({ ...row, licence_type: licenceTypeOf(row) })),
                resets_used: used,
                reset_limit: limit,
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/admin/users/:id/unbind-device  { reason?, override? }
 * Clears the account's phone and signs the app out (next request 401).
 * Limited per 12 months (Settings) unless overridden with a reason.
 */
const unbindUserDevice = async (req, res, next) => {
    try {
        const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
        const override = req.body.override === true;
        const result = await inTransaction(async (run) => {
            const exists = await run("SELECT id FROM users WHERE id = $1", [req.params.id]);
            if (exists.rows.length === 0) return { status: "not_found", rollback: true };
            const outcome = await unbindAccount(run, req.params.id, { adminId: req.user.id, reason, override });
            return { ...outcome, rollback: outcome.status !== "unbound" };
        });
        return sendUnbindResult(res, result);
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/admin/users/:id/bind-device  { device_id, reason?, override? }
 * Support links the account to a phone by the Device ID the app shows.
 * Replacing another phone counts as an unbind (limit applies). The app is
 * signed out, so only the new phone can log in.
 */
const bindUserDevice = async (req, res, next) => {
    try {
        const deviceId = parseDtDeviceId(req.body.device_id);
        if (!deviceId) {
            return res.status(400).json({
                success: false,
                code: "INVALID_DEVICE_ID",
                message: "Enter the Device ID as the app shows it: DT-XXXX-XXXX-XXXX.",
            });
        }
        const deviceIdHash = hashDeviceId(deviceId);
        const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
        const override = req.body.override === true;
        const adminId = req.user.id;
        const userId = req.params.id;

        const result = await inTransaction(async (run) => {
            const exists = await run("SELECT id FROM users WHERE id = $1 FOR UPDATE", [userId]);
            if (exists.rows.length === 0) return { status: "not_found", rollback: true };

            const owner = await run(
                "SELECT id, email FROM users WHERE bound_device_hash = $1 AND id <> $2",
                [deviceIdHash, userId]
            );
            if (owner.rows.length > 0) {
                return { status: "in_use", ownerEmail: owner.rows[0].email, rollback: true };
            }

            const current = await getAccountDevice(run, userId, { forUpdate: true });
            if (current && current.device_id_hash === deviceIdHash) {
                return { status: "unchanged", rollback: true };
            }
            if (current) {
                const unbound = await unbindAccount(run, userId, { adminId, reason, override });
                if (unbound.status !== "unbound") return { ...unbound, rollback: true };
            }

            // Model / ANDROID_ID if that phone has logged in to this account
            const seen = await run(
                `SELECT android_id_hash, device_model FROM user_sessions
                 WHERE user_id = $1 AND client = 'app' AND device_id_hash = $2
                 ORDER BY created_at DESC LIMIT 1`,
                [userId, deviceIdHash]
            );
            const bound = await bindAccountDevice(
                run,
                userId,
                {
                    deviceId,
                    deviceIdHash,
                    androidIdHash: seen.rows[0]?.android_id_hash || null,
                    deviceModel: seen.rows[0]?.device_model || null,
                },
                { action: "bound_by_admin", source: "admin", adminId, note: reason || null }
            );
            if (bound === "in_use") return { status: "in_use", rollback: true };
            await endAppSessions(run, userId);
            return { status: "bound", seenBefore: seen.rows.length > 0 };
        });

        if (result.status === "not_found") {
            return res.status(404).json({ success: false, message: "User not found" });
        }
        if (result.status === "in_use") {
            return res.status(409).json({
                success: false,
                code: "DEVICE_IN_USE",
                message: result.ownerEmail
                    ? `This Device ID is linked to another account (${result.ownerEmail}). Unbind it there first.`
                    : "This Device ID is linked to another account. Unbind it there first.",
            });
        }
        if (result.status === "unchanged") {
            return res.json({ success: true, message: "This account is already linked to that phone." });
        }
        if (result.status === "limit") return sendUnbindResult(res, result);

        return res.json({
            success: true,
            message: result.seenBefore
                ? "Phone linked. The customer logs in to the app on it to watch Android courses."
                : "Phone linked. That Device ID hasn't logged in to this account yet: check it with the customer.",
            data: { bound_device_id: deviceId },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/admin/course-access/:id/reset-device  { reason?, override? }
 * Older admin screens reset per purchase; phones are per account now, so
 * this unbinds the phone of the purchase's account.
 */
const resetCourseDevice = async (req, res, next) => {
    try {
        const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
        const override = req.body.override === true;
        const result = await inTransaction(async (run) => {
            const access = await run("SELECT user_id FROM course_access WHERE id = $1", [req.params.id]);
            if (access.rows.length === 0) return { status: "no_purchase", rollback: true };
            const outcome = await unbindAccount(run, access.rows[0].user_id, {
                adminId: req.user.id,
                reason,
                override,
            });
            return { ...outcome, rollback: outcome.status !== "unbound" };
        });
        if (result.status === "no_purchase") {
            return res.status(404).json({ success: false, message: "Purchase not found" });
        }
        return sendUnbindResult(res, result);
    } catch (error) {
        next(error);
    }
};

/**
 * PATCH /api/admin/course-access/:id  { web_access?, app_access?, access_end?, is_active? }
 * Switch licence (Web / Android / both), extend or shorten expiry, revoke or
 * restore one purchase.
 */
const updateCourseAccess = async (req, res, next) => {
    try {
        const current = await query(
            "SELECT id, app_access, web_access, access_start FROM course_access WHERE id = $1",
            [req.params.id]
        );
        if (current.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Purchase not found" });
        }
        const row = current.rows[0];
        const app = req.body.app_access ?? row.app_access;
        const web = req.body.web_access ?? row.web_access;
        if (!app && !web) {
            return res.status(400).json({
                success: false,
                message: "A purchase needs website or Android access. Revoke it instead.",
            });
        }
        if (req.body.access_end !== undefined && new Date(req.body.access_end) <= new Date(row.access_start)) {
            return res.status(400).json({ success: false, message: "Access end must be after access start" });
        }

        const result = await query(
            `UPDATE course_access
             SET app_access = $2, web_access = $3,
                 access_end = COALESCE($4::timestamp, access_end),
                 is_active = COALESCE($5::boolean, is_active),
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING id, app_access, web_access, access_start, access_end, is_active`,
            // A Date, like every other access_end write: course_access stores
            // local time without a zone, and pg converts Dates to it
            [
                req.params.id,
                app,
                web,
                req.body.access_end ? new Date(req.body.access_end) : null,
                req.body.is_active ?? null,
            ]
        );
        const updated = result.rows[0];
        res.json({
            success: true,
            message: updated.is_active ? "Purchase updated." : "Access revoked.",
            data: { ...updated, licence_type: licenceTypeOf(updated) },
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    activateCourse,
    listCourseAccess,
    getUserDevice,
    unbindUserDevice,
    bindUserDevice,
    resetCourseDevice,
    updateCourseAccess,
    getResetLimit,
    unbindAccount,
};
