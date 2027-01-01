const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { v4: uuidv4 } = require("uuid");
const courseController = require("../controllers/courseController");
const deviceController = require("../controllers/deviceController");
const { authenticate, optionalAuthenticate, isAdmin } = require("../middleware/auth");
const {
    createCourseValidation,
    updateCourseValidation,
    purchaseCourseValidation,
    courseIdParamValidation,
    grantCourseAccessValidation,
} = require("../utils/validators");
const validate = require("../middleware/validate");

// Keyed by the logged-in user (these routes run after authenticate), so
// carrier NAT sharing one IP doesn't lock out other customers.
const perUserLimiter = (limit, windowMinutes = 15) =>
    rateLimit({
        windowMs: windowMinutes * 60 * 1000,
        limit,
        standardHeaders: "draft-7",
        legacyHeaders: false,
        validate: { trustProxy: false },
        keyGenerator: (req) => (req.user?.id ? `user:${req.user.id}` : req.ip),
        message: {
            success: false,
            code: "RATE_LIMITED",
            message: "Too many attempts. Please try again later.",
        },
    });

// Ensure upload directory exists
const imagesDir = path.join(__dirname, "../../uploads/images");
if (!fs.existsSync(imagesDir)) {
    fs.mkdirSync(imagesDir, { recursive: true });
}

// Configure multer specifically for course cover images
const courseImageStorage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, imagesDir);
    },
    filename: (req, file, cb) => {
        // Generate unique filename: uuid-originalname
        const uniqueName = `${uuidv4()}-${file.originalname}`;
        cb(null, uniqueName);
    },
});

// File filter for images
const imageFileFilter = (req, file, cb) => {
    const allowedMimes = [
        "image/jpeg",
        "image/jpg",
        "image/png",
        "image/gif",
        "image/webp",
        "image/svg+xml",
    ];
    if (allowedMimes.includes(file.mimetype)) {
        cb(null, true);
    } else {
        cb(
            new Error(
                "Invalid file type. Only JPEG, PNG, GIF, WebP, and SVG images are allowed."
            ),
            false
        );
    }
};

// Create multer instance for course images
const uploadCourseImage = multer({
    storage: courseImageStorage,
    fileFilter: imageFileFilter,
    limits: {
        fileSize: 10 * 1024 * 1024, // 10MB limit
    },
});

// Public routes. A login is optional: with one, each course says whether the
// caller bought it (access_status: free / purchased / intro_only / not_purchased).
// GET / filters by ?category= and ?language=
router.get("/", optionalAuthenticate, courseController.getAllCourses);
router.get("/featured/list", optionalAuthenticate, courseController.getFeaturedCourses); // Must be before /:slug
router.get("/:slug", optionalAuthenticate, courseController.getCourseBySlug);

// Create JSON parser instance (only for JSON requests)
const jsonParser = express.json({ limit: "50mb" });

// Middleware to conditionally apply body parsing
// CRITICAL: Must check content-type BEFORE any parsing happens
const conditionalBodyParser = (req, res, next) => {
    const contentType = (req.headers["content-type"] || "").toLowerCase();

    console.log("[COURSE ROUTE] Content-Type:", contentType);
    console.log("[COURSE ROUTE] Request path:", req.path);

    // For multipart requests, skip body parsing completely - multer will handle it
    if (contentType.includes("multipart/form-data")) {
        console.log("[COURSE ROUTE] Detected multipart - using multer");
        // Apply multer directly - NO body parsing
        return uploadCourseImage.single("cover_image")(req, res, next);
    }

    // For JSON requests, apply JSON parser
    if (contentType.includes("application/json")) {
        console.log("[COURSE ROUTE] Detected JSON - using JSON parser");
        return jsonParser(req, res, next);
    }

    // For other content types, try JSON parser as fallback
    console.log(
        "[COURSE ROUTE] Unknown content-type - defaulting to JSON parser"
    );
    return jsonParser(req, res, next);
};

// Admin only routes
router.post(
    "/",
    authenticate,
    isAdmin,
    conditionalBodyParser, // Conditionally handle JSON or multipart
    createCourseValidation,
    validate,
    courseController.createCourse
);
router.put(
    "/:id",
    authenticate,
    isAdmin,
    jsonParser, // Parse JSON body for course updates
    updateCourseValidation,
    validate,
    courseController.updateCourse
);
router.delete("/:id", authenticate, isAdmin, courseController.deleteCourse);

// Course purchase (authenticated users): { include_web_addon } buys the course
// (+ optional website add-on); { add_web_access } adds website access later
router.post(
    "/:id/purchase",
    authenticate,
    express.json(),
    purchaseCourseValidation,
    validate,
    courseController.purchaseCourse
);

// Android app: bind this purchase to the device the app session logged in from
router.post(
    "/:id/activate",
    authenticate,
    perUserLimiter(10),
    express.json(),
    courseIdParamValidation,
    validate,
    deviceController.activateCourse
);

// Grant course access (Admin only): by user_id, or enroll by email
router.post(
    "/:id/grant-access",
    authenticate,
    isAdmin,
    express.json(),
    grantCourseAccessValidation,
    validate,
    courseController.grantCourseAccess
);

router.post(
    "/:id/revoke-access",
    authenticate,
    isAdmin,
    express.json(),
    courseController.revokeCourseAccess
);

module.exports = router;
