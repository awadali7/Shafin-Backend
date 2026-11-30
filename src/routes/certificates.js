const express = require("express");
const rateLimit = require("express-rate-limit");
const { body, param } = require("express-validator");
const router = express.Router();
const certificateController = require("../controllers/certificateController");
const { authenticate } = require("../middleware/auth");
const validate = require("../middleware/validate");

// The public check page is behind the QR code; IDs are random, and this stops
// anyone trying them in bulk (default key: IP)
const verifyLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    validate: { trustProxy: false },
    message: { success: false, code: "RATE_LIMITED", message: "Too many checks. Please try again later." },
});

// Public
router.get(
    "/verify/:verificationId",
    verifyLimiter,
    param("verificationId").isString().isLength({ max: 40 }),
    validate,
    certificateController.verifyCertificate
);

// Logged in (website or app)
router.get("/mine", authenticate, certificateController.getMyCertificates);
router.post(
    "/courses/:courseId",
    authenticate,
    param("courseId").isUUID().withMessage("Invalid course"),
    validate,
    certificateController.claimCertificate
);
// Same thing, in the shape the app's checklist (v2) describes
router.post(
    "/claim",
    authenticate,
    body("course_id").isUUID().withMessage("Invalid course"),
    validate,
    certificateController.claimCertificate
);

module.exports = router;
