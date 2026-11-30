#!/usr/bin/env node
/**
 * Audit website account emails (users.email).
 *
 *   npm run audit:emails              report only, changes nothing
 *   npm run audit:emails -- --apply   also rewrite safe rows to canonical form
 *
 * Reports:
 *  - rows not stored in the canonical form (utils/userEmail.js), e.g.
 *    "John.Doe@gmail.com" saved by the old admin form. These can't log in,
 *    because login looks up "johndoe@gmail.com".
 *  - collisions: two or more accounts for the same inbox. Never changed
 *    automatically; each is listed with its course access, orders and last
 *    login so an admin can decide which account to keep.
 *  - enrolment/order rows whose user no longer exists (expected 0: they are
 *    foreign keys with ON DELETE CASCADE).
 *
 * --apply rewrites only rows that don't collide. Afterwards run
 * migrations/user_accounts_email_phone_otp.sql (unique email + phone).
 */
require("dotenv").config();
const { canonicalEmail } = require("./userEmail");

/**
 * Pure planning step (unit tested): what to rewrite, what collides, what's
 * not an email at all.
 * @param {{id: string, email: string}[]} users
 */
const planEmailFixes = (users) => {
    const groups = new Map();
    const invalid = [];

    for (const user of users) {
        const canonical = canonicalEmail(user.email);
        if (!canonical) {
            invalid.push(user);
            continue;
        }
        if (!groups.has(canonical)) groups.set(canonical, []);
        groups.get(canonical).push(user);
    }

    const collisions = [];
    const rewrites = [];
    for (const [canonical, rows] of groups) {
        if (rows.length > 1) {
            collisions.push({ canonical, users: rows });
        } else if (rows[0].email !== canonical) {
            rewrites.push({ id: rows[0].id, from: rows[0].email, to: canonical });
        }
    }

    return { invalid, collisions, rewrites };
};

// user_id columns that should always point at an existing user
const ORPHAN_CHECKS = [
    "course_access",
    "course_requests",
    "video_progress",
    "orders",
    "product_entitlements",
    "product_extra_info_access",
    "digital_file_access",
];

const main = async () => {
    const apply = process.argv.includes("--apply");
    const { pool, query, getClient } = require("../config/database");

    try {
        const { rows: users } = await query(
            `SELECT u.id, u.email, u.role, u.created_at, u.last_login_at,
                    (SELECT COUNT(*) FROM course_access ca
                      WHERE ca.user_id = u.id AND ca.is_active = true
                        AND ca.access_end > NOW())::int AS active_courses,
                    (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id)::int AS orders
             FROM users u
             ORDER BY u.created_at`
        );
        const plan = planEmailFixes(users);

        console.log(`\nUsers checked: ${users.length}\n`);

        console.log(
            `Stored in a non-canonical form (safe to rewrite): ${plan.rewrites.length}`
        );
        for (const r of plan.rewrites) {
            console.log(`  ${r.from}  ->  ${r.to}`);
        }

        console.log(
            `\nCollisions (same inbox, several accounts; decide by hand): ${plan.collisions.length}`
        );
        for (const c of plan.collisions) {
            console.log(`  ${c.canonical}`);
            for (const u of c.users) {
                const lastLogin = u.last_login_at
                    ? new Date(u.last_login_at).toISOString().slice(0, 10)
                    : "never";
                console.log(
                    `    - ${u.email}  id=${u.id}  role=${u.role}  created=${new Date(u.created_at).toISOString().slice(0, 10)}  last login=${lastLogin}  active courses=${u.active_courses}  orders=${u.orders}`
                );
            }
        }

        console.log(`\nNot a valid email address: ${plan.invalid.length}`);
        for (const u of plan.invalid) {
            console.log(`  "${u.email}"  id=${u.id}`);
        }

        console.log("\nRows whose user no longer exists (expected 0):");
        for (const table of ORPHAN_CHECKS) {
            try {
                const { rows } = await query(
                    `SELECT COUNT(*)::int AS n FROM ${table} t
                     WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = t.user_id)`
                );
                console.log(`  ${table}: ${rows[0].n}`);
            } catch (error) {
                console.log(`  ${table}: skipped (${error.message})`);
            }
        }

        if (!apply) {
            console.log(
                "\nReport only. Run with --apply to rewrite the safe rows above."
            );
            return;
        }

        if (plan.rewrites.length === 0) {
            console.log("\nNothing to rewrite.");
            return;
        }

        const client = await getClient();
        try {
            await client.query("BEGIN");
            for (const r of plan.rewrites) {
                await client.query(
                    `UPDATE users SET email = $1, updated_at = CURRENT_TIMESTAMP
                     WHERE id = $2 AND email = $3`,
                    [r.to, r.id, r.from]
                );
            }
            await client.query("COMMIT");
            console.log(`\nRewrote ${plan.rewrites.length} email(s).`);
        } catch (error) {
            await client.query("ROLLBACK");
            throw error;
        } finally {
            client.release();
        }

        if (plan.collisions.length === 0) {
            console.log(
                "No collisions left: run migrations/user_accounts_email_phone_otp.sql next."
            );
        }
    } finally {
        await pool.end();
    }
};

if (require.main === module) {
    main().catch((error) => {
        console.error("Email audit failed:", error);
        process.exit(1);
    });
}

module.exports = { planEmailFixes };
