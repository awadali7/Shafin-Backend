const { Pool } = require("pg");
require("dotenv").config();

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl:
        process.env.NODE_ENV === "production"
            ? { rejectUnauthorized: false }
            : false,
    max: parseInt(process.env.DB_POOL_MAX || "10"),
    min: parseInt(process.env.DB_POOL_MIN || "2"),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2000,
});

// Test database connection
pool.on("connect", () => {
    console.log("✅ Database connected successfully");
});

pool.on("error", (err) => {
    console.error("❌ Unexpected error on idle client", err);
    process.exit(-1);
});

// Helper function to execute queries
const query = async (text, params) => {
    const start = Date.now();
    try {
        const res = await pool.query(text, params);
        const duration = Date.now() - start;
        if (process.env.NODE_ENV !== "production") {
            console.log("Executed query", {
                text,
                duration,
                rows: res.rowCount,
            });
        }
        return res;
    } catch (error) {
        console.error("Database query error:", error);
        throw error;
    }
};

let schemaReadyPromise = null;

const ensureRequiredSchema = async () => {
    if (!schemaReadyPromise) {
        schemaReadyPromise = (async () => {
            // Core boolean flags
            await pool.query(`
                ALTER TABLE products
                ADD COLUMN IF NOT EXISTS show_price_before_kyc BOOLEAN DEFAULT false
            `);
            await pool.query(`
                ALTER TABLE products
                ADD COLUMN IF NOT EXISTS requires_kyc_multiple BOOLEAN DEFAULT false
            `);
            // Shipping & dimension columns (added in add_product_shipping_columns migration)
            await pool.query(`
                ALTER TABLE products
                ADD COLUMN IF NOT EXISTS length DECIMAL(10,2) DEFAULT 0.00,
                ADD COLUMN IF NOT EXISTS width DECIMAL(10,2) DEFAULT 0.00,
                ADD COLUMN IF NOT EXISTS height DECIMAL(10,2) DEFAULT 0.00,
                ADD COLUMN IF NOT EXISTS volumetric_weight DECIMAL(10,2),
                ADD COLUMN IF NOT EXISTS extra_shipping_charge DECIMAL(10,2),
                ADD COLUMN IF NOT EXISTS shipping_zones_config JSONB,
                ADD COLUMN IF NOT EXISTS weight_slabs_config JSONB,
                ADD COLUMN IF NOT EXISTS origin_city VARCHAR(255),
                ADD COLUMN IF NOT EXISTS origin_state VARCHAR(255),
                ADD COLUMN IF NOT EXISTS origin_pincode VARCHAR(20)
            `);
            // Password links store only a SHA-256 of the token
            // (migrations/password_reset_token_hash.sql; additive, safe to repeat)
            await pool.query(`
                ALTER TABLE password_resets
                ADD COLUMN IF NOT EXISTS token_hash VARCHAR(64)
            `);
            await pool.query(`
                ALTER TABLE password_resets ALTER COLUMN token DROP NOT NULL
            `);
            await pool.query(`
                CREATE UNIQUE INDEX IF NOT EXISTS idx_password_resets_token_hash
                ON password_resets(token_hash)
            `);
            // The app/website access + device lock version backfills data, so its
            // migration is run by hand. Without it every logged-in request would
            // fail (sessions are read with their new columns): refuse to start.
            const appAccessSchema = await pool.query(`
                SELECT
                    to_regclass('public.device_bindings') IS NOT NULL AS has_bindings,
                    EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'user_sessions' AND column_name = 'client'
                    ) AS has_session_client,
                    to_regclass('public.user_otps') IS NOT NULL AS has_otps,
                    to_regclass('public.course_certificates') IS NOT NULL AS has_certificates,
                    EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'users' AND column_name = 'phone'
                    ) AS has_user_phone,
                    to_regclass('public.device_audit_logs') IS NOT NULL AS has_device_audit,
                    EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'users' AND column_name = 'bound_device_hash'
                    ) AS has_account_device,
                    EXISTS (
                        SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'course_orders' AND column_name = 'licence_type'
                    ) AS has_order_licence,
                    (
                        SELECT COUNT(*) = 3 FROM information_schema.columns
                        WHERE table_name = 'courses'
                          AND column_name IN ('category', 'languages', 'is_free')
                    ) AS has_course_catalogue
            `);
            const {
                has_bindings,
                has_session_client,
                has_otps,
                has_user_phone,
                has_certificates,
                has_device_audit,
                has_account_device,
                has_order_licence,
                has_course_catalogue,
            } = appAccessSchema.rows[0];
            if (!has_certificates) {
                throw new Error(
                    "Database is missing migrations/course_certificates.sql. Run it, then start the server."
                );
            }
            if (!has_bindings || !has_session_client) {
                throw new Error(
                    "Database is missing migrations/course_app_access_device_lock.sql. Run it, then start the server."
                );
            }
            // Device licences: one Android phone per account, Web/Android
            // licences at checkout. Every logged-in request reads the phone.
            if (!has_device_audit || !has_account_device || !has_order_licence) {
                throw new Error(
                    "Database is missing migrations/device_licences.sql. Run it, then start the server."
                );
            }
            // Accounts: unique email/phone + sign-up codes
            if (!has_otps || !has_user_phone) {
                throw new Error(
                    "Database is missing migrations/user_accounts_email_phone_otp.sql. Run it, then start the server."
                );
            }
            // Course category / languages / free courses: every course list reads them
            if (!has_course_catalogue) {
                throw new Error(
                    "Database is missing migrations/course_category_language_free.sql. Run it, then start the server."
                );
            }
        })().catch((error) => {
            schemaReadyPromise = null;
            throw error;
        });
    }

    return schemaReadyPromise;
};

// Helper function to get a client for transactions
const getClient = async () => {
    const client = await pool.connect();
    const query = client.query.bind(client);
    const release = client.release.bind(client);

    // Set a timeout of 5 seconds
    const timeout = setTimeout(() => {
        console.error("A client has been checked out for more than 5 seconds!");
    }, 5000);

    client.release = () => {
        clearTimeout(timeout);
        return release();
    };

    return client;
};

module.exports = {
    pool,
    query,
    getClient,
    ensureRequiredSchema,
};
