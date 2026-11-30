// Password recovery: forgot password, reset link, admin "send reset link",
// and logging in with emails saved before normalization.
jest.mock('../src/config/database', () => {
    const query = jest.fn();
    return {
        query,
        getClient: jest.fn(async () => ({ query, release: jest.fn() })),
    };
});
jest.mock('../src/config/email', () => ({
    sendWelcomeEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendPasswordResetEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendMultipleDeviceWarningEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendAccountSetupEmail: jest.fn(() => Promise.resolve({ success: true })),
}));
jest.mock('../src/controllers/notificationController', () => ({
    createNotification: jest.fn(() => Promise.resolve()),
}));

const bcrypt = require('bcryptjs');
const { query } = require('../src/config/database');
const { sendPasswordResetEmail } = require('../src/config/email');
const {
    forgotPasswordValidation,
    resetPasswordValidation,
} = require('../src/utils/validators');
const { forgotPassword, resetPassword, login } = require('../src/controllers/authController');
const { sendUserPasswordReset } = require('../src/controllers/adminController');
const {
    sha256,
    USERS_BY_EMAIL,
    matchUsersByEmail,
    createQueryRouter,
    mockReq,
    mockRes,
    statusOf,
    bodyOf,
    runValidation,
} = require('./helpers/userDb');

const { route, callsMatching } = createQueryRouter(query);

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ID = '00000000-0000-4000-8000-000000000002';
const TOKEN = 'a'.repeat(64);
const GENERIC = 'If an account exists with this email, a password reset link has been sent';

const account = (overrides = {}) => ({
    id: USER_ID,
    email: 'johndoe@gmail.com',
    first_name: 'John',
    last_name: 'Doe',
    is_active: true,
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
});

describe('forgot password', () => {
    test('emails a 256-bit token, stores only its SHA-256, link lasts 1 hour', async () => {
        route([[USERS_BY_EMAIL, matchUsersByEmail([account()])]]);

        const res = mockRes();
        await forgotPassword(mockReq({ body: { email: 'John.Doe@Gmail.com' } }), res, jest.fn());

        expect(bodyOf(res)).toEqual({ success: true, message: GENERIC });
        expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1);
        const [to, name, token, expiresIn] = sendPasswordResetEmail.mock.calls[0];
        expect(to).toBe('johndoe@gmail.com');
        expect(name).toBe('John Doe');
        expect(token).toMatch(/^[0-9a-f]{64}$/);
        expect(expiresIn).toBe('1 hour');

        // Earlier links for this user are replaced
        expect(callsMatching(/DELETE FROM password_resets WHERE user_id/)[0].params).toEqual([USER_ID]);
        const insert = callsMatching(/INSERT INTO password_resets/)[0];
        expect(insert.sql).toMatch(/token_hash/);
        expect(insert.params).toEqual([USER_ID, sha256(token), 1]);
        expect(insert.params).not.toContain(token);
    });

    test('unknown email: same answer, nothing stored or sent', async () => {
        route([[USERS_BY_EMAIL, { rows: [] }]]);

        const res = mockRes();
        await forgotPassword(mockReq({ body: { email: 'nobody@example.com' } }), res, jest.fn());

        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res)).toEqual({ success: true, message: GENERIC });
        expect(callsMatching(/password_resets/)).toHaveLength(0);
        expect(sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    test('deactivated account: same answer, no link sent', async () => {
        route([[USERS_BY_EMAIL, matchUsersByEmail([account({ is_active: false })])]]);

        const res = mockRes();
        await forgotPassword(mockReq({ body: { email: 'johndoe@gmail.com' } }), res, jest.fn());

        expect(bodyOf(res)).toEqual({ success: true, message: GENERIC });
        expect(sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    test('a failing mail server does not change the answer', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        sendPasswordResetEmail.mockRejectedValueOnce(new Error('SMTP down'));
        route([[USERS_BY_EMAIL, matchUsersByEmail([account()])]]);

        const res = mockRes();
        const next = jest.fn();
        await forgotPassword(mockReq({ body: { email: 'johndoe@gmail.com' } }), res, next);
        await new Promise((r) => setImmediate(r));

        expect(next).not.toHaveBeenCalled();
        expect(bodyOf(res)).toEqual({ success: true, message: GENERIC });
        spy.mockRestore();
    });

    test('validation rejects a malformed email', async () => {
        const result = await runValidation(forgotPasswordValidation, mockReq({ body: { email: 'john@' } }));
        expect(result.isEmpty()).toBe(false);
    });
});

describe('reset password with the emailed link', () => {
    const validLink = [
        /FROM password_resets pr/,
        (sql, [hash]) => ({ rows: hash === sha256(TOKEN) ? [{ id: 'pr-1', user_id: USER_ID }] : [] }),
    ];

    test('sets a hashed password, uses up every link and logs the user out everywhere', async () => {
        route([validLink]);

        const res = mockRes();
        await resetPassword(mockReq({ body: { token: TOKEN, password: 'NewSecret9' } }), res, jest.fn());

        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).success).toBe(true);

        const update = callsMatching(/UPDATE users\s+SET password_hash/)[0];
        expect(update.params[1]).toBe(USER_ID);
        expect(update.params[0]).not.toBe('NewSecret9');
        expect(bcrypt.compareSync('NewSecret9', update.params[0])).toBe(true);

        expect(callsMatching(/UPDATE password_resets SET used = true WHERE user_id/)[0].params).toEqual([USER_ID]);
        expect(callsMatching(/UPDATE user_sessions SET is_active = false/)[0].params).toEqual([USER_ID]);
        expect(callsMatching(/^COMMIT$/)).toHaveLength(1);
    });

    test('the token is looked up by its hash, and must be unused, unexpired and for an active account', async () => {
        route([validLink]);

        await resetPassword(mockReq({ body: { token: TOKEN, password: 'NewSecret9' } }), mockRes(), jest.fn());

        const lookup = callsMatching(/FROM password_resets pr/)[0];
        expect(lookup.params).toEqual([sha256(TOKEN)]);
        expect(lookup.sql).toMatch(/pr\.used = false/);
        expect(lookup.sql).toMatch(/pr\.expires_at > NOW\(\)/);
        expect(lookup.sql).toMatch(/u\.is_active = true/);
    });

    test('an expired, used or unknown link is rejected and the password is untouched', async () => {
        route([validLink]);

        const res = mockRes();
        await resetPassword(mockReq({ body: { token: 'b'.repeat(64), password: 'NewSecret9' } }), res, jest.fn());

        expect(statusOf(res)).toBe(400);
        expect(bodyOf(res).message).toMatch(/invalid or has expired/);
        expect(callsMatching(/UPDATE users/)).toHaveLength(0);
        expect(callsMatching(/UPDATE user_sessions/)).toHaveLength(0);
        expect(callsMatching(/^ROLLBACK$/)).toHaveLength(1);
    });

    test('validation rejects weak passwords and a missing token', async () => {
        const errors = async (body) =>
            (await runValidation(resetPasswordValidation, mockReq({ body }))).array().map((e) => e.path);

        expect(await errors({ token: TOKEN, password: 'Short1' })).toEqual(['password']);
        expect(await errors({ token: TOKEN, password: 'nouppercase1' })).toEqual(['password']);
        expect(await errors({ token: TOKEN, password: 'NoDigitsHere' })).toEqual(['password']);
        expect(await errors({ password: 'NewSecret9' })).toEqual(['challenge_id', 'code']);
        expect(await errors({ token: TOKEN, password: 'NewSecret9' })).toEqual([]);
    });
});

describe('admin: send password reset link', () => {
    const byId = (row) => [/SELECT id, email, first_name, last_name, is_active FROM users WHERE id/, { rows: row ? [row] : [] }];

    test('emails a 24-hour link; only its hash is stored and nothing is shown to the admin', async () => {
        route([byId(account())]);

        const res = mockRes();
        await sendUserPasswordReset(mockReq({ params: { id: USER_ID } }), res, jest.fn());

        expect(statusOf(res)).toBe(200);
        const [to, , token, expiresIn] = sendPasswordResetEmail.mock.calls[0];
        expect(to).toBe('johndoe@gmail.com');
        expect(expiresIn).toBe('24 hours');
        expect(callsMatching(/INSERT INTO password_resets/)[0].params).toEqual([USER_ID, sha256(token), 24]);
        expect(JSON.stringify(bodyOf(res))).not.toContain(token);
    });

    test('unknown user: 404; deactivated user: 400', async () => {
        route([byId(null)]);
        const missing = mockRes();
        await sendUserPasswordReset(mockReq({ params: { id: USER_ID } }), missing, jest.fn());
        expect(statusOf(missing)).toBe(404);

        route([byId(account({ is_active: false }))]);
        const inactive = mockRes();
        await sendUserPasswordReset(mockReq({ params: { id: USER_ID } }), inactive, jest.fn());
        expect(statusOf(inactive)).toBe(400);
        expect(sendPasswordResetEmail).not.toHaveBeenCalled();
    });

    test('tells the admin when the email could not be sent', async () => {
        sendPasswordResetEmail.mockResolvedValueOnce({ success: false, error: 'Invalid login' });
        route([byId(account())]);

        const res = mockRes();
        await sendUserPasswordReset(mockReq({ params: { id: USER_ID } }), res, jest.fn());

        expect(statusOf(res)).toBe(502);
        expect(bodyOf(res).code).toBe('EMAIL_NOT_SENT');
    });
});

describe('login with emails saved before normalization', () => {
    const PASSWORD = 'Secret123';
    const HASH = bcrypt.hashSync(PASSWORD, 4);
    const OTHER_HASH = bcrypt.hashSync('Different9', 4);
    const loginRow = (overrides) => ({
        ...account(),
        password_hash: HASH,
        role: 'user',
        user_type: null,
        created_at: '2025-01-01',
        ...overrides,
    });

    test('an admin-created "John.Doe@gmail.com" can log in by typing it the same way', async () => {
        route([[USERS_BY_EMAIL, matchUsersByEmail([loginRow({ email: 'John.Doe@gmail.com' })])]]);

        const res = mockRes();
        await login(mockReq({ body: { email: 'John.Doe@gmail.com', password: PASSWORD } }), res, jest.fn());

        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.user.id).toBe(USER_ID);
    });

    test('when two rows share an inbox, the one whose password matches is used', async () => {
        route([
            [
                USERS_BY_EMAIL,
                matchUsersByEmail([
                    loginRow({ email: 'johndoe@gmail.com', password_hash: OTHER_HASH }),
                    loginRow({ id: OTHER_ID, email: 'John.Doe@gmail.com' }),
                ]),
            ],
        ]);

        const res = mockRes();
        await login(mockReq({ body: { email: 'John.Doe@gmail.com', password: PASSWORD } }), res, jest.fn());

        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data.user.id).toBe(OTHER_ID);
    });

    test('a deactivated account is only revealed after the right password', async () => {
        route([[USERS_BY_EMAIL, matchUsersByEmail([loginRow({ is_active: false })])]]);

        const wrong = mockRes();
        await login(mockReq({ body: { email: 'johndoe@gmail.com', password: 'Nope12345' } }), wrong, jest.fn());
        expect(bodyOf(wrong).message).toBe('Invalid email or password');

        const right = mockRes();
        await login(mockReq({ body: { email: 'johndoe@gmail.com', password: PASSWORD } }), right, jest.fn());
        expect(statusOf(right)).toBe(401);
        expect(bodyOf(right).message).toBe('Account is deactivated');
    });
});
