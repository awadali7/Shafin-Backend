const bcrypt = require("bcryptjs");
const { query, getClient } = require("../config/database");
const { normalizeImageUrl } = require("../utils/helpers");
const {
    protectLesson,
    introOrderIndex,
    isIntroLesson,
    isLessonUnlocked,
} = require("../utils/lessonAccess");
const { canonicalEmail, findUsersByEmail } = require("../utils/userEmail");
const {
    resolveCourseAccess,
    accessSummary,
    sessionChannel,
    licenceTypeOf,
} = require("../utils/courseEntitlement");
const {
    getAccountDevice,
    bindAppSessionIfUnbound,
    checkCheckoutDevice,
    publicBinding,
} = require("../utils/deviceBinding");

/**
 * Get current user profile
 */
const getProfile = async (req, res, next) => {
    try {
        const result = await query(
            `SELECT id, email, phone, phone_verified, first_name, last_name, role, email_verified, created_at, 
                    user_type, profile_picture, terms_accepted_at, last_login_at, last_login_ip, last_login_device
             FROM users WHERE id = $1`,
            [req.user.id]
        );

        res.json({
            success: true,
            data: result.rows[0],
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Update user profile
 */
const updateProfile = async (req, res, next) => {
    try {
        const { first_name, last_name, email } = req.body;
        const { normalizePhone, findUserByPhone } = require("../utils/phone");
        const updates = [];
        const values = [];
        let paramCount = 1;

        if (first_name) {
            updates.push(`first_name = $${paramCount++}`);
            values.push(first_name);
        }

        if (last_name) {
            updates.push(`last_name = $${paramCount++}`);
            values.push(last_name);
        }

        if (email) {
            // Stored in canonical form, like register (utils/userEmail.js)
            const canonical = canonicalEmail(email);
            if (!canonical) {
                return res.status(400).json({
                    success: false,
                    message: "Please provide a valid email address",
                });
            }

            if (canonical !== req.user.email) {
                const taken = (await findUsersByEmail(query, email)).some(
                    (u) => u.id !== req.user.id
                );

                if (taken) {
                    return res.status(409).json({
                        success: false,
                        message: "Email already in use",
                    });
                }

                updates.push(`email = $${paramCount++}`);
                values.push(canonical);
            }
        }

        // Optional mobile number: "" removes it; one account per number
        if (req.body.phone !== undefined) {
            const phone = req.body.phone ? normalizePhone(req.body.phone) : null;
            if (req.body.phone && !phone) {
                return res.status(400).json({
                    success: false,
                    message: "Enter a valid mobile number (10 digits, or with country code)",
                });
            }
            if (await findUserByPhone(query, phone, "id", req.user.id)) {
                return res.status(409).json({
                    success: false,
                    code: "PHONE_TAKEN",
                    message: "This mobile number is already used by another account.",
                });
            }
            updates.push(`phone = $${paramCount}`);
            updates.push(`phone_verified = (phone_verified AND phone IS NOT DISTINCT FROM $${paramCount++})`);
            values.push(phone);
        }

        if (updates.length === 0) {
            return res.status(400).json({
                success: false,
                message: "No fields to update",
            });
        }

        values.push(req.user.id);
        const updateQuery = `
            UPDATE users 
            SET ${updates.join(", ")}, updated_at = CURRENT_TIMESTAMP
            WHERE id = $${paramCount}
            RETURNING id, email, first_name, last_name, role, created_at
        `;

        const result = await query(updateQuery, values);

        res.json({
            success: true,
            message: "Profile updated successfully",
            data: result.rows[0],
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Update profile picture
 */
const updateProfilePicture = async (req, res, next) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                message: "No file uploaded",
            });
        }

        const baseUrl = process.env.BACKEND_URL || "http://localhost:5001";
        const profilePictureUrl = `${baseUrl}/uploads/images/${req.file.filename}`;

        // Update user's profile picture in database
        const result = await query(
            `UPDATE users 
             SET profile_picture = $1, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2
             RETURNING id, email, first_name, last_name, role, profile_picture`,
            [profilePictureUrl, req.user.id]
        );

        res.json({
            success: true,
            message: "Profile picture updated successfully",
            data: result.rows[0],
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Delete profile picture
 */
const deleteProfilePicture = async (req, res, next) => {
    try {
        // Update user's profile picture to NULL
        const result = await query(
            `UPDATE users 
             SET profile_picture = NULL, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1
             RETURNING id, email, first_name, last_name, role, profile_picture`,
            [req.user.id]
        );

        res.json({
            success: true,
            message: "Profile picture deleted successfully",
            data: result.rows[0],
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get user's enrolled courses (the app's "Sync purchases")
 *
 * In the app, an account with an Android licence but no phone yet (e.g. an
 * admin grant) is bound to this phone here, as a login would have done.
 * can_play_here: website needs web_access; the app needs app_access and this
 * phone to be the account's phone.
 */
const getUserCourses = async (req, res, next) => {
    try {
        const channel = sessionChannel(req.user);
        let binding = null;
        if (channel.client === "app") {
            binding =
                (await getAccountDevice(query, req.user.id)) ||
                (await bindAppSessionIfUnbound(getClient, req.user, "app_sync"));
        }
        const onThisDevice =
            channel.client === "app" &&
            Boolean(binding && channel.deviceIdHash && binding.device_id_hash === channel.deviceIdHash);

        const result = await query(
            `SELECT
                c.id,
                c.name,
                c.slug,
                c.description,
                c.price,
                c.app_price,
                c.web_addon_price,
                c.web_price,
                c.cover_image,
                c.category,
                c.languages,
                c.is_free,
                ca.id AS access_id,
                ca.access_start,
                ca.access_end,
                ca.is_active as access_active,
                ca.app_access,
                ca.web_access,
                CASE
                    WHEN CURRENT_TIMESTAMP BETWEEN ca.access_start AND ca.access_end
                    THEN true
                    ELSE false
                END as has_valid_access,
                u.bound_device_hash IS NOT NULL AS account_device_bound,
                u.bound_device_model,
                u.device_bound_at
             FROM course_access ca
             JOIN courses c ON ca.course_id = c.id
             JOIN users u ON u.id = ca.user_id
             WHERE ca.user_id = $1 AND ca.is_active = true
             ORDER BY ca.created_at DESC`,
            [req.user.id]
        );

        const courses = result.rows.map(
            ({ account_device_bound, bound_device_model, device_bound_at, ...course }) => {
                const activated = Boolean(course.app_access && account_device_bound);
                return {
                    ...course,
                    languages: course.languages || [],
                    is_free: course.is_free === true,
                    cover_image: normalizeImageUrl(course.cover_image),
                    licence_type: licenceTypeOf(course),
                    device_activated: activated,
                    activated_device_model: activated ? bound_device_model : null,
                    device_bound_at: activated ? device_bound_at : null,
                    ...(channel.client === "app"
                        ? { activated_on_this_device: Boolean(course.app_access && onThisDevice) }
                        : {}),
                    can_play_here:
                        course.has_valid_access &&
                        (channel.client === "app"
                            ? Boolean(course.app_access && onThisDevice)
                            : course.web_access),
                };
            }
        );

        res.json({
            success: true,
            data: courses,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * GET /api/users/device
 * The account's Android phone, for checkout (auto-fill) and the profile.
 */
const getMyDevice = async (req, res, next) => {
    try {
        res.json({ success: true, data: publicBinding(await getAccountDevice(query, req.user.id)) });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/users/device/check  { device_id }
 * Checkout pre-check for an Android licence, before payment: the Device ID
 * is well-formed, has logged in to this account in the app, isn't linked to
 * another account, and matches the account's phone if it has one. The
 * purchase repeats the same check.
 */
const checkMyDevice = async (req, res, next) => {
    try {
        const result = await checkCheckoutDevice(query, req.user.id, req.body?.device_id);
        if (!result.ok) {
            return res.status(result.code === "DEVICE_IN_USE" || result.code === "DEVICE_ID_DIFFERENT" ? 409 : 400).json({
                success: false,
                code: result.code,
                message: result.message,
                data: publicBinding(result.binding),
            });
        }
        res.json({
            success: true,
            data: {
                status: result.status,
                device_id: result.device?.deviceId || result.binding?.device_id || null,
                device_model: result.device?.deviceModel || result.binding?.device_model || null,
                ...publicBinding(result.binding),
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get course progress for user
 */
const getCourseProgress = async (req, res, next) => {
    try {
        const { courseId } = req.params;
        const userId = req.user.id;

        // Get course info
        const courseResult = await query(
            "SELECT id, name, slug, is_free FROM courses WHERE id = $1",
            [courseId]
        );

        if (courseResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }
        const isFree = courseResult.rows[0].is_free === true;

        // Owns the course, and may its paid lessons play here?
        const resolved = await resolveCourseAccess(query, req.user, courseId, { isFree });
        const hasAccess = Boolean(resolved.access);
        const canPlayHere = resolved.decision.allowed;

        // Get all videos
        const videosResult = await query(
            `SELECT id, title, order_index, video_url
             FROM videos
             WHERE course_id = $1 AND is_active = true
             ORDER BY order_index`,
            [courseId]
        );

        // Get user progress
        const progressResult = await query(
            `SELECT video_id, is_watched, is_unlocked, watched_at, unlocked_at
             FROM video_progress
             WHERE user_id = $1 AND course_id = $2`,
            [userId, courseId]
        );

        // Create progress map
        const progressMap = {};
        progressResult.rows.forEach((row) => {
            progressMap[row.video_id] = row;
        });

        // Determine which videos are accessible. The introduction is the
        // first lesson by position; a free course has every lesson open.
        const introIndex = introOrderIndex(videosResult.rows);
        const videos = videosResult.rows.map((video) => {
            const progress = progressMap[video.id];
            const isIntro = isIntroLesson(video, introIndex);
            const isUnlocked = isLessonUnlocked({
                isIntro,
                isFree,
                owns: hasAccess,
                progressUnlocked: progress?.is_unlocked,
            });

            return protectLesson(
                {
                    ...video,
                    is_intro: isIntro,
                    is_watched: progress?.is_watched || false,
                    is_unlocked: isUnlocked,
                    watched_at: progress?.watched_at || null,
                    unlocked_at: progress?.unlocked_at || null,
                },
                { hasAccess: canPlayHere, isAdmin: req.user.role === "admin", isIntro, isFree }
            );
        });

        // Calculate statistics
        const totalVideos = videos.length;
        const watchedVideos = videos.filter((v) => v.is_watched).length;
        const unlockedVideos = videos.filter((v) => v.is_unlocked).length;

        res.json({
            success: true,
            data: {
                course: courseResult.rows[0],
                hasAccess,
                access: resolved.access,
                playback: accessSummary(resolved),
                videos,
                progress: {
                    total: totalVideos,
                    watched: watchedVideos,
                    unlocked: unlockedVideos,
                    percentage:
                        totalVideos > 0
                            ? Math.round((watchedVideos / totalVideos) * 100)
                            : 0,
                },
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get user dashboard data
 */
const getUserDashboard = async (req, res, next) => {
    try {
        const userId = req.user.id;

        // Get user's enrolled courses with progress
        const coursesResult = await query(
            `SELECT 
                c.id,
                c.name,
                c.slug,
                c.description,
                c.cover_image,
                ca.access_start,
                ca.access_end,
                ca.is_active as access_active,
                CASE 
                    WHEN CURRENT_TIMESTAMP BETWEEN ca.access_start AND ca.access_end 
                    THEN true 
                    ELSE false 
                END as has_valid_access
             FROM course_access ca
             JOIN courses c ON ca.course_id = c.id
             WHERE ca.user_id = $1 AND ca.is_active = true
             ORDER BY ca.created_at DESC`,
            [userId]
        );

        // Get overall progress statistics
        const progressStatsResult = await query(
            `SELECT 
                COUNT(DISTINCT vp.course_id) as total_courses,
                COUNT(DISTINCT vp.video_id) FILTER (WHERE vp.is_watched = true) as watched_videos,
                COUNT(DISTINCT v.id) as total_videos
             FROM course_access ca
             JOIN videos v ON v.course_id = ca.course_id AND v.is_active = true
             LEFT JOIN video_progress vp ON vp.user_id = ca.user_id AND vp.video_id = v.id
             WHERE ca.user_id = $1 
             AND ca.is_active = true
             AND CURRENT_TIMESTAMP BETWEEN ca.access_start AND ca.access_end`,
            [userId]
        );

        // Get currently watching video (most recent watched but not completed)
        const currentVideoResult = await query(
            `SELECT 
                v.id,
                v.title,
                v.video_url,
                v.order_index,
                vp.watched_at,
                vp.last_position,
                vp.watch_duration,
                c.id as course_id,
                c.name as course_name,
                c.slug as course_slug
             FROM video_progress vp
             JOIN videos v ON v.id = vp.video_id
             JOIN courses c ON c.id = v.course_id
             WHERE vp.user_id = $1
             AND vp.is_watched = true
             AND EXISTS (
                 SELECT 1 FROM course_access ca
                 WHERE ca.user_id = $1
                 AND ca.course_id = c.id
                 AND ca.is_active = true
                 AND CURRENT_TIMESTAMP BETWEEN ca.access_start AND ca.access_end
             )
             ORDER BY vp.watched_at DESC
             LIMIT 1`,
            [userId]
        );

        // Get latest videos from user's courses
        const latestVideosResult = await query(
            `SELECT 
                v.id,
                v.title,
                v.video_url,
                v.order_index,
                v.created_at,
                c.id as course_id,
                c.name as course_name,
                c.slug as course_slug,
                c.cover_image,
                vp.is_watched,
                vp.watched_at
             FROM course_access ca
             JOIN courses c ON c.id = ca.course_id
             JOIN videos v ON v.course_id = c.id AND v.is_active = true
             LEFT JOIN video_progress vp ON vp.user_id = $1 AND vp.video_id = v.id
             WHERE ca.user_id = $1
             AND ca.is_active = true
             AND CURRENT_TIMESTAMP BETWEEN ca.access_start AND ca.access_end
             ORDER BY v.created_at DESC
             LIMIT 10`,
            [userId]
        );

        // Get pending course requests (notifications)
        const notificationsResult = await query(
            `SELECT 
                cr.id,
                cr.status,
                cr.created_at,
                cr.reviewed_at,
                c.name as course_name,
                c.slug as course_slug
             FROM course_requests cr
             JOIN courses c ON c.id = cr.course_id
             WHERE cr.user_id = $1
             ORDER BY cr.created_at DESC
             LIMIT 10`,
            [userId]
        );

        // Calculate course progress for each course
        const coursesWithProgress = await Promise.all(
            coursesResult.rows.map(async (course) => {
                const courseProgressResult = await query(
                    `SELECT 
                        COUNT(*) as total_videos,
                        COUNT(vp.video_id) FILTER (WHERE vp.is_watched = true) as watched_videos
                     FROM videos v
                     LEFT JOIN video_progress vp ON vp.user_id = $1 AND vp.video_id = v.id
                     WHERE v.course_id = $2 AND v.is_active = true`,
                    [userId, course.id]
                );

                const progress = courseProgressResult.rows[0];
                const percentage =
                    progress.total_videos > 0
                        ? Math.round(
                            (parseInt(progress.watched_videos) /
                                parseInt(progress.total_videos)) *
                            100
                        )
                        : 0;

                return {
                    ...course,
                    cover_image: normalizeImageUrl(course.cover_image),
                    progress: {
                        total: parseInt(progress.total_videos),
                        watched: parseInt(progress.watched_videos),
                        percentage,
                    },
                };
            })
        );

        const stats = progressStatsResult.rows[0];
        const overallPercentage =
            stats.total_videos > 0
                ? Math.round(
                    (parseInt(stats.watched_videos) /
                        parseInt(stats.total_videos)) *
                    100
                )
                : 0;

        // Normalize image URLs in latest videos
        const latestVideos = latestVideosResult.rows.map((video) => ({
            ...video,
            cover_image: normalizeImageUrl(video.cover_image),
        }));

        // Get latest orders (last 5)
        const ordersResult = await query(
            `SELECT id, status, total, created_at, tracking_number
             FROM orders
             WHERE user_id = $1
             ORDER BY created_at DESC
             LIMIT 5`,
            [userId]
        );

        // Get digital entitlements (last 5)
        const downloadsResult = await query(
            `SELECT pe.id, pe.created_at, p.name as product_name, p.slug as product_slug, p.cover_image
             FROM product_entitlements pe
             JOIN products p ON p.id = pe.product_id
             WHERE pe.user_id = $1
             ORDER BY pe.created_at DESC
             LIMIT 5`,
            [userId]
        );

        // Get business KYC status
        const kycStatusResult = await query(
            `SELECT status, rejection_reason, verified_at, updated_at
             FROM product_kyc_verifications
             WHERE user_id = $1
             ORDER BY created_at DESC
             LIMIT 1`,
            [userId]
        );

        res.json({
            success: true,
            data: {
                performance: {
                    total_courses: parseInt(stats.total_courses) || 0,
                    total_videos: parseInt(stats.total_videos) || 0,
                    watched_videos: parseInt(stats.watched_videos) || 0,
                    completion_percentage: overallPercentage,
                },
                courses: coursesWithProgress,
                current_video: currentVideoResult.rows[0] || null,
                latest_videos: latestVideos,
                orders: ordersResult.rows,
                downloads: downloadsResult.rows.map(d => ({
                    ...d,
                    cover_image: normalizeImageUrl(d.cover_image)
                })),
                kyc_status: kycStatusResult.rows[0] || null,
                notifications: notificationsResult.rows.map((notif) => ({
                    id: notif.id,
                    type:
                        notif.status === "pending"
                            ? "request_pending"
                            : notif.status === "approved"
                                ? "request_approved"
                                : "request_rejected",
                    message: `Course request "${notif.course_name}" ${notif.status}`,
                    course_name: notif.course_name,
                    course_slug: notif.course_slug,
                    created_at: notif.created_at,
                    reviewed_at: notif.reviewed_at,
                })),
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Accept Terms and Conditions
 */
const acceptTerms = async (req, res, next) => {
    try {
        const userId = req.user.id;

        await query(
            `UPDATE users 
             SET terms_accepted_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [userId]
        );

        res.json({
            success: true,
            message: "Terms and conditions accepted successfully",
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get user navigation stats for sidebar visibility
 */
const getNavigationStats = async (req, res, next) => {
    try {
        const userId = req.user.id;

        // Check if user has any courses (via course_access)
        const coursesResult = await query(
            `SELECT COUNT(*) as count 
             FROM course_access 
             WHERE user_id = $1 AND is_active = true`,
            [userId]
        );
        const hasCourses = parseInt(coursesResult.rows[0]?.count || '0', 10) > 0;

        // Check if user has any orders
        const ordersResult = await query(
            `SELECT COUNT(*) as count 
             FROM orders 
             WHERE user_id = $1`,
            [userId]
        );
        const hasOrders = parseInt(ordersResult.rows[0]?.count || '0', 10) > 0;

        // Check if user has any digital downloads (product entitlements)
        const downloadsResult = await query(
            `SELECT COUNT(*) as count 
             FROM product_entitlements 
             WHERE user_id = $1`,
            [userId]
        );
        const hasDownloads = parseInt(downloadsResult.rows[0]?.count || '0', 10) > 0;

        res.json({
            success: true,
            data: {
                hasCourses,
                hasOrders,
                hasDownloads,
                coursesCount: parseInt(coursesResult.rows[0]?.count || '0', 10),
                ordersCount: parseInt(ordersResult.rows[0]?.count || '0', 10),
                downloadsCount: parseInt(downloadsResult.rows[0]?.count || '0', 10),
            },
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    getProfile,
    updateProfile,
    updateProfilePicture,
    deleteProfilePicture,
    getUserCourses,
    getMyDevice,
    checkMyDevice,
    getCourseProgress,
    getUserDashboard,
    acceptTerms,
    getNavigationStats,
};
