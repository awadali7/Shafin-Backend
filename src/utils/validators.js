const { body, param } = require("express-validator");
const { DEVICE_ID_PATTERN, ANDROID_ID_PATTERN } = require("./deviceIdentity");
const { normalizePhone } = require("./phone");
const { categoryProblem, languagesProblem } = require("./courseCatalogue");

/**
 * Optional mobile number; stored normalized (+919876543210) by the controller.
 * Empty = no phone.
 */
const optionalPhoneRule = (field = "phone") =>
    body(field)
        .optional({ values: "falsy" })
        .custom((value) => {
            if (normalizePhone(value)) return true;
            throw new Error("Enter a valid mobile number (10 digits, or with country code)");
        });

const otpCodeRules = () => [
    body("challenge_id").isUUID().withMessage("This code request is invalid. Ask for a new code."),
    body("code")
        .isString()
        .withMessage("Enter the 6-digit code from the email")
        .bail()
        .trim()
        .matches(/^\d{6}$/)
        .withMessage("Enter the 6-digit code from the email"),
];

/**
 * Optional device fields sent by the Android Courses app on login/register.
 * Present = app session for that device; absent = website session.
 */
const appDeviceRules = () => [
    body("device_id")
        .optional({ values: "falsy" })
        .isString()
        .withMessage("Invalid device ID")
        .bail()
        .trim()
        .matches(DEVICE_ID_PATTERN)
        .withMessage("Invalid device ID"),
    body("android_id")
        .optional({ values: "falsy" })
        .isString()
        .withMessage("Invalid Android ID")
        .bail()
        .trim()
        .matches(ANDROID_ID_PATTERN)
        .withMessage("Invalid Android ID"),
    body("device_model")
        .optional({ values: "falsy" })
        .isString()
        .trim()
        .isLength({ max: 150 })
        .withMessage("Device model must be 150 characters or less"),
];

const isMoney = (value) =>
    value !== null && value !== "" && !Number.isNaN(Number(value)) && Number(value) >= 0;

// Razorpay's minimum payment is ₹1, so a course price between 0 and 1 could
// never be paid. 0 stays allowed (not sold online / website included free).
const isCoursePrice = (value) => isMoney(value) && (Number(value) === 0 || Number(value) >= 1);

// Required on create. Older clients still send `price`; it means the app price.
const appPriceRequiredRule = () =>
    body("app_price").custom((value, { req }) => {
        const price = value ?? req.body.price;
        if (!isCoursePrice(price)) {
            throw new Error("Android licence price is required and must be 0 or at least ₹1");
        }
        return true;
    });

// Empty / null = no website option; 0 = website included free; > 0 = add-on
const webAddonPriceRule = () =>
    body("web_addon_price")
        .optional({ values: "undefined" })
        .custom((value) => {
            if (value === null || value === "" || isCoursePrice(value)) return true;
            throw new Error("Web add-on price must be 0 or at least ₹1, or left empty");
        });

// Empty / null = not sold website-only; otherwise the Web licence price
const webPriceRule = () =>
    body("web_price")
        .optional({ values: "undefined" })
        .custom((value) => {
            if (value === null || value === "" || isCoursePrice(value)) return true;
            throw new Error("Web licence price must be 0 or at least ₹1, or left empty");
        });

// Category, languages and the Free switch (Course Create / Edit)
const courseCatalogueRules = () => [
    body("category")
        .optional({ values: "undefined" })
        .custom((value) => {
            if (value !== null && typeof value === "object") throw new Error("Category must be text");
            const problem = categoryProblem(value);
            if (problem) throw new Error(problem);
            return true;
        }),
    body("languages")
        .optional({ values: "undefined" })
        .custom((value) => {
            const problem = languagesProblem(value);
            if (problem) throw new Error(problem);
            return true;
        }),
    body("is_free")
        .optional({ values: "undefined" })
        .custom((value) => {
            if ([true, false, "true", "false", "1", "0", 1, 0].includes(value)) return true;
            throw new Error("is_free must be true or false");
        }),
];

const reasonRule = (message = "Reason must be 500 characters or less") =>
    body("reason")
        .optional({ values: "falsy" })
        .isString()
        .trim()
        .isLength({ max: 500 })
        .withMessage(message);

const overrideRules = () => [
    body("override")
        .optional()
        .isBoolean()
        .withMessage("override must be true or false")
        .toBoolean(),
    body().custom((value) => {
        if (value?.override === true || value?.override === "true") {
            if (!value.reason || !String(value.reason).trim()) {
                throw new Error("Give a reason when going over the reset limit");
            }
        }
        return true;
    }),
];

/**
 * Validation rules for user registration
 */
const registerValidation = [
    // Not normalized here: the controller stores the canonical form
    // (utils/userEmail.js) and needs the typed form to match older rows.
    body("email")
        .trim()
        .isEmail()
        .withMessage("Please provide a valid email address"),
    body("password")
        .isLength({ min: 6 })
        .withMessage("Password must be at least 6 characters long")
        .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
        .withMessage(
            "Password must contain at least one uppercase letter, one lowercase letter, and one number"
        ),
    body("first_name")
        .trim()
        .notEmpty()
        .withMessage("First name is required")
        .isLength({ min: 2, max: 100 })
        .withMessage("First name must be between 2 and 100 characters"),
    body("last_name")
        .trim()
        .notEmpty()
        .withMessage("Last name is required")
        .isLength({ min: 2, max: 100 })
        .withMessage("Last name must be between 2 and 100 characters"),
    ...appDeviceRules(),
];

/**
 * Validation rules for user login
 */
const loginValidation = [
    body("email")
        .trim()
        .isEmail()
        .withMessage("Please provide a valid email address"),
    body("password").notEmpty().withMessage("Password is required"),
    ...appDeviceRules(),
];

/**
 * Validation rules for course creation
 */
const createCourseValidation = [
    body("name")
        .trim()
        .notEmpty()
        .withMessage("Course name is required")
        .isLength({ min: 3, max: 255 })
        .withMessage("Course name must be between 3 and 255 characters"),
    body("slug")
        .trim()
        .notEmpty()
        .withMessage("Course slug is required")
        .matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .withMessage("Slug must be lowercase alphanumeric with hyphens"),
    appPriceRequiredRule(),
    webAddonPriceRule(),
    webPriceRule(),
    ...courseCatalogueRules(),
    body("description")
        .optional()
        .isString()
        .withMessage("Description must be a string"),
];

/**
 * Validation rules for course update (every field optional)
 */
const updateCourseValidation = [
    param("id").isUUID().withMessage("Invalid course"),
    body("app_price")
        .optional()
        .custom((value) => {
            if (isCoursePrice(value)) return true;
            throw new Error("Android licence price must be 0 or at least ₹1");
        }),
    body("price")
        .optional()
        .custom((value) => {
            if (isCoursePrice(value)) return true;
            throw new Error("Price must be 0 or at least ₹1");
        }),
    webAddonPriceRule(),
    webPriceRule(),
    ...courseCatalogueRules(),
];

/**
 * Course checkout: buy the course (optionally with the website add-on), or
 * add website access to a course already owned in the app.
 */
const purchaseCourseValidation = [
    param("id").isUUID().withMessage("Invalid course"),
    body("include_web_addon")
        .optional()
        .isBoolean()
        .withMessage("include_web_addon must be true or false")
        .toBoolean(),
    body("add_web_access")
        .optional()
        .isBoolean()
        .withMessage("add_web_access must be true or false")
        .toBoolean(),
    body("licence_type")
        .optional({ values: "falsy" })
        .isIn(["web", "android", "both"])
        .withMessage("Choose a Web, Android or Web + Android licence"),
    // Checked in full (format, account, other accounts) by deviceBinding.js
    body("device_id")
        .optional({ values: "falsy" })
        .isString()
        .isLength({ max: 64 })
        .withMessage("Invalid Device ID"),
];

const courseIdParamValidation = [param("id").isUUID().withMessage("Invalid course")];

const playbackValidation = [
    param("courseId").isUUID().withMessage("Invalid course"),
    param("videoId").isUUID().withMessage("Invalid lesson"),
];

/**
 * Admin resets the device a purchase is bound to (now: the account's phone)
 */
const resetDeviceValidation = [
    param("id").isUUID().withMessage("Invalid purchase"),
    reasonRule(),
    ...overrideRules(),
];

/** Admin unbinds the account's Android phone */
const unbindDeviceValidation = [
    param("id").isUUID().withMessage("Invalid user"),
    reasonRule(),
    ...overrideRules(),
];

/** Admin links an account to a phone by its Device ID (DT-XXXX-XXXX-XXXX) */
const bindDeviceValidation = [
    param("id").isUUID().withMessage("Invalid user"),
    body("device_id")
        .isString()
        .withMessage("Enter the Device ID")
        .bail()
        .isLength({ min: 1, max: 64 })
        .withMessage("Enter the Device ID"),
    reasonRule(),
    ...overrideRules(),
];

/**
 * Admin edits one purchase: licence (app/web), expiry, revoke/restore.
 * Every field optional; at least one is required.
 */
const updateCourseAccessValidation = [
    param("id").isUUID().withMessage("Invalid purchase"),
    body("web_access").optional().isBoolean().withMessage("web_access must be true or false").toBoolean(),
    body("app_access").optional().isBoolean().withMessage("app_access must be true or false").toBoolean(),
    body("is_active").optional().isBoolean().withMessage("is_active must be true or false").toBoolean(),
    body("access_end").optional().isISO8601().withMessage("access_end must be a date"),
    body().custom((value) => {
        const fields = ["web_access", "app_access", "is_active", "access_end"];
        if (!value || !fields.some((f) => value[f] !== undefined)) {
            throw new Error("Nothing to change");
        }
        if (value.web_access === false && value.app_access === false) {
            throw new Error("A purchase needs website or Android access (or revoke it instead)");
        }
        return true;
    }),
];

/**
 * Validation rules for video creation
 * Supports both YouTube and Vimeo URLs
 */
const createVideoValidation = [
    body("title")
        .trim()
        .notEmpty()
        .withMessage("Video title is required")
        .isLength({ min: 3, max: 255 })
        .withMessage("Video title must be between 3 and 255 characters"),
    body("video_url")
        .isURL()
        .withMessage("Video URL must be a valid URL")
        .matches(/youtube\.com|youtu\.be|vimeo\.com/)
        .withMessage("Video URL must be a YouTube or Vimeo URL"),
    body("order_index")
        .isInt({ min: 0 })
        .withMessage("Order index must be a non-negative integer"),
    body("description")
        .optional()
        .isString()
        .withMessage("Description must be a string"),
];

/**
 * Validation rules for video update - all fields optional (partial update),
 * but validated the same way as creation when present. Without this, editing
 * a video accepted any truthy video_url with no format/domain check at all.
 */
const updateVideoValidation = [
    body("title")
        .optional()
        .trim()
        .notEmpty()
        .withMessage("Video title cannot be empty")
        .isLength({ min: 3, max: 255 })
        .withMessage("Video title must be between 3 and 255 characters"),
    body("video_url")
        .optional()
        .isURL()
        .withMessage("Video URL must be a valid URL")
        .matches(/youtube\.com|youtu\.be|vimeo\.com/)
        .withMessage("Video URL must be a YouTube or Vimeo URL"),
    body("order_index")
        .optional()
        .isInt({ min: 0 })
        .withMessage("Order index must be a non-negative integer"),
    body("description")
        .optional()
        .isString()
        .withMessage("Description must be a string"),
];

/**
 * Validation rules for course request
 */
const createRequestValidation = [
    body("course_id").isUUID().withMessage("Course ID must be a valid UUID"),
    body("request_message")
        .optional()
        .isString()
        .isLength({ max: 1000 })
        .withMessage("Request message must be less than 1000 characters"),
];

/**
 * Validation rules for approving course request
 */
const approveRequestValidation = [
    body("access_start")
        .isISO8601()
        .withMessage("Access start must be a valid ISO 8601 date"),
    body("access_end")
        .isISO8601()
        .withMessage("Access end must be a valid ISO 8601 date")
        .custom((value, { req }) => {
            if (new Date(value) <= new Date(req.body.access_start)) {
                throw new Error("Access end must be after access start");
            }
            return true;
        }),
];

// ---------------------------------------------------------------------------
// Website accounts: admin user management and password reset
// ---------------------------------------------------------------------------

const STRONG_PASSWORD_MESSAGE =
    "Password must be at least 8 characters and include an uppercase letter, a lowercase letter and a number";

/**
 * Rule for passwords set by an admin or through a reset link. Register keeps
 * its older rule because the mobile Courses app validates against it.
 */
const strongPasswordRule = (field = "password", { optional = false } = {}) => {
    let chain = body(field);
    // An empty password field counts as "not given"
    if (optional) chain = chain.optional({ values: "falsy" });
    return chain
        .isString()
        .withMessage("Password is required")
        .bail()
        .isLength({ min: 8, max: 128 })
        .withMessage(STRONG_PASSWORD_MESSAGE)
        .bail()
        .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
        .withMessage(STRONG_PASSWORD_MESSAGE);
};

// Trimmed and checked only: controllers store the canonical form
// (utils/userEmail.js) and use the typed form to match older rows.
const userEmailRule = (field = "email", { optional = false } = {}) => {
    let chain = body(field);
    if (optional) chain = chain.optional({ values: "falsy" });
    return chain
        .isString()
        .withMessage("Please provide a valid email address")
        .bail()
        .trim()
        .isEmail()
        .withMessage("Please provide a valid email address");
};

const nameRule = (field, label, { optional = false } = {}) => {
    let chain = body(field);
    if (optional) chain = chain.optional();
    return chain
        .isString()
        .withMessage(`${label} is required`)
        .bail()
        .trim()
        .notEmpty()
        .withMessage(`${label} is required`)
        .isLength({ max: 100 })
        .withMessage(`${label} must be 100 characters or less`);
};

const userIdParamRule = () => param("id").isUUID().withMessage("Invalid user");

/**
 * Admin creates a user. Password is optional: without one, the user is
 * emailed a link to set their own.
 */
const adminCreateUserValidation = [
    userEmailRule(),
    nameRule("first_name", "First name"),
    nameRule("last_name", "Last name"),
    optionalPhoneRule(),
    strongPasswordRule("password", { optional: true }),
    body("role")
        .optional()
        .isIn(["user", "admin"])
        .withMessage("Role must be user or admin"),
];

/**
 * Admin edits a user (every field optional)
 */
const adminUpdateUserValidation = [
    userIdParamRule(),
    userEmailRule("email", { optional: true }),
    nameRule("first_name", "First name", { optional: true }),
    nameRule("last_name", "Last name", { optional: true }),
    strongPasswordRule("password", { optional: true }),
    // "" removes the phone; a number is normalized
    body("phone")
        .optional({ values: "null" })
        .custom((value) => {
            if (value === "" || normalizePhone(value)) return true;
            throw new Error("Enter a valid mobile number (10 digits, or with country code)");
        }),
    body("role")
        .optional()
        .isIn(["user", "admin"])
        .withMessage("Role must be user or admin"),
    body("is_active")
        .optional()
        .isBoolean()
        .withMessage("is_active must be true or false")
        .toBoolean(),
];

const adminUserIdValidation = [userIdParamRule()];

const forgotPasswordValidation = [
    userEmailRule(),
    body("method")
        .optional()
        .isIn(["link", "code"])
        .withMessage('method must be "link" or "code"'),
];

const resetPasswordValidation = [
    // Either the emailed link's token, or the emailed code with its challenge_id
    body("token")
        .optional({ values: "falsy" })
        .isString()
        .withMessage("Invalid or expired reset link")
        .bail()
        .trim()
        .isLength({ min: 32, max: 128 })
        .withMessage("Invalid or expired reset link"),
    body("challenge_id")
        .if(body("token").not().exists({ values: "falsy" }))
        .isUUID()
        .withMessage("Use the link from the email, or enter the code you were sent"),
    body("code")
        .if(body("token").not().exists({ values: "falsy" }))
        .isString()
        .withMessage("Enter the 6-digit code from the email")
        .bail()
        .trim()
        .matches(/^\d{6}$/)
        .withMessage("Enter the 6-digit code from the email"),
    strongPasswordRule(),
];

/**
 * Sign-up step 1: details + password; a code is emailed. Same password rule
 * as /register (the mobile Courses app checks against it).
 */
const signupStartValidation = [
    userEmailRule(),
    body("password")
        .isString()
        .withMessage("Password is required")
        .bail()
        .isLength({ min: 6, max: 128 })
        .withMessage("Password must be at least 6 characters long")
        .bail()
        .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
        .withMessage(
            "Password must contain at least one uppercase letter, one lowercase letter, and one number"
        ),
    nameRule("first_name", "First name"),
    nameRule("last_name", "Last name"),
    optionalPhoneRule(),
];

// Sign-up step 2: the code (+ optional app device fields)
const signupVerifyValidation = [...otpCodeRules(), ...appDeviceRules()];

const verifyEmailConfirmValidation = [...otpCodeRules()];

/**
 * Admin grants course access: pick an existing user (user_id) or enroll by
 * email. With an email that has no account, first and last name create one.
 */
const grantCourseAccessValidation = [
    param("id").isUUID().withMessage("Invalid course"),
    body("user_id")
        .optional({ values: "falsy" })
        .isUUID()
        .withMessage("Invalid user"),
    userEmailRule("email", { optional: true }),
    body("first_name")
        .optional({ values: "falsy" })
        .isString()
        .trim()
        .isLength({ max: 100 })
        .withMessage("First name must be 100 characters or less"),
    body("last_name")
        .optional({ values: "falsy" })
        .isString()
        .trim()
        .isLength({ max: 100 })
        .withMessage("Last name must be 100 characters or less"),
    body("web_access")
        .optional()
        .isBoolean()
        .withMessage("web_access must be true or false")
        .toBoolean(),
    body("app_access")
        .optional()
        .isBoolean()
        .withMessage("app_access must be true or false")
        .toBoolean(),
    body().custom((value) => {
        if (!value || (!value.user_id && !value.email)) {
            throw new Error("Select a user or enter an email address");
        }
        const web = value.web_access === true || value.web_access === "true";
        const app = !(value.app_access === false || value.app_access === "false");
        if (!web && !app) {
            throw new Error("Give website access, Android access, or both");
        }
        return true;
    }),
];

// ---------------------------------------------------------------------------
// Pinout app accounts (separate from website users)
// ---------------------------------------------------------------------------

const appEmailRule = () =>
    body("email")
        .isString()
        .withMessage("Please provide a valid email address")
        .bail()
        .trim()
        .isEmail()
        .withMessage("Please provide a valid email address")
        .bail()
        .toLowerCase();

const appPasswordRule = () =>
    body("password")
        .isString()
        .withMessage("Password is required")
        .bail()
        .isLength({ min: 6, max: 128 })
        .withMessage("Password must be at least 6 characters long")
        .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/)
        .withMessage(
            "Password must contain at least one uppercase letter, one lowercase letter, and one number"
        );

const appOtpRules = () => [
    body("challenge_id").isUUID().withMessage("Invalid verification request"),
    body("otp")
        .matches(/^\d{6}$/)
        .withMessage("Enter the 6-digit code from your email"),
];

/**
 * Validation rules for the Pinout app device fields
 */
const appDeviceValidation = [
    body("device_id")
        .isString()
        .withMessage("A valid device ID is required")
        .bail()
        .trim()
        .isLength({ min: 8, max: 128 })
        .withMessage("A valid device ID is required"),
    body("device_name").optional().isString().trim().isLength({ max: 100 }),
    body("device_platform").optional().isString().trim().isLength({ max: 30 }),
];

/**
 * Validation rules for Pinout app signup (step 1: email a code)
 */
const appSignupValidation = [
    body("full_name")
        .isString()
        .withMessage("Full name is required")
        .bail()
        .trim()
        .isLength({ min: 2, max: 150 })
        .withMessage("Full name must be between 2 and 150 characters"),
    appEmailRule(),
    appPasswordRule(),
];

/**
 * Validation rules for Pinout app signup (step 2: verify the code)
 */
const appVerifySignupValidation = [...appOtpRules(), ...appDeviceValidation];

/**
 * Validation rules for Pinout app login
 */
const appLoginValidation = [
    appEmailRule(),
    body("password").notEmpty().withMessage("Password is required"),
    ...appDeviceValidation,
];

/**
 * Validation rules for Pinout app forgot password
 */
const appForgotPasswordValidation = [appEmailRule()];

/**
 * Validation rules for Pinout app password reset
 */
const appResetPasswordValidation = [...appOtpRules(), appPasswordRule()];

/**
 * Validation rules for the Pinout app serial number.
 * Stored normalized (no spaces, uppercase) so "ab 123" and "AB123" count as
 * the same serial for the uniqueness check.
 */
const appSerialValidation = [
    body("serial_number")
        .isString()
        .withMessage("Serial number is required")
        .bail()
        .customSanitizer((value) => value.replace(/\s+/g, "").toUpperCase())
        .matches(/^[A-Z0-9\-/_.]{3,50}$/)
        .withMessage(
            "Enter a valid serial number (3-50 letters, numbers, - / _ .)"
        ),
    // Optional so app builds from before the phone field can still submit
    body("phone")
        .optional({ values: "null" })
        .isString()
        .withMessage("Enter a valid phone number")
        .bail()
        .customSanitizer((value) => value.replace(/[\s\-().]/g, ""))
        .matches(/^\+?[0-9]{10,15}$/)
        .withMessage("Enter a valid phone number (10-15 digits)"),
];

/**
 * Validation rules for admin approve/reject of an app user
 */
const appUserIdValidation = [param("id").isUUID().withMessage("Invalid app user")];

const appRejectValidation = [
    ...appUserIdValidation,
    body("reason")
        .optional({ values: "null" })
        .isString()
        .trim()
        .isLength({ max: 500 })
        .withMessage("Reason must be 500 characters or less"),
];

module.exports = {
    registerValidation,
    loginValidation,
    adminCreateUserValidation,
    adminUpdateUserValidation,
    signupStartValidation,
    signupVerifyValidation,
    verifyEmailConfirmValidation,
    adminUserIdValidation,
    forgotPasswordValidation,
    resetPasswordValidation,
    grantCourseAccessValidation,
    STRONG_PASSWORD_MESSAGE,
    appSignupValidation,
    appVerifySignupValidation,
    appLoginValidation,
    appForgotPasswordValidation,
    appResetPasswordValidation,
    appSerialValidation,
    appUserIdValidation,
    appRejectValidation,
    createCourseValidation,
    updateCourseValidation,
    purchaseCourseValidation,
    courseIdParamValidation,
    playbackValidation,
    resetDeviceValidation,
    unbindDeviceValidation,
    bindDeviceValidation,
    updateCourseAccessValidation,
    createVideoValidation,
    updateVideoValidation,
    createRequestValidation,
    approveRequestValidation,
};
