const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const authController = require("../controllers/authController");
const { authenticate } = require("../middleware/auth");
const {
    registerValidation,
    loginValidation,
    forgotPasswordValidation,
    resetPasswordValidation,
    signupStartValidation,
    signupVerifyValidation,
    verifyEmailConfirmValidation,
} = require("../utils/validators");
const validate = require("../middleware/validate");

const rateLimitedResponse = {
    success: false,
    code: "RATE_LIMITED",
    message: "Too many attempts. Please try again later.",
};

const limiter = ({ limit, windowMinutes = 15, keyGenerator }) =>
    rateLimit({
        windowMs: windowMinutes * 60 * 1000,
        limit,
        standardHeaders: "draft-7",
        legacyHeaders: false,
        validate: { trustProxy: false },
        ...(keyGenerator ? { keyGenerator } : {}),
        message: rateLimitedResponse,
    });

// Keyed by the email asked about: `trust proxy` is on, so an IP key alone is
// easy to bypass with X-Forwarded-For (same approach as routes/app.js), and
// many Indian mobile users share one IP through carrier NAT. Each email-keyed
// limiter is paired with a generous per-IP one (default key = req.ip).
const emailKey = (prefix) => (req) =>
    `${prefix}:${String(req.body?.email || "").trim().toLowerCase() || "none"}`;

const loginPerEmail = limiter({ limit: 10, keyGenerator: emailKey("login") });
const loginPerIp = limiter({ limit: 100 });

const signupPerEmail = limiter({ limit: 5, keyGenerator: emailKey("signup") });
const signupPerIp = limiter({ limit: 30 });
// Each code also allows only 5 tries (utils/otp.js)
const codeCheckPerIp = limiter({ limit: 30 });

// Stops one inbox being flooded with reset mails
const forgotPasswordLimiter = limiter({ limit: 5, keyGenerator: emailKey("forgot") });

// Tokens are 256-bit random and codes allow 5 tries each, so this only slows
// a client hammering the endpoint
const resetPasswordLimiter = limiter({ limit: 20 });

// Logged-in routes: keyed by user
const perUser = (limit) =>
    limiter({ limit, keyGenerator: (req) => `user:${req.user?.id || "none"}` });

// Public routes
// Sign-up with an email code (step 1: details -> code emailed; step 2: code -> account)
router.post(
    "/signup/start",
    signupPerIp,
    signupPerEmail,
    signupStartValidation,
    validate,
    authController.signupStart
);
router.post(
    "/signup/verify",
    codeCheckPerIp,
    signupVerifyValidation,
    validate,
    authController.signupVerify
);
// Older sign-up without a code (kept for app builds already on phones): the
// account starts unverified and must verify its email before buying
router.post("/register", signupPerIp, registerValidation, validate, authController.register);
router.post("/login", loginPerIp, loginPerEmail, loginValidation, validate, authController.login);
router.post(
    "/forgot-password",
    forgotPasswordLimiter,
    forgotPasswordValidation,
    validate,
    authController.forgotPassword
);
router.post(
    "/reset-password",
    resetPasswordLimiter,
    resetPasswordValidation,
    validate,
    authController.resetPassword
);
router.post("/refresh", authController.refreshToken);

// Protected routes (require authentication)
router.post("/logout", authenticate, authController.logout);
router.get("/sessions", authenticate, authController.getActiveSessions);
router.post(
    "/verify-email/start",
    authenticate,
    perUser(5),
    authController.verifyEmailStart
);
router.post(
    "/verify-email/confirm",
    authenticate,
    perUser(20),
    verifyEmailConfirmValidation,
    validate,
    authController.verifyEmailConfirm
);

module.exports = router;
