const { hashDeviceId } = require("./deviceIdentity");
const { getAccountDevice, bindAccountDevice } = require("./deviceBinding");

/**
 * Turn a paid course order into course access. Used by Razorpay verify, the
 * Razorpay webhook and admin "mark paid", so all three grant the same thing.
 *
 * - kind 'course': lifetime access with the licence paid for (app_access for
 *   Android, web_access for Web, both for Web + Android). Re-buying never
 *   removes access a customer already has. An Android licence bought with a
 *   Device ID binds the account to that phone if it has none yet.
 * - kind 'web_addon': adds web_access to the customer's existing purchase.
 *
 * Returns null when the order isn't a course order.
 *
 * @param {object} client  transaction client (BEGIN already issued)
 * @param {{id: string, user_id: string}} order
 * @param {{grantedBy?: string|null}} options
 */
const grantPaidCourseOrder = async (client, order, { grantedBy = null } = {}) => {
    const courseOrder = await client.query(
        `SELECT co.course_id, co.kind, co.includes_web_access, co.includes_app_access,
                co.licence_type, co.device_id, c.name AS course_name
         FROM course_orders co
         JOIN courses c ON c.id = co.course_id
         WHERE co.order_id = $1`,
        [order.id]
    );
    if (courseOrder.rows.length === 0) return null;

    const {
        course_id: courseId,
        kind,
        includes_web_access: includesWeb,
        includes_app_access: includesAppRaw,
        device_id: deviceId,
    } = courseOrder.rows[0];
    // Orders from before licences existed were Android purchases
    const includesApp = includesAppRaw !== false;
    const courseName = courseOrder.rows[0].course_name || "Course";

    // Lifetime access: access_end far in the future (100 years)
    const accessEnd = new Date();
    accessEnd.setFullYear(accessEnd.getFullYear() + 100);

    if (kind === "web_addon") {
        await client.query(
            `UPDATE course_access
             SET web_access = true, updated_at = CURRENT_TIMESTAMP
             WHERE user_id = $1 AND course_id = $2`,
            [order.user_id, courseId]
        );
        return { courseId, courseName, kind, accessEnd, webAccess: true };
    }

    const existingAccess = await client.query(
        `SELECT id FROM course_access WHERE user_id = $1 AND course_id = $2`,
        [order.user_id, courseId]
    );

    if (existingAccess.rows.length === 0) {
        await client.query(
            `INSERT INTO course_access (user_id, course_id, access_start, access_end, is_active, granted_by,
                                        app_access, web_access)
             VALUES ($1, $2, CURRENT_TIMESTAMP, $3, true, $4, $6, $5)`,
            [order.user_id, courseId, accessEnd, grantedBy, Boolean(includesWeb), includesApp]
        );
    } else {
        await client.query(
            `UPDATE course_access
             SET is_active = true,
                 access_end = $1,
                 granted_by = COALESCE($2, granted_by),
                 app_access = app_access OR $6,
                 web_access = web_access OR $5,
                 updated_at = CURRENT_TIMESTAMP
             WHERE user_id = $3 AND course_id = $4`,
            [accessEnd, grantedBy, order.user_id, courseId, Boolean(includesWeb), includesApp]
        );
    }

    // Unlock all videos for the course
    await client.query(
        `INSERT INTO video_progress (user_id, video_id, course_id, is_unlocked, unlocked_at)
         SELECT $1, v.id, $2, true, CURRENT_TIMESTAMP
         FROM videos v
         WHERE v.course_id = $2 AND v.is_active = true
         ON CONFLICT (user_id, video_id)
         DO UPDATE SET is_unlocked = true, unlocked_at = CURRENT_TIMESTAMP`,
        [order.user_id, courseId]
    );

    const device = includesApp && deviceId ? await bindOrderDevice(client, order, deviceId) : null;

    return {
        courseId,
        courseName,
        kind,
        accessEnd,
        webAccess: Boolean(includesWeb),
        appAccess: includesApp,
        device,
    };
};

/**
 * The account's phone after an Android licence is paid: bind the Device ID
 * from checkout if the account has no phone yet. Checkout already checked
 * it; if something changed since (account bound meanwhile, phone taken by
 * another account), the payment still grants access and the phone is left
 * for an admin. Never throws for that (SAVEPOINT in bindAccountDevice).
 *
 * @returns {Promise<'bound'|'already_bound'|'other_phone'|'in_use'>}
 */
const bindOrderDevice = async (client, order, deviceId) => {
    const run = client.query.bind(client);
    const deviceIdHash = hashDeviceId(deviceId);
    const binding = await getAccountDevice(run, order.user_id, { forUpdate: true });
    if (binding) {
        if (binding.device_id_hash !== deviceIdHash) return "other_phone";
        if (!binding.device_id) {
            await run("UPDATE users SET bound_device_id = $2 WHERE id = $1 AND bound_device_id IS NULL", [
                order.user_id,
                deviceId,
            ]);
        }
        return "already_bound";
    }

    // Model / ANDROID_ID from the app session that showed this ID
    const seen = await run(
        `SELECT android_id_hash, device_model FROM user_sessions
         WHERE user_id = $1 AND client = 'app' AND device_id_hash = $2
         ORDER BY created_at DESC LIMIT 1`,
        [order.user_id, deviceIdHash]
    );
    return bindAccountDevice(
        run,
        order.user_id,
        {
            deviceId,
            deviceIdHash,
            androidIdHash: seen.rows[0]?.android_id_hash || null,
            deviceModel: seen.rows[0]?.device_model || null,
        },
        { source: "checkout", note: `Order ${order.id}` }
    );
};

/**
 * Notification text for a granted course order
 */
const courseGrantNotification = (grant) =>
    grant.kind === "web_addon"
        ? {
              title: "Website Access Added 🎉",
              message: `Your payment for website access to "${grant.courseName}" has been confirmed. You can now watch it on diagtools.in too.`,
          }
        : {
              title: "Course Purchased Successfully! 🎉",
              message:
                  grant.webAccess && grant.appAccess === false
                      ? `Your payment for "${grant.courseName}" has been confirmed. Watch it on diagtools.in.`
                      : grant.webAccess
                        ? `Your payment for "${grant.courseName}" has been confirmed. Watch it in the DiagTools Android app or on diagtools.in.`
                        : `Your payment for "${grant.courseName}" has been confirmed. Open the DiagTools Android app and tap Sync Purchases to watch it.`,
          };

module.exports = { grantPaidCourseOrder, courseGrantNotification };
