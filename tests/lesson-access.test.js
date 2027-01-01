// Paid lesson content (video_url, pdfs, markdown) must only reach admins and users with
// active course_access; everyone gets the free first lesson (order_index 0).
jest.mock('../src/config/database', () => {
    const query = jest.fn();
    return { query, getClient: jest.fn(async () => ({ query, release: jest.fn() })) };
});

const { query } = require('../src/config/database');
const { getCourseVideos, getVideoById } = require('../src/controllers/videoController');
const { getCourseProgress } = require('../src/controllers/userController');
const { optionalAuthenticate } = require('../src/middleware/auth');
const videoRoutes = require('../src/routes/videos');

const COURSE_ID = 'c0000000-0000-4000-8000-000000000001';
const USER_ID = 'u0000000-0000-4000-8000-000000000001';

const lesson = (order_index) => ({
    id: `v${order_index}`,
    title: `Lesson ${order_index + 1}`,
    video_url: `https://player.vimeo.com/video/10${order_index}`,
    description: 'About this lesson',
    order_index,
    pdfs: [{ name: 'wiring.pdf', url: '/uploads/pdfs/wiring.pdf' }],
    markdown: '## Notes',
    created_at: '2026-11-01T00:00:00Z',
});

const LESSONS = [lesson(0), lesson(1), lesson(2)];

const mockRes = () => {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
};
const sentBody = (res) => res.json.mock.calls[0][0];

// hasAccess controls what the course_access lookup returns (webAccess: whether that
// purchase includes website playback; existing purchases do); binding is the
// purchase's device; progress rows mark nothing unlocked
// isFree: a free course; lessons: the course's lessons (default LESSONS, numbered from 0)
const routeQueries = ({ hasAccess, webAccess = true, binding = null, isFree = false, lessons = LESSONS }) => {
    query.mockImplementation(async (sql, params) => {
        // utils/lessonAccess.js getLessonRules: free flag + introduction (first by position)
        if (/intro_order_index/.test(sql)) {
            const indexes = lessons.map((l) => l.order_index);
            return { rows: [{ is_free: isFree, intro_order_index: indexes.length ? Math.min(...indexes) : null }] };
        }
        if (/FROM course_access/.test(sql)) {
            return {
                rows: hasAccess
                    ? [{ id: 'a1', user_id: USER_ID, course_id: COURSE_ID, app_access: true, web_access: webAccess }]
                    : [],
            };
        }
        // The account's phone (users.bound_device_*), see utils/deviceBinding.js
        if (/bound_device_hash/.test(sql) && /FROM users/.test(sql)) {
            return {
                rows: binding
                    ? [{
                          id: USER_ID,
                          bound_device_id: null,
                          bound_device_hash: binding.device_id_hash,
                          bound_android_id_hash: binding.android_id_hash,
                          bound_device_model: binding.device_model,
                          device_bound_at: null,
                      }]
                    : [],
            };
        }
        if (/FROM courses/.test(sql)) {
            return { rows: [{ id: COURSE_ID, name: 'ECU Programming', slug: 'ecu-programming', is_free: isFree }] };
        }
        if (/FROM videos v/.test(sql)) {
            const found = lessons.find((l) => l.id === params[0]);
            return { rows: found ? [{ ...found, course_id: COURSE_ID, course_name: 'ECU Programming' }] : [] };
        }
        if (/FROM videos/.test(sql)) return { rows: lessons.map((l) => ({ ...l })) };
        if (/FROM video_progress/.test(sql)) return { rows: [] };
        return { rows: [] };
    });
};

const visitor = {};
const student = { user: { id: USER_ID, role: 'student' } };
const admin = { user: { id: USER_ID, role: 'admin' } };

// The backend's address for /uploads in tests (NODE_ENV=test, no BACKEND_URL)
const { getBackendUrl } = require('../src/utils/helpers');
const pdfLink = (path) => `${getBackendUrl()}${path}`;

const listFor = async (who, { hasAccess, isFree = false, lessons = LESSONS }) => {
    routeQueries({ hasAccess, isFree, lessons });
    const res = mockRes();
    const next = jest.fn();
    await getCourseVideos({ params: { courseId: COURSE_ID }, ...who }, res, next);
    expect(next).not.toHaveBeenCalled();
    return sentBody(res).data.videos;
};

const expectHidden = (video) => {
    expect(video.video_url).toBeNull();
    expect(video.pdfs).toEqual([]);
    expect(video.markdown).toBeNull();
    expect(video.title).toBeTruthy(); // the lesson list itself stays visible
};

beforeEach(() => {
    jest.clearAllMocks();
});

describe('GET /api/courses/:courseId/videos', () => {
    test('visitor gets only the free first lesson URL', async () => {
        const videos = await listFor(visitor, { hasAccess: false });
        expect(videos[0].video_url).toBe(LESSONS[0].video_url);
        // Stored as /uploads/...; sent with the backend's address (it serves them)
        expect(videos[0].pdfs).toEqual([{ name: 'wiring.pdf', url: pdfLink('/uploads/pdfs/wiring.pdf') }]);
        expect(videos[0].is_intro).toBe(true);
        expectHidden(videos[1]);
        expectHidden(videos[2]);
    });

    test('logged-in user without course access gets only the first lesson URL', async () => {
        const videos = await listFor(student, { hasAccess: false });
        expect(videos[0].video_url).toBe(LESSONS[0].video_url);
        expectHidden(videos[1]);
        expectHidden(videos[2]);
    });

    test('enrolled user gets every URL, even for lessons progress has not unlocked', async () => {
        const videos = await listFor(student, { hasAccess: true });
        videos.forEach((v, i) => {
            expect(v.video_url).toBe(LESSONS[i].video_url);
            expect(v.markdown).toBe('## Notes');
        });
        expect(videos[2].is_locked).toBe(true); // lock flags are unchanged
    });

    test('admin without course access still gets every URL (admin editor uses this endpoint)', async () => {
        const videos = await listFor(admin, { hasAccess: false });
        videos.forEach((v, i) => expect(v.video_url).toBe(LESSONS[i].video_url));
    });

    test('route runs optionalAuthenticate so req.user is set when a token is sent', () => {
        const handlersFor = (path) =>
            videoRoutes.stack
                .find((layer) => layer.route && layer.route.path === path && layer.route.methods.get)
                .route.stack.map((s) => s.handle);
        expect(handlersFor('/:courseId/videos')).toContain(optionalAuthenticate);
        expect(handlersFor('/:courseId/videos/:videoId')).toContain(optionalAuthenticate);
    });
});

describe('free courses: every lesson and PDF, for everyone', () => {
    test('visitor gets every URL, PDF and note, all unlocked', async () => {
        const videos = await listFor(visitor, { hasAccess: false, isFree: true });
        videos.forEach((v, i) => {
            expect(v.video_url).toBe(LESSONS[i].video_url);
            expect(v.pdfs).toHaveLength(1);
            expect(v.markdown).toBe('## Notes');
            expect(v.is_unlocked).toBe(true);
            expect(v.is_locked).toBe(false);
        });
    });

    test('logged-in user without a purchase: everything, and told the course is free', async () => {
        routeQueries({ hasAccess: false, isFree: true });
        const res = mockRes();
        await getCourseVideos({ params: { courseId: COURSE_ID }, ...student }, res, jest.fn());
        const data = sentBody(res).data;
        data.videos.forEach((v) => expect(v.video_url).toBeTruthy());
        expect(data.is_free).toBe(true);
        expect(data.access).toMatchObject({ has_access: false, is_free: true, can_play_here: true, access_status: 'free' });
    });

    test('a single lesson of a free course has its URL for a visitor', async () => {
        routeQueries({ hasAccess: false, isFree: true });
        const res = mockRes();
        await getVideoById({ params: { courseId: COURSE_ID, videoId: 'v2' }, ...visitor }, res, jest.fn());
        expect(sentBody(res).data).toMatchObject({ video_url: LESSONS[2].video_url, is_unlocked: true, is_free: true });
    });
});

describe('the introduction is the first lesson by position', () => {
    // Numbered from 1, with a gap: 1, 2, 7
    const FROM_ONE = [lesson(1), lesson(2), lesson(7)];

    test('numbering from 1: lesson 1 is the free introduction, the rest stay hidden', async () => {
        const videos = await listFor(visitor, { hasAccess: false, lessons: FROM_ONE });
        expect(videos[0]).toMatchObject({ order_index: 1, is_intro: true, is_unlocked: true, video_url: FROM_ONE[0].video_url });
        expectHidden(videos[1]);
        expectHidden(videos[2]);
    });

    test('single lesson endpoint agrees', async () => {
        routeQueries({ hasAccess: false, lessons: FROM_ONE });
        const res = mockRes();
        await getVideoById({ params: { courseId: COURSE_ID, videoId: 'v1' }, ...visitor }, res, jest.fn());
        expect(sentBody(res).data.video_url).toBe(FROM_ONE[0].video_url);
    });
});

describe('lesson PDF links', () => {
    const { uploadFileUrl } = require('../src/utils/helpers');

    test('links saved with an old website address point at the backend, file name escaped', () => {
        expect(
            uploadFileUrl('https://diagtools-frontend.vercel.app/uploads/pdfs/fed5-Invoice_7_1775531416498.pdf')
        ).toBe(pdfLink('/uploads/pdfs/fed5-Invoice_7_1775531416498.pdf'));
        expect(uploadFileUrl('https://www.diagtools.in/uploads/pdfs/abc-Cravings Caterers (3) & Co.pdf')).toBe(
            pdfLink('/uploads/pdfs/abc-Cravings%20Caterers%20(3)%20%26%20Co.pdf')
        );
        expect(uploadFileUrl('http://localhost:3000/uploads/pdfs/a b.pdf')).toBe(pdfLink('/uploads/pdfs/a%20b.pdf'));
    });

    test('already escaped or relative links come out the same; other sites are left alone', () => {
        const once = uploadFileUrl('/uploads/pdfs/a b.pdf');
        expect(uploadFileUrl(once)).toBe(once);
        expect(uploadFileUrl('https://example.com/wp-content/uploads/guide.pdf')).toBe(
            'https://example.com/wp-content/uploads/guide.pdf'
        );
        expect(uploadFileUrl('https://drive.google.com/file/d/xyz/view')).toBe('https://drive.google.com/file/d/xyz/view');
    });

    test('new uploads get a clean file name', () => {
        const { safeUploadName } = require('../src/utils/helpers');
        expect(safeUploadName('u1', 'Cravings Caterers (3) & Co.pdf')).toBe('u1-Cravings-Caterers-3-Co.pdf');
        // Nothing left of the name (symbols, or another script): the extension survives
        expect(safeUploadName('u1', '???.pdf')).toBe('u1-file.pdf');
        expect(safeUploadName('u1', 'ഇസിയു പ്രോഗ്രാമിംഗ്.PDF')).toBe('u1-file.pdf');
        expect(safeUploadName('u1', 'notes')).toBe('u1-notes');
        expect(safeUploadName('u1', 'ECU_Pinout-v2.pdf')).toBe('u1-ECU_Pinout-v2.pdf');
    });
});

describe('GET /api/courses/:courseId/videos/:videoId', () => {
    const getOne = async (who, videoId, { hasAccess }) => {
        routeQueries({ hasAccess });
        const res = mockRes();
        await getVideoById({ params: { courseId: COURSE_ID, videoId }, ...who }, res, jest.fn());
        return sentBody(res).data;
    };

    test('locked lesson has no URL for a visitor', async () => {
        expectHidden(await getOne(visitor, 'v2', { hasAccess: false }));
    });

    test('free first lesson has its URL for a visitor', async () => {
        expect((await getOne(visitor, 'v0', { hasAccess: false })).video_url).toBe(LESSONS[0].video_url);
    });

    test('enrolled user gets the URL', async () => {
        expect((await getOne(student, 'v2', { hasAccess: true })).video_url).toBe(LESSONS[2].video_url);
    });
});

describe('GET /api/users/courses/:courseId/progress', () => {
    const progressFor = async ({ hasAccess }) => {
        routeQueries({ hasAccess });
        const res = mockRes();
        await getCourseProgress({ params: { courseId: COURSE_ID }, ...student }, res, jest.fn());
        return sentBody(res).data.videos;
    };

    test('user without access gets only the first lesson URL', async () => {
        const videos = await progressFor({ hasAccess: false });
        expect(videos[0].video_url).toBe(LESSONS[0].video_url);
        expect(videos[1].video_url).toBeNull();
        expect(videos[2].video_url).toBeNull();
    });

    test('enrolled user gets every URL', async () => {
        const videos = await progressFor({ hasAccess: true });
        videos.forEach((v, i) => expect(v.video_url).toBe(LESSONS[i].video_url));
    });
});

describe('website vs Android app playback (app_access / web_access / device)', () => {
    const appUser = (deviceIdHash) => ({
        user: { id: USER_ID, role: 'student', session: { client: 'app', deviceIdHash, androidIdHash: null, deviceHeader: 'match' } },
    });
    const PHONE = 'a'.repeat(64);
    const OTHER_PHONE = 'b'.repeat(64);
    const boundTo = (hash) => ({ id: 'b1', device_id_hash: hash, android_id_hash: null, device_model: 'Pixel 8' });

    const listWith = async (who, routes) => {
        routeQueries(routes);
        const res = mockRes();
        await getCourseVideos({ params: { courseId: COURSE_ID }, ...who }, res, jest.fn());
        return sentBody(res).data;
    };

    test('app-only purchase: the website gets the free lesson only, and is told why', async () => {
        const data = await listWith(student, { hasAccess: true, webAccess: false });
        expect(data.videos[0].video_url).toBe(LESSONS[0].video_url);
        expectHidden(data.videos[1]);
        expect(data.access).toMatchObject({
            has_access: true,
            web_access: false,
            can_play_here: false,
            reason: 'WEB_ACCESS_REQUIRED',
            access_status: 'intro_only',
        });
    });

    test('purchase with the website add-on plays on the website without any device', async () => {
        const data = await listWith(student, { hasAccess: true, webAccess: true });
        data.videos.forEach((v, i) => expect(v.video_url).toBe(LESSONS[i].video_url));
        expect(data.access.can_play_here).toBe(true);
    });

    test('app session on the bound device gets every URL', async () => {
        const data = await listWith(appUser(PHONE), { hasAccess: true, webAccess: false, binding: boundTo(PHONE) });
        data.videos.forEach((v, i) => expect(v.video_url).toBe(LESSONS[i].video_url));
        expect(data.access).toMatchObject({ client: 'app', device_activated: true, can_play_here: true });
    });

    test('app session on another device gets no paid URLs', async () => {
        const data = await listWith(appUser(OTHER_PHONE), { hasAccess: true, binding: boundTo(PHONE) });
        expectHidden(data.videos[1]);
        expect(data.access.reason).toBe('DEVICE_MISMATCH');
    });

    test('app session before activation gets no paid URLs and is told to activate', async () => {
        const data = await listWith(appUser(PHONE), { hasAccess: true, binding: null });
        expectHidden(data.videos[2]);
        expect(data.access.reason).toBe('NOT_ACTIVATED');
    });
});
