/**
 * Turn a paid course order into course access. Used by Razorpay verify, the
 * Razorpay webhook and admin "mark paid", so all three grant the same thing.
 *
 * - kind 'course': lifetime access with app_access, plus web_access when the
 *   order included website access. Re-buying never removes website access a
 *   customer already has.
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
        `SELECT co.course_id, co.kind, co.includes_web_access, c.name AS course_name
         FROM course_orders co
         JOIN courses c ON c.id = co.course_id
         WHERE co.order_id = $1`,
        [order.id]
    );
    if (courseOrder.rows.length === 0) return null;

    const { course_id: courseId, kind, includes_web_access: includesWeb } = courseOrder.rows[0];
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
             VALUES ($1, $2, CURRENT_TIMESTAMP, $3, true, $4, true, $5)`,
            [order.user_id, courseId, accessEnd, grantedBy, Boolean(includesWeb)]
        );
    } else {
        await client.query(
            `UPDATE course_access
             SET is_active = true,
                 access_end = $1,
                 granted_by = COALESCE($2, granted_by),
                 app_access = true,
                 web_access = web_access OR $5,
                 updated_at = CURRENT_TIMESTAMP
             WHERE user_id = $3 AND course_id = $4`,
            [accessEnd, grantedBy, order.user_id, courseId, Boolean(includesWeb)]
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

    return { courseId, courseName, kind, accessEnd, webAccess: Boolean(includesWeb) };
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
              message: grant.webAccess
                  ? `Your payment for "${grant.courseName}" has been confirmed. Watch it in the DiagTools Android app or on diagtools.in.`
                  : `Your payment for "${grant.courseName}" has been confirmed. Log in to the DiagTools Android app to watch it.`,
          };

module.exports = { grantPaidCourseOrder, courseGrantNotification };
