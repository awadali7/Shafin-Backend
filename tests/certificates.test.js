// Course completion certificates: earned only (purchase + every lesson
// watched), random IDs, public check page shows only what's printed.
jest.mock('../src/config/database', () => {
    const query = jest.fn();
    return { query, getClient: jest.fn(async () => ({ query, release: jest.fn() })) };
});

const { query } = require('../src/config/database');
const {
    generateVerificationId,
    normalizeVerificationId,
    issueCertificate,
} = require('../src/utils/certificates');
const {
    claimCertificate,
    verifyCertificate,
} = require('../src/controllers/certificateController');
const { markVideoWatched } = require('../src/controllers/progressController');
const { createQueryRouter, mockReq, mockRes, statusOf, bodyOf, uniqueViolation } = require('./helpers/userDb');

const { route, callsMatching } = createQueryRouter(query);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const COURSE_ID = '00000000-0000-4000-8000-0000000000c1';
const VIDEO_ID = '00000000-0000-4000-8000-0000000000f2';

beforeEach(() => jest.clearAllMocks());

const certRow = (overrides = {}) => ({
    id: 'cert-1',
    verification_id: 'DT-7K4Q-M2XP-9C',
    user_id: USER_ID,
    course_id: COURSE_ID,
    student_name: 'Ravi Kumar',
    course_title: 'ECU Programming',
    lesson_count: 13,
    issued_at: '2026-12-01T10:00:00Z',
    revoked_at: null,
    revoke_reason: null,
    ...overrides,
});

// A database where the user has (or hasn't) the course and has watched N of total lessons
const world = ({ access = true, watched = 13, total = 13, existing = null, insert = (p) => ({ rows: [certRow({ verification_id: p[0] })] }) } = {}) =>
    route([
        [/FROM course_certificates WHERE user_id = \$1 AND course_id = \$2/, () => ({ rows: existing ? [existing] : [] })],
        [/FROM course_access\s+WHERE user_id = \$1 AND course_id = \$2/, { rows: access ? [{ id: 'a1', user_id: USER_ID, app_access: true, web_access: false }] : [] }],
        [/FROM videos v\s+LEFT JOIN video_progress/, { rows: [{ total, watched }] }],
        [/CONCAT_WS\(' ', u.first_name, u.last_name\) AS student_name/, { rows: [{ student_name: 'Ravi Kumar', course_title: 'ECU Programming' }] }],
        [/INSERT INTO course_certificates/, (sql, p) => insert(p)],
    ]);

describe('certificate IDs', () => {
    test('random, readable (no 0/O/1/I), and all different', () => {
        const ids = new Set();
        for (let i = 0; i < 2000; i++) {
            const id = generateVerificationId();
            expect(id).toMatch(/^DT-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{2}$/);
            ids.add(id);
        }
        expect(ids.size).toBe(2000);
    });

    test('what people type is understood', () => {
        expect(normalizeVerificationId('dt 7k4q m2xp 9c')).toBe('DT-7K4Q-M2XP-9C');
        expect(normalizeVerificationId('7K4QM2XP9C')).toBe('DT-7K4Q-M2XP-9C');
        expect(normalizeVerificationId('DT-CERT-ECU-99812')).toBeNull(); // old sequential style
        expect(normalizeVerificationId('DT-0O1I-M2XP-9C')).toBeNull();
    });
});

describe('issuing: earned, never claimed', () => {
    test('all lessons watched + a current purchase: issued, with the name and course frozen on it', async () => {
        world();
        const result = await issueCertificate(query, USER_ID, COURSE_ID);
        expect(result.status).toBe('issued');
        const [vid, user, course, name, title, lessons] = callsMatching(/INSERT INTO course_certificates/)[0].params;
        expect(vid).toMatch(/^DT-/);
        expect([user, course, name, title, lessons]).toEqual([USER_ID, COURSE_ID, 'Ravi Kumar', 'ECU Programming', 13]);
    });

    test('not every lesson watched: refused with the counts', async () => {
        world({ watched: 12 });
        const res = mockRes();
        await claimCertificate(mockReq({ params: { courseId: COURSE_ID }, user: { id: USER_ID } }), res, jest.fn());
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res)).toMatchObject({ code: 'COURSE_NOT_COMPLETE', data: { watched: 12, total: 13 } });
        expect(callsMatching(/INSERT INTO course_certificates/)).toHaveLength(0);
    });

    test('no current purchase: refused, even with lessons watched', async () => {
        world({ access: false });
        expect((await issueCertificate(query, USER_ID, COURSE_ID)).status).toBe('no_access');
    });

    test('a course with no lessons never counts as complete', async () => {
        world({ watched: 0, total: 0 });
        expect((await issueCertificate(query, USER_ID, COURSE_ID)).status).toBe('not_complete');
    });

    test('asking again returns the same certificate', async () => {
        world({ existing: certRow() });
        const res = mockRes();
        await claimCertificate(mockReq({ body: { course_id: COURSE_ID }, params: {}, user: { id: USER_ID } }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data).toMatchObject({ verification_id: 'DT-7K4Q-M2XP-9C', verify_url: expect.stringMatching(/\/verify\/DT-7K4Q-M2XP-9C$/) });
        expect(callsMatching(/INSERT INTO course_certificates/)).toHaveLength(0);
    });

    test('a withdrawn certificate is not re-issued', async () => {
        world({ existing: certRow({ revoked_at: '2026-12-02T00:00:00Z' }) });
        const res = mockRes();
        await claimCertificate(mockReq({ params: { courseId: COURSE_ID }, user: { id: USER_ID } }), res, jest.fn());
        expect(bodyOf(res).code).toBe('CERTIFICATE_REVOKED');
    });

    test('a random-ID clash just tries a new ID', async () => {
        let tries = 0;
        world({ insert: (p) => { if (++tries === 1) throw uniqueViolation(); return { rows: [certRow({ verification_id: p[0] })] }; } });
        expect((await issueCertificate(query, USER_ID, COURSE_ID)).status).toBe('issued');
        expect(tries).toBe(2);
    });
});

describe('public check page (QR code)', () => {
    const check = async (id, rows) => {
        route([[/FROM course_certificates WHERE verification_id = \$1/, { rows }]]);
        const res = mockRes();
        await verifyCertificate(mockReq({ params: { verificationId: id } }), res, jest.fn());
        return res;
    };

    test('shows only what is printed on the certificate', async () => {
        const res = await check('dt-7k4q-m2xp-9c', [certRow()]);
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res)).toEqual({
            success: true,
            is_valid: true,
            certificate: {
                verification_id: 'DT-7K4Q-M2XP-9C',
                student_name: 'Ravi Kumar',
                course_title: 'ECU Programming',
                issue_date: '2026-12-01',
                issuing_body: 'DiagTools India',
                curriculum_modules_completed: 13,
                status: 'valid',
            },
        });
        expect(callsMatching(/verification_id = \$1/)[0].params).toEqual(['DT-7K4Q-M2XP-9C']);
        expect(callsMatching(/verification_id = \$1/)[0].sql).not.toMatch(/email|phone/);
    });

    test('a withdrawn certificate says so', async () => {
        const res = await check('DT-7K4Q-M2XP-9C', [certRow({ revoked_at: '2026-12-05T00:00:00Z' })]);
        expect(bodyOf(res)).toMatchObject({ is_valid: false, certificate: { status: 'revoked', revoked_on: '2026-12-05' } });
    });

    test('an unknown or malformed ID is "not found", without touching the database for junk', async () => {
        expect(statusOf(await check('DT-ZZZZ-ZZZZ-ZZ', []))).toBe(404);
        const junk = await check('<script>', []);
        expect(statusOf(junk)).toBe(404);
        expect(bodyOf(junk).is_valid).toBe(false);
    });
});

describe('issued automatically when the last lesson is watched', () => {
    test('marking the final lesson watched returns the new certificate', async () => {
        route([
            [/FROM videos v\s+JOIN courses c ON v.course_id = c.id\s+WHERE v.id = \$1/, { rows: [{ id: VIDEO_ID, course_id: COURSE_ID, order_index: 12, course_name: 'ECU Programming' }] }],
            [/SELECT \* FROM course_access/, { rows: [{ id: 'a1' }] }],
            [/SELECT id, is_watched FROM video_progress/, { rows: [{ id: 'p1', is_watched: false }] }],
            [/FROM course_certificates WHERE user_id = \$1 AND course_id = \$2/, { rows: [] }],
            [/FROM course_access\s+WHERE user_id = \$1 AND course_id = \$2/, { rows: [{ id: 'a1', app_access: true }] }],
            [/FROM videos v\s+LEFT JOIN video_progress/, { rows: [{ total: 13, watched: 13 }] }],
            [/AS student_name/, { rows: [{ student_name: 'Ravi Kumar', course_title: 'ECU Programming' }] }],
            [/INSERT INTO course_certificates/, (sql, p) => ({ rows: [certRow({ verification_id: p[0] })] })],
        ]);
        const res = mockRes();
        await markVideoWatched(mockReq({ params: { videoId: VIDEO_ID }, user: { id: USER_ID } }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.certificate).toMatchObject({ newly_issued: true, verification_id: expect.stringMatching(/^DT-/) });
    });

    test('if issuing fails, the watch is still recorded', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        route([
            [/FROM videos v\s+JOIN courses c ON v.course_id = c.id\s+WHERE v.id = \$1/, { rows: [{ id: VIDEO_ID, course_id: COURSE_ID, order_index: 12 }] }],
            [/SELECT \* FROM course_access/, { rows: [{ id: 'a1' }] }],
            [/SELECT id, is_watched FROM video_progress/, { rows: [] }],
            [/FROM course_certificates/, () => { throw new Error('db hiccup'); }],
        ]);
        const res = mockRes();
        await markVideoWatched(mockReq({ params: { videoId: VIDEO_ID }, user: { id: USER_ID } }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(callsMatching(/INSERT INTO video_progress/)).toHaveLength(1);
        spy.mockRestore();
    });
});

// The bare https://diagtools.in isn't the website (another host, broken HTTPS):
// links in emails (password reset!) and certificates must use www.
describe('links use the www. website address', () => {
    const { verifyUrl } = require('../src/utils/certificates');
    const { getSiteUrl } = require('../src/utils/helpers');
    const saved = { FRONTEND_URL: process.env.FRONTEND_URL, SITE_URL: process.env.SITE_URL };
    afterEach(() => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });

    test('production value "https://diagtools.in,https://www.diagtools.in" picks www', () => {
        process.env.FRONTEND_URL = 'https://diagtools.in,https://www.diagtools.in';
        expect(getSiteUrl()).toBe('https://www.diagtools.in');
        expect(verifyUrl('DT-7K4Q-M2XP-9C')).toBe('https://www.diagtools.in/verify/DT-7K4Q-M2XP-9C');
    });

    test('only the bare domain listed: rewritten to www', () => {
        process.env.FRONTEND_URL = 'https://diagtools.in/';
        expect(getSiteUrl()).toBe('https://www.diagtools.in');
    });

    test('trailing slash, spaces, local dev, or unset', () => {
        process.env.FRONTEND_URL = ' https://www.diagtools.in/ , https://diagtools.in';
        expect(getSiteUrl()).toBe('https://www.diagtools.in');
        process.env.FRONTEND_URL = 'http://localhost:3000';
        expect(getSiteUrl()).toBe('http://localhost:3000');
        delete process.env.FRONTEND_URL;
        expect(getSiteUrl()).toBe('https://www.diagtools.in');
    });

    test('SITE_URL wins', () => {
        process.env.FRONTEND_URL = 'https://diagtools.in,https://www.diagtools.in';
        process.env.SITE_URL = 'https://learn.diagtools.in/';
        expect(getSiteUrl()).toBe('https://learn.diagtools.in');
    });
});
