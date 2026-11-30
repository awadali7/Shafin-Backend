// Shared helpers for tests that mock config/database (not a test file itself)
const crypto = require('crypto');
const { validationResult } = require('express-validator');

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

// The WHERE clause of findUsersByEmail (src/utils/userEmail.js)
const USERS_BY_EMAIL = /FROM users\s+WHERE email = \$1 OR LOWER\(email\) = \$1 OR LOWER\(email\) = \$2/;

// Answers that query from an in-memory users table, the way Postgres would
const matchUsersByEmail = (table) => (sql, [canonical, typed]) => ({
    rows: table
        .filter(
            (u) =>
                u.email === canonical ||
                u.email.toLowerCase() === canonical ||
                u.email.toLowerCase() === typed
        )
        .sort((a, b) => Number(b.email === canonical) - Number(a.email === canonical)),
});

// Route mocked query() calls by SQL text (first matching pattern wins) and
// record every call so tests can assert on what was written.
const createQueryRouter = (query) => {
    const calls = [];
    const route = (routes) => {
        calls.length = 0;
        query.mockReset();
        query.mockImplementation(async (sql, params = []) => {
            calls.push({ sql, params });
            for (const [pattern, handler] of routes) {
                if (pattern.test(sql)) {
                    return typeof handler === 'function' ? handler(sql, params) : handler;
                }
            }
            return { rows: [], rowCount: 0 };
        });
    };
    const callsMatching = (pattern) => calls.filter((c) => pattern.test(c.sql));
    return { route, callsMatching, calls };
};

const mockReq = ({ body = {}, params = {}, query = {}, user, headers = {} } = {}) => ({
    body,
    params,
    query,
    user,
    headers: { 'user-agent': 'jest', ...headers },
    cookies: {},
    ip: '10.0.0.1',
    connection: { remoteAddress: '10.0.0.1' },
});

const mockRes = () => {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
};

// Status the handler answered with (200 when it never called res.status)
const statusOf = (res) => (res.status.mock.calls.length ? res.status.mock.calls[0][0] : 200);
const bodyOf = (res) => res.json.mock.calls[0][0];

// Run express-validator chains the way the route would
const runValidation = async (chains, req) => {
    for (const chain of chains) {
        await chain.run(req);
    }
    return validationResult(req);
};

const uniqueViolation = () => Object.assign(new Error('duplicate key'), { code: '23505' });
const foreignKeyViolation = () => Object.assign(new Error('fk violation'), { code: '23503' });

module.exports = {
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
};
