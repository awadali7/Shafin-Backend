const express = require("express");
const router = express.Router();
const adminController = require("../controllers/adminController");
const entitlementController = require("../controllers/entitlementController");
const digitalController = require("../controllers/digitalController");
const courierBoxController = require("../controllers/courierBoxController");
const appUserController = require("../controllers/appUserController");
const deviceController = require("../controllers/deviceController");
const certificateController = require("../controllers/certificateController");
const { param, body } = require("express-validator");
const { authenticate, isAdmin } = require("../middleware/auth");
const {
    appUserIdValidation,
    appRejectValidation,
    adminCreateUserValidation,
    adminUpdateUserValidation,
    adminUserIdValidation,
    resetDeviceValidation,
    unbindDeviceValidation,
    bindDeviceValidation,
    updateCourseAccessValidation,
} = require("../utils/validators");
const validate = require("../middleware/validate");

// All routes require admin authentication
router.use(authenticate);
router.use(isAdmin);

router.get("/dashboard", adminController.getDashboard);
router.get("/users", adminController.getAllUsers);
router.get("/users/:id/login-details", adminController.getUserLoginDetails);
router.get("/requests", adminController.getAllRequests);
router.get("/course-purchases", adminController.getAllCoursePurchases);
router.post(
    "/users",
    adminCreateUserValidation,
    validate,
    adminController.createUser
);
router.put(
    "/users/:id",
    adminUpdateUserValidation,
    validate,
    adminController.updateUser
);
router.delete(
    "/users/:id",
    adminUserIdValidation,
    validate,
    adminController.deleteUser
);
router.post(
    "/users/:id/send-password-reset",
    adminUserIdValidation,
    validate,
    adminController.sendUserPasswordReset
);
router.post("/announcements", adminController.createAnnouncement);
router.get("/announcements", adminController.getAnnouncements);

// The account's Android phone: history, unbind (signs the app out), manual bind
router.get("/users/:id/device", deviceController.getUserDevice);
router.post(
    "/users/:id/unbind-device",
    unbindDeviceValidation,
    validate,
    deviceController.unbindUserDevice
);
router.post(
    "/users/:id/bind-device",
    bindDeviceValidation,
    validate,
    deviceController.bindUserDevice
);

// Course access: licence (web / Android / both), expiry, revoke; reset-device
// unbinds the purchase's account phone (older admin screens)
router.get("/course-access", deviceController.listCourseAccess);
router.post(
    "/course-access/:id/reset-device",
    resetDeviceValidation,
    validate,
    deviceController.resetCourseDevice
);
router.patch(
    "/course-access/:id",
    updateCourseAccessValidation,
    validate,
    deviceController.updateCourseAccess
);

// Course certificates: list, withdraw
router.get("/certificates", certificateController.adminListCertificates);
router.post(
    "/certificates/:id/revoke",
    param("id").isUUID().withMessage("Invalid certificate"),
    body("reason").optional({ values: "falsy" }).isString().trim().isLength({ max: 500 }),
    validate,
    certificateController.adminRevokeCertificate
);

// Product entitlements (free grants)
router.post(
    "/product-entitlements/grant",
    entitlementController.adminGrantProductToUser
);

// Digital File Library
router.get("/digital-files", digitalController.listDigitalFiles);
router.post(
    "/digital-files",
    digitalController.upload.single("file"),
    digitalController.uploadDigitalFile
);
router.delete("/digital-files/:filename", digitalController.deleteDigitalFile);
router.get("/digital-files/:filename/download", digitalController.downloadDigitalFile);
router.post("/digital-files/grant-access", digitalController.grantDigitalFileAccess);
router.post("/digital-files/revoke-access", digitalController.revokeDigitalFileAccess);

// Courier Boxes
router.get("/courier-boxes", courierBoxController.listCourierBoxes);
router.post("/courier-boxes", courierBoxController.createCourierBox);
router.put("/courier-boxes/:id", courierBoxController.updateCourierBox);
router.delete("/courier-boxes/:id", courierBoxController.deleteCourierBox);

// Pinout app users (App Data tab)
router.get("/app-users", appUserController.listAppUsers);
router.post(
    "/app-users/:id/approve",
    appUserIdValidation,
    validate,
    appUserController.approveAppUser
);
router.post(
    "/app-users/:id/reject",
    appRejectValidation,
    validate,
    appUserController.rejectAppUser
);

module.exports = router;
