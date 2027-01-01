// Client feedback (January 2027): course list badges, category / language
// filters, free courses, Course Create options, lessons unlocked by position.
jest.mock('../src/config/database', () => {
    const query = jest.fn();
    return { query, getClient: jest.fn(async () => ({ query, release: jest.fn() })) };
});
jest.mock('../src/config/email', () => ({
    sendCourseAccessApprovedEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendAccountSetupEmail: jest.fn(() => Promise.resolve({ success: true })),
}));

const { query } = require('../src/config/database');
const {
    getAllCourses,
    getCourseBySlug,
    createCourse,
    updateCourse,
    purchaseCourse,
} = require('../src/controllers/courseController');
const { markVideoWatched, unlockNextVideo } = require('../src/controllers/progressController');
const { courseAccessStatus } = require('../src/utils/courseEntitlement');
const { normalizeLanguages, normalizeCategory, courseListFilters } = require('../src/utils/courseCatalogue');
const { createCourseValidation, updateCourseValidation } = require('../src/utils/validators');
const courseRoutes = require('../src/routes/courses');
const { optionalAuthenticate } = require('../src/middleware/auth');
const { createQueryRouter, mockReq, statusOf, bodyOf, runValidation } = require('./helpers/userDb');

const { route, callsMatching } = createQueryRouter(query);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000ad';
const PAID = '00000000-0000-4000-8000-0000000000c1';
const FREE = '00000000-0000-4000-8000-0000000000c2';
const APP_ONLY = '00000000-0000-4000-8000-0000000000c3';
const WEB_ONLY = '00000000-0000-4000-8000-0000000000c4';

// The list endpoints set Cache-Control (the answer depends on who asks)
const mockRes = () => {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    res.set = jest.fn(() => res);
    return res;
};

const courseRow = (id, extra = {}) => ({
    id,
    name: `Course ${id.slice(-2)}`,
    slug: `course-${id.slice(-2)}`,
    description: null,
    price: '500.00',
    app_price: '500.00',
    web_addon_price: null,
    web_price: '400.00',
    cover_image: null,
    icon_name: null,
    is_featured: false,
    category: 'ECU Programming',
    languages: ['Malayalam'],
    is_free: false,
    created_at: '2026-12-01T00:00:00Z',
    video_count: '3',
    ...extra,
});

const COURSES = [
    courseRow(PAID),
    courseRow(FREE, { price: '0.00', app_price: '0.00', web_price: '0.00', web_addon_price: '0.00', is_free: true, category: 'Scanning', languages: ['English', 'Malayalam'] }),
    courseRow(APP_ONLY),
    courseRow(WEB_ONLY),
];

// The user owns APP_ONLY as an Android licence and WEB_ONLY as a Web licence
const OWNED = [
    { course_id: APP_ONLY, app_access: true, web_access: false },
    { course_id: WEB_ONLY, app_access: false, web_access: true },
];

const listWorld = () =>
    route([
        [/FROM course_access/, { rows: OWNED }],
        [/FROM courses/, { rows: COURSES.map((c) => ({ ...c })) }],
    ]);

const list = async ({ user, queryString = {} } = {}) => {
    listWorld();
    const res = mockRes();
    const next = jest.fn();
    await getAllCourses(mockReq({ user, query: queryString }), res, next);
    expect(next).not.toHaveBeenCalled();
    return { res, body: bodyOf(res) };
};
const statusById = (body) => Object.fromEntries(body.data.map((c) => [c.id, c.access_status]));

const webUser = { id: USER_ID, role: 'user', session: { client: 'web' } };
const appUser = { id: USER_ID, role: 'user', session: { client: 'app', deviceIdHash: 'a'.repeat(64), deviceHeader: 'match' } };

beforeEach(() => jest.clearAllMocks());

describe('course list badges (access_status)', () => {
    test('courseAccessStatus: free / purchased / intro_only / not_purchased', () => {
        expect(courseAccessStatus({ isFree: true, access: null, client: 'web' })).toBe('free');
        expect(courseAccessStatus({ isFree: false, access: null, client: 'web' })).toBe('not_purchased');
        const android = { app_access: true, web_access: false };
        expect(courseAccessStatus({ access: android, client: 'app' })).toBe('purchased');
        expect(courseAccessStatus({ access: android, client: 'web' })).toBe('intro_only');
        const both = { app_access: true, web_access: true };
        expect(courseAccessStatus({ access: both, client: 'web' })).toBe('purchased');
        expect(courseAccessStatus({ access: both, client: 'app' })).toBe('purchased');
        // Free wins even if it was bought before it became free
        expect(courseAccessStatus({ isFree: true, access: both, client: 'web' })).toBe('free');
    });

    test('visitor: free courses say free, the rest not_purchased; no purchase lookup', async () => {
        const { body } = await list();
        expect(statusById(body)).toEqual({
            [PAID]: 'not_purchased',
            [FREE]: 'free',
            [APP_ONLY]: 'not_purchased',
            [WEB_ONLY]: 'not_purchased',
        });
        expect(callsMatching(/FROM course_access/)).toHaveLength(0);
    });

    test('website: the Android licence shows intro_only, the Web licence purchased', async () => {
        const { body, res } = await list({ user: webUser });
        expect(statusById(body)).toEqual({
            [PAID]: 'not_purchased',
            [FREE]: 'free',
            [APP_ONLY]: 'intro_only',
            [WEB_ONLY]: 'purchased',
        });
        expect(callsMatching(/FROM course_access/)[0].params).toEqual([USER_ID]);
        expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ Vary: 'Authorization' }));
    });

    test('app: the Android licence shows purchased, the Web licence intro_only', async () => {
        const { body } = await list({ user: appUser });
        expect(statusById(body)).toMatchObject({ [APP_ONLY]: 'purchased', [WEB_ONLY]: 'intro_only' });
    });

    test('every course carries category, languages and is_free', async () => {
        const { body } = await list();
        const free = body.data.find((c) => c.id === FREE);
        expect(free).toMatchObject({ category: 'Scanning', languages: ['English', 'Malayalam'], is_free: true });
    });

    test('course page (by slug) carries the same badge', async () => {
        route([
            [/FROM course_access/, { rows: OWNED }],
            [/FROM courses/, { rows: [courseRow(APP_ONLY)] }],
        ]);
        const res = mockRes();
        await getCourseBySlug(mockReq({ params: { slug: 'course-c3' }, user: webUser }), res, jest.fn());
        expect(bodyOf(res).data).toMatchObject({ access_status: 'intro_only', category: 'ECU Programming' });
    });

    test('the list routes read an optional login', () => {
        const handlersFor = (path) =>
            courseRoutes.stack
                .find((layer) => layer.route && layer.route.path === path && layer.route.methods.get)
                .route.stack.map((s) => s.handle);
        expect(handlersFor('/')).toContain(optionalAuthenticate);
        expect(handlersFor('/featured/list')).toContain(optionalAuthenticate);
        expect(handlersFor('/:slug')).toContain(optionalAuthenticate);
    });
});

describe('category and language filters (GET /courses?category=&language=)', () => {
    test('filters go into the SQL as parameters, case-insensitive', async () => {
        await list({ queryString: { category: ' ecu  programming ', language: 'MALAYALAM' } });
        const [call] = callsMatching(/FROM courses/);
        expect(call.sql).toMatch(/LOWER\(category\) = LOWER\(\$1\)/);
        expect(call.sql).toMatch(/unnest\(languages\)/);
        expect(call.params).toEqual(['ecu programming', 'MALAYALAM']);
    });

    test('no filter, no conditions; blank or non-text filters are ignored', () => {
        expect(courseListFilters({})).toEqual({ conditions: [], params: [] });
        expect(courseListFilters({ category: '  ', language: ['x'] })).toEqual({ conditions: [], params: [] });
    });

    test('languages are tidied and de-duplicated; category blank means none', () => {
        expect(normalizeLanguages(['Malayalam', ' malayalam ', 'English'])).toEqual(['Malayalam', 'English']);
        expect(normalizeLanguages('["Hindi","Tamil"]')).toEqual(['Hindi', 'Tamil']);
        expect(normalizeLanguages('Hindi, Tamil')).toEqual(['Hindi', 'Tamil']);
        expect(normalizeLanguages('')).toEqual([]);
        expect(normalizeLanguages(undefined)).toBeUndefined();
        expect(normalizeCategory('  ')).toBeNull();
        expect(normalizeCategory(' ECU   Programming ')).toBe('ECU Programming');
    });
});

describe('Course Create / Edit: Free switch, category, languages', () => {
    const adminUser = { id: ADMIN_ID, role: 'admin' };
    const create = async (body) => {
        route([
            [/SELECT id FROM courses WHERE slug/, { rows: [] }],
            [/INSERT INTO courses/, (sql, params) => ({ rows: [courseRow(PAID, { app_price: params[3], price: params[3], web_price: params[9], web_addon_price: params[4], category: params[10], languages: params[11], is_free: params[12] })] })],
        ]);
        const res = mockRes();
        await createCourse(mockReq({ body, user: adminUser }), res, jest.fn());
        return res;
    };
    const inserted = () => callsMatching(/INSERT INTO courses/)[0]?.params;

    test('Free = Yes: every price saved as 0, whatever was typed', async () => {
        const res = await create({ name: 'Scanning basics', slug: 'scanning-basics', is_free: true, app_price: 900, web_price: 500, category: 'Scanning', languages: ['Malayalam'] });
        expect(statusOf(res)).toBe(201);
        const p = inserted();
        expect([p[3], p[4], p[9]]).toEqual([0, 0, 0]); // app/price, web add-on, web licence
        expect([p[10], p[11], p[12]]).toEqual(['Scanning', ['Malayalam'], true]);
    });

    test('paid course needs an Android or Website price of at least ₹1', async () => {
        const res = await create({ name: 'Cluster', slug: 'cluster', app_price: 0, web_price: '' });
        expect(statusOf(res)).toBe(400);
        expect(bodyOf(res).code).toBe('NO_PRICE');
        expect(inserted()).toBeUndefined();

        expect(statusOf(await create({ name: 'Cluster', slug: 'cluster', app_price: 0, web_price: 750 }))).toBe(201);
        expect(statusOf(await create({ name: 'Cluster', slug: 'cluster', app_price: 1200 }))).toBe(201);
    });

    test('multipart forms send strings: "true", a JSON list of languages', async () => {
        await create({ name: 'Scanning', slug: 'scanning', is_free: 'true', app_price: '0', languages: '["English","Hindi"]', category: '' });
        const p = inserted();
        expect([p[10], p[11], p[12]]).toEqual([null, ['English', 'Hindi'], true]);
    });

    const update = async (body, current) => {
        route([
            [/SELECT id, is_free, price, app_price, web_price FROM courses/, { rows: [current] }],
            [/UPDATE courses/, { rows: [courseRow(PAID)] }],
        ]);
        const res = mockRes();
        await updateCourse(mockReq({ params: { id: PAID }, body, user: adminUser }), res, jest.fn());
        return res;
    };
    const setClause = () => callsMatching(/UPDATE courses/)[0];

    test('edit: switching a paid course to free zeroes every price', async () => {
        const res = await update({ is_free: true }, { id: PAID, is_free: false, price: '500.00', app_price: '500.00', web_price: '400.00' });
        expect(statusOf(res)).toBe(200);
        const { sql, params } = setClause();
        expect(sql).toMatch(/app_price = \$1, price = \$1, web_addon_price = \$2, web_price = \$3, is_free = \$4/);
        expect(params.slice(0, 4)).toEqual([0, 0, 0, true]);
    });

    test('edit: switching free off needs a price; with one it is saved', async () => {
        const freeCourse = { id: FREE, is_free: true, price: '0.00', app_price: '0.00', web_price: '0.00' };
        const refused = await update({ is_free: false }, freeCourse);
        expect(statusOf(refused)).toBe(400);
        expect(bodyOf(refused).code).toBe('NO_PRICE');

        const ok = await update({ is_free: false, app_price: 800 }, freeCourse);
        expect(statusOf(ok)).toBe(200);
        // The free course's 0 add-on / web price are cleared ("not sold"), not kept
        const { sql, params } = setClause();
        expect(sql).toMatch(/app_price = \$1, price = \$1, web_addon_price = \$2, web_price = \$3, is_free = \$4/);
        expect(params.slice(0, 4)).toEqual([800, null, null, false]);
    });

    test('edit: category and languages only', async () => {
        await update({ category: 'Diagnosis', languages: ['Tamil'] }, { id: PAID, is_free: false, price: '500.00', app_price: '500.00', web_price: null });
        const { sql, params } = setClause();
        expect(sql).toMatch(/category = \$1, languages = \$2/);
        expect(params.slice(0, 2)).toEqual(['Diagnosis', ['Tamil']]);
    });

    test('validation: category length, languages list, is_free value', async () => {
        const base = { name: 'Valid name', slug: 'valid-name', app_price: 500 };
        const errorsFor = async (chains, body, params = {}) =>
            (await runValidation(chains, mockReq({ body, params }))).array().map((e) => e.msg);

        expect(await errorsFor(createCourseValidation, { ...base, category: 'x'.repeat(101) })).toContain('Category must be 100 characters or less');
        expect(await errorsFor(createCourseValidation, { ...base, languages: { a: 1 } })).toContain('Languages must be a list of names');
        expect(await errorsFor(createCourseValidation, { ...base, is_free: 'maybe' })).toContain('is_free must be true or false');
        expect(await errorsFor(createCourseValidation, { ...base, category: 'ECU', languages: ['Malayalam'], is_free: false })).toEqual([]);
        expect(await errorsFor(updateCourseValidation, { languages: Array.from({ length: 11 }, (_, i) => `L${i}`) }, { id: PAID })).toContain('Choose at most 10 languages');
    });
});

describe('free courses need no purchase', () => {
    test('"buying" a free course answers FREE_COURSE: no order, no KYC or email check', async () => {
        route([[/FROM courses/, { rows: [courseRow(FREE, { is_free: true, app_price: '0.00', price: '0.00' })] }]]);
        const res = mockRes();
        await purchaseCourse(mockReq({ params: { id: FREE }, body: { licence_type: 'android' }, user: webUser }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res)).toMatchObject({ success: true, code: 'FREE_COURSE', data: { is_free: true, access_granted: true } });
        expect(callsMatching(/INSERT INTO/)).toHaveLength(0);
        expect(callsMatching(/email_verified|kyc_verifications/)).toHaveLength(0);
    });
});

describe('progress: free courses and lessons by position', () => {
    const lessonRow = (extra) => ({ id: 'v5', course_id: FREE, order_index: 5, course_name: 'Scanning', is_free: true, intro_order_index: 1, ...extra });

    test('watching a lesson of a free course is saved without a purchase', async () => {
        route([
            [/FROM videos v/, { rows: [lessonRow()] }],
            [/FROM course_access/, { rows: [] }],
            [/FROM video_progress/, { rows: [] }],
        ]);
        const res = mockRes();
        await markVideoWatched(mockReq({ params: { videoId: 'v5' }, user: webUser }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(callsMatching(/INSERT INTO video_progress/)).toHaveLength(1);
    });

    test('a paid course: the introduction (lesson 1 here) can be marked, lesson 5 cannot', async () => {
        const world = (row) =>
            route([
                [/FROM videos v/, { rows: [row] }],
                [/FROM course_access/, { rows: [] }],
                [/FROM video_progress/, { rows: [] }],
            ]);
        world(lessonRow({ is_free: false, order_index: 1, id: 'v1' }));
        let res = mockRes();
        await markVideoWatched(mockReq({ params: { videoId: 'v1' }, user: webUser }), res, jest.fn());
        expect(statusOf(res)).toBe(200);

        world(lessonRow({ is_free: false }));
        res = mockRes();
        await markVideoWatched(mockReq({ params: { videoId: 'v5' }, user: webUser }), res, jest.fn());
        expect(statusOf(res)).toBe(403);
    });

    test('unlock next goes by position, across gaps in the numbering (7 -> 10)', async () => {
        route([
            [/FROM videos v/, { rows: [lessonRow({ id: 'v7', order_index: 7, is_free: false, course_id: PAID })] }],
            [/FROM course_access/, { rows: [{ id: 'a1' }] }],
            [/SELECT is_watched FROM video_progress/, { rows: [{ is_watched: true }] }],
            [/SELECT id FROM videos/, (sql, params) => ({ rows: params[1] === 7 && /order_index > \$2/.test(sql) ? [{ id: 'v10' }] : [] })],
            [/FROM video_progress/, { rows: [] }],
        ]);
        const res = mockRes();
        await unlockNextVideo(mockReq({ params: { videoId: 'v7' }, user: webUser }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.next_video_id).toBe('v10');
    });
});
