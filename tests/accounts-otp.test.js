// Proper accounts: OTP sign-up, one account per email/phone, verified email
// before purchase, reset by code, and the device lock at app login.
jest.mock('../src/config/database', () => {
    const query = jest.fn();
    return { query, getClient: jest.fn(async () => ({ query, release: jest.fn() })) };
});
jest.mock('../src/config/email', () => ({
    sendWelcomeEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendMultipleDeviceWarningEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendPasswordResetEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendAccountSetupEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendAccountCodeEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendCourseAccessApprovedEmail: jest.fn(() => Promise.resolve({ success: true })),
}));
jest.mock('../src/controllers/notificationController', () => ({
    createNotification: jest.fn(() => Promise.resolve()),
}));

const bcrypt = require('bcryptjs');
const { query } = require('../src/config/database');
const { sendAccountCodeEmail } = require('../src/config/email');
const { normalizePhone, maskEmail } = require('../src/utils/phone');
const { hashDeviceId } = require('../src/utils/deviceIdentity');
const { generateToken } = require('../src/config/jwt');
const { decideContentAccess } = require('../src/utils/courseEntitlement');
const { authenticate } = require('../src/middleware/auth');
const {
    signupStart,
    signupVerify,
    verifyEmailStart,
    verifyEmailConfirm,
    forgotPassword,
    resetPassword,
    login,
} = require('../src/controllers/authController');
const { bindAppPurchasesOnLogin, activateCourse } = require('../src/controllers/deviceController');
const { authorizePlayback } = require('../src/controllers/videoController');
const { purchaseCourse } = require('../src/controllers/courseController');
const { createUser } = require('../src/controllers/adminController');
const { signupStartValidation, resetPasswordValidation } = require('../src/utils/validators');
const {
    createQueryRouter,
    mockReq,
    mockRes,
    statusOf,
    bodyOf,
    runValidation,
    USERS_BY_EMAIL,
    matchUsersByEmail,
    uniqueViolation,
} = require('./helpers/userDb');

const { route, callsMatching } = createQueryRouter(query);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ID = '00000000-0000-4000-8000-000000000002';
const COURSE_ID = '00000000-0000-4000-8000-0000000000c1';
const ACCESS_ID = '00000000-0000-4000-8000-0000000000a1';
const VIDEO_ID = '00000000-0000-4000-8000-0000000000f2';
const PHONE_A = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
const PHONE_B = '9b2e6c1a-1f3d-4e5a-8b7c-2d4e6f8a0b1c';

beforeEach(() => jest.clearAllMocks());

// In-memory user_otps table answering the SQL in utils/otp.js
const otpTable = () => {
    const rows = [];
    let seq = 0;
    const handlers = [
        [/SELECT EXTRACT\(EPOCH FROM \(NOW\(\) - created_at\)\)::int AS age/, (sql, [dest, purpose]) => {
            const r = rows.filter((x) => x.destination === dest && x.purpose === purpose && !x.consumed_at).pop();
            return { rows: r ? [{ age: Math.floor((Date.now() - r.created_at) / 1000) }] : [] };
        }],
        [/DELETE FROM user_otps WHERE destination = \$1 AND purpose = \$2 AND consumed_at IS NULL/, (sql, [dest, purpose]) => {
            for (let i = rows.length - 1; i >= 0; i--) if (rows[i].destination === dest && rows[i].purpose === purpose && !rows[i].consumed_at) rows.splice(i, 1);
            return { rows: [] };
        }],
        [/DELETE FROM user_otps WHERE id = \$1/, (sql, [id]) => {
            const i = rows.findIndex((x) => x.id === id);
            if (i >= 0) rows.splice(i, 1);
            return { rows: [] };
        }],
        [/INSERT INTO user_otps/, (sql, p) => {
            const row = {
                id: `00000000-0000-4000-8000-00000000${String(++seq).padStart(4, '0')}`,
                purpose: p[0], channel: p[1], destination: p[2], user_id: p[3], code_hash: p[4],
                payload: p[5] ? JSON.parse(p[5]) : null, attempts: 0,
                expires_at: Date.now() + p[6] * 60000, created_at: Date.now(), consumed_at: null,
            };
            rows.push(row);
            return { rows: [{ id: row.id }] };
        }],
        [/UPDATE user_otps\s+SET attempts = attempts \+ 1/, (sql, [id, purpose, max]) => {
            const r = rows.find((x) => x.id === id && x.purpose === purpose && !x.consumed_at && x.expires_at > Date.now() && x.attempts < max);
            if (!r) return { rows: [] };
            r.attempts += 1;
            return { rows: [{ ...r }] };
        }],
        [/SELECT attempts, expires_at <= NOW\(\) AS expired/, (sql, [id]) => {
            const r = rows.find((x) => x.id === id);
            return { rows: r ? [{ attempts: r.attempts, expired: r.expires_at <= Date.now(), used: Boolean(r.consumed_at) }] : [] };
        }],
        [/UPDATE user_otps SET consumed_at = NOW\(\) WHERE id = \$1 AND consumed_at IS NULL/, (sql, [id]) => {
            const r = rows.find((x) => x.id === id && !x.consumed_at);
            if (!r) return { rows: [] };
            r.consumed_at = Date.now();
            return { rows: [{ id }] };
        }],
    ];
    return { rows, handlers };
};

const lastEmailedCode = () => sendAccountCodeEmail.mock.calls.at(-1)[2];

// ---------------------------------------------------------------------------
describe('phone numbers: one stored form', () => {
    test('Indian numbers in any format become +91…', () => {
        for (const raw of ['9876543210', '98765 43210', '098765-43210', '+91 98765 43210', '919876543210', '0091 9876543210']) {
            expect(normalizePhone(raw)).toBe('+919876543210');
        }
    });
    test('invalid numbers are rejected', () => {
        expect(normalizePhone('12345')).toBeNull();
        expect(normalizePhone('5876543210')).toBeNull(); // Indian mobiles start 6-9
        expect(normalizePhone('')).toBeNull();
        expect(normalizePhone('+44 20 7946 0958')).toBe('+442079460958');
    });
    test('emails are masked when a code is sent', () => {
        expect(maskEmail('johndoe@gmail.com')).toBe('jo*****@gmail.com');
    });
});

// ---------------------------------------------------------------------------
describe('sign-up with an email code', () => {
    const body = {
        email: 'Priya.Nair@Gmail.com',
        password: 'Secret123',
        first_name: 'Priya',
        last_name: 'Nair',
        phone: '98765 43210',
    };

    const world = ({ users = [], phoneOwner = null } = {}) => {
        const otps = otpTable();
        route([
            [USERS_BY_EMAIL, matchUsersByEmail(users)],
            [/FROM users WHERE phone = \$1/, () => ({ rows: phoneOwner ? [phoneOwner] : [] })],
            ...otps.handlers,
            [/INSERT INTO users/, (sql, p) => ({ rows: [{ id: USER_ID, email: p[0], first_name: p[2], last_name: p[3], role: 'user', phone: p[4], email_verified: true }] })],
        ]);
        return otps;
    };

    const start = async (b = body) => {
        const res = mockRes();
        await signupStart(mockReq({ body: b }), res, jest.fn());
        return res;
    };
    const verify = async (challenge_id, code, extra = {}) => {
        const res = mockRes();
        await signupVerify(mockReq({ body: { challenge_id, code, ...extra } }), res, jest.fn());
        return res;
    };

    test('a duplicate email (other case / Gmail dots) is refused before any code is sent', async () => {
        world({ users: [{ id: OTHER_ID, email: 'priyanair@gmail.com' }] });
        const res = await start();
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).code).toBe('EMAIL_TAKEN');
        expect(sendAccountCodeEmail).not.toHaveBeenCalled();
        expect(callsMatching(/INSERT INTO user_otps/)).toHaveLength(0);
    });

    test('a duplicate phone (any format) is refused', async () => {
        world({ phoneOwner: { id: OTHER_ID, email: 'someone@example.com' } });
        const res = await start();
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).code).toBe('PHONE_TAKEN');
        expect(callsMatching(/FROM users WHERE phone = \$1/)[0].params).toEqual(['+919876543210']);
    });

    test('emails a code; stores only hashes (code and password) and never logs the code', async () => {
        const otps = world();
        const logSpies = ['log', 'info', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));

        const res = await start();
        expect(statusOf(res)).toBe(202);
        expect(bodyOf(res).data).toMatchObject({ destination: 'pr*******@gmail.com', resend_after_seconds: 60 });

        const code = lastEmailedCode();
        expect(code).toMatch(/^\d{6}$/);
        expect(sendAccountCodeEmail.mock.calls[0][0]).toBe('priyanair@gmail.com');
        const row = otps.rows[0];
        expect(row).toMatchObject({ purpose: 'signup', destination: 'priyanair@gmail.com' });
        expect(row.code_hash).not.toContain(code);
        expect(bcrypt.compareSync(code, row.code_hash)).toBe(true);
        expect(JSON.stringify(row.payload)).not.toContain('Secret123');
        expect(bcrypt.compareSync('Secret123', row.payload.password_hash)).toBe(true);
        expect(row.payload.phone).toBe('+919876543210');

        const logged = logSpies.flatMap((s) => s.mock.calls).flat().map(String).join(' ');
        expect(logged).not.toContain(code);
        logSpies.forEach((s) => s.mockRestore());
    });

    test('a second code within a minute is refused (cooldown)', async () => {
        world();
        await start();
        const res = await start();
        expect(statusOf(res)).toBe(429);
        expect(bodyOf(res).code).toBe('OTP_COOLDOWN');
    });

    test('if the email cannot be sent, the code is discarded and the user can retry', async () => {
        const otps = world();
        sendAccountCodeEmail.mockResolvedValueOnce({ success: false, error: 'SMTP down' });
        const res = await start();
        expect(statusOf(res)).toBe(502);
        expect(otps.rows).toHaveLength(0);
    });

    test('the right code creates a verified account and logs in; the wrong code does not', async () => {
        world();
        const challenge = bodyOf(await start()).data.challenge_id;
        const code = lastEmailedCode();

        const wrong = await verify(challenge, code === '000000' ? '111111' : '000000');
        expect(statusOf(wrong)).toBe(400);
        expect(bodyOf(wrong)).toMatchObject({ code: 'INVALID_CODE', attempts_left: 4 });
        expect(callsMatching(/INSERT INTO users/)).toHaveLength(0);

        const ok = await verify(challenge, code);
        expect(statusOf(ok)).toBe(201);
        expect(bodyOf(ok).data).toMatchObject({ user: { email: 'priyanair@gmail.com', email_verified: true }, session_client: 'web' });
        expect(bodyOf(ok).data.token).toBeTruthy();
        const [email, hash, , , phone] = callsMatching(/INSERT INTO users/)[0].params;
        expect(email).toBe('priyanair@gmail.com');
        expect(phone).toBe('+919876543210');
        expect(bcrypt.compareSync('Secret123', hash)).toBe(true);
        expect(callsMatching(/INSERT INTO users/)[0].sql).toMatch(/email_verified\)\s+VALUES \(\$1, \$2, \$3, \$4, \$5, true\)/);

        // a code works once
        const again = await verify(challenge, code);
        expect(statusOf(again)).toBe(400);
    });

    test('five wrong codes use the code up', async () => {
        world();
        const challenge = bodyOf(await start()).data.challenge_id;
        const wrongCode = lastEmailedCode() === '999999' ? '888888' : '999999';
        for (let i = 0; i < 5; i++) await verify(challenge, wrongCode);
        const res = await verify(challenge, lastEmailedCode());
        expect(statusOf(res)).toBe(429);
        expect(bodyOf(res).code).toBe('TOO_MANY_ATTEMPTS');
    });

    test('if someone took the email meanwhile, the database unique index wins', async () => {
        const otps = world();
        const challenge = bodyOf(await start()).data.challenge_id;
        const code = lastEmailedCode();
        route([
            [USERS_BY_EMAIL, { rows: [] }],
            [/FROM users WHERE phone = \$1/, { rows: [] }],
            ...otps.handlers,
            [/INSERT INTO users/, () => { throw uniqueViolation(); }],
        ]);
        const res = await verify(challenge, code);
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).code).toBe('ACCOUNT_EXISTS');
    });

    test('validation: phone must be a real number; password rule as before', async () => {
        const errs = async (b) => (await runValidation(signupStartValidation, mockReq({ body: b }))).array().map((e) => e.path);
        expect(await errs({ ...body, phone: '12345' })).toEqual(['phone']);
        expect(await errs({ ...body, phone: '' })).toEqual([]);
        expect(await errs({ ...body, password: 'weak' })).toEqual(['password']);
    });
});

// ---------------------------------------------------------------------------
describe('verifying the email of an existing account', () => {
    const world = ({ verified = false } = {}) => {
        const otps = otpTable();
        route([
            [/SELECT id, email, first_name, email_verified FROM users WHERE id = \$1/, { rows: [{ id: USER_ID, email: 'old@example.com', first_name: 'Old', email_verified: verified }] }],
            [/UPDATE users SET email_verified = true/, (sql, [id, email]) => ({ rows: id === USER_ID && email === 'old@example.com' ? [{ id }] : [] })],
            ...otps.handlers,
        ]);
        return otps;
    };
    const user = { id: USER_ID, role: 'user' };

    test('an unverified account gets a code; the right code verifies it', async () => {
        world();
        const startRes = mockRes();
        await verifyEmailStart(mockReq({ user }), startRes, jest.fn());
        expect(statusOf(startRes)).toBe(200);
        const challenge = bodyOf(startRes).data.challenge_id;

        const confirmRes = mockRes();
        await verifyEmailConfirm(mockReq({ user, body: { challenge_id: challenge, code: lastEmailedCode() } }), confirmRes, jest.fn());
        expect(statusOf(confirmRes)).toBe(200);
        expect(callsMatching(/UPDATE users SET email_verified = true/)).toHaveLength(1);
    });

    test("another user's code doesn't verify this account", async () => {
        const otps = world();
        const startRes = mockRes();
        await verifyEmailStart(mockReq({ user }), startRes, jest.fn());
        const res = mockRes();
        await verifyEmailConfirm(
            mockReq({ user: { id: OTHER_ID }, body: { challenge_id: bodyOf(startRes).data.challenge_id, code: lastEmailedCode() } }),
            res,
            jest.fn()
        );
        expect(statusOf(res)).toBe(400);
        expect(otps.rows[0].consumed_at).toBeNull();
    });

    test('an already verified account is told so, and no code is sent', async () => {
        world({ verified: true });
        const res = mockRes();
        await verifyEmailStart(mockReq({ user }), res, jest.fn());
        expect(bodyOf(res).data.already_verified).toBe(true);
        expect(sendAccountCodeEmail).not.toHaveBeenCalled();
    });
});

// ---------------------------------------------------------------------------
describe('purchases belong to a verified account', () => {
    const world = ({ verified }) =>
        route([
            [/SELECT id, name, price, app_price, web_addon_price FROM courses/, { rows: [{ id: COURSE_ID, name: 'ECU', price: '5000.00', app_price: '5000.00', web_addon_price: '5000.00' }] }],
            [/SELECT id, web_access FROM course_access/, { rows: [] }],
            [/SELECT email_verified FROM users/, { rows: [{ email_verified: verified }] }],
            [/SELECT user_type, course_terms_accepted_at FROM users/, { rows: [{ user_type: 'business_owner', course_terms_accepted_at: '2026-01-01' }] }],
            [/INSERT INTO orders/, (sql, p) => ({ rows: [{ id: 'order-1', total: p[1] }] })],
        ]);
    const buy = async (body = {}) => {
        const res = mockRes();
        await purchaseCourse(mockReq({ params: { id: COURSE_ID }, user: { id: USER_ID }, body }), res, jest.fn());
        return res;
    };

    test('an unverified account must verify its email first; no order is created', async () => {
        world({ verified: false });
        const res = await buy();
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res)).toMatchObject({ code: 'EMAIL_NOT_VERIFIED', requires_email_verification: true });
        expect(callsMatching(/INSERT INTO orders/)).toHaveLength(0);
    });

    test('the order is created for the logged-in user (user_id), never a bare email', async () => {
        world({ verified: true });
        const res = await buy({ include_web_addon: true });
        expect(statusOf(res)).toBe(201);
        const order = callsMatching(/INSERT INTO orders/)[0];
        expect(order.sql).toMatch(/INSERT INTO orders \(user_id,/);
        expect(order.params[0]).toBe(USER_ID);
        // app ₹5000 + website add-on ₹5000
        expect(order.params[1]).toBe('10000.00');
        expect(callsMatching(/INSERT INTO course_orders/)[0].sql).not.toMatch(/email/);
    });
});

// ---------------------------------------------------------------------------
describe('password reset by emailed code', () => {
    const world = ({ user = { id: USER_ID, email: 'tech@example.com', first_name: 'T', last_name: 'K', is_active: true } } = {}) => {
        const otps = otpTable();
        route([
            [USERS_BY_EMAIL, () => ({ rows: user ? [user] : [] })],
            [/SELECT id FROM users WHERE id = \$1 AND is_active = true/, { rows: [{ id: USER_ID }] }],
            ...otps.handlers,
        ]);
        return otps;
    };
    const flush = () => new Promise((r) => setImmediate(r));

    test('a code is emailed for an existing account; the right code sets a hashed password and logs out everywhere', async () => {
        const otps = world();
        const forgotRes = mockRes();
        await forgotPassword(mockReq({ body: { email: 'tech@example.com', method: 'code' } }), forgotRes, jest.fn());
        await flush();
        const challenge = bodyOf(forgotRes).data.challenge_id;
        expect(otps.rows[0]).toMatchObject({ purpose: 'reset_password', user_id: USER_ID });

        const res = mockRes();
        await resetPassword(mockReq({ body: { challenge_id: challenge, code: lastEmailedCode(), password: 'NewSecret9' } }), res, jest.fn());
        expect(statusOf(res)).toBe(200);
        const update = callsMatching(/UPDATE users\s+SET password_hash/)[0];
        expect(bcrypt.compareSync('NewSecret9', update.params[0])).toBe(true);
        expect(update.params[1]).toBe(USER_ID);
        expect(callsMatching(/UPDATE user_sessions SET is_active = false/)[0].params).toEqual([USER_ID]);
    });

    test('an unknown email gets the same answer and a challenge id that never works', async () => {
        world({ user: null });
        const res = mockRes();
        await forgotPassword(mockReq({ body: { email: 'nobody@example.com', method: 'code' } }), res, jest.fn());
        expect(bodyOf(res).data.challenge_id).toMatch(/^[0-9a-f-]{36}$/);
        expect(sendAccountCodeEmail).not.toHaveBeenCalled();

        const reset = mockRes();
        await resetPassword(mockReq({ body: { challenge_id: bodyOf(res).data.challenge_id, code: '123456', password: 'NewSecret9' } }), reset, jest.fn());
        expect(statusOf(reset)).toBe(400);
        expect(callsMatching(/UPDATE users\s+SET password_hash/)).toHaveLength(0);
    });

    test('validation: a reset needs the link token or the code', async () => {
        const errs = async (b) => (await runValidation(resetPasswordValidation, mockReq({ body: b }))).array().map((e) => e.path);
        expect(await errs({ token: 'a'.repeat(64), password: 'NewSecret9' })).toEqual([]);
        expect(await errs({ challenge_id: '00000000-0000-4000-8000-000000000009', code: '123456', password: 'NewSecret9' })).toEqual([]);
        expect(await errs({ challenge_id: '00000000-0000-4000-8000-000000000009', code: '12', password: 'NewSecret9' })).toEqual(['code']);
    });
});

// ---------------------------------------------------------------------------
describe('admin: phone is one-per-account too', () => {
    test('creating a user with a phone another account has shows that account', async () => {
        route([
            [USERS_BY_EMAIL, { rows: [] }],
            [/FROM users WHERE phone = \$1/, { rows: [{ id: OTHER_ID, email: 'owner@example.com', first_name: 'Ravi', last_name: 'K' }] }],
        ]);
        const res = mockRes();
        await createUser(
            mockReq({ body: { email: 'new@example.com', first_name: 'N', last_name: 'U', phone: '+91 98765 43210' } }),
            res,
            jest.fn()
        );
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res)).toMatchObject({ code: 'USER_EXISTS', field: 'phone', data: { existing_user: { id: OTHER_ID } } });
        expect(callsMatching(/INSERT INTO users/)).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
describe('device lock: first app login, device header, first play', () => {
    test('the first app login binds unbound purchases and reports ones held by another phone', async () => {
        const bindings = [{ course_access_id: 'ca-2', device_id_hash: hashDeviceId(PHONE_B), device_model: 'Galaxy A54', id: 'b0', is_active: true }];
        route([
            [/FROM course_access ca\s+JOIN courses c ON c.id = ca.course_id\s+WHERE ca.user_id = \$1/, { rows: [
                { id: 'ca-1', user_id: USER_ID, course_id: 'course-1', course_name: 'ECU Basics' },
                { id: 'ca-2', user_id: USER_ID, course_id: 'course-2', course_name: 'Airbags' },
            ] }],
            [/FROM device_bindings\s+WHERE course_access_id = \$1 AND is_active = true/, (sql, [id]) => ({ rows: bindings.filter((b) => b.course_access_id === id && b.is_active) })],
            [/INSERT INTO device_bindings/, (sql, p) => { bindings.push({ course_access_id: p[0], device_id_hash: p[2], device_model: p[4], is_active: true }); return { rows: [{ bound_at: 'now', device_model: p[4] }] }; }],
        ]);
        const result = await bindAppPurchasesOnLogin(USER_ID, { deviceIdHash: hashDeviceId(PHONE_A), androidIdHash: null, deviceModel: 'Pixel 8' });
        expect(result.bound).toEqual(['course-1']);
        expect(result.refused).toEqual([
            expect.objectContaining({ course_id: 'course-2', bound_device_model: 'Galaxy A54', message: 'This course is activated on another device. Contact support to change device.' }),
        ]);
        expect(bindings.find((b) => b.course_access_id === 'ca-1').device_id_hash).toBe(hashDeviceId(PHONE_A));
        expect(callsMatching(/^COMMIT$/)).toHaveLength(1);
    });

    test('app calls must send the device ID header, and it must be this session\'s device', () => {
        const base = { access: { app_access: true }, client: 'app', binding: { device_id_hash: 'h' }, deviceIdHash: 'h' };
        expect(decideContentAccess({ ...base, deviceHeader: 'missing' })).toMatchObject({ status: 400, code: 'DEVICE_ID_REQUIRED' });
        expect(decideContentAccess({ ...base, deviceHeader: 'mismatch' })).toMatchObject({ status: 403, code: 'DEVICE_MISMATCH' });
        expect(decideContentAccess({ ...base, deviceHeader: 'match' }).allowed).toBe(true);
    });

    test('authenticate compares X-Device-Id with the device the app session logged in from', async () => {
        const token = generateToken({ userId: USER_ID, sessionId: 'sess-1' });
        route([
            [/FROM users WHERE id = \$1/, { rows: [{ id: USER_ID, email: 'tech@example.com', role: 'user', is_active: true }] }],
            [/FROM user_sessions/, { rows: [{ id: 's1', client: 'app', device_id_hash: hashDeviceId(PHONE_A), android_id_hash: null }] }],
        ]);
        const run = async (deviceHeader) => {
            const req = mockReq({ headers: { authorization: `Bearer ${token}`, ...(deviceHeader ? { 'x-device-id': deviceHeader } : {}) } });
            await authenticate(req, mockRes(), jest.fn());
            return req.user.session.deviceHeader;
        };
        expect(await run(PHONE_A)).toBe('match');
        expect(await run(PHONE_B)).toBe('mismatch');
        expect(await run(null)).toBe('missing');
    });

    test('activation without the device header is refused', async () => {
        const res = mockRes();
        await activateCourse(
            mockReq({ params: { id: COURSE_ID }, user: { id: USER_ID, session: { client: 'app', deviceIdHash: hashDeviceId(PHONE_A), deviceHeader: 'missing' } } }),
            res,
            jest.fn()
        );
        expect(statusOf(res)).toBe(400);
        expect(bodyOf(res).code).toBe('DEVICE_ID_REQUIRED');
    });

    test('the first play in the app on an unbound purchase binds this phone and plays', async () => {
        const bindings = [];
        route([
            [/FROM videos v\s+JOIN courses c/, { rows: [{ id: VIDEO_ID, video_url: 'https://www.youtube.com/watch?v=abc123XYZ00', order_index: 1 }] }],
            [/FROM course_access\s+WHERE user_id = \$1 AND course_id = \$2/, { rows: [{ id: ACCESS_ID, user_id: USER_ID, app_access: true, web_access: false }] }],
            [/SELECT device_model FROM user_sessions/, { rows: [{ device_model: 'Pixel 8' }] }],
            [/FROM device_bindings\s+WHERE course_access_id = \$1 AND is_active = true/, () => ({ rows: bindings.filter((b) => b.is_active) })],
            [/INSERT INTO device_bindings/, (sql, p) => { bindings.push({ id: 'b1', device_id_hash: p[2], device_model: p[4], is_active: true }); return { rows: [{ bound_at: 'now', device_model: p[4] }] }; }],
        ]);
        const res = mockRes();
        await authorizePlayback(
            mockReq({
                params: { courseId: COURSE_ID, videoId: VIDEO_ID },
                user: { id: USER_ID, role: 'user', sessionId: 'sess-1', session: { client: 'app', deviceIdHash: hashDeviceId(PHONE_A), androidIdHash: null, deviceHeader: 'match' } },
            }),
            res,
            jest.fn()
        );
        expect(statusOf(res)).toBe(200);
        expect(bindings).toEqual([expect.objectContaining({ device_id_hash: hashDeviceId(PHONE_A), device_model: 'Pixel 8' })]);
    });
});

// ---------------------------------------------------------------------------
describe('compatibility with the Courses app (mobile checklist v2)', () => {
    const PASSWORD = 'Secret123';
    const userRow = {
        id: USER_ID, email: 'tech@example.com', password_hash: bcrypt.hashSync(PASSWORD, 4),
        first_name: 'T', last_name: 'K', role: 'user', is_active: true, user_type: 'student', created_at: '2025-01-01',
    };
    const loginWorld = (purchases, bindings) =>
        route([
            [USERS_BY_EMAIL, matchUsersByEmail([userRow])],
            [/FROM course_access ca\s+JOIN courses c ON c.id = ca.course_id\s+WHERE ca.user_id = \$1/, { rows: purchases }],
            [/FROM device_bindings\s+WHERE course_access_id = \$1 AND is_active = true/, (sql, [id]) => ({ rows: bindings.filter((b) => b.course_access_id === id && b.is_active) })],
            [/INSERT INTO device_bindings/, (sql, p) => { bindings.push({ course_access_id: p[0], device_id_hash: p[2], device_model: p[4], is_active: true }); return { rows: [{ bound_at: 'now', device_model: p[4] }] }; }],
        ]);
    const appLogin = async (deviceId) => {
        const res = mockRes();
        await login(mockReq({ body: { email: 'tech@example.com', password: PASSWORD, device_id: deviceId, device_model: 'Galaxy A54' } }), res, jest.fn());
        return res;
    };
    const heldBy = (accessId, phone) => ({ course_access_id: accessId, device_id_hash: hashDeviceId(phone), device_model: 'Pixel 8', bound_at: '2026-12-01T10:00:00Z', is_active: true, id: `b-${accessId}` });

    test('a second phone holding none of the courses is refused at login, in the app\'s format, and no session is created', async () => {
        loginWorld([{ id: 'ca-1', user_id: USER_ID, course_id: 'course-1', course_name: 'ECU Basics' }], [heldBy('ca-1', PHONE_A)]);
        const res = await appLogin(PHONE_B);
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res)).toMatchObject({
            success: false,
            code: 'DEVICE_MISMATCH',
            error_code: 'DEVICE_LIMIT_EXCEEDED',
            message: 'This course is activated on another device. Contact support to change device.',
            data: { bound_device_model: 'Pixel 8', bound_at: '2026-12-01T10:00:00Z', support_phone: expect.any(String), courses: [{ course_id: 'course-1', course_name: 'ECU Basics' }] },
        });
        expect(bodyOf(res).data.token).toBeUndefined();
        // the phone that owns the course stays logged in
        expect(callsMatching(/INSERT INTO user_sessions/)).toHaveLength(0);
        expect(callsMatching(/UPDATE user_sessions/)).toHaveLength(0);
    });

    test('a second phone that gets at least one course logs in and is told which courses are elsewhere', async () => {
        loginWorld(
            [
                { id: 'ca-1', user_id: USER_ID, course_id: 'course-1', course_name: 'ECU Basics' },
                { id: 'ca-2', user_id: USER_ID, course_id: 'course-2', course_name: 'Airbags' },
            ],
            [heldBy('ca-1', PHONE_A)]
        );
        const res = await appLogin(PHONE_B);
        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.devices.bound).toEqual(['course-2']);
        expect(bodyOf(res).data.devices.refused[0]).toMatchObject({ course_id: 'course-1', bound_device_model: 'Pixel 8' });
        expect(callsMatching(/INSERT INTO user_sessions/)).toHaveLength(1);
    });

    test('an account with no app purchases logs in from any phone', async () => {
        loginWorld([], []);
        expect(statusOf(await appLogin(PHONE_B))).toBe(200);
    });

    test('playback on another device answers in the app\'s format with the support number', async () => {
        process.env.SUPPORT_PHONE = '+91 90000 00000';
        route([
            [/FROM videos v\s+JOIN courses c/, { rows: [{ id: VIDEO_ID, video_url: 'https://www.youtube.com/watch?v=abc123XYZ00', order_index: 1 }] }],
            [/FROM course_access\s+WHERE user_id = \$1 AND course_id = \$2/, { rows: [{ id: ACCESS_ID, user_id: USER_ID, app_access: true, web_access: false }] }],
            [/FROM device_bindings/, { rows: [heldBy(ACCESS_ID, PHONE_A)] }],
        ]);
        const res = mockRes();
        await authorizePlayback(
            mockReq({ params: { courseId: COURSE_ID, videoId: VIDEO_ID }, user: { id: USER_ID, role: 'user', session: { client: 'app', deviceIdHash: hashDeviceId(PHONE_B), deviceHeader: 'match' } } }),
            res,
            jest.fn()
        );
        expect(statusOf(res)).toBe(403);
        expect(bodyOf(res)).toMatchObject({ error_code: 'DEVICE_LIMIT_EXCEEDED', data: { bound_device_model: 'Pixel 8', support_phone: '+91 90000 00000' } });
        delete process.env.SUPPORT_PHONE;
    });

    describe('grace period for app builds without X-Device-Id', () => {
        const token = generateToken({ userId: USER_ID, sessionId: 'sess-1' });
        const headerState = async (deviceHeader) => {
            route([
                [/FROM users WHERE id = \$1/, { rows: [{ id: USER_ID, email: 'tech@example.com', role: 'user', is_active: true }] }],
                [/FROM user_sessions/, { rows: [{ id: 's1', client: 'app', device_id_hash: hashDeviceId(PHONE_A), android_id_hash: null }] }],
            ]);
            const req = mockReq({ headers: { authorization: `Bearer ${token}`, ...(deviceHeader ? { 'x-device-id': deviceHeader } : {}) } });
            await authenticate(req, mockRes(), jest.fn());
            return req.user.session.deviceHeader;
        };
        afterEach(() => delete process.env.DEVICE_HEADER_GRACE_UNTIL);

        test('before the date, a missing header is accepted; a wrong one never is', async () => {
            process.env.DEVICE_HEADER_GRACE_UNTIL = '2999-01-01';
            expect(await headerState(null)).toBe('grace');
            expect(await headerState(PHONE_B)).toBe('mismatch');
            const base = { access: { app_access: true }, client: 'app', binding: { device_id_hash: 'h' }, deviceIdHash: 'h' };
            expect(decideContentAccess({ ...base, deviceHeader: 'grace' }).allowed).toBe(true);
        });

        test('after the date, or when unset, the header is required', async () => {
            process.env.DEVICE_HEADER_GRACE_UNTIL = '2000-01-01';
            expect(await headerState(null)).toBe('missing');
            delete process.env.DEVICE_HEADER_GRACE_UNTIL;
            expect(await headerState(null)).toBe('missing');
        });

        test('activation works without the header during the grace period', async () => {
            route([
                [/FROM course_access\s+WHERE user_id = \$1 AND course_id = \$2/, { rows: [{ id: ACCESS_ID, user_id: USER_ID, app_access: true }] }],
                [/SELECT device_model FROM user_sessions/, { rows: [{ device_model: 'Pixel 8' }] }],
                [/FROM device_bindings/, { rows: [] }],
                [/INSERT INTO device_bindings/, { rows: [{ bound_at: 'now', device_model: 'Pixel 8' }] }],
            ]);
            const res = mockRes();
            await activateCourse(
                mockReq({ params: { id: COURSE_ID }, user: { id: USER_ID, sessionId: 's1', session: { client: 'app', deviceIdHash: hashDeviceId(PHONE_A), deviceHeader: 'grace' } } }),
                res,
                jest.fn()
            );
            expect(statusOf(res)).toBe(201);
        });
    });
});
