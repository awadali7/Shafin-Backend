const { query, getClient } = require("../config/database");
const {
    DEVICE_MISMATCH_MESSAGE,
    deviceErrorBody,
    sessionChannel,
    getActiveCourseAccess,
    getActiveBinding,
} = require("../utils/courseEntitlement");

// Admin -> Settings: course_device_resets_per_year (0 = no limit)
const RESET_LIMIT_SETTING = "course_device_resets_per_year";
const DEFAULT_RESET_LIMIT = 2;

const getResetLimit = async (run) => {
    const result = await run("SELECT setting_value FROM site_settings WHERE setting_key = $1", [
        RESET_LIMIT_SETTING,
    ]);
    const value = parseInt(result.rows[0]?.setting_value, 10);
    return Number.isInteger(value) && value >= 0 ? value : DEFAULT_RESET_LIMIT;
};

const countResetsLastYear = async (run, courseAccessId) => {
    const result = await run(
        `SELECT COUNT(*)::int AS n FROM device_bindings
         WHERE course_access_id = $1 AND end_reason = 'admin_reset'
           AND ended_at > NOW() - INTERVAL '365 days'`,
        [courseAccessId]
    );
    return result.rows[0]?.n || 0;
};

const insertBinding = (run, access, channel, deviceModel) =>
    run(
        `INSERT INTO device_bindings (course_access_id, user_id, device_id_hash, android_id_hash, device_model)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING bound_at, device_model`,
        [access.id, access.user_id, channel.deviceIdHash, channel.androidIdHash, deviceModel]
    );

/**
 * Bind one purchase to this app device, first device wins. Shared by the
 * activate endpoint, first playback and app login.
 *
 * @param {Function} run query(text, params) inside the caller's transaction
 * @param {object} access course_access row (id, user_id), locked by the caller
 * @param {object} channel sessionChannel() of an app session
 * @returns {Promise<{status: 'activated'|'already_activated'|'reactivated'|'mismatch', binding: object}>}
 */
const bindAccessToDevice = async (run, access, channel, deviceModel) => {
    const binding = await getActiveBinding(run, access.id);

    if (!binding) {
        const inserted = await insertBinding(run, access, channel, deviceModel);
        return { status: "activated", binding: inserted.rows[0] };
    }

    if (binding.device_id_hash === channel.deviceIdHash) {
        await run("UPDATE device_bindings SET last_seen_at = NOW() WHERE id = $1", [binding.id]);
        return { status: "already_activated", binding };
    }

    // Same phone, app reinstalled (new app UUID, same ANDROID_ID)
    if (
        channel.androidIdHash &&
        binding.android_id_hash &&
        binding.android_id_hash === channel.androidIdHash
    ) {
        await run(
            `UPDATE device_bindings
             SET is_active = false, ended_at = NOW(), end_reason = 'same_phone_reinstall'
             WHERE id = $1`,
            [binding.id]
        );
        const inserted = await insertBinding(run, access, channel, deviceModel || binding.device_model);
        return { status: "reactivated", binding: inserted.rows[0] };
    }

    return { status: "mismatch", binding };
};

/**
 * App login: the first app login after a purchase locks it to that phone.
 * Binds every current app purchase with no device yet; reports purchases
 * already held by another phone. Never fails the login itself.
 *
 * @returns {Promise<{bound: string[], refused: object[]}>}
 */
const bindAppPurchasesOnLogin = async (userId, appDevice) => {
    if (!appDevice) return { bound: [], refused: [] };
    const channel = {
        client: "app",
        deviceIdHash: appDevice.deviceIdHash,
        androidIdHash: appDevice.androidIdHash,
    };
    const client = await getClient();
    const run = client.query.bind(client);
    try {
        await client.query("BEGIN");
        const purchases = await run(
            `SELECT ca.id, ca.user_id, ca.course_id, c.name AS course_name
             FROM course_access ca
             JOIN courses c ON c.id = ca.course_id
             WHERE ca.user_id = $1 AND ca.is_active = true AND ca.app_access = true
               AND CURRENT_TIMESTAMP BETWEEN ca.access_start AND ca.access_end
             ORDER BY ca.created_at
             FOR UPDATE OF ca`,
            [userId]
        );

        const bound = [];
        const refused = [];
        for (const access of purchases.rows) {
            const result = await bindAccessToDevice(run, access, channel, appDevice.deviceModel);
            if (result.status === "mismatch") {
                refused.push({
                    course_id: access.course_id,
                    course_name: access.course_name,
                    bound_device_model: result.binding.device_model,
                    bound_at: result.binding.bound_at,
                    message: DEVICE_MISMATCH_MESSAGE,
                });
            } else {
                bound.push(access.course_id);
            }
        }
        await client.query("COMMIT");
        return { bound, refused };
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        // Binding can still happen on activate/playback; don't block the login
        console.error("Device binding at login failed:", error.message);
        return { bound: [], refused: [] };
    } finally {
        client.release();
    }
};

const requireDeviceHeader = (res, channel) => {
    if (channel.deviceHeader === "match" || channel.deviceHeader === "grace") return false;
    if (channel.deviceHeader === "missing") {
        res.status(400).json(
            deviceErrorBody("DEVICE_ID_REQUIRED", "Update the DiagTools app to watch this course.")
        );
    } else {
        res.status(403).json(deviceErrorBody("DEVICE_MISMATCH", DEVICE_MISMATCH_MESSAGE));
    }
    return true;
};

/**
 * POST /api/courses/:id/activate (Android app session)
 *
 * Binds this purchase to the device the app session logged in from. First
 * device wins; the same device again is fine; a reinstall on the same phone
 * (same ANDROID_ID) rebinds without an admin reset; any other device is
 * refused until an admin resets the binding. App login and first playback
 * bind automatically, so the app rarely needs this.
 */
const activateCourse = async (req, res, next) => {
    const channel = sessionChannel(req.user);
    if (channel.client !== "app" || !channel.deviceIdHash) {
        return res.status(400).json({
            success: false,
            code: "APP_SESSION_REQUIRED",
            message: "Log in from the DiagTools Android app to activate this course.",
        });
    }
    if (requireDeviceHeader(res, channel)) return undefined;

    const client = await getClient();
    const run = client.query.bind(client);
    try {
        await client.query("BEGIN");

        // Locks the purchase row: two activations at once can't both bind
        const access = await getActiveCourseAccess(run, req.user.id, req.params.id, {
            forUpdate: true,
        });
        if (!access) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                code: "NO_ACCESS",
                message: "You don't have access to this course.",
            });
        }
        if (!access.app_access) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                code: "NO_APP_ACCESS",
                message: "This purchase doesn't include the Android app.",
            });
        }

        const sessionModel = await run(
            "SELECT device_model FROM user_sessions WHERE session_token = $1",
            [req.user.sessionId]
        );
        const deviceModel = sessionModel.rows[0]?.device_model || null;

        const result = await bindAccessToDevice(run, access, channel, deviceModel);

        if (result.status === "mismatch") {
            await client.query("ROLLBACK");
            return res
                .status(403)
                .json(deviceErrorBody("DEVICE_MISMATCH", DEVICE_MISMATCH_MESSAGE, result.binding));
        }

        await client.query("COMMIT");
        const messages = {
            activated: "Course activated on this device.",
            already_activated: "Course is active on this device.",
            reactivated: "Course re-activated on this phone.",
        };
        return res.status(result.status === "activated" ? 201 : 200).json({
            success: true,
            message: messages[result.status],
            data: {
                status: result.status,
                bound_at: result.binding.bound_at,
                device_model: result.binding.device_model,
            },
        });
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        // Another activation for this purchase committed first
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                code: "ACTIVATION_CONFLICT",
                message: "This course was just activated. Please try again.",
            });
        }
        next(error);
    } finally {
        client.release();
    }
};

/**
 * GET /api/admin/course-access
 * Every purchase (paid, admin-granted or approved request) with its access
 * type and device status. Query: page, limit (max 100), search (user or course).
 */
const listCourseAccess = async (req, res, next) => {
    try {
        const page = Math.max(parseInt(req.query.page) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit) || 25, 1), 100);
        const offset = (page - 1) * limit;
        const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

        const params = [];
        let where = "WHERE 1=1";
        if (search) {
            params.push(`%${search}%`);
            where += ` AND (u.email ILIKE $1 OR CONCAT_WS(' ', u.first_name, u.last_name) ILIKE $1 OR c.name ILIKE $1)`;
        }

        const fromClause = `
            FROM course_access ca
            JOIN users u ON u.id = ca.user_id
            JOIN courses c ON c.id = ca.course_id
            LEFT JOIN device_bindings db ON db.course_access_id = ca.id AND db.is_active`;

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
                    WHEN EXISTS (
                        SELECT 1 FROM course_orders co
                        JOIN orders o ON o.id = co.order_id
                        WHERE o.user_id = ca.user_id AND co.course_id = ca.course_id
                          AND o.status IN ('paid', 'shipped', 'dispatched', 'delivered')
                    ) THEN 'purchase'
                    ELSE 'admin_grant'
                END AS source,
                db.device_model,
                db.bound_at AS device_bound_at,
                db.last_seen_at AS device_last_seen_at,
                (db.id IS NOT NULL) AS device_bound,
                (SELECT COUNT(*)::int FROM device_bindings r
                  WHERE r.course_access_id = ca.id AND r.end_reason = 'admin_reset'
                    AND r.ended_at > NOW() - INTERVAL '365 days') AS resets_last_year,
                last_reset.ended_at AS last_reset_at,
                last_reset.reset_by_email AS last_reset_by
             ${fromClause}
             LEFT JOIN LATERAL (
                SELECT r.ended_at, a.email AS reset_by_email
                FROM device_bindings r
                LEFT JOIN users a ON a.id = r.ended_by
                WHERE r.course_access_id = ca.id AND r.end_reason = 'admin_reset'
                ORDER BY r.ended_at DESC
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
                access: result.rows,
                reset_limit: await getResetLimit(query),
                pagination: { page, limit, total, pages: Math.ceil(total / limit) },
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/admin/course-access/:id/reset-device  { reason?, override? }
 * Frees the purchase's device so the next device that opens the course in the
 * app is bound. Logs who and when; limited per 12 months (Settings), unless
 * the admin overrides with a reason. Ends the user's app session so the old
 * phone can't simply re-activate.
 */
const resetCourseDevice = async (req, res, next) => {
    const client = await getClient();
    const run = client.query.bind(client);
    try {
        const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
        const override = req.body.override === true;

        await client.query("BEGIN");

        const accessResult = await run(
            "SELECT id, user_id FROM course_access WHERE id = $1 FOR UPDATE",
            [req.params.id]
        );
        if (accessResult.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({ success: false, message: "Purchase not found" });
        }
        const access = accessResult.rows[0];

        const binding = await getActiveBinding(run, access.id);
        if (!binding) {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                code: "NOT_ACTIVATED",
                message: "This purchase isn't activated on any device.",
            });
        }

        const limit = await getResetLimit(run);
        const used = await countResetsLastYear(run, access.id);
        const overLimit = limit > 0 && used >= limit;
        if (overLimit && !override) {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                code: "RESET_LIMIT_REACHED",
                message: `This purchase has had ${used} device reset${used === 1 ? "" : "s"} in the last 12 months (limit ${limit}). Tick "override" and give a reason to reset anyway.`,
                data: { resets_used: used, limit },
            });
        }

        await run(
            `UPDATE device_bindings
             SET is_active = false, ended_at = NOW(), ended_by = $2,
                 end_reason = 'admin_reset', end_note = $3, limit_overridden = $4
             WHERE id = $1`,
            [binding.id, req.user.id, reason || null, overLimit]
        );

        // Log the user's app out: the next app login + activation binds a device
        await run(
            `UPDATE user_sessions SET is_active = false
             WHERE user_id = $1 AND client = 'app' AND is_active = true`,
            [access.user_id]
        );

        await client.query("COMMIT");

        res.json({
            success: true,
            message:
                "Device reset. The next device that logs in to the app and opens this course will be bound to it.",
            data: { resets_used: used + 1, limit, limit_overridden: overLimit },
        });
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        next(error);
    } finally {
        client.release();
    }
};

/**
 * PATCH /api/admin/course-access/:id  { web_access }
 * Give or remove website playback for one purchase (e.g. add-on paid offline).
 */
const updateCourseAccess = async (req, res, next) => {
    try {
        const result = await query(
            `UPDATE course_access SET web_access = $2, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING id, app_access, web_access`,
            [req.params.id, req.body.web_access]
        );
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Purchase not found" });
        }
        res.json({
            success: true,
            message: req.body.web_access ? "Website access given." : "Website access removed.",
            data: result.rows[0],
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    activateCourse,
    bindAccessToDevice,
    bindAppPurchasesOnLogin,
    listCourseAccess,
    resetCourseDevice,
    updateCourseAccess,
    getResetLimit,
};
