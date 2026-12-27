const { verifyToken } = require("../config/jwt");
const { query } = require("../config/database");
const {
    hashDeviceId,
    normalizeDeviceId,
    deviceHeaderGraceActive,
} = require("../utils/deviceIdentity");
const { deviceErrorBody, ACCOUNT_LINKED_MESSAGE } = require("../utils/courseEntitlement");

const USER_COLUMNS = `id, email, first_name, last_name, role, is_active,
                      bound_device_hash, bound_device_model, device_bound_at`;

/**
 * Which client this session belongs to: the website, or the Android app on a
 * given device (see utils/courseEntitlement.js). Tokens without a session id
 * are treated as the website.
 *
 * deviceHeader (app sessions):
 *   'match'    X-Device-Id is the phone this session logged in from, and the
 *              account's bound phone (if any)
 *   'grace'    no header, accepted for older app builds (deviceIdentity.js)
 *   'missing'  no header after the grace date
 *   'mismatch' another phone: a copied token, or the account is linked to
 *              another phone (users.bound_device_hash)
 */
const describeSession = (row, req, user) => {
    const client = row?.client === "app" ? "app" : "web";
    let deviceHeader = "not_applicable";
    let deviceId = null;
    if (client === "app") {
        const sent = req?.headers?.["x-device-id"];
        if (!sent) deviceHeader = deviceHeaderGraceActive() ? "grace" : "missing";
        else if (row.device_id_hash && hashDeviceId(sent) === row.device_id_hash) {
            deviceHeader = "match";
            deviceId = normalizeDeviceId(sent);
        } else deviceHeader = "mismatch";

        // The account's phone is another one (bound after this session began)
        if (
            deviceHeader !== "mismatch" &&
            user?.bound_device_hash &&
            row.device_id_hash !== user.bound_device_hash
        ) {
            deviceHeader = "mismatch";
        }
    }
    return {
        client,
        deviceId,
        deviceIdHash: row?.device_id_hash || null,
        androidIdHash: row?.android_id_hash || null,
        deviceHeader,
    };
};

const accountLinkedElsewhere = (user) =>
    deviceErrorBody("DEVICE_MISMATCH", ACCOUNT_LINKED_MESSAGE, {
        device_model: user.bound_device_model,
        bound_at: user.device_bound_at,
    });

/** Request user without the device columns (they stay server-side). */
const publicUser = ({ bound_device_hash, bound_device_model, device_bound_at, ...user }) => user;

/**
 * Middleware to authenticate JWT token
 */
const authenticate = async (req, res, next) => {
    try {
        // Get token from header
        const authHeader = req.headers.authorization;

        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "No token provided",
            });
        }

        const token = authHeader.substring(7); // Remove 'Bearer ' prefix

        // Verify token
        const decoded = verifyToken(token);

        // Get user from database
        const result = await query(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [
            decoded.userId,
        ]);

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: "User not found",
            });
        }

        const user = result.rows[0];

        if (!user.is_active) {
            return res.status(401).json({
                success: false,
                message: "Account is deactivated",
            });
        }

        // Validate session if sessionId is present in token
        let sessionRow = null;
        if (decoded.sessionId) {
            const sessionResult = await query(
                `SELECT id, client, device_id_hash, android_id_hash FROM user_sessions 
                 WHERE session_token = $1 
                 AND user_id = $2 
                 AND is_active = true 
                 AND expires_at > NOW()`,
                [decoded.sessionId, user.id]
            );

            if (sessionResult.rows.length === 0) {
                return res.status(401).json({
                    success: false,
                    message: "Session expired or invalid. Please login again.",
                });
            }
            sessionRow = sessionResult.rows[0];

            // Update last activity
            await query(
                `UPDATE user_sessions 
                 SET last_activity = CURRENT_TIMESTAMP 
                 WHERE session_token = $1`,
                [decoded.sessionId]
            ).catch((err) => {
                // Log error but don't fail the request
                console.error("Failed to update session activity:", err);
            });
        }

        const session = describeSession(sessionRow, req, user);

        // An app on another phone (copied token, or the account is linked to
        // another phone) gets nothing: the app shows "linked to another device"
        if (session.client === "app" && session.deviceHeader === "mismatch") {
            return res.status(403).json(accountLinkedElsewhere(user));
        }

        // Attach user and sessionId to request object
        req.user = { ...publicUser(user), sessionId: decoded.sessionId, session };
        next();
    } catch (error) {
        return res.status(401).json({
            success: false,
            message: error.message || "Invalid token",
        });
    }
};

/**
 * Middleware to check if user is admin
 */
const isAdmin = (req, res, next) => {
    if (!req.user) {
        return res.status(401).json({
            success: false,
            message: "Authentication required",
        });
    }

    if (req.user.role !== "admin") {
        return res.status(403).json({
            success: false,
            message: "Admin access required",
        });
    }

    next();
};

/**
 * Optional authentication middleware - doesn't fail if no token
 * Sets req.user if valid token is provided, otherwise continues without req.user
 */
const optionalAuthenticate = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;

        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            // No token provided, continue without authentication
            return next();
        }

        const token = authHeader.substring(7);
        const decoded = verifyToken(token);

        const result = await query(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [
            decoded.userId,
        ]);

        if (result.rows.length === 0 || !result.rows[0].is_active) {
            // Invalid user or inactive, continue without authentication
            return next();
        }

        const user = result.rows[0];

        // Validate session if sessionId is present
        let sessionRow = null;
        if (decoded.sessionId) {
            const sessionResult = await query(
                `SELECT id, client, device_id_hash, android_id_hash FROM user_sessions 
                 WHERE session_token = $1 
                 AND user_id = $2 
                 AND is_active = true 
                 AND expires_at > NOW()`,
                [decoded.sessionId, user.id]
            );

            if (sessionResult.rows.length === 0) {
                // Invalid session, continue without authentication
                return next();
            }
            sessionRow = sessionResult.rows[0];

            // Update last activity
            await query(
                `UPDATE user_sessions 
                 SET last_activity = CURRENT_TIMESTAMP 
                 WHERE session_token = $1`,
                [decoded.sessionId]
            ).catch((err) => {
                console.error("Failed to update session activity:", err);
            });
        }

        // Attach user to request object. An app on another phone stays
        // logged in here; lesson checks refuse it (deviceHeader 'mismatch')
        req.user = {
            ...publicUser(user),
            sessionId: decoded.sessionId,
            session: describeSession(sessionRow, req, user),
        };
        next();
    } catch (error) {
        // Token invalid or error, continue without authentication
        next();
    }
};

module.exports = {
    describeSession,
    authenticate,
    optionalAuthenticate,
    isAdmin,
};
