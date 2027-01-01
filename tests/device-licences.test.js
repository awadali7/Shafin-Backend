// Device-based course licences (WEB_DEV_HANDOFF_GUIDE v1.0.0, Courses app
// v3.1.0): one Android phone per account, Web / Android / both licences at
// checkout with the app's Device ID, admin unbind = the app signs out.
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
const { generateToken } = require('../src/config/jwt');
const { hashDeviceId, hashAndroidId, parseDtDeviceId } = require('../src/utils/deviceIdentity');
const { licenceOptions, priceLicenceCheckout } = require('../src/utils/coursePricing');
const { compareDevice } = require('../src/utils/deviceBinding');
const { grantPaidCourseOrder } = require('../src/utils/courseGrant');
const { authenticate } = require('../src/middleware/auth');
const { login } = require('../src/controllers/authController');
const { purchaseCourse } = require('../src/controllers/courseController');
const { getUserCourses, checkMyDevice } = require('../src/controllers/userController');
const { authorizePlayback } = require('../src/controllers/videoController');
const {
    unbindUserDevice,
    bindUserDevice,
    resetCourseDevice,
    updateCourseAccess,
} = require('../src/controllers/deviceController');
const {
    purchaseCourseValidation,
    createCourseValidation,
    updateCourseValidation,
    updateCourseAccessValidation,
    bindDeviceValidation,
    grantCourseAccessValidation,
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
const { createAccountWorld } = require('./helpers/accountDevices');

const { route, callsMatching } = createQueryRouter(query);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ID = '00000000-0000-4000-8000-000000000002';
const ADMIN_ID = '00000000-0000-4000-8000-0000000000ad';
const COURSE_ID = '00000000-0000-4000-8000-0000000000c1';
const ACCESS_ID = '00000000-0000-4000-8000-0000000000a1';
const VIDEO_ID = '00000000-0000-4000-8000-0000000000f2';

// The guide's example (has a 1, which its own alphabet leaves out)
const PHONE_A = 'DT-9F4K-72MP-8X1Q';
const PHONE_B = 'DT-3H7N-QW2E-5RTY';
const PHONE_C = 'DT-ZZ88-4K4K-M2M2';
const ANDROID_A = 'a1b2c3d4e5f60718';

const PASSWORD = 'Secret123';
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);

const account = (overrides = {}) => ({
    id: USER_ID,
    email: 'tech@example.com',
    password_hash: PASSWORD_HASH,
    first_name: 'T',
    last_name: 'K',
    role: 'user',
    is_active: true,
    user_type: 'business_owner',
    ...overrides,
});
const boundTo = (phone, extra = {}) => ({
    bound_device_id: phone,
    bound_device_hash: hashDeviceId(phone),
    bound_android_id_hash: null,
    bound_device_model: 'Samsung Galaxy A54',
    device_bound_at: '2026-12-20T10:00:00Z',
    ...extra,
});
const appLicence = (extra = {}) => ({ id: ACCESS_ID, user_id: USER_ID, course_id: COURSE_ID, app_access: true, web_access: false, ...extra });
const appSession = (phone, extra = {}) => ({
    session_token: `sess-${phone}`,
    user_id: USER_ID,
    client: 'app',
    device_id_hash: hashDeviceId(phone),
    android_id_hash: null,
    device_model: 'Samsung Galaxy A54',
    is_active: true,
    ...extra,
});

beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.DEVICE_HEADER_GRACE_UNTIL;
});

// ---------------------------------------------------------------------------
describe('Device ID format', () => {
    test('a pasted DT ID is cleaned up; other text is refused', () => {
        expect(parseDtDeviceId(' dt-9f4k-72mp-8x1q ')).toBe(PHONE_A);
        expect(parseDtDeviceId('DT-9F4K 72MP-8X1Q'.replace(' ', '-'))).toBe(PHONE_A);
        expect(parseDtDeviceId('DT-9F4K-72MP')).toBeNull();
        expect(parseDtDeviceId('f47ac10b-58cc-4372-a567-0e02b2c3d479')).toBeNull();
        expect(parseDtDeviceId('DT-9F4K-72MP-8X1Q-XXXX')).toBeNull();
    });

    test('upper and lower case are the same phone; older UUID IDs are unchanged', () => {
        expect(hashDeviceId('dt-9f4k-72mp-8x1q')).toBe(hashDeviceId(PHONE_A));
        const uuid = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
        expect(hashDeviceId(uuid)).not.toBe(hashDeviceId(uuid.toUpperCase()));
    });

    test('how a phone relates to the account phone', () => {
        const binding = { device_id_hash: hashDeviceId(PHONE_A), android_id_hash: hashAndroidId(ANDROID_A) };
        expect(compareDevice(null, { deviceIdHash: 'x' })).toBe('unbound');
        expect(compareDevice(binding, { deviceIdHash: hashDeviceId(PHONE_A) })).toBe('match');
        expect(compareDevice(binding, { deviceIdHash: hashDeviceId(PHONE_B), androidIdHash: hashAndroidId(ANDROID_A) })).toBe('same_phone');
        expect(compareDevice(binding, { deviceIdHash: hashDeviceId(PHONE_B) })).toBe('mismatch');
    });
});

// ---------------------------------------------------------------------------
describe('licence prices', () => {
    const course = { id: COURSE_ID, app_price: '3500.00', web_addon_price: '1500.00', web_price: '2500.00' };

    test('Web = web price, Android = app price, both = app price + website add-on', () => {
        expect(licenceOptions(course)).toEqual({ web: '2500.00', android: '3500.00', both: '5000.00', android_includes_web: false });
        expect(priceLicenceCheckout(course, { licenceType: 'web' })).toMatchObject({ total: '2500.00', includes_app_access: false, includes_web_access: true, licence_type: 'web' });
        expect(priceLicenceCheckout(course, { licenceType: 'android' })).toMatchObject({ total: '3500.00', includes_app_access: true, includes_web_access: false });
        expect(priceLicenceCheckout(course, { licenceType: 'both' })).toMatchObject({ total: '5000.00', includes_app_access: true, includes_web_access: true });
    });

    test('a course without a web price is not sold web-only; without an add-on there is no bundle', () => {
        const appOnly = { app_price: '3500.00', web_addon_price: null, web_price: null };
        expect(licenceOptions(appOnly)).toMatchObject({ web: null, both: null });
        expect(() => priceLicenceCheckout(appOnly, { licenceType: 'web' })).toThrow(expect.objectContaining({ code: 'WEB_LICENCE_NOT_OFFERED' }));
        expect(() => priceLicenceCheckout(appOnly, { licenceType: 'both' })).toThrow(expect.objectContaining({ code: 'WEB_ADDON_NOT_OFFERED' }));
    });

    test('add-on 0: Android already includes the website, so it is a Web + Android licence', () => {
        expect(priceLicenceCheckout({ app_price: '3500.00', web_addon_price: '0' }, { licenceType: 'android' })).toMatchObject({ total: '3500.00', licence_type: 'both', includes_web_access: true });
    });

    test('older website builds (include_web_addon, no licence_type) still price as before', () => {
        expect(priceLicenceCheckout(course, { includeWebAddon: true }).total).toBe('5000.00');
        expect(priceLicenceCheckout(course, {}).licence_type).toBe('android');
    });
});

// ---------------------------------------------------------------------------
describe('app login: one Android phone per account', () => {
    const loginWorld = (opts) => {
        const world = createAccountWorld(opts);
        route([[USERS_BY_EMAIL, matchUsersByEmail(world.users)], ...world.routes]);
        return world;
    };
    const appLogin = async (deviceId, extra = {}) => {
        const res = mockRes();
        await login(
            mockReq({ body: { email: 'tech@example.com', password: PASSWORD, device_id: deviceId, device_model: 'Redmi Note 12', ...extra } }),
            res,
            jest.fn()
        );
        return res;
    };

    test('another phone is refused with the guide\'s 403 body; no session is created; the attempt is logged', async () => {
        process.env.SUPPORT_PHONE = '+91 87143 88741';
        const world = loginWorld({ users: [account(boundTo(PHONE_A))], purchases: [appLicence()] });
        const res = await appLogin(PHONE_B);
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res)).toEqual({
            success: false,
            code: 'DEVICE_MISMATCH',
            error_code: 'DEVICE_LIMIT_EXCEEDED',
            message: 'This account is already linked to another device. Please contact support.',
            data: {
                bound_device_model: 'Samsung Galaxy A54',
                bound_at: '2026-12-20T10:00:00Z',
                support_phone: '+91 87143 88741',
            },
        });
        expect(callsMatching(/INSERT INTO user_sessions/)).toHaveLength(0);
        expect(world.audit).toEqual([expect.objectContaining({ action: 'blocked_attempt', device_id: PHONE_B, source: 'app_login' })]);
        // the refusal is logged even though the login fails
        expect(callsMatching(/^COMMIT$/)).toHaveLength(1);
        delete process.env.SUPPORT_PHONE;
    });

    test('the bound phone logs in; the response has kyc_status and the phone', async () => {
        loginWorld({ users: [account(boundTo(PHONE_A))], purchases: [appLicence()] });
        const res = await appLogin(PHONE_A);
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.user.kyc_status).toBe('verified');
        expect(bodyOf(res).data.device).toMatchObject({ status: 'match', this_device_bound: true, bound_device_id: PHONE_A });
        expect(bodyOf(res).data.token).toEqual(expect.any(String));
        expect(bodyOf(res).data.refreshToken).toEqual(expect.any(String));
    });

    test('an account with an Android licence and no phone binds the phone it logs in from', async () => {
        const world = loginWorld({ users: [account()], purchases: [appLicence()] });
        const res = await appLogin('dt-3h7n-qw2e-5rty', { android_id: ANDROID_A });
        expect(statusOf(res)).toBe(200);
        expect(world.users[0]).toMatchObject({
            bound_device_id: PHONE_B,
            bound_device_hash: hashDeviceId(PHONE_B),
            bound_android_id_hash: hashAndroidId(ANDROID_A),
            bound_device_model: 'Redmi Note 12',
        });
        expect(world.audit).toEqual([expect.objectContaining({ action: 'bound', source: 'app_login' })]);
    });

    test('an account without Android licences logs in from any phone and stays unbound', async () => {
        const world = loginWorld({ users: [account()], purchases: [appLicence({ app_access: false, web_access: true })] });
        const res = await appLogin(PHONE_B);
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.device).toMatchObject({ status: 'unbound', bound: false });
        expect(world.users[0].bound_device_hash).toBeUndefined();
    });

    test('a reinstall on the same phone (new Device ID, same ANDROID_ID) rebinds by itself', async () => {
        const world = loginWorld({
            users: [account(boundTo(PHONE_A, { bound_android_id_hash: hashAndroidId(ANDROID_A) }))],
            purchases: [appLicence()],
        });
        const res = await appLogin(PHONE_C, { android_id: ANDROID_A.toUpperCase() });
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.device.status).toBe('rebound');
        expect(world.users[0].bound_device_id).toBe(PHONE_C);
        expect(world.audit[0]).toMatchObject({ action: 'rebound_same_phone' });
    });

    test('a phone bound before plain IDs were stored gets its ID filled in at login', async () => {
        const world = loginWorld({ users: [account(boundTo(PHONE_A, { bound_device_id: null }))], purchases: [appLicence()] });
        expect(statusOf(await appLogin(PHONE_A))).toBe(200);
        expect(world.users[0].bound_device_id).toBe(PHONE_A);
    });

    test('a phone that belongs to another account is not taken over', async () => {
        const world = loginWorld({
            users: [account(), account({ id: OTHER_ID, email: 'other@example.com', ...boundTo(PHONE_B) })],
            purchases: [appLicence()],
        });
        const res = await appLogin(PHONE_B);
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.device.status).toBe('in_use');
        expect(world.users[0].bound_device_hash).toBeUndefined();
    });

    test('a website login never touches the phone', async () => {
        const world = loginWorld({ users: [account(boundTo(PHONE_A))], purchases: [appLicence()] });
        const res = mockRes();
        await login(mockReq({ body: { email: 'tech@example.com', password: PASSWORD } }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.session_client).toBe('web');
        expect(world.audit).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
describe('every app request: X-Device-Id and admin unbind', () => {
    const authWorld = ({ user, sessions }) => {
        const world = createAccountWorld({
            users: [user],
            sessions,
            extraRoutes: [
                [/SELECT id, email, first_name, last_name, role, is_active,\s+bound_device_hash/, (sql, [id]) => ({ rows: world.users.filter((u) => u.id === id) })],
                [/FROM user_sessions\s+WHERE session_token = \$1/, (sql, [token]) => ({ rows: world.sessions.filter((s) => s.session_token === token && s.is_active) })],
            ],
        });
        route(world.routes);
        return world;
    };
    const call = async (session, deviceHeader) => {
        const token = generateToken({ userId: USER_ID, sessionId: session.session_token });
        const req = mockReq({ headers: { authorization: `Bearer ${token}`, ...(deviceHeader ? { 'x-device-id': deviceHeader } : {}) } });
        const res = mockRes();
        const next = jest.fn();
        await authenticate(req, res, next);
        return { req, res, next };
    };

    test('the bound phone passes; the request user carries no device hashes', async () => {
        const session = appSession(PHONE_A);
        authWorld({ user: account(boundTo(PHONE_A)), sessions: [session] });
        const { req, next } = await call(session, 'dt-9f4k-72mp-8x1q');
        expect(next).toHaveBeenCalled();
        expect(req.user.session).toMatchObject({ client: 'app', deviceHeader: 'match', deviceId: PHONE_A });
        expect(req.user.bound_device_hash).toBeUndefined();
    });

    test('a copied token used with another phone\'s ID gets 403 DEVICE_LIMIT_EXCEEDED', async () => {
        const session = appSession(PHONE_A);
        authWorld({ user: account(boundTo(PHONE_A)), sessions: [session] });
        const { res, next } = await call(session, PHONE_B);
        expect(next).not.toHaveBeenCalled();
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res)).toMatchObject({ error_code: 'DEVICE_LIMIT_EXCEEDED', data: { bound_device_model: 'Samsung Galaxy A54' } });
    });

    test('a phone logged in before the account was bound to another phone gets 403', async () => {
        const sessionB = appSession(PHONE_B);
        authWorld({ user: account(boundTo(PHONE_A)), sessions: [sessionB] });
        const { res } = await call(sessionB, PHONE_B);
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res).code).toBe('DEVICE_MISMATCH');
    });

    test('website sessions are not device-checked', async () => {
        const web = { session_token: 'web-1', user_id: USER_ID, client: 'web', is_active: true };
        authWorld({ user: account(boundTo(PHONE_A)), sessions: [web] });
        expect((await call(web, PHONE_B)).next).toHaveBeenCalled();
    });

    test('admin unbind: the old phone\'s next heartbeat gets 401, the next phone can log in and bind', async () => {
        const session = appSession(PHONE_A);
        const world = authWorld({ user: account(boundTo(PHONE_A)), sessions: [session] });
        world.purchases.push(appLicence());

        const unbind = mockRes();
        await unbindUserDevice(mockReq({ params: { id: USER_ID }, user: { id: ADMIN_ID, role: 'admin' }, body: { reason: 'Customer got a new phone' } }), unbind, jest.fn());
        expect(statusOf(unbind)).toBe(200);
        expect(world.users[0].bound_device_hash).toBeNull();
        expect(world.sessionsEnded).toEqual([USER_ID]);
        expect(world.audit).toEqual([expect.objectContaining({ action: 'unbound_by_admin', admin_id: ADMIN_ID, device_id: PHONE_A, note: 'Customer got a new phone' })]);

        // GET /kyc/status heartbeat from phone A
        const heartbeat = await call(session, PHONE_A);
        expect(statusOf(heartbeat.res)).toBe(401);
        expect(heartbeat.next).not.toHaveBeenCalled();

        // Phone B logs in and becomes the account's phone
        route([[USERS_BY_EMAIL, matchUsersByEmail(world.users)], ...world.routes]);
        const res = mockRes();
        await login(mockReq({ body: { email: 'tech@example.com', password: PASSWORD, device_id: PHONE_B } }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(world.users[0].bound_device_id).toBe(PHONE_B);
    });

    test('grace period: an older build without the header still passes; a wrong header never does', async () => {
        process.env.DEVICE_HEADER_GRACE_UNTIL = '2999-01-01';
        const session = appSession(PHONE_A);
        authWorld({ user: account(boundTo(PHONE_A)), sessions: [session] });
        const { req, next } = await call(session, null);
        expect(next).toHaveBeenCalled();
        expect(req.user.session.deviceHeader).toBe('grace');
        expect(statusOf((await call(session, PHONE_B)).res)).toBe(403);
    });
});

// ---------------------------------------------------------------------------
describe('checkout: licence type and Android Device ID', () => {
    const COURSE = { id: COURSE_ID, name: 'ECU Programming', price: '3500.00', app_price: '3500.00', web_addon_price: '1500.00', web_price: '2500.00' };
    const shopWorld = ({ user = account(), sessions = [appSession(PHONE_A)], others = [], course = COURSE } = {}) => {
        const world = createAccountWorld({
            users: [user, ...others],
            sessions,
            extraRoutes: [
                [/SELECT id, name, price, app_price, web_addon_price, web_price, is_free FROM courses/, { rows: [course] }],
                [/SELECT id, web_access FROM course_access/, { rows: [] }],
                [/SELECT email_verified FROM users/, { rows: [{ email_verified: true }] }],
                [/SELECT user_type, course_terms_accepted_at FROM users/, { rows: [{ user_type: 'business_owner', course_terms_accepted_at: '2026-01-01' }] }],
                [/INSERT INTO orders/, (sql, p) => ({ rows: [{ id: 'order-1', total: p[1] }] })],
            ],
        });
        route(world.routes);
        return world;
    };
    const buy = async (body) => {
        const res = mockRes();
        await purchaseCourse(mockReq({ params: { id: COURSE_ID }, user: { id: USER_ID }, body }), res, jest.fn());
        return res;
    };
    const courseOrder = () => {
        const p = callsMatching(/INSERT INTO course_orders/)[0].params;
        return { total: p[3], includesWeb: p[7], includesApp: p[8], licenceType: p[9], webPrice: p[10], deviceId: p[11] };
    };

    test('Android licence: the app\'s Device ID (pasted in lower case) is stored with the order', async () => {
        shopWorld();
        const res = await buy({ licence_type: 'android', device_id: ' dt-9f4k-72mp-8x1q' });
        expect(statusOf(res)).toBe(201);
        expect(bodyOf(res).data).toMatchObject({ licence_type: 'android', total: '3500.00', device_id: PHONE_A });
        expect(courseOrder()).toEqual({ total: '3500.00', includesWeb: false, includesApp: true, licenceType: 'android', webPrice: '0.00', deviceId: PHONE_A });
    });

    test('Web licence: web price, no Device ID needed, no app access', async () => {
        shopWorld({ sessions: [] });
        const res = await buy({ licence_type: 'web' });
        expect(statusOf(res)).toBe(201);
        expect(courseOrder()).toEqual({ total: '2500.00', includesWeb: true, includesApp: false, licenceType: 'web', webPrice: '2500.00', deviceId: null });
    });

    test('Web + Android: app price + add-on, Device ID required', async () => {
        shopWorld();
        expect(bodyOf(await buy({ licence_type: 'both' })).code).toBe('DEVICE_ID_REQUIRED');
        shopWorld();
        const res = await buy({ licence_type: 'both', device_id: PHONE_A });
        expect(statusOf(res)).toBe(201);
        expect(courseOrder()).toMatchObject({ total: '5000.00', includesWeb: true, includesApp: true, licenceType: 'both' });
    });

    test.each([
        ['not a DT ID', { device_id: 'hello' }, {}, 400, 'INVALID_DEVICE_ID'],
        ['a DT ID that never logged in to this account (typo, someone else\'s)', { device_id: PHONE_C }, {}, 400, 'DEVICE_NOT_SEEN'],
    ])('refused: %s', async (label, body, opts, status, code) => {
        shopWorld(opts);
        const res = await buy({ licence_type: 'android', ...body });
        expect(statusOf(res)).toBe(status);
        expect(bodyOf(res)).toMatchObject({ code, requires_device_id: true });
        expect(callsMatching(/INSERT INTO orders/)).toHaveLength(0);
    });

    test('refused: a Device ID linked to another account', async () => {
        shopWorld({ others: [account({ id: OTHER_ID, email: 'o@example.com', ...boundTo(PHONE_A) })] });
        const res = await buy({ licence_type: 'android', device_id: PHONE_A });
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).code).toBe('DEVICE_IN_USE');
    });

    test('an account with a phone: no ID needed (its phone is used); a different ID is refused', async () => {
        shopWorld({ user: account(boundTo(PHONE_A)) });
        const res = await buy({ licence_type: 'android' });
        expect(statusOf(res)).toBe(201);
        expect(courseOrder().deviceId).toBe(PHONE_A);

        shopWorld({ user: account(boundTo(PHONE_A)), sessions: [appSession(PHONE_A), appSession(PHONE_B)] });
        const other = await buy({ licence_type: 'android', device_id: PHONE_B });
        expect(statusOf(other)).toBe(409);
        expect(bodyOf(other)).toMatchObject({ code: 'DEVICE_ID_DIFFERENT', data: { bound_device_id: PHONE_A, bound_device_model: 'Samsung Galaxy A54' } });
    });

    test('a web licence for a course not sold web-only is refused', async () => {
        shopWorld({ course: { ...COURSE, web_price: null } });
        const res = await buy({ licence_type: 'web' });
        expect(statusOf(res)).toBe(400);
        expect(bodyOf(res).code).toBe('WEB_LICENCE_NOT_OFFERED');
    });

    test('an older website build (no licence_type) buys as before, without a Device ID', async () => {
        shopWorld({ sessions: [] });
        const res = await buy({ include_web_addon: true });
        expect(statusOf(res)).toBe(201);
        expect(courseOrder()).toMatchObject({ total: '5000.00', licenceType: 'both', deviceId: null });
    });

    test('validation: licence_type must be web, android or both', async () => {
        const result = await runValidation(purchaseCourseValidation, mockReq({ params: { id: COURSE_ID }, body: { licence_type: 'ios' } }));
        expect(result.array().map((e) => e.path)).toContain('licence_type');
    });

    test.each([
        ['₹0.99', '0.99'],
        ['₹0 (not sold online)', '0.00'],
    ])('refused before any order: an Android licence of %s is under Razorpay\'s ₹1 minimum', async (label, appPrice) => {
        shopWorld({ course: { ...COURSE, price: appPrice, app_price: appPrice } });
        const res = await buy({ licence_type: 'android', device_id: PHONE_A });
        expect(statusOf(res)).toBe(400);
        expect(bodyOf(res).code).toBe('AMOUNT_BELOW_MINIMUM');
        expect(bodyOf(res).message).toContain('₹1');
        expect(callsMatching(/INSERT INTO orders/)).toHaveLength(0);
    });

    test('exactly ₹1 can be bought', async () => {
        shopWorld({ course: { ...COURSE, price: '1.00', app_price: '1.00' } });
        expect(statusOf(await buy({ licence_type: 'android', device_id: PHONE_A }))).toBe(201);
    });

    test('admin course prices must be 0 or at least ₹1', async () => {
        const errorsFor = async (chains, body, params = {}) =>
            (await runValidation(chains, mockReq({ params, body }))).array().map((e) => e.path);
        const course = { name: 'ECU Programming', slug: 'ecu-programming' };
        expect(await errorsFor(createCourseValidation, { ...course, app_price: '0.99' })).toContain('app_price');
        expect(await errorsFor(createCourseValidation, { ...course, app_price: '1500', web_price: '0.5' })).toContain('web_price');
        expect(await errorsFor(createCourseValidation, { ...course, app_price: '1500', web_addon_price: '0.50' })).toContain('web_addon_price');
        expect(await errorsFor(createCourseValidation, { ...course, app_price: '0', web_addon_price: '0', web_price: '1' })).toEqual([]);
        expect(await errorsFor(updateCourseValidation, { app_price: '0.99' }, { id: COURSE_ID })).toContain('app_price');
        expect(await errorsFor(updateCourseValidation, { app_price: '1' }, { id: COURSE_ID })).toEqual([]);
    });

    test('pre-check before payment says what will happen', async () => {
        shopWorld();
        const ok = mockRes();
        await checkMyDevice(mockReq({ user: { id: USER_ID }, body: { device_id: PHONE_A } }), ok, jest.fn());
        expect(bodyOf(ok)).toMatchObject({ success: true, data: { status: 'will_bind', device_id: PHONE_A, device_model: 'Samsung Galaxy A54', bound: false } });

        shopWorld({ user: account(boundTo(PHONE_A)) });
        const bound = mockRes();
        await checkMyDevice(mockReq({ user: { id: USER_ID }, body: {} }), bound, jest.fn());
        expect(bodyOf(bound).data).toMatchObject({ status: 'bound_to_you', bound_device_id: PHONE_A, bound: true });

        shopWorld();
        const bad = mockRes();
        await checkMyDevice(mockReq({ user: { id: USER_ID }, body: { device_id: PHONE_C } }), bad, jest.fn());
        expect(statusOf(bad)).toBe(400);
        expect(bodyOf(bad).code).toBe('DEVICE_NOT_SEEN');
    });
});

// ---------------------------------------------------------------------------
describe('payment verified: licence granted, phone bound', () => {
    const paidWorld = ({ user = account(), others = [], order = {}, existing = false } = {}) => {
        const world = createAccountWorld({
            users: [user, ...others],
            sessions: [appSession(PHONE_A, { android_id_hash: hashAndroidId(ANDROID_A) })],
            extraRoutes: [
                [/FROM course_orders co\s+JOIN courses c/, { rows: [{ course_id: COURSE_ID, kind: 'course', includes_web_access: false, includes_app_access: true, licence_type: 'android', device_id: PHONE_A, course_name: 'ECU', ...order }] }],
                [/SELECT id FROM course_access WHERE user_id/, { rows: existing ? [{ id: ACCESS_ID }] : [] }],
            ],
        });
        route(world.routes);
        return world;
    };
    const grant = () => grantPaidCourseOrder({ query }, { id: 'order-1', user_id: USER_ID });

    test('Android licence: app access, and the account is bound to the checkout phone', async () => {
        const world = paidWorld();
        const result = await grant();
        expect(result).toMatchObject({ appAccess: true, webAccess: false, device: 'bound' });
        expect(callsMatching(/INSERT INTO course_access/)[0].params.slice(4)).toEqual([false, true]);
        expect(world.users[0]).toMatchObject({ bound_device_id: PHONE_A, bound_android_id_hash: hashAndroidId(ANDROID_A), bound_device_model: 'Samsung Galaxy A54' });
        expect(world.audit[0]).toMatchObject({ action: 'bound', source: 'checkout', note: 'Order order-1' });
    });

    test('Web licence: website access only, no phone', async () => {
        const world = paidWorld({ order: { includes_web_access: true, includes_app_access: false, licence_type: 'web', device_id: null } });
        const result = await grant();
        expect(result).toMatchObject({ appAccess: false, webAccess: true, device: null });
        expect(callsMatching(/INSERT INTO course_access/)[0].params.slice(4)).toEqual([true, false]);
        expect(world.users[0].bound_device_hash).toBeUndefined();
    });

    test('re-buying never removes access already owned', async () => {
        paidWorld({ existing: true });
        await grant();
        expect(callsMatching(/UPDATE course_access/)[0].sql).toMatch(/app_access = app_access OR \$6,\s+web_access = web_access OR \$5/);
    });

    test('if the phone was taken meanwhile, the payment still grants access and the phone is left alone', async () => {
        const world = paidWorld({ others: [account({ id: OTHER_ID, email: 'o@example.com', ...boundTo(PHONE_A) })] });
        const result = await grant();
        expect(result.device).toBe('in_use');
        expect(callsMatching(/ROLLBACK TO SAVEPOINT bind_account_device/)).toHaveLength(1);
        expect(callsMatching(/INSERT INTO course_access/)).toHaveLength(1);
        expect(world.users[0].bound_device_hash).toBeUndefined();
    });

    test('an account bound to another phone meanwhile keeps that phone', async () => {
        const world = paidWorld({ user: account(boundTo(PHONE_B)) });
        expect((await grant()).device).toBe('other_phone');
        expect(world.users[0].bound_device_id).toBe(PHONE_B);
    });
});

// ---------------------------------------------------------------------------
describe('my courses (Sync purchases) and playback', () => {
    const coursesWorld = ({ user, licences, sessions = [] }) => {
        const world = createAccountWorld({
            users: [user],
            sessions,
            purchases: licences,
            extraRoutes: [
                [
                    /FROM course_access ca\s+JOIN courses c ON ca.course_id = c.id\s+JOIN users u/,
                    () => ({
                        rows: world.purchases.map((p) => ({
                            id: p.course_id,
                            name: p.name || 'ECU',
                            app_access: p.app_access,
                            web_access: p.web_access,
                            has_valid_access: true,
                            account_device_bound: Boolean(world.users[0].bound_device_hash),
                            bound_device_model: world.users[0].bound_device_model ?? null,
                            device_bound_at: world.users[0].device_bound_at ?? null,
                        })),
                    }),
                ],
            ],
        });
        route(world.routes);
        return world;
    };
    const appUser = (phone) => ({
        id: USER_ID,
        role: 'user',
        sessionId: `sess-${phone}`,
        session: { client: 'app', deviceId: phone, deviceIdHash: hashDeviceId(phone), androidIdHash: null, deviceHeader: 'match' },
    });
    const sync = async (user) => {
        const res = mockRes();
        await getUserCourses(mockReq({ user }), res, jest.fn());
        return bodyOf(res).data;
    };
    const LICENCES = [
        { course_id: 'c-android', name: 'ECU', app_access: true, web_access: false, user_id: USER_ID },
        { course_id: 'c-web', name: 'Airbags', app_access: false, web_access: true, user_id: USER_ID },
    ];

    test('in the app on the account phone: Android licence plays, Web licence does not', async () => {
        coursesWorld({ user: account(boundTo(PHONE_A)), licences: LICENCES });
        const [android, web] = await sync(appUser(PHONE_A));
        expect(android).toMatchObject({
            licence_type: 'android',
            has_valid_access: true,
            app_access: true,
            web_access: false,
            device_activated: true,
            activated_device_model: 'Samsung Galaxy A54',
            activated_on_this_device: true,
            can_play_here: true,
        });
        expect(web).toMatchObject({ licence_type: 'web', app_access: false, can_play_here: false, device_activated: false });
    });

    test('on the website: the Web licence plays, the Android one does not', async () => {
        coursesWorld({ user: account(boundTo(PHONE_A)), licences: LICENCES });
        const [android, web] = await sync({ id: USER_ID, role: 'user', session: { client: 'web' } });
        expect(android.can_play_here).toBe(false);
        expect(web.can_play_here).toBe(true);
        expect(android.activated_on_this_device).toBeUndefined();
    });

    test('an Android licence granted while logged in: Sync binds this phone and it plays', async () => {
        const world = coursesWorld({ user: account(), licences: [LICENCES[0]] });
        const [android] = await sync(appUser(PHONE_B));
        expect(world.users[0]).toMatchObject({ bound_device_id: PHONE_B, bound_device_model: 'Galaxy A54' });
        expect(world.audit[0]).toMatchObject({ action: 'bound', source: 'app_sync' });
        expect(android.can_play_here).toBe(true);
    });

    test('playback: the account phone plays the embed; first play on an unbound account binds it', async () => {
        const world = createAccountWorld({
            users: [account()],
            purchases: [appLicence()],
            extraRoutes: [
                [/FROM videos v\s+JOIN courses c/, { rows: [{ id: VIDEO_ID, video_url: 'https://www.youtube.com/watch?v=abc123XYZ00', order_index: 1 }] }],
                [/FROM course_access\s+WHERE user_id = \$1 AND course_id = \$2/, { rows: [appLicence()] }],
            ],
        });
        route(world.routes);
        const res = mockRes();
        await authorizePlayback(mockReq({ params: { courseId: COURSE_ID, videoId: VIDEO_ID }, user: appUser(PHONE_A) }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data).toMatchObject({ video_id: VIDEO_ID, provider: 'youtube', url: expect.stringContaining('youtube.com/embed/abc123XYZ00') });
        expect(world.users[0].bound_device_id).toBe(PHONE_A);
    });

    test('playback without an Android licence is refused (NO_APP_ACCESS)', async () => {
        const world = createAccountWorld({
            users: [account(boundTo(PHONE_A))],
            extraRoutes: [
                [/FROM videos v\s+JOIN courses c/, { rows: [{ id: VIDEO_ID, video_url: 'https://www.youtube.com/watch?v=abc123XYZ00', order_index: 1 }] }],
                [/FROM course_access\s+WHERE user_id = \$1 AND course_id = \$2/, { rows: [appLicence({ app_access: false, web_access: true })] }],
            ],
        });
        route(world.routes);
        const res = mockRes();
        await authorizePlayback(mockReq({ params: { courseId: COURSE_ID, videoId: VIDEO_ID }, user: appUser(PHONE_A) }), res, jest.fn());
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res).code).toBe('NO_APP_ACCESS');
    });
});

// ---------------------------------------------------------------------------
describe('admin: unbind, manual bind, licences', () => {
    const adminReq = (params, body = {}) => mockReq({ params, body, user: { id: ADMIN_ID, role: 'admin' } });
    const run = async (handler, req) => {
        const res = mockRes();
        const next = jest.fn();
        await handler(req, res, next);
        expect(next).not.toHaveBeenCalled();
        return res;
    };

    test('unbinding is limited per account per year unless overridden with a reason', async () => {
        const world = createAccountWorld({ users: [account(boundTo(PHONE_A))], resetLimit: '1' });
        route(world.routes);
        expect(statusOf(await run(unbindUserDevice, adminReq({ id: USER_ID })))).toBe(200);

        Object.assign(world.users[0], boundTo(PHONE_B));
        const blocked = await run(unbindUserDevice, adminReq({ id: USER_ID }));
        expect(statusOf(blocked)).toBe(409);
        expect(bodyOf(blocked)).toMatchObject({ code: 'RESET_LIMIT_REACHED', data: { resets_used: 1, limit: 1 } });
        expect(world.users[0].bound_device_id).toBe(PHONE_B);

        const overridden = await run(unbindUserDevice, adminReq({ id: USER_ID }, { override: true, reason: 'Phone stolen' }));
        expect(statusOf(overridden)).toBe(200);
        expect(world.audit[1]).toMatchObject({ action: 'unbound_by_admin', limit_overridden: true, note: 'Phone stolen' });
    });

    test('unbinding an account without a phone says so', async () => {
        route(createAccountWorld({ users: [account()] }).routes);
        const res = await run(unbindUserDevice, adminReq({ id: USER_ID }));
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).code).toBe('NOT_BOUND');
    });

    test('the old per-purchase "Reset device" unbinds the purchase\'s account phone', async () => {
        const world = createAccountWorld({ users: [account(boundTo(PHONE_A))], purchases: [appLicence()] });
        route(world.routes);
        expect(statusOf(await run(resetCourseDevice, adminReq({ id: ACCESS_ID })))).toBe(200);
        expect(world.users[0].bound_device_hash).toBeNull();
        expect(world.sessionsEnded).toEqual([USER_ID]);
    });

    test('manual bind: by Device ID, signs the app out, logged', async () => {
        const world = createAccountWorld({ users: [account()], sessions: [appSession(PHONE_A)] });
        route(world.routes);
        const res = await run(bindUserDevice, adminReq({ id: USER_ID }, { device_id: 'dt-9f4k-72mp-8x1q', reason: 'Support call' }));
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).message).toMatch(/^Phone linked\. The customer logs in/);
        expect(world.users[0]).toMatchObject({ bound_device_id: PHONE_A, bound_device_model: 'Samsung Galaxy A54' });
        expect(world.audit).toEqual([expect.objectContaining({ action: 'bound_by_admin', admin_id: ADMIN_ID, source: 'admin' })]);
        expect(world.sessionsEnded).toEqual([USER_ID]);
    });

    test('manual bind: a Device ID that another account holds is refused, naming that account', async () => {
        const world = createAccountWorld({ users: [account(), account({ id: OTHER_ID, email: 'owner@example.com', ...boundTo(PHONE_A) })] });
        route(world.routes);
        const res = await run(bindUserDevice, adminReq({ id: USER_ID }, { device_id: PHONE_A }));
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).message).toContain('owner@example.com');
    });

    test('manual bind replacing a phone counts as an unbind (and its limit)', async () => {
        const world = createAccountWorld({ users: [account(boundTo(PHONE_A))], resetLimit: '2' });
        route(world.routes);
        expect(statusOf(await run(bindUserDevice, adminReq({ id: USER_ID }, { device_id: PHONE_B })))).toBe(200);
        expect(world.audit.map((a) => a.action)).toEqual(['unbound_by_admin', 'bound_by_admin']);
        expect(world.users[0].bound_device_id).toBe(PHONE_B);
    });

    test('manual bind validation: a Device ID is required; a malformed one is refused', async () => {
        const missing = await runValidation(bindDeviceValidation, mockReq({ params: { id: USER_ID }, body: {} }));
        expect(missing.array().map((e) => e.path)).toContain('device_id');
        route(createAccountWorld({ users: [account()] }).routes);
        const bad = await run(bindUserDevice, adminReq({ id: USER_ID }, { device_id: 'ABC' }));
        expect(statusOf(bad)).toBe(400);
        expect(bodyOf(bad).code).toBe('INVALID_DEVICE_ID');
    });

    describe('purchases: switch licence, extend, revoke', () => {
        const accessWorld = (row = { id: ACCESS_ID, app_access: true, web_access: false, access_start: '2026-01-01T00:00:00Z' }) =>
            route([
                [/SELECT id, app_access, web_access, access_start FROM course_access/, { rows: [row] }],
                [/UPDATE course_access/, (sql, p) => ({ rows: [{ id: p[0], app_access: p[1], web_access: p[2], access_end: p[3], is_active: p[4] ?? true }] })],
            ]);

        test('switch Android -> Web', async () => {
            accessWorld();
            const res = await run(updateCourseAccess, adminReq({ id: ACCESS_ID }, { app_access: false, web_access: true }));
            expect(bodyOf(res).data).toMatchObject({ app_access: false, web_access: true, licence_type: 'web' });
        });

        test('a purchase needs website or Android access', async () => {
            accessWorld({ id: ACCESS_ID, app_access: true, web_access: false, access_start: '2026-01-01' });
            const res = await run(updateCourseAccess, adminReq({ id: ACCESS_ID }, { app_access: false }));
            expect(statusOf(res)).toBe(400);
            const v = await runValidation(updateCourseAccessValidation, mockReq({ params: { id: ACCESS_ID }, body: { app_access: false, web_access: false } }));
            expect(v.isEmpty()).toBe(false);
            const nothing = await runValidation(updateCourseAccessValidation, mockReq({ params: { id: ACCESS_ID }, body: {} }));
            expect(nothing.array().map((e) => e.msg)).toContain('Nothing to change');
        });

        test('extend expiry; revoke', async () => {
            accessWorld();
            const extended = await run(updateCourseAccess, adminReq({ id: ACCESS_ID }, { access_end: '2028-01-01T00:00:00Z' }));
            expect(statusOf(extended)).toBe(200);
            expect(callsMatching(/UPDATE course_access/)[0].params[3]).toEqual(new Date('2028-01-01T00:00:00Z'));

            accessWorld();
            const early = await run(updateCourseAccess, adminReq({ id: ACCESS_ID }, { access_end: '2025-01-01T00:00:00Z' }));
            expect(statusOf(early)).toBe(400);

            accessWorld();
            const revoked = await run(updateCourseAccess, adminReq({ id: ACCESS_ID }, { is_active: false }));
            expect(bodyOf(revoked).message).toBe('Access revoked.');
        });
    });

    test('grant validation: website, Android, or both', async () => {
        const v = await runValidation(grantCourseAccessValidation, mockReq({ params: { id: COURSE_ID }, body: { user_id: USER_ID, access_start: '2026-01-01', access_end: '2027-01-01', app_access: false, web_access: false } }));
        expect(v.array().map((e) => e.msg)).toContain('Give website access, Android access, or both');
    });
});
