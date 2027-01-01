/**
 * Who may receive a lesson's content: its playable video_url, PDFs and notes.
 *
 * - The course's introduction, its first lesson by position (lowest
 *   order_index, whatever number that is), is a free preview for everyone.
 * - Every lesson of a free course (courses.is_free) is open to everyone,
 *   logged in or not: no purchase, KYC or device lock.
 * - Every other lesson goes only to admins and to users whose purchase may
 *   play here. Lock flags are not enough on their own: the API used to send
 *   every URL and leave the hiding to the client.
 */

/**
 * order_index of a course's introduction (its first lesson by position), or
 * null for a course without lessons.
 * @param {Array<{order_index:number}>} lessons the course's active lessons
 */
const introOrderIndex = (lessons) => {
    const indexes = (lessons || [])
        .map((lesson) => Number(lesson.order_index))
        .filter(Number.isFinite);
    return indexes.length ? Math.min(...indexes) : null;
};

/** Is this lesson the course's introduction? */
const isIntroLesson = (lesson, introIndex) =>
    introIndex !== null && introIndex !== undefined && Number(lesson.order_index) === Number(introIndex);

/**
 * @param {object} viewer
 * @param {boolean} viewer.hasAccess may this caller's purchase play here
 * @param {boolean} viewer.isAdmin
 * @param {boolean} viewer.isIntro   the lesson is the course's introduction
 * @param {boolean} viewer.isFree    the course is free
 */
const canViewLessonContent = ({ hasAccess = false, isAdmin = false, isIntro = false, isFree = false } = {}) =>
    isAdmin || hasAccess || isIntro || isFree;

/**
 * Returns the lesson unchanged if the viewer may see its content, otherwise a copy with
 * video_url, pdfs and markdown emptied (only the fields the caller selected).
 */
const protectLesson = (video, viewer) => {
    if (canViewLessonContent(viewer)) return video;

    const hidden = { ...video, video_url: null };
    if ("pdfs" in video) hidden.pdfs = [];
    if ("markdown" in video) hidden.markdown = null;
    return hidden;
};

/**
 * Is a lesson unlocked (playable in order) for this viewer? Free course:
 * every lesson. Otherwise the introduction, plus, for owners, the lessons
 * their progress has unlocked.
 */
const isLessonUnlocked = ({ isIntro = false, isFree = false, owns = false, progressUnlocked = false }) =>
    isFree || isIntro || (owns && progressUnlocked === true);

/**
 * A course's free flag and the order_index of its introduction, for
 * endpoints that handle one lesson at a time.
 * @param {Function} run query(text, params)
 */
const getLessonRules = async (run, courseId) => {
    const result = await run(
        `SELECT c.is_free,
                (SELECT MIN(v.order_index) FROM videos v
                 WHERE v.course_id = c.id AND v.is_active = true) AS intro_order_index
         FROM courses c
         WHERE c.id = $1`,
        [courseId]
    );
    const row = result.rows[0] || {};
    return {
        isFree: row.is_free === true,
        introIndex: row.intro_order_index === null || row.intro_order_index === undefined
            ? null
            : Number(row.intro_order_index),
    };
};

module.exports = {
    canViewLessonContent,
    protectLesson,
    introOrderIndex,
    isIntroLesson,
    isLessonUnlocked,
    getLessonRules,
};
