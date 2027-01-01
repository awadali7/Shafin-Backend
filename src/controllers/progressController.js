const { query, getClient } = require("../config/database");
const { issueCertificate, verifyUrl } = require("../utils/certificates");
const { introOrderIndex, isIntroLesson, isLessonUnlocked } = require("../utils/lessonAccess");

// A lesson + its course's free flag + the order_index of the course's
// introduction (its first lesson by position)
const LESSON_WITH_RULES = `SELECT v.id, v.course_id, v.order_index, c.name as course_name, c.is_free,
                (SELECT MIN(v2.order_index) FROM videos v2
                 WHERE v2.course_id = v.course_id AND v2.is_active = true) AS intro_order_index
             FROM videos v
             JOIN courses c ON v.course_id = c.id
             WHERE v.id = $1 AND v.is_active = true`;

/**
 * Mark video as watched
 */
const markVideoWatched = async (req, res, next) => {
    try {
        const { videoId } = req.params;
        const userId = req.user.id;

        // Get video details
        const videoResult = await query(LESSON_WITH_RULES, [videoId]);

        if (videoResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Video not found",
            });
        }

        const video = videoResult.rows[0];

        // Check if user has access to this course
        const accessCheck = await query(
            `SELECT * FROM course_access
             WHERE user_id = $1 AND course_id = $2 AND is_active = true
             AND CURRENT_TIMESTAMP BETWEEN access_start AND access_end`,
            [userId, video.course_id]
        );

        // The introduction and free courses are open to everyone; other
        // lessons need a purchase
        const isIntro = isIntroLesson(video, video.intro_order_index);
        if (!isIntro && video.is_free !== true && accessCheck.rows.length === 0) {
            return res.status(403).json({
                success: false,
                message: "You don't have access to this course",
            });
        }

        // Check if progress exists
        const progressCheck = await query(
            `SELECT id, is_watched FROM video_progress
             WHERE user_id = $1 AND video_id = $2`,
            [userId, videoId]
        );

        if (progressCheck.rows.length > 0) {
            // Update existing progress
            if (!progressCheck.rows[0].is_watched) {
                await query(
                    `UPDATE video_progress
                     SET is_watched = true, watched_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
                     WHERE user_id = $1 AND video_id = $2`,
                    [userId, videoId]
                );
            }
        } else {
            // Create new progress record
            await query(
                `INSERT INTO video_progress (user_id, video_id, course_id, is_watched, watched_at)
                 VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP)`,
                [userId, videoId, video.course_id]
            );
        }

        // Last lesson of a course they own: issue the certificate now (best
        // effort: the watch is recorded either way)
        let certificate = null;
        if (accessCheck.rows.length > 0) {
            try {
                const result = await issueCertificate(query, userId, video.course_id);
                if (result.status === "issued" || result.status === "existing") {
                    certificate = {
                        verification_id: result.certificate.verification_id,
                        verify_url: verifyUrl(result.certificate.verification_id),
                        newly_issued: result.status === "issued",
                    };
                }
            } catch (err) {
                console.error("Certificate issue after watch failed:", err.message);
            }
        }

        res.json({
            success: true,
            message: "Video marked as watched",
            ...(certificate ? { data: { certificate } } : {}),
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Unlock next video (after watching current video and clicking next)
 */
const unlockNextVideo = async (req, res, next) => {
    const client = await getClient();
    try {
        await client.query("BEGIN");

        const { videoId } = req.params;
        const userId = req.user.id;

        // Get current video details
        const videoResult = await client.query(LESSON_WITH_RULES, [videoId]);

        if (videoResult.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Video not found",
            });
        }

        const currentVideo = videoResult.rows[0];

        // Check if user has access to this course
        const accessCheck = await client.query(
            `SELECT * FROM course_access
             WHERE user_id = $1 AND course_id = $2 AND is_active = true
             AND CURRENT_TIMESTAMP BETWEEN access_start AND access_end`,
            [userId, currentVideo.course_id]
        );

        // Free course: every lesson is open, no purchase needed
        if (accessCheck.rows.length === 0 && currentVideo.is_free !== true) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                message: "You don't have access to this course",
            });
        }

        // Check if current video is watched
        const currentProgress = await client.query(
            `SELECT is_watched FROM video_progress
             WHERE user_id = $1 AND video_id = $2`,
            [userId, videoId]
        );

        if (
            currentProgress.rows.length === 0 ||
            !currentProgress.rows[0].is_watched
        ) {
            await client.query("ROLLBACK");
            return res.status(400).json({
                success: false,
                message:
                    "You must watch the current video before unlocking the next one",
            });
        }

        // Next video by position: lesson numbers can have gaps (1, 2, 7, 10)
        const nextVideoResult = await client.query(
            `SELECT id FROM videos
             WHERE course_id = $1 AND order_index > $2 AND is_active = true
             ORDER BY order_index
             LIMIT 1`,
            [currentVideo.course_id, currentVideo.order_index]
        );

        if (nextVideoResult.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "No next video found",
            });
        }

        const nextVideoId = nextVideoResult.rows[0].id;

        // Check if next video progress exists
        const nextProgressCheck = await client.query(
            `SELECT id, is_unlocked FROM video_progress
             WHERE user_id = $1 AND video_id = $2`,
            [userId, nextVideoId]
        );

        if (nextProgressCheck.rows.length > 0) {
            // Update existing progress
            if (!nextProgressCheck.rows[0].is_unlocked) {
                await client.query(
                    `UPDATE video_progress
                     SET is_unlocked = true, unlocked_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
                     WHERE user_id = $1 AND video_id = $2`,
                    [userId, nextVideoId]
                );
            }
        } else {
            // Create new progress record with unlocked status
            await client.query(
                `INSERT INTO video_progress (user_id, video_id, course_id, is_unlocked, unlocked_at)
                 VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP)`,
                [userId, nextVideoId, currentVideo.course_id]
            );
        }

        await client.query("COMMIT");

        res.json({
            success: true,
            message: "Next video unlocked successfully",
            data: {
                next_video_id: nextVideoId,
            },
        });
    } catch (error) {
        await client.query("ROLLBACK");
        next(error);
    } finally {
        client.release();
    }
};

/**
 * Get course progress
 */
const getCourseProgress = async (req, res, next) => {
    try {
        const { courseId } = req.params;
        const userId = req.user.id;

        // Check if user has access
        const accessCheck = await query(
            `SELECT * FROM course_access
             WHERE user_id = $1 AND course_id = $2 AND is_active = true
             AND CURRENT_TIMESTAMP BETWEEN access_start AND access_end`,
            [userId, courseId]
        );

        // Get all videos
        const videosResult = await query(
            `SELECT id, title, order_index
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

        // Free course: every lesson open
        const courseResult = await query("SELECT is_free FROM courses WHERE id = $1", [courseId]);
        const isFree = courseResult.rows[0]?.is_free === true;
        const hasAccess = accessCheck.rows.length > 0;
        // The introduction is the first lesson by position
        const introIndex = introOrderIndex(videosResult.rows);

        // Build progress data
        const videos = videosResult.rows.map((video) => {
            const progress = progressMap[video.id];
            const isUnlocked = isLessonUnlocked({
                isIntro: isIntroLesson(video, introIndex),
                isFree,
                owns: hasAccess,
                progressUnlocked: progress?.is_unlocked,
            });

            return {
                video_id: video.id,
                title: video.title,
                order_index: video.order_index,
                is_watched: progress?.is_watched || false,
                is_unlocked: isUnlocked,
                watched_at: progress?.watched_at || null,
                unlocked_at: progress?.unlocked_at || null,
            };
        });

        // Calculate statistics
        const totalVideos = videos.length;
        const watchedVideos = videos.filter((v) => v.is_watched).length;
        const unlockedVideos = videos.filter((v) => v.is_unlocked).length;

        res.json({
            success: true,
            data: {
                has_access: accessCheck.rows.length > 0,
                is_free: isFree,
                access: accessCheck.rows[0] || null,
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

module.exports = {
    markVideoWatched,
    unlockNextVideo,
    getCourseProgress,
};
