const express = require("express");
const router = express.Router();
const userController = require("../controllers/userController");
const entitlementController = require("../controllers/entitlementController");
const digitalController = require("../controllers/digitalController");
const { authenticate } = require("../middleware/auth");
const { upload } = require("../controllers/uploadController");

// All routes require authentication
router.use(authenticate);

router.get("/profile", userController.getProfile);
router.put("/profile", userController.updateProfile);
router.post("/profile/picture", upload.single("profile_picture"), userController.updateProfilePicture);
router.delete("/profile/picture", userController.deleteProfilePicture);
router.post("/accept-terms", userController.acceptTerms);
router.get("/dashboard", userController.getUserDashboard);
router.get("/courses", userController.getUserCourses);
// The account's Android phone; checkout pre-check of an Android Device ID
router.get("/device", userController.getMyDevice);
router.post("/device/check", userController.checkMyDevice);
router.get("/courses/:courseId/progress", userController.getCourseProgress);
router.get("/navigation-stats", userController.getNavigationStats);
router.get(
    "/product-entitlements",
    entitlementController.getMyProductEntitlements
);
router.get(
    "/digital-file-access",
    digitalController.getMyDigitalFileAccess
);
router.get(
    "/digital-files/:filename/download",
    digitalController.downloadMyDigitalFile
);

module.exports = router;
