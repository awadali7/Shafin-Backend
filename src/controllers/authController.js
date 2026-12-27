const bcrypt = require("bcryptjs");
const { v4: uuidv4 } = require("uuid");
const { query, getClient } = require("../config/database");
const { generateToken, generateRefreshToken } = require("../config/jwt");
const {
    sendWelcomeEmail,
    sendPasswordResetEmail,
    sendMultipleDeviceWarningEmail,
    sendAccountCodeEmail,
} = require("../config/email");
const { createNotification } = require("./notificationController");
const crypto = require("crypto");
const { readAppDevice } = require("../utils/deviceIdentity");
const { normalizePhone, findUserByPhone, maskEmail } = require("../utils/phone");
const {
    OTP_TTL_MINUTES,
    OTP_RESEND_SECONDS,
    OtpError,
    issueOtp,
    verifyOtp,
    sendOtpError,
} = require("../utils/otp");
const { resolveAppLogin, publicBinding } = require("../utils/deviceBinding");
const { deviceErrorBody, ACCOUNT_LINKED_MESSAGE } = require("../utils/courseEntitlement");
const { canonicalEmail, findUsersByEmail } = require("../utils/userEmail");
const {
    RESET_TTL_HOURS,
    hashToken,
    issuePasswordToken,
    endAllSessions,
} = require("../utils/passwordTokens");

/**
 * Helper function to extract device info from request
 * Improved accuracy with better detection logic
 */
const getDeviceInfo = (req) => {
    const userAgent = req.headers["user-agent"] || "";

    // Get IP address - check multiple sources for accuracy
    let ipAddress = "unknown";
    if (req.ip) {
        ipAddress = req.ip;
    } else if (req.headers["x-forwarded-for"]) {
        // Handle proxy/load balancer
        ipAddress = req.headers["x-forwarded-for"].split(",")[0].trim();
    } else if (req.headers["x-real-ip"]) {
        ipAddress = req.headers["x-real-ip"];
    } else if (req.connection && req.connection.remoteAddress) {
        ipAddress = req.connection.remoteAddress;
    } else if (req.socket && req.socket.remoteAddress) {
        ipAddress = req.socket.remoteAddress;
    }

    // Parse user agent for device info
    let deviceType = "unknown";
    let browser = "unknown";
    let os = "unknown";

    if (userAgent) {
        const ua = userAgent.toLowerCase();

        // Detect device type - check tablet first (more specific)
        if (/ipad/i.test(userAgent)) {
            deviceType = "tablet";
        } else if (/tablet|playbook|silk/i.test(ua)) {
            deviceType = "tablet";
        } else if (
            /mobile|android|iphone|ipod|blackberry|opera mini|opera mobi|skyfire|maemo|windows phone|palm|iemobile|symbian|symbianos|fennec/i.test(
                ua
            )
        ) {
            deviceType = "mobile";
        } else {
            deviceType = "desktop";
        }

        // Detect browser - more comprehensive detection
        if (/edg/i.test(userAgent)) {
            browser = "Edge";
        } else if (/opr|opera/i.test(userAgent)) {
            browser = "Opera";
        } else if (
            /chrome/i.test(userAgent) &&
            !/edg|opr|opera/i.test(userAgent)
        ) {
            browser = "Chrome";
        } else if (/firefox|fxios/i.test(userAgent)) {
            browser = "Firefox";
        } else if (
            /safari/i.test(userAgent) &&
            !/chrome|edg|opr|opera/i.test(userAgent)
        ) {
            browser = "Safari";
        } else if (/msie|trident/i.test(userAgent)) {
            browser = "Internet Explorer";
        } else if (/samsungbrowser/i.test(userAgent)) {
            browser = "Samsung Internet";
        } else if (/ucbrowser/i.test(userAgent)) {
            browser = "UC Browser";
        } else if (/yabrowser/i.test(userAgent)) {
            browser = "Yandex Browser";
        } else if (/brave/i.test(userAgent)) {
            browser = "Brave";
        }

        // Detect OS - more comprehensive detection
        if (/windows phone/i.test(userAgent)) {
            os = "Windows Phone";
        } else if (/windows nt/i.test(userAgent)) {
            // Extract Windows version
            if (/windows nt 10.0/i.test(userAgent)) {
                os = "Windows 10/11";
            } else if (/windows nt 6.3/i.test(userAgent)) {
                os = "Windows 8.1";
            } else if (/windows nt 6.2/i.test(userAgent)) {
                os = "Windows 8";
            } else if (/windows nt 6.1/i.test(userAgent)) {
                os = "Windows 7";
            } else {
                os = "Windows";
            }
        } else if (/macintosh|mac os x/i.test(userAgent)) {
            // Extract macOS version
            if (/mac os x 10[._](\d+)/i.test(userAgent)) {
                const match = userAgent.match(/mac os x 10[._](\d+)/i);
                const version = match ? match[1] : "";
                if (parseInt(version) >= 15) {
                    os = "macOS Big Sur+";
                } else if (parseInt(version) >= 14) {
                    os = "macOS Mojave";
                } else {
                    os = "macOS";
                }
            } else {
                os = "macOS";
            }
        } else if (/android/i.test(userAgent)) {
            // Extract Android version if available
            const androidMatch = userAgent.match(/android ([\d.]+)/i);
            if (androidMatch) {
                os = `Android ${androidMatch[1]}`;
            } else {
                os = "Android";
            }
        } else if (/iphone|ipad|ipod/i.test(userAgent)) {
            // Extract iOS version if available
            const iosMatch = userAgent.match(/os ([\d_]+)/i);
            if (iosMatch) {
                const version = iosMatch[1].replace(/_/g, ".");
                os = `iOS ${version}`;
            } else {
                os = "iOS";
            }
        } else if (/linux/i.test(userAgent)) {
            os = "Linux";
        } else if (/ubuntu/i.test(userAgent)) {
            os = "Ubuntu";
        } else if (/fedora/i.test(userAgent)) {
            os = "Fedora";
        } else if (/debian/i.test(userAgent)) {
            os = "Debian";
        }
    }

    return {
        deviceType,
        browser,
        os,
        userAgent,
    };
};

/**
 * Helper function to create a session.
 * appDevice (from readAppDevice) marks an Android app session and records the
 * device it logged in from; without it the session is a website session.
 */
const createSession = async (userId, sessionToken, req, appDevice = null) => {
    const deviceInfo = getDeviceInfo(req);
    const ipAddress = req.ip || req.connection.remoteAddress || "unknown";
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + 30); // 30 days expiry (matching refresh token)

    await query(
        `INSERT INTO user_sessions (user_id, session_token, device_info, ip_address, user_agent, expires_at,
                                    client, device_id_hash, android_id_hash, device_model)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
            userId,
            sessionToken,
            JSON.stringify(deviceInfo),
            ipAddress,
            deviceInfo.userAgent,
            expiresAt,
            appDevice ? "app" : "web",
            appDevice?.deviceIdHash || null,
            appDevice?.androidIdHash || null,
            appDevice?.deviceModel || null,
        ]
    );

    return deviceInfo;
};

/**
 * Helper function to get active sessions of one kind (web or app) for a user
 */
const getActiveSessionsForUser = async (userId, client = "web") => {
    const result = await query(
        `SELECT
            id,
            session_token,
            device_info,
            ip_address,
            user_agent,
            last_activity,
            created_at
         FROM user_sessions
         WHERE user_id = $1
         AND client = $2
         AND is_active = true
         AND expires_at > NOW()
         ORDER BY last_activity DESC`,
        [userId, client]
    );
    return result.rows;
};

/**
 * End the user's other sessions of the same kind. One website session and one
 * app session can be active together, so buying website access doesn't mean
 * the app and the website keep logging each other out.
 */
const invalidateOtherSessions = async (userId, currentSessionToken, client = "web") => {
    const result = await query(
        `UPDATE user_sessions
         SET is_active = false
         WHERE user_id = $1 AND session_token != $2 AND client = $3 AND is_active = true
         RETURNING
            device_info,
            ip_address,
            last_activity`,
        [userId, currentSessionToken, client]
    );
    return result.rows;
};

/**
 * Register a new user
 */
const register = async (req, res, next) => {
    try {
        const { password, first_name, last_name } = req.body;
        const email = canonicalEmail(req.body.email);
        if (!email) {
            return res.status(400).json({
                success: false,
                message: "Please provide a valid email address",
            });
        }

        // Check if user already exists (canonical or as typed, see userEmail.js)
        const existingUsers = await findUsersByEmail(query, req.body.email);

        if (existingUsers.length > 0) {
            return res.status(409).json({
                success: false,
                message: "User with this email already exists",
            });
        }

        // Hash password
        const saltRounds = 12;
        const password_hash = await bcrypt.hash(password, saltRounds);

        // Create user
        const result = await query(
            `INSERT INTO users (email, password_hash, first_name, last_name)
             VALUES ($1, $2, $3, $4)
             RETURNING id, email, first_name, last_name, role, created_at, user_type`,
            [email, password_hash, first_name, last_name]
        );

        const user = result.rows[0];

        // Generate session token
        const sessionToken = uuidv4();

        // Get device info and IP
        const deviceInfo = getDeviceInfo(req);
        const ipAddress = req.ip || req.connection.remoteAddress || "unknown";

        // Create session (an app sign-up sends device_id: app session)
        const appDevice = readAppDevice(req.body);
        const sessionClient = appDevice ? "app" : "web";
        await createSession(user.id, sessionToken, req, appDevice);

        // One session per kind (web / app)
        await invalidateOtherSessions(user.id, sessionToken, sessionClient);

        // Update last login information in users table
        await query(
            `UPDATE users 
             SET last_login_at = CURRENT_TIMESTAMP,
                 last_login_ip = $1,
                 last_login_device = $2
             WHERE id = $3`,
            [ipAddress, JSON.stringify(deviceInfo), user.id]
        );

        // Generate tokens with session_id
        const token = generateToken({
            userId: user.id,
            email: user.email,
            sessionId: sessionToken,
        });
        const refreshToken = generateRefreshToken({
            userId: user.id,
            sessionId: sessionToken,
        });

        // Send welcome email (async, don't wait)
        sendWelcomeEmail(
            user.email,
            `${user.first_name} ${user.last_name}`
        ).catch((err) => console.error("Failed to send welcome email:", err));

        res.status(201).json({
            success: true,
            message: "User registered successfully",
            data: {
                user: {
                    id: user.id,
                    email: user.email,
                    first_name: user.first_name,
                    last_name: user.last_name,
                    role: user.role,
                    user_type: user.user_type,
                },
                token,
                refreshToken,
                deviceInfo,
                // "app" when the request sent device_id, else "web"
                session_client: sessionClient,
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * resolveAppLogin (utils/deviceBinding.js) in its own transaction. A refused
 * phone is still logged (blocked_attempt), so the refusal commits too.
 */
const resolveAppLoginInTransaction = async (userId, appDevice) => {
    const client = await getClient();
    const run = client.query.bind(client);
    try {
        await run("BEGIN");
        const result = await resolveAppLogin(run, userId, appDevice);
        await run("COMMIT");
        return result;
    } catch (error) {
        await run("ROLLBACK").catch(() => {});
        throw error;
    } finally {
        client.release();
    }
};

/**
 * Login user
 */
const login = async (req, res, next) => {
    try {
        const { email, password } = req.body;

        // Find user. Normally one row; an address saved un-normalized by the
        // old admin form can also match, so use the row whose password fits.
        const candidates = await findUsersByEmail(
            query,
            email,
            "id, email, password_hash, first_name, last_name, role, is_active, user_type"
        );

        let user = null;
        for (const candidate of candidates) {
            if (await bcrypt.compare(password, candidate.password_hash)) {
                user = candidate;
                break;
            }
        }

        if (!user) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password",
            });
        }

        // Check if account is active (only after the password is proven, so
        // this doesn't tell strangers which emails have accounts)
        if (!user.is_active) {
            return res.status(401).json({
                success: false,
                message: "Account is deactivated",
            });
        }

        // App logins send device_id; they replace only the app session
        const appDevice = readAppDevice(req.body);
        const sessionClient = appDevice ? "app" : "web";

        // App login: one Android phone per account. Another phone is refused
        // before any session is created, so the account's phone stays logged
        // in. An account with an Android licence but no phone yet binds this
        // one; a reinstall on the same phone (same ANDROID_ID) rebinds.
        let device;
        if (appDevice) {
            const loginDevice = await resolveAppLoginInTransaction(user.id, appDevice);
            if (!loginDevice.allowed) {
                return res
                    .status(403)
                    .json(deviceErrorBody("DEVICE_MISMATCH", ACCOUNT_LINKED_MESSAGE, loginDevice.binding));
            }
            device = loginDevice;
        }

        // Check for existing active sessions of this kind before creating new one
        const existingSessions = await getActiveSessionsForUser(user.id, sessionClient);
        const hasMultipleDevices = existingSessions.length > 0;

        // Generate session token
        const sessionToken = uuidv4();

        // Get device info and IP
        const deviceInfo = getDeviceInfo(req);
        const ipAddress = req.ip || req.connection.remoteAddress || "unknown";

        // Create session
        await createSession(user.id, sessionToken, req, appDevice);

        // One session per kind: a new app login ends the old app session, a
        // new website login the old website session
        const invalidatedSessions = await invalidateOtherSessions(
            user.id,
            sessionToken,
            sessionClient
        );

        // Update last login information in users table
        await query(
            `UPDATE users 
             SET last_login_at = CURRENT_TIMESTAMP,
                 last_login_ip = $1,
                 last_login_device = $2
             WHERE id = $3`,
            [ipAddress, JSON.stringify(deviceInfo), user.id]
        );

        // Send warning email if logging in from multiple devices
        if (hasMultipleDevices && invalidatedSessions.length > 0) {
            sendMultipleDeviceWarningEmail(
                user.email,
                `${user.first_name} ${user.last_name}`,
                deviceInfo,
                invalidatedSessions
            ).catch((err) =>
                console.error("Failed to send multiple device warning:", err)
            );

            // Create push notification for multiple device login
            const previousDevicesText = invalidatedSessions
                .map(
                    (s) =>
                        `${s.device_info?.deviceType || "Device"} - ${
                            s.device_info?.browser || "Unknown"
                        } on ${s.device_info?.os || "Unknown OS"}`
                )
                .join(", ");

            createNotification(
                user.id,
                "multiple_device_login",
                "⚠️ New Device Login Detected",
                `You logged in from a new device. Your previous session${
                    invalidatedSessions.length > 1 ? "s" : ""
                } has been logged out for security. Previous device${
                    invalidatedSessions.length > 1 ? "s" : ""
                }: ${previousDevicesText}`,
                {
                    current_device: deviceInfo,
                    previous_devices: invalidatedSessions,
                    login_time: new Date().toISOString(),
                }
            ).catch((err) =>
                console.error(
                    "Failed to create device login notification:",
                    err
                )
            );
        }

        // Generate tokens with session_id
        const token = generateToken({
            userId: user.id,
            email: user.email,
            sessionId: sessionToken,
        });
        const refreshToken = generateRefreshToken({
            userId: user.id,
            sessionId: sessionToken,
        });

        // The app waits for KYC approval before showing the Device ID
        const kyc = await query(
            "SELECT status FROM kyc_verifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1",
            [user.id]
        );

        res.json({
            success: true,
            message: "Login successful",
            data: {
                ...(device
                    ? {
                          device: {
                              status: device.status,
                              this_device_bound: Boolean(
                                  device.binding &&
                                      device.binding.device_id_hash === appDevice.deviceIdHash
                              ),
                              ...publicBinding(device.binding),
                          },
                          // Courses app checklist v2 shape: one phone per
                          // account now, so nothing is ever partly refused
                          devices: { bound: [], refused: [] },
                      }
                    : {}),
                user: {
                    id: user.id,
                    email: user.email,
                    first_name: user.first_name,
                    last_name: user.last_name,
                    role: user.role,
                    user_type: user.user_type,
                    kyc_status: kyc.rows[0]?.status || "not_submitted",
                },
                token,
                refreshToken,
                deviceInfo,
                // "app" when the request sent device_id, else "web"
                session_client: sessionClient,
            },
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Refresh access token
 */
const refreshToken = async (req, res, next) => {
    try {
        const { refreshToken } = req.body;

        if (!refreshToken) {
            return res.status(400).json({
                success: false,
                message: "Refresh token is required",
            });
        }

        const { verifyRefreshToken } = require("../config/jwt");
        const decoded = verifyRefreshToken(refreshToken);

        // Get user
        const result = await query(
            "SELECT id, email, is_active FROM users WHERE id = $1",
            [decoded.userId]
        );

        if (result.rows.length === 0 || !result.rows[0].is_active) {
            return res.status(401).json({
                success: false,
                message: "Invalid refresh token",
            });
        }

        const user = result.rows[0];

        // Validate session if sessionId is present
        if (decoded.sessionId) {
            const sessionResult = await query(
                `SELECT id FROM user_sessions 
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

            // Update last activity
            await query(
                `UPDATE user_sessions 
                 SET last_activity = CURRENT_TIMESTAMP 
                 WHERE session_token = $1`,
                [decoded.sessionId]
            );
        }

        // Generate new tokens with same sessionId
        const newToken = generateToken({
            userId: user.id,
            email: user.email,
            sessionId: decoded.sessionId,
        });
        const newRefreshToken = generateRefreshToken({
            userId: user.id,
            sessionId: decoded.sessionId,
        });

        res.json({
            success: true,
            data: {
                token: newToken,
                refreshToken: newRefreshToken,
            },
        });
    } catch (error) {
        return res.status(401).json({
            success: false,
            message: "Invalid or expired refresh token",
        });
    }
};

/**
 * Request password reset
 */
const FORGOT_PASSWORD_RESPONSE = {
    success: true,
    message:
        "If an account exists with this email, a password reset link has been sent",
};

const forgotPassword = async (req, res, next) => {
    try {
        // "link" (default, website) emails a reset link; "code" (app) emails a 6-digit code
        const method = req.body.method === "code" ? "code" : "link";
        const [user] = await findUsersByEmail(
            query,
            req.body.email,
            "id, email, first_name, last_name, is_active"
        );

        // Same answer whether or not the account exists (or is deactivated).
        // For codes, an unknown email gets a random challenge id that never verifies.
        if (!user || !user.is_active) {
            return res.json(
                method === "code"
                    ? {
                          ...FORGOT_PASSWORD_RESPONSE,
                          data: {
                              challenge_id: crypto.randomUUID(),
                              expires_in_seconds: OTP_TTL_MINUTES * 60,
                              resend_after_seconds: OTP_RESEND_SECONDS,
                          },
                      }
                    : FORGOT_PASSWORD_RESPONSE
            );
        }

        if (method === "code") {
            const { challengeId, code } = await issueOtp(query, {
                purpose: "reset_password",
                destination: user.email,
                userId: user.id,
            });
            // Not awaited, like the link: response time must not reveal the account
            sendAccountCodeEmail(user.email, user.first_name, code, "reset_password", OTP_TTL_MINUTES)
                .then((result) => {
                    if (!result?.success) console.error("Reset code email not sent:", result?.error || result?.message);
                })
                .catch((err) => console.error("Failed to send reset code email:", err.message));
            return res.json({
                ...FORGOT_PASSWORD_RESPONSE,
                data: {
                    challenge_id: challengeId,
                    expires_in_seconds: OTP_TTL_MINUTES * 60,
                    resend_after_seconds: OTP_RESEND_SECONDS,
                },
            });
        }

        const resetToken = await issuePasswordToken(
            query,
            user.id,
            RESET_TTL_HOURS
        );

        // Not awaited: waiting on the mail server would make this response
        // slower for real accounts than for unknown emails.
        sendPasswordResetEmail(
            user.email,
            `${user.first_name || ""} ${user.last_name || ""}`.trim() ||
                user.email,
            resetToken,
            "1 hour"
        )
            .then((result) => {
                if (!result?.success) {
                    console.error(
                        "Password reset email not sent:",
                        result?.error || result?.message
                    );
                }
            })
            .catch((err) =>
                console.error("Failed to send password reset email:", err)
            );

        res.json(FORGOT_PASSWORD_RESPONSE);
    } catch (error) {
        if (error instanceof OtpError) return sendOtpError(res, error);
        next(error);
    }
};

/**
 * Reset password with token (also used for the first password of an account
 * an admin created). Single use; logs the user out everywhere.
 */
const resetPassword = async (req, res, next) => {
    const { token, challenge_id: challengeId, code, password } = req.body;

    // Reset by code: check it first (outside the transaction, so wrong tries
    // are counted even though nothing else is written)
    let userIdFromCode = null;
    if (!token) {
        try {
            const otp = await verifyOtp(query, { challengeId, purpose: "reset_password", code });
            userIdFromCode = otp.userId;
        } catch (error) {
            if (error instanceof OtpError) return sendOtpError(res, error);
            return next(error);
        }
    }

    const client = await getClient();
    try {
        await client.query("BEGIN");

        let user_id = userIdFromCode;
        if (token) {
            // Only the token's hash is stored (utils/passwordTokens.js)
            const resetResult = await client.query(
                `SELECT pr.id, pr.user_id
                 FROM password_resets pr
                 JOIN users u ON pr.user_id = u.id
                 WHERE pr.token_hash = $1
                   AND pr.used = false
                   AND pr.expires_at > NOW()
                   AND u.is_active = true
                 FOR UPDATE OF pr`,
                [hashToken(token)]
            );

            if (resetResult.rows.length === 0) {
                await client.query("ROLLBACK");
                return res.status(400).json({
                    success: false,
                    message:
                        "This reset link is invalid or has expired. Please request a new one.",
                });
            }
            user_id = resetResult.rows[0].user_id;
        } else {
            const active = await client.query(
                "SELECT id FROM users WHERE id = $1 AND is_active = true",
                [user_id]
            );
            if (active.rows.length === 0) {
                await client.query("ROLLBACK");
                return res.status(400).json({
                    success: false,
                    message: "This code is invalid or has expired. Please request a new one.",
                });
            }
        }

        const password_hash = await bcrypt.hash(password, 12);

        // A code or link sent to the email also proves the address is theirs
        await client.query(
            `UPDATE users
             SET password_hash = $1, email_verified = true, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2`,
            [password_hash, user_id]
        );

        // Use up every outstanding link and code for this user
        await client.query(
            "UPDATE password_resets SET used = true WHERE user_id = $1",
            [user_id]
        );
        await client.query(
            "UPDATE user_otps SET consumed_at = NOW() WHERE user_id = $1 AND purpose = 'reset_password' AND consumed_at IS NULL",
            [user_id]
        );

        await endAllSessions(client.query.bind(client), user_id);

        await client.query("COMMIT");

        res.json({
            success: true,
            message:
                "Password reset successfully. Please log in with your new password.",
        });
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        next(error);
    } finally {
        client.release();
    }
};

/**
 * Open a session for a user and return the tokens (same shape as login).
 */
const openSession = async (req, user, appDevice) => {
    const sessionClient = appDevice ? "app" : "web";
    const sessionToken = uuidv4();
    const deviceInfo = await createSession(user.id, sessionToken, req, appDevice);
    await invalidateOtherSessions(user.id, sessionToken, sessionClient);

    const ipAddress = req.ip || req.connection?.remoteAddress || "unknown";
    await query(
        `UPDATE users
         SET last_login_at = CURRENT_TIMESTAMP, last_login_ip = $1, last_login_device = $2
         WHERE id = $3`,
        [ipAddress, JSON.stringify(deviceInfo), user.id]
    );

    return {
        token: generateToken({ userId: user.id, email: user.email, sessionId: sessionToken }),
        refreshToken: generateRefreshToken({ userId: user.id, sessionId: sessionToken }),
        deviceInfo,
        session_client: sessionClient,
    };
};

const EMAIL_TAKEN = {
    success: false,
    code: "EMAIL_TAKEN",
    message: 'An account with this email already exists. Log in, or use "Forgot password?" to reset it.',
};
const PHONE_TAKEN = {
    success: false,
    code: "PHONE_TAKEN",
    message: "This mobile number is already used by another account. Log in, or use a different number.",
};

/**
 * POST /api/auth/signup/start  { email, password, first_name, last_name, phone? }
 * Step 1 of sign-up: checks the email and phone are free, then emails a
 * 6-digit code. No account exists until the code is confirmed.
 */
const signupStart = async (req, res, next) => {
    try {
        const { password, first_name, last_name } = req.body;
        const email = canonicalEmail(req.body.email);
        const phone = req.body.phone ? normalizePhone(req.body.phone) : null;

        if ((await findUsersByEmail(query, req.body.email)).length > 0) {
            return res.status(409).json(EMAIL_TAKEN);
        }
        if (phone && (await findUserByPhone(query, phone))) {
            return res.status(409).json(PHONE_TAKEN);
        }

        // Only the password's hash waits with the code, never the password
        const password_hash = await bcrypt.hash(password, 12);
        const { challengeId, code } = await issueOtp(query, {
            purpose: "signup",
            destination: email,
            payload: { first_name, last_name, phone, password_hash },
        });

        const mail = await sendAccountCodeEmail(email, first_name, code, "signup", OTP_TTL_MINUTES);
        if (!mail?.success) {
            // Don't keep a code nobody received (and don't block a retry)
            await query("DELETE FROM user_otps WHERE id = $1", [challengeId]);
            return res.status(502).json({
                success: false,
                code: "EMAIL_NOT_SENT",
                message: "We couldn't send the code to this email. Check the address and try again.",
            });
        }

        res.status(202).json({
            success: true,
            message: `We sent a 6-digit code to ${maskEmail(email)}.`,
            data: {
                challenge_id: challengeId,
                destination: maskEmail(email),
                expires_in_seconds: OTP_TTL_MINUTES * 60,
                resend_after_seconds: OTP_RESEND_SECONDS,
            },
        });
    } catch (error) {
        if (error instanceof OtpError) return sendOtpError(res, error);
        next(error);
    }
};

/**
 * POST /api/auth/signup/verify  { challenge_id, code, device_id?, ... }
 * Step 2: the right code creates the account (email verified) and logs in.
 */
const signupVerify = async (req, res, next) => {
    try {
        const otp = await verifyOtp(query, {
            challengeId: req.body.challenge_id,
            purpose: "signup",
            code: req.body.code,
        });
        const { first_name, last_name, phone, password_hash } = otp.payload || {};
        const email = otp.destination;

        // Taken since the code was sent?
        if ((await findUsersByEmail(query, email)).length > 0) {
            return res.status(409).json(EMAIL_TAKEN);
        }
        if (phone && (await findUserByPhone(query, phone))) {
            return res.status(409).json(PHONE_TAKEN);
        }

        let user;
        try {
            const created = await query(
                `INSERT INTO users (email, password_hash, first_name, last_name, phone, email_verified)
                 VALUES ($1, $2, $3, $4, $5, true)
                 RETURNING id, email, first_name, last_name, role, user_type, phone, email_verified`,
                [email, password_hash, first_name, last_name, phone || null]
            );
            user = created.rows[0];
        } catch (error) {
            // The database's unique email/phone indexes caught a race
            if (error.code === "23505") {
                return res.status(409).json({
                    success: false,
                    code: "ACCOUNT_EXISTS",
                    message: "An account with this email or mobile number already exists. Please log in.",
                });
            }
            throw error;
        }

        const session = await openSession(req, user, readAppDevice(req.body));

        sendWelcomeEmail(user.email, `${user.first_name} ${user.last_name}`).catch((err) =>
            console.error("Failed to send welcome email:", err.message)
        );

        res.status(201).json({
            success: true,
            message: "Account created",
            data: { user, ...session },
        });
    } catch (error) {
        if (error instanceof OtpError) return sendOtpError(res, error);
        next(error);
    }
};

/**
 * POST /api/auth/verify-email/start (logged in)
 * Emails a code to confirm the account's email. Accounts made before
 * sign-up codes existed (or by the old /register) need this once before
 * their next purchase.
 */
const verifyEmailStart = async (req, res, next) => {
    try {
        const result = await query(
            "SELECT id, email, first_name, email_verified FROM users WHERE id = $1",
            [req.user.id]
        );
        const user = result.rows[0];
        if (user.email_verified) {
            return res.json({
                success: true,
                message: "Your email is already verified.",
                data: { already_verified: true },
            });
        }

        const { challengeId, code } = await issueOtp(query, {
            purpose: "verify_email",
            destination: user.email,
            userId: user.id,
        });
        const mail = await sendAccountCodeEmail(user.email, user.first_name, code, "verify_email", OTP_TTL_MINUTES);
        if (!mail?.success) {
            await query("DELETE FROM user_otps WHERE id = $1", [challengeId]);
            return res.status(502).json({
                success: false,
                code: "EMAIL_NOT_SENT",
                message: "We couldn't send the code right now. Please try again later.",
            });
        }

        res.json({
            success: true,
            message: `We sent a 6-digit code to ${maskEmail(user.email)}.`,
            data: {
                challenge_id: challengeId,
                destination: maskEmail(user.email),
                expires_in_seconds: OTP_TTL_MINUTES * 60,
                resend_after_seconds: OTP_RESEND_SECONDS,
            },
        });
    } catch (error) {
        if (error instanceof OtpError) return sendOtpError(res, error);
        next(error);
    }
};

/**
 * POST /api/auth/verify-email/confirm (logged in)  { challenge_id, code }
 */
const verifyEmailConfirm = async (req, res, next) => {
    try {
        const otp = await verifyOtp(query, {
            challengeId: req.body.challenge_id,
            purpose: "verify_email",
            code: req.body.code,
            userId: req.user.id,
        });
        // Only if the email is still the one the code went to
        const updated = await query(
            `UPDATE users SET email_verified = true, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND email = $2
             RETURNING id`,
            [req.user.id, otp.destination]
        );
        if (updated.rows.length === 0) {
            return res.status(409).json({
                success: false,
                code: "EMAIL_CHANGED",
                message: "Your email changed after the code was sent. Ask for a new code.",
            });
        }
        res.json({ success: true, message: "Email verified.", data: { email_verified: true } });
    } catch (error) {
        if (error instanceof OtpError) return sendOtpError(res, error);
        next(error);
    }
};

/**
 * Logout user (invalidate session)
 */
const logout = async (req, res, next) => {
    try {
        const sessionId = req.user?.sessionId || req.body?.sessionId;

        if (sessionId) {
            // Invalidate the session
            await query(
                `UPDATE user_sessions 
                 SET is_active = false 
                 WHERE session_token = $1`,
                [sessionId]
            );
        }

        res.json({
            success: true,
            message: "Logged out successfully",
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get active sessions for current user
 */
const getActiveSessions = async (req, res, next) => {
    try {
        const userId = req.user.id;

        const result = await query(
            `SELECT 
                id,
                session_token,
                device_info,
                ip_address,
                user_agent,
                last_activity,
                created_at,
                expires_at
             FROM user_sessions 
             WHERE user_id = $1 
             AND is_active = true 
             AND expires_at > NOW()
             ORDER BY last_activity DESC`,
            [userId]
        );

        const sessions = result.rows.map((row) => ({
            id: row.id,
            sessionToken: row.session_token,
            deviceInfo:
                typeof row.device_info === "string"
                    ? JSON.parse(row.device_info)
                    : row.device_info,
            ipAddress: row.ip_address,
            userAgent: row.user_agent,
            lastActivity: row.last_activity,
            createdAt: row.created_at,
            expiresAt: row.expires_at,
            isCurrent: row.session_token === req.user.sessionId,
        }));

        res.json({
            success: true,
            data: {
                sessions,
                count: sessions.length,
            },
        });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    register,
    signupStart,
    signupVerify,
    verifyEmailStart,
    verifyEmailConfirm,
    login,
    refreshToken,
    forgotPassword,
    resetPassword,
    logout,
    getActiveSessions,
};
