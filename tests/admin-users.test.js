// Duplicate emails, admin user creation and enroll-by-email.
// Mock DB and side-effect modules before requiring the controllers.
jest.mock('../src/config/database', () => {
    const query = jest.fn();
    return {
        query,
        // Transactions run through the same mocked query()
        getClient: jest.fn(async () => ({ query, release: jest.fn() })),
    };
});
jest.mock('../src/config/email', () => ({
    sendPasswordResetEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendAccountSetupEmail: jest.fn(() => Promise.resolve({ success: true })),
    sendCourseAccessApprovedEmail: jest.fn(() => Promise.resolve({ success: true })),
}));
jest.mock('../src/controllers/notificationController', () => ({
    createNotification: jest.fn(() => Promise.resolve()),
}));

const bcrypt = require('bcryptjs');
const { query } = require('../src/config/database');
const {
    sendAccountSetupEmail,
    sendCourseAccessApprovedEmail,
} = require('../src/config/email');
const { canonicalEmail, findUsersByEmail } = require('../src/utils/userEmail');
const { planEmailFixes } = require('../src/utils/auditUserEmails');
const {
    adminCreateUserValidation,
    adminUpdateUserValidation,
    grantCourseAccessValidation,
} = require('../src/utils/validators');
const {
    getAllUsers,
    createUser,
    updateUser,
    deleteUser,
} = require('../src/controllers/adminController');
const { grantCourseAccess } = require('../src/controllers/courseController');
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
    uniqueViolation,
    foreignKeyViolation,
} = require('./helpers/userDb');

const { route, callsMatching } = createQueryRouter(query);

const ADMIN = { id: '00000000-0000-4000-8000-0000000000ad', role: 'admin' };
const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_ID = '00000000-0000-4000-8000-000000000002';
const NEW_ID = '00000000-0000-4000-8000-000000000003';
const COURSE_ID = '00000000-0000-4000-8000-0000000000c1';

const user = (overrides = {}) => ({
    id: USER_ID,
    email: 'johndoe@gmail.com',
    first_name: 'John',
    last_name: 'Doe',
    role: 'user',
    is_active: true,
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
});

beforeEach(() => {
    jest.clearAllMocks();
});

describe('canonicalEmail (one stored form for users.email)', () => {
    test('Gmail ignores case, dots and +tags, like register always did', () => {
        expect(canonicalEmail('John.Doe+course@Gmail.com')).toBe('johndoe@gmail.com');
        expect(canonicalEmail('  JOHN.DOE@googlemail.com ')).toBe('johndoe@gmail.com');
    });

    test('other providers are lowercased and keep their dots', () => {
        expect(canonicalEmail('Anu.M@Outlook.com')).toBe('anu.m@outlook.com');
        expect(canonicalEmail('Ravi@Yahoo.com')).toBe('ravi@yahoo.com');
    });

    test('anything that is not an email is rejected', () => {
        expect(canonicalEmail('not-an-email')).toBeNull();
        expect(canonicalEmail('')).toBeNull();
        expect(canonicalEmail(undefined)).toBeNull();
        expect(canonicalEmail(42)).toBeNull();
    });

    test('lookups match the stored form and the address as typed', async () => {
        route([[USERS_BY_EMAIL, { rows: [] }]]);
        await findUsersByEmail(query, ' John.Doe@Gmail.com ');
        expect(callsMatching(USERS_BY_EMAIL)[0].params).toEqual([
            'johndoe@gmail.com',
            'john.doe@gmail.com',
        ]);
    });
});

describe('admin create user: duplicate emails', () => {
    test('an email typed with other case or Gmail dots is a duplicate, and the existing user is returned', async () => {
        const table = [user()];
        route([[USERS_BY_EMAIL, matchUsersByEmail(table)]]);

        const res = mockRes();
        await createUser(
            mockReq({
                body: {
                    email: 'John.Doe@Gmail.com',
                    first_name: 'John',
                    last_name: 'Doe',
                    password: 'Secret123',
                },
            }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res)).toMatchObject({
            success: false,
            code: 'USER_EXISTS',
            data: { existing_user: { id: USER_ID, email: 'johndoe@gmail.com' } },
        });
        expect(bodyOf(res).message).toContain('johndoe@gmail.com');
        expect(callsMatching(/INSERT INTO users/)).toHaveLength(0);
    });

    test('an older row saved exactly as typed (not normalized) is still found', async () => {
        const table = [user({ email: 'John.Doe@gmail.com' })];
        route([[USERS_BY_EMAIL, matchUsersByEmail(table)]]);

        const res = mockRes();
        await createUser(
            mockReq({
                body: {
                    email: 'john.doe@gmail.com',
                    first_name: 'John',
                    last_name: 'Doe',
                    password: 'Secret123',
                },
            }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).data.existing_user.id).toBe(USER_ID);
    });

    test('two creates racing: the unique violation is reported as the existing user', async () => {
        const table = [];
        route([
            [USERS_BY_EMAIL, matchUsersByEmail(table)],
            [
                /INSERT INTO users/,
                () => {
                    table.push(user());
                    throw uniqueViolation();
                },
            ],
        ]);

        const res = mockRes();
        const next = jest.fn();
        await createUser(
            mockReq({
                body: {
                    email: 'johndoe@gmail.com',
                    first_name: 'John',
                    last_name: 'Doe',
                    password: 'Secret123',
                },
            }),
            res,
            next
        );

        expect(next).not.toHaveBeenCalled();
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res).code).toBe('USER_EXISTS');
    });
});

describe('admin create user: how the password is set', () => {
    test('stores the canonical email and a bcrypt hash, never the password itself', async () => {
        route([
            [USERS_BY_EMAIL, { rows: [] }],
            [/INSERT INTO users/, (sql, p) => ({ rows: [user({ id: NEW_ID, email: p[0] })] })],
        ]);

        const res = mockRes();
        await createUser(
            mockReq({
                body: {
                    email: 'Priya.Nair@Gmail.com',
                    first_name: 'Priya',
                    last_name: 'Nair',
                    password: 'Secret123',
                    role: 'user',
                },
            }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(201);
        const insert = callsMatching(/INSERT INTO users/)[0];
        const [email, hash, , , role, emailVerified] = insert.params;
        expect(email).toBe('priyanair@gmail.com');
        expect(hash).not.toBe('Secret123');
        expect(bcrypt.compareSync('Secret123', hash)).toBe(true);
        expect(role).toBe('user');
        expect(emailVerified).toBe(true);
        // The hash is never sent back to the admin UI
        expect(insert.sql).not.toMatch(/RETURNING[\s\S]*password_hash/);
        expect(sendAccountSetupEmail).not.toHaveBeenCalled();
    });

    test('without a password: unusable hash, and a set-password link is emailed (only its hash is stored)', async () => {
        route([
            [USERS_BY_EMAIL, { rows: [] }],
            [/INSERT INTO users/, (sql, p) => ({ rows: [user({ id: NEW_ID, email: p[0] })] })],
        ]);

        const res = mockRes();
        await createUser(
            mockReq({
                body: { email: 'new.person@gmail.com', first_name: 'New', last_name: 'Person', password: '' },
            }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(201);
        expect(bodyOf(res).setup_email_sent).toBe(true);

        const [, hash, , , , emailVerified] = callsMatching(/INSERT INTO users/)[0].params;
        expect(hash).toMatch(/^\$2[aby]\$12\$/);
        expect(emailVerified).toBe(false);

        expect(sendAccountSetupEmail).toHaveBeenCalledTimes(1);
        const [to, , token] = sendAccountSetupEmail.mock.calls[0];
        expect(to).toBe('newperson@gmail.com');
        expect(token).toMatch(/^[0-9a-f]{64}$/);

        const tokenInsert = callsMatching(/INSERT INTO password_resets/)[0];
        expect(tokenInsert.params).toEqual([NEW_ID, sha256(token), 72]);
        expect(tokenInsert.params).not.toContain(token);
    });

    test('says so when the set-password email could not be sent', async () => {
        sendAccountSetupEmail.mockResolvedValueOnce({ success: false, error: 'SMTP down' });
        route([
            [USERS_BY_EMAIL, { rows: [] }],
            [/INSERT INTO users/, (sql, p) => ({ rows: [user({ id: NEW_ID, email: p[0] })] })],
        ]);

        const res = mockRes();
        await createUser(
            mockReq({ body: { email: 'a@example.com', first_name: 'A', last_name: 'B' } }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(201);
        expect(bodyOf(res).setup_email_sent).toBe(false);
        expect(bodyOf(res).message).toMatch(/could not be sent/);
    });
});

describe('admin user validation', () => {
    const errorsFor = async (chains, body, params = {}) =>
        (await runValidation(chains, mockReq({ body, params }))).array().map((e) => e.path);

    test('create: bad email, weak password and unknown role are rejected', async () => {
        expect(
            await errorsFor(adminCreateUserValidation, {
                email: 'nope',
                first_name: 'A',
                last_name: 'B',
                password: 'weakpass',
                role: 'superuser',
            })
        ).toEqual(expect.arrayContaining(['email', 'password', 'role']));
    });

    test('create: a blank password is allowed (the user sets their own); one-letter surnames are fine', async () => {
        expect(
            await errorsFor(adminCreateUserValidation, {
                email: 'ravi@example.com',
                first_name: 'Ravi',
                last_name: 'K',
                password: '',
            })
        ).toEqual([]);
    });

    test('create: passwords need 8+ characters with upper, lower and a number', async () => {
        const body = { email: 'a@example.com', first_name: 'A', last_name: 'B' };
        expect(await errorsFor(adminCreateUserValidation, { ...body, password: 'Short1' })).toEqual(['password']);
        expect(await errorsFor(adminCreateUserValidation, { ...body, password: 'alllower123' })).toEqual(['password']);
        expect(await errorsFor(adminCreateUserValidation, { ...body, password: 'Longer123' })).toEqual([]);
    });

    test('update: id must be a UUID and is_active a boolean', async () => {
        expect(
            await errorsFor(adminUpdateUserValidation, { is_active: 'maybe' }, { id: 'abc' })
        ).toEqual(expect.arrayContaining(['id', 'is_active']));
    });
});

describe('admin update user', () => {
    test('changing to an email another user has (in any form) returns that user', async () => {
        const table = [user(), user({ id: OTHER_ID, email: 'priya@example.com', first_name: 'Priya' })];
        route([
            [/SELECT id, email FROM users WHERE id = \$1/, { rows: [table[1]] }],
            [USERS_BY_EMAIL, matchUsersByEmail(table)],
        ]);

        const res = mockRes();
        await updateUser(
            mockReq({ params: { id: OTHER_ID }, body: { email: 'John.Doe@gmail.com' } }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res)).toMatchObject({ code: 'USER_EXISTS', data: { existing_user: { id: USER_ID } } });
        expect(callsMatching(/UPDATE users/)).toHaveLength(0);
    });

    test('the same address in another form is not a change', async () => {
        route([
            [/SELECT id, email FROM users WHERE id = \$1/, { rows: [user()] }],
            [/UPDATE users/, { rows: [user()] }],
        ]);

        const res = mockRes();
        await updateUser(
            mockReq({ params: { id: USER_ID }, body: { email: 'John.Doe@Gmail.com', first_name: 'John' } }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(200);
        expect(callsMatching(/UPDATE users/)[0].sql).not.toMatch(/email =/);
    });

    test('a new password is hashed and logs the user out everywhere', async () => {
        route([
            [/SELECT id, email FROM users WHERE id = \$1/, { rows: [user()] }],
            [/UPDATE users\s+SET/, { rows: [user()] }],
        ]);

        const res = mockRes();
        await updateUser(
            mockReq({ params: { id: USER_ID }, body: { password: 'NewSecret9' } }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(200);
        const update = callsMatching(/UPDATE users\s+SET/)[0];
        expect(update.params).not.toContain('NewSecret9');
        expect(bcrypt.compareSync('NewSecret9', update.params[0])).toBe(true);
        expect(callsMatching(/UPDATE user_sessions SET is_active = false/)[0].params).toEqual([USER_ID]);
        expect(bodyOf(res).message).toMatch(/logged out/);
    });
});

describe('admin delete user', () => {
    test('a user still referenced by admin history gets a clear message, not a database error', async () => {
        route([
            [/SELECT id, role FROM users/, { rows: [user({ role: 'admin' })] }],
            [/DELETE FROM users/, () => { throw foreignKeyViolation(); }],
        ]);

        const res = mockRes();
        const next = jest.fn();
        await deleteUser(mockReq({ params: { id: USER_ID }, user: ADMIN }), res, next);

        expect(next).not.toHaveBeenCalled();
        expect(statusOf(res)).toBe(409);
        expect(bodyOf(res)).toMatchObject({ code: 'USER_HAS_HISTORY' });
        expect(bodyOf(res).message).toMatch(/Deactivate/);
    });
});

describe('admin users list', () => {
    test('searches the server, caps the page size and finds the stored form of a typed address', async () => {
        route([
            [/COUNT\(\*\) AS count_all/, { rows: [{ count_all: '3', count_admin: '1', count_student_kyc: '0', count_business_kyc: '0', count_both_kyc: '0' }] }],
            [/COUNT\(\*\) AS total/, { rows: [{ total: '1' }] }],
            [/ORDER BY u\.created_at DESC/, { rows: [user()] }],
        ]);

        const res = mockRes();
        await getAllUsers(
            mockReq({ query: { search: 'John.Doe@Gmail.com', limit: '500', page: '1' } }),
            res,
            jest.fn()
        );

        const list = callsMatching(/ORDER BY u\.created_at DESC/)[0];
        expect(list.sql).toMatch(/u\.email = \$2/);
        expect(list.params).toEqual(['%John.Doe@Gmail.com%', 'johndoe@gmail.com', 100, 0]);
        expect(bodyOf(res).data.pagination).toMatchObject({ page: 1, limit: 100, total: 1 });
        expect(bodyOf(res).data.counts).toEqual({ all: 3, admin: 1, student_kyc: 0, business_kyc: 0, both_kyc: 0 });
    });
});

describe('enroll in a course by email', () => {
    const course = { id: COURSE_ID, name: 'ECU Repair Basics' };
    const grantBody = {
        access_start: '2026-12-01T00:00:00.000Z',
        access_end: '2027-06-01T23:59:59.999Z',
    };
    const baseRoutes = (table) => [
        [/SELECT id, name FROM courses/, { rows: [course] }],
        [USERS_BY_EMAIL, matchUsersByEmail(table)],
        [/SELECT id FROM course_access/, { rows: [] }],
        [/INSERT INTO course_access/, { rows: [{ id: 'ca-1', ...grantBody }] }],
    ];

    test('an email that has an account (typed with dots/capitals) links to that account', async () => {
        const table = [user()];
        route(baseRoutes(table));

        const res = mockRes();
        await grantCourseAccess(
            mockReq({ params: { id: COURSE_ID }, user: ADMIN, body: { ...grantBody, email: 'John.Doe@Gmail.com' } }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data).toMatchObject({ user_created: false, user: { id: USER_ID } });
        expect(callsMatching(/INSERT INTO users/)).toHaveLength(0);
        expect(callsMatching(/INSERT INTO course_access/)[0].params[0]).toBe(USER_ID);
        expect(sendCourseAccessApprovedEmail).toHaveBeenCalled();
        expect(sendAccountSetupEmail).not.toHaveBeenCalled();
    });

    test('an email with no account creates the user first, grants access, and emails a set-password link', async () => {
        const table = [];
        route([
            ...baseRoutes(table),
            [/INSERT INTO users/, (sql, p) => ({ rows: [{ id: NEW_ID, email: p[0], first_name: p[2], last_name: p[3] }] })],
        ]);

        const res = mockRes();
        await grantCourseAccess(
            mockReq({
                params: { id: COURSE_ID },
                user: ADMIN,
                body: { ...grantBody, email: 'Meera.S@Gmail.com', first_name: 'Meera', last_name: 'S' },
            }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(200);
        expect(bodyOf(res).data).toMatchObject({ user_created: true, setup_email_sent: true });

        const [email, hash, first, last] = callsMatching(/INSERT INTO users/)[0].params;
        expect(email).toBe('meeras@gmail.com');
        expect(hash).toMatch(/^\$2[aby]\$12\$/);
        expect([first, last]).toEqual(['Meera', 'S']);
        expect(callsMatching(/INSERT INTO course_access/)[0].params[0]).toBe(NEW_ID);
        expect(callsMatching(/^COMMIT$/)).toHaveLength(1);

        const [to, , token, courseName] = sendAccountSetupEmail.mock.calls[0];
        expect(to).toBe('meeras@gmail.com');
        expect(courseName).toBe('ECU Repair Basics');
        expect(callsMatching(/INSERT INTO password_resets/)[0].params).toEqual([NEW_ID, sha256(token), 72]);
    });

    test('an email with no account and no name asks for the name and never says "exists"', async () => {
        route(baseRoutes([]));

        const res = mockRes();
        await grantCourseAccess(
            mockReq({ params: { id: COURSE_ID }, user: ADMIN, body: { ...grantBody, email: 'nobody@example.com' } }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(404);
        expect(bodyOf(res).code).toBe('USER_NOT_FOUND');
        expect(bodyOf(res).message).not.toMatch(/already exists/i);
        expect(callsMatching(/^ROLLBACK$/)).toHaveLength(1);
        expect(callsMatching(/INSERT INTO (users|course_access)/)).toHaveLength(0);
    });

    test('someone who already has access gets a clear message', async () => {
        const table = [user()];
        route([
            [/SELECT id FROM course_access/, { rows: [{ id: 'ca-0' }] }],
            ...baseRoutes(table),
        ]);

        const res = mockRes();
        await grantCourseAccess(
            mockReq({ params: { id: COURSE_ID }, user: ADMIN, body: { ...grantBody, email: 'johndoe@gmail.com' } }),
            res,
            jest.fn()
        );

        expect(statusOf(res)).toBe(400);
        expect(bodyOf(res)).toMatchObject({ code: 'ALREADY_HAS_ACCESS' });
        expect(bodyOf(res).message).toContain('johndoe@gmail.com');
    });

    test('validation needs a user or an email', async () => {
        const result = await runValidation(
            grantCourseAccessValidation,
            mockReq({ params: { id: COURSE_ID }, body: { ...grantBody } })
        );
        expect(result.array().map((e) => e.msg)).toContain('Select a user or enter an email address');
    });
});

describe('email audit plan (orphans and split accounts)', () => {
    test('rewrites only rows that do not collide; collisions and invalid rows are reported', () => {
        const plan = planEmailFixes([
            { id: '1', email: 'johndoe@gmail.com' },
            { id: '2', email: 'John.Doe@gmail.com' }, // same inbox as 1
            { id: '3', email: 'Ravi@Yahoo.com' }, // safe to lowercase
            { id: '4', email: 'anu.m@outlook.com' }, // already canonical
            { id: '5', email: 'not an email' },
        ]);

        expect(plan.rewrites).toEqual([{ id: '3', from: 'Ravi@Yahoo.com', to: 'ravi@yahoo.com' }]);
        expect(plan.collisions).toEqual([
            { canonical: 'johndoe@gmail.com', users: [{ id: '1', email: 'johndoe@gmail.com' }, { id: '2', email: 'John.Doe@gmail.com' }] },
        ]);
        expect(plan.invalid).toEqual([{ id: '5', email: 'not an email' }]);
    });
});
