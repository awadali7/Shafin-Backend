// Android app purchase + optional website add-on + one-device lock.
jest.mock('../src/config/database', () => {
    const query = jest.fn();
    return { query, getClient: jest.fn(async () => ({ query, release: jest.fn() })) };
});
jest.mock('../src/config/email', () => ({
    sendWelcomeEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendMultipleDeviceWarningEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendPasswordResetEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendAccountSetupEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendCourseAccessApprovedEmail: jest.fn(() => Promise.resolve({ success: true })),
}));
jest.mock('../src/controllers/notificationController', () => ({
    createNotification: jest.fn(() => Promise.resolve()),
}));

const bcrypt = require('bcryptjs');
const { query } = require('../src/config/database');
const { priceCourseCheckout, priceWebAddonUpgrade, webOption } = require('../src/utils/coursePricing');
const { decideContentAccess, DEVICE_MISMATCH_MESSAGE } = require('../src/utils/courseEntitlement');
const { hashDeviceId, hashAndroidId, readAppDevice } = require('../src/utils/deviceIdentity');
const { grantPaidCourseOrder } = require('../src/utils/courseGrant');
const { activateCourse, resetCourseDevice } = require('../src/controllers/deviceController');
const { authorizePlayback } = require('../src/controllers/videoController');
const { purchaseCourse } = require('../src/controllers/courseController');
const { login } = require('../src/controllers/authController');
const {
    resetDeviceValidation,
    loginValidation,
    createCourseValidation,
} = require('../src/utils/validators');
const {
    createQueryRouter,
    mockReq,
    mockRes,
    statusOf,
    bodyOf,
    runValidation,
    USERS_BY_EMAIL,
    matchUsersByEmail,
} = require('./helpers/userDb');

const { route, callsMatching } = createQueryRouter(query);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000ad';
const COURSE_ID = '00000000-0000-4000-8000-0000000000c1';
const ACCESS_ID = '00000000-0000-4000-8000-0000000000a1';
const VIDEO_ID = '00000000-0000-4000-8000-0000000000f2';

const PHONE_A = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
const PHONE_B = '9b2e6c1a-1f3d-4e5a-8b7c-2d4e6f8a0b1c';

beforeEach(() => jest.clearAllMocks());

// ---------------------------------------------------------------------------
describe('pricing totals', () => {
    const course = (app_price, web_addon_price) => ({ id: COURSE_ID, name: 'ECU', app_price, web_addon_price });

    test('app price only when the add-on is not ticked', () => {
        expect(priceCourseCheckout(course('3500.00', '1500.00'))).toMatchObject({
            total: '3500.00',
            app_price: '3500.00',
            web_addon_price: '0.00',
            includes_web_access: false,
            web_option: 'paid',
        });
    });

    test('app price + add-on when ticked', () => {
        expect(priceCourseCheckout(course('3500.00', '1500.00'), { includeWebAddon: true })).toMatchObject({
            total: '5000.00',
            web_addon_price: '1500.00',
            includes_web_access: true,
        });
    });

    test('totals are exact in paise (no floating point drift)', () => {
        expect(priceCourseCheckout(course('999.99', '0.01'), { includeWebAddon: true }).total).toBe('1000.00');
        expect(priceCourseCheckout(course('0.1', '0.2'), { includeWebAddon: true }).total).toBe('0.30');
    });

    test('empty add-on = no website option; asking for it is refused', () => {
        expect(webOption(course('3500', null))).toBe('none');
        expect(webOption(course('3500', ''))).toBe('none');
        expect(priceCourseCheckout(course('3500', null)).includes_web_access).toBe(false);
        expect(() => priceCourseCheckout(course('3500', null), { includeWebAddon: true })).toThrow(/doesn't offer website access/);
    });

    test('add-on of 0 = website included free with the app', () => {
        const p = priceCourseCheckout(course('3500', '0'));
        expect(p).toMatchObject({ web_option: 'included', includes_web_access: true, total: '3500.00' });
    });

    test('older courses without app_price use price', () => {
        expect(priceCourseCheckout({ price: '2000.00', web_addon_price: null }).total).toBe('2000.00');
    });

    test('adding website access later costs only the add-on', () => {
        expect(priceWebAddonUpgrade(course('3500', '1500'))).toMatchObject({ kind: 'web_addon', total: '1500.00', app_price: '0.00' });
        expect(priceWebAddonUpgrade(course('3500', '0')).total).toBe('0.00');
        expect(() => priceWebAddonUpgrade(course('3500', null))).toThrow();
    });

    test('course form validation: app price required, add-on optional', async () => {
        const errors = async (body) =>
            (await runValidation(createCourseValidation, mockReq({ body: { name: 'ECU Basics', slug: 'ecu-basics', ...body } })))
                .array().map((e) => e.path);
        expect(await errors({})).toEqual(['app_price']);
        expect(await errors({ app_price: '-1' })).toEqual(['app_price']);
        expect(await errors({ app_price: '3500', web_addon_price: '-5' })).toEqual(['web_addon_price']);
        expect(await errors({ app_price: '3500', web_addon_price: '' })).toEqual([]);
        expect(await errors({ price: '3500' })).toEqual([]); // older clients
    });
});

// ---------------------------------------------------------------------------
describe('who may play paid lessons (decideContentAccess)', () => {
    const appOnly = { app_access: true, web_access: false };
    const withWeb = { app_access: true, web_access: true };
    const bound = { device_id_hash: hashDeviceId(PHONE_A), android_id_hash: null };

    test('website without the add-on is refused', () => {
        expect(decideContentAccess({ access: appOnly, client: 'web' })).toMatchObject({
            allowed: false,
            status: 403,
            code: 'WEB_ACCESS_REQUIRED',
        });
    });

    test('website with the add-on plays, no device needed', () => {
        expect(decideContentAccess({ access: withWeb, client: 'web' }).allowed).toBe(true);
    });

    test('app on the bound device plays; another device is refused with the support message', () => {
        expect(decideContentAccess({ access: appOnly, client: 'app', deviceHeader: 'match', binding: bound, deviceIdHash: hashDeviceId(PHONE_A) }).allowed).toBe(true);
        expect(decideContentAccess({ access: appOnly, client: 'app', deviceHeader: 'match', binding: bound, deviceIdHash: hashDeviceId(PHONE_B) })).toMatchObject({
            allowed: false,
            code: 'DEVICE_MISMATCH',
            message: DEVICE_MISMATCH_MESSAGE,
        });
    });

    test('app before activation is told to activate', () => {
        expect(decideContentAccess({ access: appOnly, client: 'app', deviceHeader: 'match', deviceIdHash: 'x' })).toMatchObject({ status: 409, code: 'NOT_ACTIVATED' });
    });

    test('no purchase: refused everywhere; free preview and admins: allowed', () => {
        expect(decideContentAccess({ access: null, client: 'web' }).code).toBe('NO_ACCESS');
        expect(decideContentAccess({ access: null, client: 'app' }).code).toBe('NO_ACCESS');
        expect(decideContentAccess({ access: null, isPreview: true }).allowed).toBe(true);
        expect(decideContentAccess({ access: null, isAdmin: true }).allowed).toBe(true);
    });

    test('device IDs are only ever handled as hashes', () => {
        const device = readAppDevice({ device_id: PHONE_A, android_id: 'A1B2C3D4E5F60718', device_model: 'Pixel 8' });
        expect(device.deviceIdHash).toMatch(/^[0-9a-f]{64}$/);
        expect(device.deviceIdHash).not.toContain(PHONE_A);
        expect(device.androidIdHash).toBe(hashAndroidId('a1b2c3d4e5f60718'));
        expect(readAppDevice({})).toBeNull();
    });
});

// ---------------------------------------------------------------------------
// In-memory device_bindings table behind the mocked database
const deviceWorld = ({ access = { id: ACCESS_ID, user_id: USER_ID, course_id: COURSE_ID, app_access: true, web_access: false }, resetLimit = '2' } = {}) => {
    const bindings = [];
    const sessionsEnded = [];
    let seq = 0;
    route([
        [/FROM course_access\s+WHERE user_id = \$1 AND course_id = \$2/, () => ({ rows: access ? [access] : [] })],
        [/SELECT id, user_id FROM course_access WHERE id = \$1 FOR UPDATE/, () => ({ rows: access ? [access] : [] })],
        [/SELECT device_model FROM user_sessions/, { rows: [{ device_model: 'Pixel 8' }] }],
        [/SELECT setting_value FROM site_settings/, { rows: [{ setting_value: resetLimit }] }],
        [
            /FROM device_bindings\s+WHERE course_access_id = \$1 AND is_active = true/,
            (sql, [id]) => ({ rows: bindings.filter((b) => b.course_access_id === id && b.is_active) }),
        ],
        [
            /COUNT\(\*\)::int AS n FROM device_bindings/,
            (sql, [id]) => ({ rows: [{ n: bindings.filter((b) => b.course_access_id === id && b.end_reason === 'admin_reset').length }] }),
        ],
        [
            /INSERT INTO device_bindings/,
            (sql, p) => {
                const row = {
                    id: `b${++seq}`,
                    course_access_id: p[0],
                    user_id: p[1],
                    device_id_hash: p[2],
                    android_id_hash: p[3],
                    device_model: p[4],
                    bound_at: '2026-12-01T10:00:00Z',
                    is_active: true,
                };
                bindings.push(row);
                return { rows: [{ bound_at: row.bound_at, device_model: row.device_model }] };
            },
        ],
        [
            /end_reason = 'same_phone_reinstall'/,
            (sql, [id]) => {
                Object.assign(bindings.find((b) => b.id === id), { is_active: false, end_reason: 'same_phone_reinstall' });
                return { rows: [] };
            },
        ],
        [
            /end_reason = 'admin_reset'/,
            (sql, [id, by, note, overridden]) => {
                Object.assign(bindings.find((b) => b.id === id), {
                    is_active: false,
                    end_reason: 'admin_reset',
                    ended_by: by,
                    end_note: note,
                    limit_overridden: overridden,
                    ended_at: new Date().toISOString(),
                });
                return { rows: [] };
            },
        ],
        [/UPDATE user_sessions SET is_active = false/, (sql, p) => { sessionsEnded.push(p[0]); return { rows: [] }; }],
    ]);
    return { bindings, sessionsEnded };
};

const appReq = (deviceUuid, { androidId = null } = {}) =>
    mockReq({
        params: { id: COURSE_ID },
        user: {
            id: USER_ID,
            role: 'user',
            sessionId: 's1',
            session: {
                client: 'app',
                deviceIdHash: hashDeviceId(deviceUuid),
                androidIdHash: androidId ? hashAndroidId(androidId) : null,
                deviceHeader: 'match',
            },
        },
    });

const activate = async (req) => {
    const res = mockRes();
    await activateCourse(req, res, jest.fn());
    return res;
};

const adminReset = async (body = {}) => {
    const res = mockRes();
    const next = jest.fn();
    await resetCourseDevice(mockReq({ params: { id: ACCESS_ID }, user: { id: ADMIN_ID, role: 'admin' }, body }), res, next);
    expect(next).not.toHaveBeenCalled();
    return res;
};

describe('device lock: activation', () => {
    test('the first device to activate is bound', async () => {
        const { bindings } = deviceWorld();
        const res = await activate(appReq(PHONE_A));
        expect(statusOf(res)).toBe(201);
        expect(bodyOf(res).data.status).toBe('activated');
        expect(bindings).toHaveLength(1);
        expect(bindings[0]).toMatchObject({ course_access_id: ACCESS_ID, device_id_hash: hashDeviceId(PHONE_A), device_model: 'Pixel 8' });
        // the raw device ID is never stored
        expect(JSON.stringify(bindings)).not.toContain(PHONE_A);
    });

    test('the same device again is fine', async () => {
        deviceWorld();
        await activate(appReq(PHONE_A));
        const res = await activate(appReq(PHONE_A));
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.status).toBe('already_activated');
    });

    test('a second device is refused with the support message', async () => {
        const { bindings } = deviceWorld();
        await activate(appReq(PHONE_A));
        const res = await activate(appReq(PHONE_B));
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res)).toMatchObject({
            code: 'DEVICE_MISMATCH',
            message: 'This course is activated on another device. Contact support to change device.',
            data: { bound_device_model: 'Pixel 8' },
        });
        expect(bindings.filter((b) => b.is_active)).toHaveLength(1);
        expect(bindings[0].device_id_hash).toBe(hashDeviceId(PHONE_A));
    });

    test('a reinstall on the same phone (new app UUID, same ANDROID_ID) rebinds without a reset', async () => {
        const { bindings } = deviceWorld();
        await activate(appReq(PHONE_A, { androidId: 'a1b2c3d4e5f60718' }));
        const res = await activate(appReq(PHONE_B, { androidId: 'A1B2C3D4E5F60718' }));
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.status).toBe('reactivated');
        expect(bindings[0]).toMatchObject({ is_active: false, end_reason: 'same_phone_reinstall' });
        expect(bindings[1]).toMatchObject({ is_active: true, device_id_hash: hashDeviceId(PHONE_B) });
    });

    test('only an app session can activate (website sessions have no device)', async () => {
        deviceWorld();
        const res = await activate(mockReq({ params: { id: COURSE_ID }, user: { id: USER_ID, role: 'user', session: { client: 'web' } } }));
        expect(statusOf(res)).toBe(400);
        expect(bodyOf(res).code).toBe('APP_SESSION_REQUIRED');
    });

    test('no purchase, or a purchase without app access, cannot activate', async () => {
        deviceWorld({ access: null });
        expect(bodyOf(await activate(appReq(PHONE_A))).code).toBe('NO_ACCESS');
        deviceWorld({ access: { id: ACCESS_ID, user_id: USER_ID, app_access: false, web_access: true } });
        expect(bodyOf(await activate(appReq(PHONE_A))).code).toBe('NO_APP_ACCESS');
    });
});

describe('device lock: admin reset', () => {
    test('admin reset frees the purchase (logged), ends the app session, then a new device binds', async () => {
        const { bindings, sessionsEnded } = deviceWorld();
        await activate(appReq(PHONE_A));

        const reset = await adminReset({ reason: 'New phone' });
        expect(statusOf(reset)).toBe(200);
        expect(bodyOf(reset).data).toMatchObject({ resets_used: 1, limit: 2, limit_overridden: false });
        expect(bindings[0]).toMatchObject({ is_active: false, end_reason: 'admin_reset', ended_by: ADMIN_ID, end_note: 'New phone' });
        expect(sessionsEnded).toEqual([USER_ID]);
        expect(callsMatching(/UPDATE user_sessions SET is_active = false/)[0].sql).toMatch(/client = 'app'/);

        const rebind = await activate(appReq(PHONE_B));
        expect(statusOf(rebind)).toBe(201);
        expect(bindings.filter((b) => b.is_active)).toEqual([
            expect.objectContaining({ device_id_hash: hashDeviceId(PHONE_B) }),
        ]);

        // and the old phone is now the one refused
        expect(bodyOf(await activate(appReq(PHONE_A))).code).toBe('DEVICE_MISMATCH');
    });

    test('resets are limited per year unless overridden with a reason', async () => {
        const { bindings } = deviceWorld({ resetLimit: '1' });
        await activate(appReq(PHONE_A));
        expect(statusOf(await adminReset())).toBe(200);
        await activate(appReq(PHONE_B));

        const blocked = await adminReset();
        expect(statusOf(blocked)).toBe(409);
        expect(bodyOf(blocked)).toMatchObject({ code: 'RESET_LIMIT_REACHED', data: { resets_used: 1, limit: 1 } });

        const noReason = await runValidation(resetDeviceValidation, mockReq({ params: { id: ACCESS_ID }, body: { override: true } }));
        expect(noReason.array().map((e) => e.msg)).toContain('Give a reason when going over the reset limit');

        const overridden = await adminReset({ override: true, reason: 'Phone stolen, police report seen' });
        expect(statusOf(overridden)).toBe(200);
        expect(bodyOf(overridden).data.limit_overridden).toBe(true);
        expect(bindings[1]).toMatchObject({ end_reason: 'admin_reset', limit_overridden: true });
    });

    test('limit 0 means no limit', async () => {
        deviceWorld({ resetLimit: '0' });
        for (const phone of [PHONE_A, PHONE_B, PHONE_A]) {
            await activate(appReq(phone));
            expect(statusOf(await adminReset())).toBe(200);
        }
    });

    test('resetting a purchase that was never activated says so', async () => {
        deviceWorld();
        const res = await adminReset();
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).code).toBe('NOT_ACTIVATED');
    });
});

// ---------------------------------------------------------------------------
describe('playback authorization endpoint', () => {
    const playbackWorld = ({ webAccess, binding = null, orderIndex = 1 }) =>
        route([
            [/FROM videos v\s+JOIN courses c/, { rows: [{ id: VIDEO_ID, video_url: 'https://www.youtube.com/watch?v=abc123XYZ00', order_index: orderIndex }] }],
            [/FROM course_access/, { rows: [{ id: ACCESS_ID, user_id: USER_ID, app_access: true, web_access: webAccess }] }],
            [/FROM device_bindings/, { rows: binding ? [binding] : [] }],
        ]);
    const play = async (session) => {
        const res = mockRes();
        await authorizePlayback(
            mockReq({ params: { courseId: COURSE_ID, videoId: VIDEO_ID }, user: { id: USER_ID, role: 'user', session } }),
            res,
            jest.fn()
        );
        return res;
    };

    test('website without the add-on is refused', async () => {
        playbackWorld({ webAccess: false });
        const res = await play({ client: 'web' });
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res).code).toBe('WEB_ACCESS_REQUIRED');
    });

    test('website with the add-on gets the embed URL (YouTube: not signable)', async () => {
        playbackWorld({ webAccess: true });
        const res = await play({ client: 'web' });
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data).toMatchObject({ provider: 'youtube', signed: false, url: expect.stringContaining('abc123XYZ00') });
    });

    test('app on another device is refused; on the bound device it plays', async () => {
        const binding = { id: 'b1', device_id_hash: hashDeviceId(PHONE_A), android_id_hash: null, device_model: 'Pixel 8' };
        playbackWorld({ webAccess: false, binding });
        const refused = await play({ client: 'app', deviceIdHash: hashDeviceId(PHONE_B), deviceHeader: 'match' });
        expect(statusOf(refused)).toBe(403);
        expect(bodyOf(refused).message).toBe(DEVICE_MISMATCH_MESSAGE);

        playbackWorld({ webAccess: false, binding });
        expect(statusOf(await play({ client: 'app', deviceIdHash: hashDeviceId(PHONE_A), deviceHeader: 'match' }))).toBe(200);
    });

    test('the free first lesson plays anywhere', async () => {
        playbackWorld({ webAccess: false, orderIndex: 0 });
        expect(statusOf(await play({ client: 'web' }))).toBe(200);
    });
});

// ---------------------------------------------------------------------------
describe('checkout', () => {
    const coursesRow = (web_addon_price = '1500.00') => ({
        id: COURSE_ID,
        name: 'ECU Programming',
        price: '3500.00',
        app_price: '3500.00',
        web_addon_price,
    });
    const checkoutWorld = ({ addon = '1500.00', owned = null, verified = true } = {}) =>
        route([
            [/SELECT id, name, price, app_price, web_addon_price FROM courses/, { rows: [coursesRow(addon)] }],
            [/SELECT id, web_access FROM course_access/, { rows: owned ? [owned] : [] }],
            [/SELECT email_verified FROM users/, { rows: [{ email_verified: verified }] }],
            [/SELECT user_type, course_terms_accepted_at FROM users/, { rows: [{ user_type: 'business_owner', course_terms_accepted_at: '2026-01-01' }] }],
            [/INSERT INTO orders/, (sql, p) => ({ rows: [{ id: 'order-1', total: p[1] }] })],
        ]);
    const buy = async (body) => {
        const res = mockRes();
        await purchaseCourse(mockReq({ params: { id: COURSE_ID }, user: { id: USER_ID }, body }), res, jest.fn());
        return res;
    };

    test('the order total is computed on the server: app price + ticked add-on', async () => {
        checkoutWorld();
        const res = await buy({ include_web_addon: true, total: '1.00' /* ignored */ });
        expect(statusOf(res)).toBe(201);
        expect(callsMatching(/INSERT INTO orders/)[0].params[1]).toBe('5000.00');
        const [, , , coursePrice, kind, appPrice, addonPrice, includesWeb] = callsMatching(/INSERT INTO course_orders/)[0].params;
        expect([coursePrice, kind, appPrice, addonPrice, includesWeb]).toEqual(['5000.00', 'course', '3500.00', '1500.00', true]);
    });

    test('without the add-on only the app price is charged', async () => {
        checkoutWorld();
        await buy({});
        expect(callsMatching(/INSERT INTO orders/)[0].params[1]).toBe('3500.00');
        expect(callsMatching(/INSERT INTO course_orders/)[0].params[7]).toBe(false);
    });

    test('asking for an add-on the course does not offer is refused', async () => {
        checkoutWorld({ addon: null });
        const res = await buy({ include_web_addon: true });
        expect(statusOf(res)).toBe(400);
        expect(bodyOf(res).code).toBe('WEB_ADDON_NOT_OFFERED');
        expect(callsMatching(/INSERT INTO orders/)).toHaveLength(0);
    });

    test('an app-only owner can buy just the website add-on', async () => {
        checkoutWorld({ owned: { id: ACCESS_ID, web_access: false } });
        const res = await buy({ add_web_access: true });
        expect(statusOf(res)).toBe(201);
        expect(callsMatching(/INSERT INTO orders/)[0].params[1]).toBe('1500.00');
        expect(callsMatching(/INSERT INTO course_orders/)[0].params[4]).toBe('web_addon');
    });

    test('when the website is included free, adding it needs no payment', async () => {
        checkoutWorld({ addon: '0', owned: { id: ACCESS_ID, web_access: false } });
        const res = await buy({ add_web_access: true });
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.web_access_granted).toBe(true);
        expect(callsMatching(/UPDATE course_access SET web_access = true/)).toHaveLength(1);
        expect(callsMatching(/INSERT INTO orders/)).toHaveLength(0);
    });
});

describe('granting access when an order is paid', () => {
    const paidWorld = ({ kind = 'course', includesWeb, existing = false }) =>
        route([
            [/FROM course_orders co\s+JOIN courses c/, { rows: [{ course_id: COURSE_ID, kind, includes_web_access: includesWeb, course_name: 'ECU' }] }],
            [/SELECT id FROM course_access WHERE user_id/, { rows: existing ? [{ id: ACCESS_ID }] : [] }],
        ]);
    const order = { id: 'order-1', user_id: USER_ID };

    test('new purchase stores app_access and web_access from what was paid', async () => {
        paidWorld({ includesWeb: false });
        const grant = await grantPaidCourseOrder({ query }, order, { grantedBy: null });
        expect(grant).toMatchObject({ kind: 'course', webAccess: false });
        const insert = callsMatching(/INSERT INTO course_access/)[0];
        expect(insert.sql).toMatch(/app_access, web_access/);
        expect(insert.params[4]).toBe(false);
    });

    test('re-buying never removes website access already owned', async () => {
        paidWorld({ includesWeb: false, existing: true });
        await grantPaidCourseOrder({ query }, order);
        expect(callsMatching(/UPDATE course_access/)[0].sql).toMatch(/web_access = web_access OR \$5/);
    });

    test('a paid website add-on order turns website access on', async () => {
        paidWorld({ kind: 'web_addon', includesWeb: true, existing: true });
        const grant = await grantPaidCourseOrder({ query }, order);
        expect(grant.kind).toBe('web_addon');
        expect(callsMatching(/SET web_access = true/)).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------
describe('sessions: one website session + one app session', () => {
    const PASSWORD = 'Secret123';
    const userRow = {
        id: USER_ID,
        email: 'tech@example.com',
        password_hash: bcrypt.hashSync(PASSWORD, 4),
        first_name: 'T',
        last_name: 'K',
        role: 'user',
        is_active: true,
        user_type: 'student',
        created_at: '2025-01-01',
    };

    const doLogin = async (body) => {
        route([[USERS_BY_EMAIL, matchUsersByEmail([userRow])]]);
        const res = mockRes();
        await login(mockReq({ body: { email: 'tech@example.com', password: PASSWORD, ...body } }), res, jest.fn());
        return res;
    };

    test('an app login (with device_id) creates an app session and ends only other app sessions', async () => {
        const res = await doLogin({ device_id: PHONE_A, device_model: 'Pixel 8' });
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.session_client).toBe('app');

        const insert = callsMatching(/INSERT INTO user_sessions/)[0];
        expect(insert.params[6]).toBe('app');
        expect(insert.params[7]).toBe(hashDeviceId(PHONE_A));
        expect(insert.params).not.toContain(PHONE_A);
        expect(insert.params[9]).toBe('Pixel 8');

        const ended = callsMatching(/UPDATE user_sessions\s+SET is_active = false/)[0];
        expect(ended.sql).toMatch(/client = \$3/);
        expect(ended.params[2]).toBe('app');
    });

    test('a website login (no device_id) creates and replaces only website sessions', async () => {
        const res = await doLogin({});
        expect(bodyOf(res).data.session_client).toBe('web');
        expect(callsMatching(/INSERT INTO user_sessions/)[0].params[6]).toBe('web');
        expect(callsMatching(/UPDATE user_sessions\s+SET is_active = false/)[0].params[2]).toBe('web');
    });

    test('login rejects a malformed device_id', async () => {
        const result = await runValidation(loginValidation, mockReq({ body: { email: 'a@b.co', password: 'x', device_id: 'short' } }));
        expect(result.array().map((e) => e.path)).toContain('device_id');
    });
});
