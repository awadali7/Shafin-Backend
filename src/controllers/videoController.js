const { query, getClient } = require("../config/database");
const { formatVideoEmbedUrl, detectVideoPlatform, withLessonPdfUrls } = require("../utils/helpers");
const {
    protectLesson,
    introOrderIndex,
    isIntroLesson,
    isLessonUnlocked,
    getLessonRules,
} = require("../utils/lessonAccess");
const {
    resolveCourseAccess,
    accessSummary,
    sessionChannel,
    getActiveCourseAccess,
    decideContentAccess,
    deviceErrorBody,
} = require("../utils/courseEntitlement");
const { getPlaybackSource } = require("../utils/videoPlayback");
const { getAccountDevice, bindAppSessionIfUnbound } = require("../utils/deviceBinding");
const { authenticate } = require("../middleware/auth");

/**
 * Get all videos for a course
 */
const getCourseVideos = async (req, res, next) => {
    try {
        const { courseId } = req.params;
        const userId = req.user?.id; // Optional, for authenticated users

        // Check if course exists
        const courseCheck = await query(
            "SELECT id, name, is_free FROM courses WHERE id = $1 AND is_active = true",
            [courseId]
        );

        if (courseCheck.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }
        // Free course: every lesson, PDF and note open to everyone
        const isFree = courseCheck.rows[0].is_free === true;

        // Get all videos
        const videosResult = await query(
            `SELECT 
                id,
                title,
                video_url,
                description,
                order_index,
                pdfs,
                markdown,
                created_at
             FROM videos
             WHERE course_id = $1 AND is_active = true
             ORDER BY order_index`,
            [courseId]
        );

        // If user is authenticated, check access and progress
        let videos = videosResult.rows.map(withLessonPdfUrls);
        const isAdmin = req.user?.role === "admin";
        // The introduction is the first lesson by position (free preview)
        const introIndex = introOrderIndex(videos);
        let accessInfo = null;

        if (userId) {
            // Owns the course? May its paid lessons play here (website with
            // web_access, or the app on the purchase's device)?
            const resolved = await resolveCourseAccess(query, req.user, courseId, { isFree });
            accessInfo = accessSummary(resolved);
            const hasAccess = Boolean(resolved.access);
            const canPlayHere = resolved.decision.allowed;

            // Get user progress
            const progressResult = await query(
                `SELECT video_id, is_watched, is_unlocked
                 FROM video_progress
                 WHERE user_id = $1 AND course_id = $2`,
                [userId, courseId]
            );

            const progressMap = {};
            progressResult.rows.forEach((row) => {
                progressMap[row.video_id] = row;
            });

            // Determine which videos are accessible
            videos = videos.map((video) => {
                const progress = progressMap[video.id];
                const isIntro = isIntroLesson(video, introIndex);

                // Intro: always. Free course: every lesson. Owners: as their progress unlocks.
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
                        is_locked: !isUnlocked,
                    },
                    { hasAccess: canPlayHere, isAdmin, isIntro, isFree }
                );
            });
        } else {
            // Visitors: the introduction, or every lesson of a free course
            videos = videos.map((video) => {
                const isIntro = isIntroLesson(video, introIndex);
                const isUnlocked = isLessonUnlocked({ isIntro, isFree });
                return protectLesson(
                    {
                        ...video,
                        is_intro: isIntro,
                        is_watched: false,
                        is_unlocked: isUnlocked,
                        is_locked: !isUnlocked,
                    },
                    { isIntro, isFree }
                );
            });
        }

        res.json({
            success: true,
            data: {
                course: courseCheck.rows[0],
                videos,
                // Why paid lessons are or aren't playable here (null for visitors)
                access: accessInfo,
                is_free: isFree,
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get video by ID
 */
const getVideoById = async (req, res, next) => {
    try {
        const { courseId, videoId } = req.params;
        const userId = req.user?.id;

        // Get video
        const videoResult = await query(
            `SELECT 
                v.id,
                v.title,
                v.video_url,
                v.description,
                v.order_index,
                v.pdfs,
                v.markdown,
                v.created_at,
                c.id as course_id,
                c.name as course_name
             FROM videos v
             JOIN courses c ON v.course_id = c.id
             WHERE v.id = $1 AND v.course_id = $2 AND v.is_active = true AND c.is_active = true`,
            [videoId, courseId]
        );

        if (videoResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Video not found",
            });
        }

        const video = withLessonPdfUrls(videoResult.rows[0]);
        // Free course? Which lesson is the introduction (first by position)?
        const { isFree, introIndex } = await getLessonRules(query, courseId);
        const isIntro = isIntroLesson(video, introIndex);

        // Check access if user is authenticated
        let hasAccess = false;
        let canPlayHere = false;
        let accessInfo = null;
        // The introduction (free preview) and every lesson of a free course
        let isUnlocked = isLessonUnlocked({ isIntro, isFree });

        if (userId) {
            const resolved = await resolveCourseAccess(query, req.user, courseId, { isFree });
            accessInfo = accessSummary(resolved);
            hasAccess = Boolean(resolved.access);
            canPlayHere = resolved.decision.allowed;

            if (hasAccess) {
                // Check if video is unlocked
                const progressResult = await query(
                    `SELECT is_unlocked, is_watched FROM video_progress
                     WHERE user_id = $1 AND video_id = $2`,
                    [userId, videoId]
                );

                isUnlocked = isLessonUnlocked({
                    isIntro,
                    isFree,
                    owns: true,
                    progressUnlocked: progressResult.rows[0]?.is_unlocked,
                });
            }
        }

        res.json({
            success: true,
            data: protectLesson(
                {
                    ...video,
                    is_intro: isIntro,
                    is_free: isFree,
                    has_access: hasAccess,
                    access: accessInfo,
                    is_unlocked: isUnlocked,
                    is_locked: !isUnlocked,
                },
                { hasAccess: canPlayHere, isAdmin: req.user?.role === "admin", isIntro, isFree }
            ),
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Create video (Admin only)
 * Supports PDF file uploads via multipart/form-data
 */
const createVideo = async (req, res, next) => {
    const client = await getClient();
    try {
        const { courseId } = req.params;
        const { title, video_url, description, order_index, markdown } =
            req.body;

        await client.query("BEGIN");

        // Lock the course row so concurrent create/update requests for the
        // same course serialize instead of racing past each other's
        // order_index uniqueness check before either write commits.
        const courseCheck = await client.query(
            "SELECT id FROM courses WHERE id = $1 FOR UPDATE",
            [courseId]
        );

        if (courseCheck.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }

        // Check if order_index already exists among ACTIVE videos for this
        // course. Soft-deleted videos (is_active = false) keep their old
        // order_index, so they must not block reusing that slot.
        const orderCheck = await client.query(
            "SELECT id FROM videos WHERE course_id = $1 AND order_index = $2 AND is_active = true",
            [courseId, order_index]
        );

        if (orderCheck.rows.length > 0) {
            await client.query("ROLLBACK");
            return res.status(409).json({
                success: false,
                message:
                    "Video with this order index already exists for this course",
            });
        }

        // Format video URL to embed format (supports YouTube and Vimeo)
        const formattedUrl = formatVideoEmbedUrl(video_url);
        const platform = detectVideoPlatform(video_url);
        
        console.log(`[VIDEO CREATE] Detected platform: ${platform}, Original URL: ${video_url}, Formatted: ${formattedUrl}`);

        // Process uploaded PDF files. Saved as /uploads/pdfs/... paths: the
        // backend serves them, and lesson responses add its address
        // (withLessonPdfUrls), so a domain change never breaks them again.
        let pdfsArray = [];

        // Handle uploaded PDF files
        if (req.files && req.files.length > 0) {
            pdfsArray = req.files.map((file) => ({
                name: file.originalname,
                url: `/uploads/pdfs/${file.filename}`,
            }));
        }

        // Handle PDFs from JSON body (if provided as URLs)
        // This allows mixing uploaded files with external URLs
        if (req.body.pdfs) {
            try {
                const bodyPdfs =
                    typeof req.body.pdfs === "string"
                        ? JSON.parse(req.body.pdfs)
                        : req.body.pdfs;
                if (Array.isArray(bodyPdfs)) {
                    // Merge with uploaded files
                    pdfsArray = [...pdfsArray, ...bodyPdfs];
                }
            } catch (e) {
                // Invalid JSON, ignore
            }
        }

        const result = await client.query(
            `INSERT INTO videos (course_id, title, video_url, description, order_index, pdfs, markdown)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id, course_id, title, video_url, description, order_index, pdfs, markdown, created_at`,
            [
                courseId,
                title,
                formattedUrl,
                description || null,
                order_index,
                pdfsArray.length > 0 ? JSON.stringify(pdfsArray) : null,
                markdown || null,
            ]
        );

        await client.query("COMMIT");

        res.status(201).json({
            success: true,
            message: "Video created successfully",
            data: withLessonPdfUrls(result.rows[0]),
        });
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        next(error);
    } finally {
        client.release();
    }
};

/**
 * Update video (Admin only)
 * Supports PDF file uploads via multipart/form-data
 */
const updateVideo = async (req, res, next) => {
    const client = await getClient();
    try {
        const { courseId, videoId } = req.params;
        const {
            title,
            video_url,
            description,
            order_index,
            markdown,
            is_active,
        } = req.body;

        await client.query("BEGIN");

        // Lock the course row so this serializes against concurrent
        // create/update requests for the same course (see createVideo).
        const courseLock = await client.query(
            "SELECT id FROM courses WHERE id = $1 FOR UPDATE",
            [courseId]
        );

        if (courseLock.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }

        // Check if video exists
        const videoCheck = await client.query(
            "SELECT id FROM videos WHERE id = $1 AND course_id = $2",
            [videoId, courseId]
        );

        if (videoCheck.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Video not found",
            });
        }

        // Check if order_index is being changed and already exists among
        // ACTIVE videos (soft-deleted videos keep their old order_index and
        // must not block reusing that slot).
        if (order_index !== undefined) {
            const orderCheck = await client.query(
                "SELECT id FROM videos WHERE course_id = $1 AND order_index = $2 AND id != $3 AND is_active = true",
                [courseId, order_index, videoId]
            );

            if (orderCheck.rows.length > 0) {
                await client.query("ROLLBACK");
                return res.status(409).json({
                    success: false,
                    message:
                        "Video with this order index already exists for this course",
                });
            }
        }

        // Process uploaded PDF files. Saved as /uploads/pdfs/... paths: the
        // backend serves them, and lesson responses add its address
        // (withLessonPdfUrls), so a domain change never breaks them again.
        let pdfsArray = null;

        // Handle uploaded PDF files
        if (req.files && req.files.length > 0) {
            pdfsArray = req.files.map((file) => ({
                name: file.originalname,
                url: `/uploads/pdfs/${file.filename}`,
            }));
        }

        // Handle PDFs from JSON body (if provided as URLs)
        // This allows mixing uploaded files with external URLs
        if (req.body.pdfs) {
            try {
                const bodyPdfs =
                    typeof req.body.pdfs === "string"
                        ? JSON.parse(req.body.pdfs)
                        : req.body.pdfs;
                if (Array.isArray(bodyPdfs)) {
                    // If files were uploaded, merge with them; otherwise use body PDFs
                    pdfsArray = pdfsArray
                        ? [...pdfsArray, ...bodyPdfs]
                        : bodyPdfs;
                }
            } catch (e) {
                // Invalid JSON, ignore
            }
        }

        // Build update query
        const updates = [];
        const values = [];
        let paramCount = 1;

        if (title) {
            updates.push(`title = $${paramCount++}`);
            values.push(title);
        }

        if (video_url) {
            const formattedUrl = formatVideoEmbedUrl(video_url);
            const platform = detectVideoPlatform(video_url);
            
            console.log(`[VIDEO UPDATE] Detected platform: ${platform}, Original URL: ${video_url}, Formatted: ${formattedUrl}`);
            
            updates.push(`video_url = $${paramCount++}`);
            values.push(formattedUrl);
        }

        if (description !== undefined) {
            updates.push(`description = $${paramCount++}`);
            values.push(description);
        }

        if (order_index !== undefined) {
            updates.push(`order_index = $${paramCount++}`);
            values.push(order_index);
        }

        // Update PDFs if provided (either via files or body)
        if (pdfsArray !== null) {
            updates.push(`pdfs = $${paramCount++}`);
            values.push(
                pdfsArray.length > 0 ? JSON.stringify(pdfsArray) : null
            );
        }

        if (markdown !== undefined) {
            updates.push(`markdown = $${paramCount++}`);
            values.push(markdown);
        }

        if (is_active !== undefined) {
            updates.push(`is_active = $${paramCount++}`);
            values.push(is_active);
        }

        if (updates.length === 0) {
            await client.query("ROLLBACK");
            return res.status(400).json({
                success: false,
                message: "No fields to update",
            });
        }

        values.push(videoId);
        const updateQuery = `
            UPDATE videos
            SET ${updates.join(", ")}, updated_at = CURRENT_TIMESTAMP
            WHERE id = $${paramCount}
            RETURNING id, course_id, title, video_url, description, order_index, pdfs, markdown, is_active, created_at
        `;

        const result = await client.query(updateQuery, values);

        await client.query("COMMIT");

        res.json({
            success: true,
            message: "Video updated successfully",
            data: withLessonPdfUrls(result.rows[0]),
        });
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        next(error);
    } finally {
        client.release();
    }
};

/**
 * Delete video (Admin only)
 */
const deleteVideo = async (req, res, next) => {
    try {
        const { courseId, videoId } = req.params;

        // Check if video exists
        const videoCheck = await query(
            "SELECT id FROM videos WHERE id = $1 AND course_id = $2",
            [videoId, courseId]
        );

        if (videoCheck.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Video not found",
            });
        }

        await query("DELETE FROM videos WHERE id = $1", [videoId]);

        res.json({
            success: true,
            message: "Video deleted successfully",
        });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /api/courses/:courseId/videos/:videoId/playback
 *
 * The check before every lesson play, on the website and in the app. The
 * server decides from the session (website, or the app on a device), the
 * purchase's app/web access and the account's bound phone: never from what
 * the client says about itself.
 *
 * Returns where to play the lesson. YouTube/Vimeo links can't be signed, so
 * `signed` is false; a host with signed URLs plugs in at utils/videoPlayback.js.
 */
const authorizePlayback = async (req, res, next) => {
    try {
        const { courseId, videoId } = req.params;

        const videoResult = await query(
            `SELECT v.id, v.video_url, v.order_index
             FROM videos v
             JOIN courses c ON c.id = v.course_id
             WHERE v.id = $1 AND v.course_id = $2 AND v.is_active = true AND c.is_active = true`,
            [videoId, courseId]
        );
        if (videoResult.rows.length === 0) {
            return res.status(404).json({ success: false, message: "Video not found" });
        }
        const video = videoResult.rows[0];
        // Free course: plays for everyone. The introduction: free preview.
        const { isFree, introIndex } = await getLessonRules(query, courseId);
        const isPreview = isIntroLesson(video, introIndex);

        const channel = sessionChannel(req.user);
        const access = await getActiveCourseAccess(query, req.user.id, courseId);
        let binding =
            access && channel.client === "app" ? await getAccountDevice(query, req.user.id) : null;

        // First play in the app on an account with no phone yet: this phone
        // becomes the account's phone, as an app login would have made it
        if (
            channel.client === "app" &&
            channel.deviceHeader === "match" &&
            access?.app_access &&
            !binding &&
            !isPreview &&
            !isFree
        ) {
            binding = await bindAppSessionIfUnbound(getClient, req.user, "playback");
        }

        const decision = decideContentAccess({
            isAdmin: req.user.role === "admin",
            isPreview,
            isFree,
            access,
            client: channel.client,
            binding,
            deviceIdHash: channel.deviceIdHash,
            androidIdHash: channel.androidIdHash,
            deviceHeader: channel.deviceHeader,
        });

        if (!decision.allowed) {
            return res
                .status(decision.status)
                .json(deviceErrorBody(decision.code, decision.message, binding));
        }

        res.json({
            success: true,
            data: {
                video_id: video.id,
                ...getPlaybackSource(video.video_url),
            },
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    authorizePlayback,
    getCourseVideos,
    getVideoById,
    createVideo,
    updateVideo,
    deleteVideo,
};
