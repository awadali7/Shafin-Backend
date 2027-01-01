const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const { v4: uuidv4 } = require("uuid");
const videoController = require("../controllers/videoController");
const { authenticate, optionalAuthenticate, isAdmin } = require("../middleware/auth");
const {
    createVideoValidation,
    updateVideoValidation,
    playbackValidation,
} = require("../utils/validators");
const validate = require("../middleware/validate");
const { safeUploadName } = require("../utils/helpers");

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

// Create PDFs directory if it doesn't exist
const pdfsDir = path.join(__dirname, "../../uploads/pdfs");
if (!fs.existsSync(pdfsDir)) {
    fs.mkdirSync(pdfsDir, { recursive: true });
}

// Configure multer for PDF uploads
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        cb(null, pdfsDir);
    },
    filename: (req, file, cb) => {
        // Letters, digits, . - _ only: the link then needs no escaping (the
        // original name is still shown to students)
        cb(null, safeUploadName(uuidv4(), file.originalname));
    },
});

const fileFilter = (req, file, cb) => {
    // Only allow PDF files
    if (file.mimetype === "application/pdf") {
        cb(null, true);
    } else {
        cb(
            new Error(
                "Invalid file type. Only PDF files are allowed for video attachments."
            ),
            false
        );
    }
};

const upload = multer({
    storage,
    fileFilter,
    limits: {
        fileSize: 10 * 1024 * 1024, // 10MB limit per PDF
    },
});

// JSON body parser for routes that don't need file uploads
const jsonParser = express.json({ limit: "50mb" });

// Public routes; optionalAuthenticate sets req.user when a token is sent, so enrolled
// users and admins get lesson URLs and everyone else gets only the free first lesson
router.get("/:courseId/videos", optionalAuthenticate, videoController.getCourseVideos);
router.get("/:courseId/videos/:videoId", optionalAuthenticate, videoController.getVideoById);

// Playback check before each lesson (website and app): who, where, which device
router.post(
    "/:courseId/videos/:videoId/playback",
    authenticate,
    perUserLimiter(300),
    playbackValidation,
    validate,
    videoController.authorizePlayback
);

// Admin only routes
router.post(
    "/:courseId/videos",
    authenticate,
    isAdmin,
    jsonParser, // Parses JSON bodies; no-ops for multipart/form-data so multer still handles file uploads
    upload.array("pdfs", 10), // Allow up to 10 PDF files
    createVideoValidation,
    validate,
    videoController.createVideo
);
router.put(
    "/:courseId/videos/:videoId",
    authenticate,
    isAdmin,
    jsonParser,
    upload.array("pdfs", 10), // Allow up to 10 PDF files
    updateVideoValidation,
    validate,
    videoController.updateVideo
);
router.delete(
    "/:courseId/videos/:videoId",
    authenticate,
    isAdmin,
    videoController.deleteVideo
);

module.exports = router;
