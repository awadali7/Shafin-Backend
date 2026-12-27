// In-memory users / sessions / purchases / device audit log behind the mocked
// database, answering the SQL that utils/deviceBinding.js and its callers
// send (not a test file itself). Unique phone per account is enforced like
// the real index (idx_users_bound_device_hash -> error 23505).

const uniqueViolation = () => Object.assign(new Error('duplicate key'), { code: '23505' });

const createAccountWorld = ({
    users = [],
    sessions = [],
    purchases = [],
    resetLimit = '2',
    extraRoutes = [],
} = {}) => {
    const audit = [];
    const sessionsEnded = [];
    const userById = (id) => users.find((u) => u.id === id);
    const deviceRow = (u) => ({
        id: u.id,
        bound_device_id: u.bound_device_id ?? null,
        bound_device_hash: u.bound_device_hash ?? null,
        bound_android_id_hash: u.bound_android_id_hash ?? null,
        bound_device_model: u.bound_device_model ?? null,
        device_bound_at: u.device_bound_at ?? null,
    });
    const activeAppLicence = (userId) =>
        purchases.some((p) => p.user_id === userId && p.is_active !== false && p.app_access);

    const routes = [
        ...extraRoutes,
        [/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/, { rows: [] }],
        // getAccountDevice
        [
            /SELECT id, bound_device_id, bound_device_hash/,
            (sql, [id]) => ({ rows: userById(id) ? [deviceRow(userById(id))] : [] }),
        ],
        // bindAccountDevice
        [
            /UPDATE users\s+SET bound_device_id = \$2, bound_device_hash = \$3/,
            (sql, [id, plain, hash, android, model]) => {
                if (users.some((u) => u.id !== id && u.bound_device_hash === hash)) throw uniqueViolation();
                Object.assign(userById(id), {
                    bound_device_id: plain,
                    bound_device_hash: hash,
                    bound_android_id_hash: android,
                    bound_device_model: model,
                    device_bound_at: '2026-12-27T10:00:00Z',
                });
                return { rows: [], rowCount: 1 };
            },
        ],
        // refreshAccountDevice
        [
            /UPDATE users\s+SET bound_device_id = COALESCE\(bound_device_id, \$2\)/,
            (sql, [id, plain, android, model, hash]) => {
                const u = userById(id);
                if (u && u.bound_device_hash === hash) {
                    u.bound_device_id = u.bound_device_id ?? plain;
                    u.bound_android_id_hash = u.bound_android_id_hash ?? android;
                    u.bound_device_model = model ?? u.bound_device_model;
                }
                return { rows: [] };
            },
        ],
        // unbind
        [
            /UPDATE users\s+SET bound_device_id = NULL/,
            (sql, [id]) => {
                Object.assign(userById(id), {
                    bound_device_id: null,
                    bound_device_hash: null,
                    bound_android_id_hash: null,
                    bound_device_model: null,
                    device_bound_at: null,
                });
                return { rows: [] };
            },
        ],
        // payment grant: plain ID for a legacy-bound phone
        [
            /UPDATE users SET bound_device_id = \$2 WHERE id = \$1 AND bound_device_id IS NULL/,
            (sql, [id, plain]) => {
                const u = userById(id);
                if (!u.bound_device_id) u.bound_device_id = plain;
                return { rows: [] };
            },
        ],
        [
            /FROM users WHERE bound_device_hash = \$1 AND id <> \$2/,
            (sql, [hash, id]) => ({
                rows: users.filter((u) => u.bound_device_hash === hash && u.id !== id).map((u) => ({ id: u.id, email: u.email })),
            }),
        ],
        [/SELECT id FROM users WHERE id = \$1/, (sql, [id]) => ({ rows: userById(id) ? [{ id }] : [] })],
        [
            /FROM course_access\s+WHERE user_id = \$1 AND is_active = true AND app_access = true/,
            (sql, [id]) => ({ rows: activeAppLicence(id) ? [{ '?column?': 1 }] : [] }),
        ],
        [
            /SELECT user_id FROM course_access WHERE id = \$1/,
            (sql, [id]) => ({ rows: purchases.filter((p) => p.id === id).map((p) => ({ user_id: p.user_id })) }),
        ],
        [
            /INSERT INTO device_audit_logs/,
            (sql, p) => {
                audit.push({
                    user_id: p[0],
                    device_id: p[1],
                    device_hash: p[2],
                    android_id_hash: p[3],
                    device_model: p[4],
                    action: p[5],
                    source: p[6],
                    admin_id: p[7],
                    note: p[8],
                    limit_overridden: p[9],
                });
                return { rows: [] };
            },
        ],
        [
            /COUNT\(\*\)::int AS n FROM device_audit_logs/,
            (sql, [id]) => ({ rows: [{ n: audit.filter((a) => a.user_id === id && a.action === 'unbound_by_admin').length }] }),
        ],
        [
            /UPDATE user_sessions SET is_active = false\s+WHERE user_id = \$1 AND client = 'app'/,
            (sql, [id]) => {
                sessionsEnded.push(id);
                sessions.filter((s) => s.user_id === id && s.client === 'app').forEach((s) => { s.is_active = false; });
                return { rows: [] };
            },
        ],
        [
            /FROM user_sessions\s+WHERE user_id = \$1 AND client = 'app' AND device_id_hash = \$2/,
            (sql, [id, hash]) => ({
                rows: sessions
                    .filter((s) => s.user_id === id && s.client === 'app' && s.device_id_hash === hash)
                    .map((s) => ({ android_id_hash: s.android_id_hash ?? null, device_model: s.device_model ?? null })),
            }),
        ],
        [/SELECT device_model FROM user_sessions WHERE session_token/, { rows: [{ device_model: 'Galaxy A54' }] }],
        [/SELECT setting_value FROM site_settings/, { rows: [{ setting_value: resetLimit }] }],
        [/UPDATE device_bindings/, { rows: [] }],
        [/FROM kyc_verifications/, { rows: [{ status: 'verified' }] }],
    ];

    return { users, sessions, purchases, audit, sessionsEnded, routes };
};

module.exports = { createAccountWorld, uniqueViolation };
