const { query, getClient } = require("../config/database");
const {
    sendCourseAccessApprovedEmail,
    sendAccountSetupEmail,
} = require("../config/email");
const { canonicalEmail, findUsersByEmail } = require("../utils/userEmail");
const {
    PricingError,
    assertPayableOnline,
    hasPayableLicence,
    licenceOptions,
    priceLicenceCheckout,
    priceWebAddonUpgrade,
} = require("../utils/coursePricing");
const { checkCheckoutDevice } = require("../utils/deviceBinding");
const {
    sessionChannel,
    courseAccessStatus,
    getActiveAccessByCourse,
} = require("../utils/courseEntitlement");
const {
    normalizeCategory,
    normalizeLanguages,
    parseFlag,
    courseListFilters,
} = require("../utils/courseCatalogue");

// Columns every course response carries (lists, detail, create, update)
const COURSE_COLUMNS = `id, name, slug, description, price, app_price, web_addon_price, web_price,
                cover_image, icon_name, is_featured, category, languages, is_free, created_at`;

// What each licence costs, so the course page doesn't redo the arithmetic
const withLicenceOptions = (course) => ({
    ...course,
    languages: course.languages || [],
    is_free: course.is_free === true,
    cover_image: normalizeImageUrl(course.cover_image),
    licence_options: licenceOptions(course),
});

/**
 * Adds access_status (free / purchased / intro_only / not_purchased) for the
 * caller: course list badges. Visitors: free or not_purchased.
 */
const withAccessStatus = async (req, courses) => {
    const channel = sessionChannel(req.user);
    const owned = req.user ? await getActiveAccessByCourse(query, req.user.id) : new Map();
    return courses.map((course) => ({
        ...course,
        access_status: courseAccessStatus({
            isFree: course.is_free === true,
            access: owned.get(course.id) || null,
            client: channel.client,
        }),
    }));
};

// The list depends on who asks (access_status): never cache it shared
const personalised = (res) => res.set({ "Cache-Control": "private, no-cache", Vary: "Authorization" });
const {
    SETUP_TTL_HOURS,
    issuePasswordToken,
    unusablePasswordHash,
} = require("../utils/passwordTokens");
const { generateSlug, normalizeImageUrl } = require("../utils/helpers");
const path = require("path");
const fs = require("fs");
const { v4: uuidv4 } = require("uuid");

/**
 * Get all courses (public). Optional filters: ?category=...&language=...
 * (case-insensitive exact names). With a login, each course says whether the
 * caller bought it (access_status).
 */
const getAllCourses = async (req, res, next) => {
    try {
        const filters = courseListFilters(req.query);
        const result = await query(
            `SELECT
                ${COURSE_COLUMNS},
                (SELECT COUNT(*) FROM videos WHERE course_id = courses.id AND is_active = true) as video_count
             FROM courses
             WHERE is_active = true${filters.conditions.map((c) => ` AND ${c}`).join("")}
             ORDER BY created_at DESC`,
            filters.params
        );

        const courses = await withAccessStatus(req, result.rows.map(withLicenceOptions));

        personalised(res);
        res.json({
            success: true,
            data: courses,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get featured courses (public)
 */
const getFeaturedCourses = async (req, res, next) => {
    try {
        const result = await query(
            `SELECT
                ${COURSE_COLUMNS},
                (SELECT COUNT(*) FROM videos WHERE course_id = courses.id AND is_active = true) as video_count
             FROM courses
             WHERE is_active = true AND is_featured = true
             ORDER BY created_at DESC
             LIMIT 6`
        );

        const courses = await withAccessStatus(req, result.rows.map(withLicenceOptions));

        personalised(res);
        res.json({
            success: true,
            data: courses,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get course by slug
 */
const getCourseBySlug = async (req, res, next) => {
    try {
        const { slug } = req.params;

        const result = await query(
            `SELECT ${COURSE_COLUMNS}
             FROM courses
             WHERE slug = $1 AND is_active = true
             LIMIT 1`,
            [slug]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }

        const [course] = await withAccessStatus(req, [withLicenceOptions(result.rows[0])]);
        personalised(res);
        res.json({
            success: true,
            data: course,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Create course (Admin only)
 */
const createCourse = async (req, res, next) => {
    try {
        const {
            name,
            slug,
            description,
            icon_name,
            is_featured,
            cover_image: coverImageData,
        } = req.body;
        // app_price is the course price now; older clients send `price`.
        // courses.price is kept equal to app_price for course cards and old app builds.
        let appPrice = Number(req.body.app_price ?? req.body.price ?? 0);
        let webAddonPrice = normalizeAddonPrice(req.body.web_addon_price);
        let webPrice = normalizeAddonPrice(req.body.web_price);
        const category = normalizeCategory(req.body.category) ?? null;
        const languages = normalizeLanguages(req.body.languages) ?? [];

        // Free course: every lesson open to everyone, every price 0.
        // Paid course: must have a licence a customer can pay for (₹1+).
        const isFree = parseFlag(req.body.is_free) === true;
        if (isFree) {
            appPrice = 0;
            webAddonPrice = 0;
            webPrice = 0;
        } else if (!hasPayableLicence({ app_price: appPrice, web_price: webPrice })) {
            return res.status(400).json({
                success: false,
                code: "NO_PRICE",
                message: "Set an Android or Website price of at least ₹1, or mark the course as free.",
            });
        }

        // Handle cover image - supports multiple formats:
        // 1. File upload via multipart/form-data (req.file)
        // 2. Base64 encoded image in JSON (req.body.cover_image as base64 string)
        // 3. URL string in JSON (req.body.cover_image as URL)
        let cover_image = null;

        if (req.file) {
            // Case 1: File uploaded via multipart/form-data
            const baseUrl = process.env.BACKEND_URL || "http://localhost:5001";
            cover_image = `${baseUrl}/uploads/images/${req.file.filename}`;
        } else if (coverImageData) {
            // Check if it's a base64 encoded image (starts with data:image/)
            if (coverImageData.startsWith("data:image/")) {
                // Case 2: Base64 encoded image in JSON
                try {
                    const imagesDir = path.join(
                        __dirname,
                        "../../uploads/images"
                    );
                    if (!fs.existsSync(imagesDir)) {
                        fs.mkdirSync(imagesDir, { recursive: true });
                    }

                    const base64Data = coverImageData.replace(
                        /^data:image\/\w+;base64,/,
                        ""
                    );
                    const buffer = Buffer.from(base64Data, "base64");

                    // Detect image type from data URL
                    const imageType = coverImageData
                        .split(";")[0]
                        .split("/")[1];
                    const ext = imageType === "jpeg" ? "jpg" : imageType;
                    const filename = `${uuidv4()}.${ext}`;
                    const filepath = path.join(imagesDir, filename);

                    fs.writeFileSync(filepath, buffer);

                    const baseUrl =
                        process.env.BACKEND_URL || "http://localhost:5001";
                    cover_image = `${baseUrl}/uploads/images/${filename}`;
                } catch (err) {
                    console.error("Error saving base64 image:", err);
                    return res.status(400).json({
                        success: false,
                        message: "Invalid base64 image data",
                    });
                }
            } else {
                // Case 3: URL string in JSON - use as is
                cover_image = coverImageData;
            }
        }

        const finalSlug = slug || generateSlug(name);

        // Check if slug already exists
        const existingSlug = await query(
            "SELECT id FROM courses WHERE slug = $1",
            [finalSlug]
        );
        if (existingSlug.rows.length > 0) {
            return res.status(409).json({
                success: false,
                message: "Course with this slug already exists",
            });
        }

        const result = await query(
            `INSERT INTO courses (name, slug, description, price, app_price, web_addon_price, web_price, cover_image, icon_name, is_featured, created_by,
                                  category, languages, is_free)
             VALUES ($1, $2, $3, $4, $4, $5, $10, $6, $7, $8, $9, $11, $12, $13)
             RETURNING ${COURSE_COLUMNS}`,
            [
                name,
                finalSlug,
                description || null,
                appPrice || 0,
                webAddonPrice ?? null,
                cover_image,
                icon_name || null,
                parseFlag(is_featured) || false,
                req.user.id,
                webPrice ?? null,
                category,
                languages,
                isFree,
            ]
        );

        const course = withLicenceOptions(result.rows[0]);

        res.status(201).json({
            success: true,
            message: "Course created successfully",
            data: course,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Update course (Admin only)
 */
const updateCourse = async (req, res, next) => {
    try {
        const { id } = req.params;
        const {
            name,
            slug,
            description,
            icon_name,
            is_featured,
            cover_image,
        } = req.body;
        // app_price wins; older clients send `price` (same meaning)
        let appPrice = req.body.app_price ?? req.body.price;
        let webAddonPrice = normalizeAddonPrice(req.body.web_addon_price);
        let webPrice = normalizeAddonPrice(req.body.web_price);
        const isFree = parseFlag(req.body.is_free);
        const category = normalizeCategory(req.body.category);
        const languages = normalizeLanguages(req.body.languages);

        // Check if course exists
        const existingCourse = await query(
            "SELECT id, is_free, price, app_price, web_price FROM courses WHERE id = $1",
            [id]
        );
        if (existingCourse.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }
        const current = existingCourse.rows[0];

        // Free: every price 0. Still paid after this update: it must keep a
        // licence a customer can pay for (₹1+).
        const freeAfter = isFree ?? current.is_free === true;
        if (freeAfter) {
            if (isFree === true || appPrice !== undefined) appPrice = 0;
            if (isFree === true || webAddonPrice !== undefined) webAddonPrice = 0;
            if (isFree === true || webPrice !== undefined) webPrice = 0;
        } else {
            // Free -> paid: the free course's 0 prices mean nothing now (a 0
            // add-on would be "website free with Android", a 0 web price an
            // unbuyable licence). Prices not sent become "not sold".
            if (current.is_free === true) {
                if (webAddonPrice === undefined) webAddonPrice = null;
                if (webPrice === undefined) webPrice = null;
            }
            const after = {
                app_price: appPrice !== undefined ? appPrice : current.app_price,
                price: current.price,
                web_price: webPrice !== undefined ? webPrice : current.web_price,
            };
            if (!hasPayableLicence(after)) {
                return res.status(400).json({
                    success: false,
                    code: "NO_PRICE",
                    message: "Set an Android or Website price of at least ₹1, or mark the course as free.",
                });
            }
        }

        // If slug is being updated, check if it's unique
        if (slug) {
            const slugCheck = await query(
                "SELECT id FROM courses WHERE slug = $1 AND id != $2",
                [slug, id]
            );
            if (slugCheck.rows.length > 0) {
                return res.status(409).json({
                    success: false,
                    message: "Course with this slug already exists",
                });
            }
        }

        const updates = [];
        const values = [];
        let paramCount = 1;

        if (name !== undefined) {
            updates.push(`name = $${paramCount++}`);
            values.push(name);
        }
        if (slug !== undefined) {
            updates.push(`slug = $${paramCount++}`);
            values.push(slug);
        }
        if (description !== undefined) {
            updates.push(`description = $${paramCount++}`);
            values.push(description);
        }
        if (appPrice !== undefined) {
            // price mirrors app_price (course cards, old app builds)
            updates.push(`app_price = $${paramCount}`);
            updates.push(`price = $${paramCount++}`);
            values.push(Number(appPrice));
        }
        if (webAddonPrice !== undefined) {
            updates.push(`web_addon_price = $${paramCount++}`);
            values.push(webAddonPrice);
        }
        if (webPrice !== undefined) {
            updates.push(`web_price = $${paramCount++}`);
            values.push(webPrice);
        }
        if (isFree !== undefined) {
            updates.push(`is_free = $${paramCount++}`);
            values.push(isFree);
        }
        if (category !== undefined) {
            updates.push(`category = $${paramCount++}`);
            values.push(category);
        }
        if (languages !== undefined) {
            updates.push(`languages = $${paramCount++}`);
            values.push(languages);
        }
        if (icon_name !== undefined) {
            updates.push(`icon_name = $${paramCount++}`);
            values.push(icon_name);
        }
        if (is_featured !== undefined) {
            updates.push(`is_featured = $${paramCount++}`);
            values.push(parseFlag(is_featured));
        }
        if (cover_image !== undefined) {
            updates.push(`cover_image = $${paramCount++}`);
            values.push(cover_image);
        }

        if (updates.length === 0) {
            return res.status(400).json({
                success: false,
                message: "No fields to update",
            });
        }

        updates.push(`updated_at = CURRENT_TIMESTAMP`);
        values.push(id);

        const result = await query(
            `UPDATE courses 
             SET ${updates.join(", ")}
             WHERE id = $${paramCount}
             RETURNING ${COURSE_COLUMNS}, updated_at`,
            values
        );

        const course = withLicenceOptions(result.rows[0]);

        res.json({
            success: true,
            message: "Course updated successfully",
            data: course,
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Delete course (Admin only)
 */
const deleteCourse = async (req, res, next) => {
    try {
        const { id } = req.params;

        // Check if course exists
        const existingCourse = await query(
            "SELECT id FROM courses WHERE id = $1",
            [id]
        );
        if (existingCourse.rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }

        // Soft delete - set is_active to false
        await query(
            `UPDATE courses 
             SET is_active = false, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [id]
        );

        res.json({
            success: true,
            message: "Course deleted successfully",
        });
    } catch (error) {
        next(error);
    }
};

/**
 * web_addon_price / web_price from a form/JSON body: '' or null = not offered.
 */
const normalizeAddonPrice = (value) => {
    if (value === undefined) return undefined;
    if (value === null || value === "") return null;
    return Number(value);
};

/**
 * Create the pending order + course_orders row for a checkout price
 * (utils/coursePricing.js). Razorpay then charges orders.total.
 */
const createCourseOrder = async (client, userId, course, pricing, deviceId = null) => {
    const orderRes = await client.query(
        `INSERT INTO orders (user_id, status, subtotal, shipping_cost, total)
         VALUES ($1, 'pending', $2, 0, $2)
         RETURNING id, status, total, created_at`,
        [userId, pricing.total]
    );
    const order = orderRes.rows[0];

    // course_orders links the order to the course and records what it paid for
    await client.query(
        `INSERT INTO course_orders (order_id, course_id, course_name, course_price,
                                    kind, app_price, web_addon_price, includes_web_access,
                                    includes_app_access, licence_type, web_price, device_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
            order.id,
            course.id,
            course.name,
            pricing.total,
            pricing.kind,
            pricing.app_price,
            pricing.web_addon_price,
            pricing.includes_web_access,
            // A website add-on order adds nothing to the app side
            pricing.kind === "web_addon" ? false : pricing.includes_app_access !== false,
            pricing.licence_type || null,
            pricing.web_price || 0,
            deviceId,
        ]
    );
    return order;
};

/**
 * Purchase course - creates an order for course purchase
 * This is separate from shop/product orders
 * We store course_id in course_orders table to track which orders are for courses
 */
const purchaseCourse = async (req, res, next) => {
    const client = await getClient();
    try {
        const { id: courseId } = req.params;
        const userId = req.user.id;

        await client.query("BEGIN");

        // Check if course exists and is active
        const courseRes = await client.query(
            `SELECT id, name, price, app_price, web_addon_price, web_price, is_free FROM courses WHERE id = $1 AND is_active = true`,
            [courseId]
        );

        if (courseRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Course not found or inactive",
            });
        }

        const course = courseRes.rows[0];

        // Free course: nothing to buy. Every lesson and PDF is already open to
        // everyone (no payment, KYC, email check or device lock).
        if (course.is_free === true) {
            await client.query("ROLLBACK");
            return res.json({
                success: true,
                code: "FREE_COURSE",
                message: "This course is free. All lessons are open, no purchase needed.",
                data: { is_free: true, access_granted: true, total: "0.00" },
            });
        }
        const includeWebAddon = req.body?.include_web_addon === true;
        const addWebAccess = req.body?.add_web_access === true;
        // 'web' | 'android' | 'both'; older website builds send include_web_addon
        const licenceType = req.body?.licence_type || null;

        // Does the user already own this course?
        const existingAccess = await client.query(
            `SELECT id, web_access FROM course_access
             WHERE user_id = $1 AND course_id = $2 AND is_active = true
             AND (access_end IS NULL OR access_end > CURRENT_TIMESTAMP)`,
            [userId, courseId]
        );
        const owned = existingAccess.rows[0] || null;

        // Accounts verify their email (6-digit code) before buying. New sign-ups
        // already have; older or admin-made accounts do it once.
        const verifiedCheck = await client.query(
            "SELECT email_verified FROM users WHERE id = $1",
            [userId]
        );
        const emailVerified = verifiedCheck.rows[0]?.email_verified === true;
        const refuseUnverified = async () => {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                code: "EMAIL_NOT_VERIFIED",
                requires_email_verification: true,
                message: "Verify your email before buying. We'll send you a 6-digit code.",
            });
        };

        // Website access bought later by someone who owns the app version
        if (addWebAccess) {
            if (!owned) {
                await client.query("ROLLBACK");
                return res.status(400).json({
                    success: false,
                    code: "COURSE_NOT_OWNED",
                    message: "Buy the course first: website access is an add-on to it.",
                });
            }
            if (owned.web_access) {
                await client.query("ROLLBACK");
                return res.status(400).json({
                    success: false,
                    code: "ALREADY_HAS_WEB_ACCESS",
                    message: "You already have website access to this course.",
                    already_purchased: true,
                });
            }

            if (!emailVerified) return refuseUnverified();

            const upgrade = priceWebAddonUpgrade(course);
            if (Number(upgrade.total) === 0) {
                // This course includes website playback free: no payment needed
                await client.query(
                    "UPDATE course_access SET web_access = true, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
                    [owned.id]
                );
                await client.query("COMMIT");
                return res.json({
                    success: true,
                    message: "Website access added.",
                    data: { web_access_granted: true },
                });
            }

            assertPayableOnline(upgrade);
            const order = await createCourseOrder(client, userId, course, upgrade);
            await client.query("COMMIT");
            return res.status(201).json({
                success: true,
                data: { order_id: order.id, ...upgrade },
            });
        }

        // FIRST: Check if user already has access to this course
        // This should be checked BEFORE KYC/terms to avoid unnecessary redirects
        if (owned) {
            await client.query("ROLLBACK");
            return res.status(400).json({
                success: false,
                message: "You already have access to this course",
                already_purchased: true,
            });
        }

        // Validate the licence before anything that redirects the customer
        if (licenceType && !["web", "android", "both"].includes(licenceType)) {
            await client.query("ROLLBACK");
            return res.status(400).json({
                success: false,
                code: "INVALID_LICENCE_TYPE",
                message: "Choose a Web, Android or Web + Android licence.",
            });
        }

        if (!emailVerified) return refuseUnverified();

        // Total comes from the database prices, never from the client
        const pricing = assertPayableOnline(
            priceLicenceCheckout(course, { licenceType, includeWebAddon })
        );

        // Check user type and course terms
        const userCheck = await client.query(
            `SELECT user_type, course_terms_accepted_at FROM users WHERE id = $1`,
            [userId]
        );

        if (userCheck.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        const user = userCheck.rows[0];

        // Business owners can buy courses by just accepting course terms
        if (user.user_type === "business_owner") {
            // Check if course terms accepted
            if (!user.course_terms_accepted_at) {
                await client.query("ROLLBACK");
                return res.status(403).json({
                    success: false,
                    message: "Course terms acceptance is required before purchasing courses.",
                    requires_course_terms: true,
                });
            }
            // Business owners don't need KYC for courses - they can proceed
        } else {
            // Students (or users without type) need Student KYC
            const kycCheck = await client.query(
                `SELECT id, status FROM kyc_verifications WHERE user_id = $1`,
                [userId]
            );

            if (
                kycCheck.rows.length === 0 ||
                kycCheck.rows[0].status !== "verified"
            ) {
                await client.query("ROLLBACK");
                return res.status(403).json({
                    success: false,
                    message:
                        "Student KYC verification is required before purchasing courses. Please complete your KYC first.",
                    requires_student_kyc: true,
                    kyc_status:
                        kycCheck.rows.length > 0
                            ? kycCheck.rows[0].status
                            : "not_completed",
                });
            }

            // Check if course terms accepted
            if (!user.course_terms_accepted_at) {
                await client.query("ROLLBACK");
                return res.status(403).json({
                    success: false,
                    message: "Course terms acceptance is required before purchasing courses.",
                    requires_course_terms: true,
                });
            }

            // Set user type to student if not set
            if (!user.user_type) {
                await client.query(
                    "UPDATE users SET user_type = 'student' WHERE id = $1",
                    [userId]
                );
            }
        }

        // Android licence: the phone it plays on. Required unless the account
        // already has a phone (then that phone is used). Older website builds
        // (no licence_type) send none: the next app login binds, as before.
        let deviceId = null;
        if (pricing.includes_app_access && licenceType) {
            const deviceCheck = await checkCheckoutDevice(
                client.query.bind(client),
                userId,
                req.body?.device_id
            );
            if (!deviceCheck.ok) {
                await client.query("ROLLBACK");
                return res
                    .status(
                        deviceCheck.code === "DEVICE_IN_USE" || deviceCheck.code === "DEVICE_ID_DIFFERENT"
                            ? 409
                            : 400
                    )
                    .json({
                        success: false,
                        code: deviceCheck.code,
                        message: deviceCheck.message,
                        requires_device_id: true,
                        data: {
                            bound_device_id: deviceCheck.binding?.device_id || null,
                            bound_device_model: deviceCheck.binding?.device_model || null,
                        },
                    });
            }
            deviceId = deviceCheck.device?.deviceId || deviceCheck.binding?.device_id || null;
        }

        const order = await createCourseOrder(client, userId, course, pricing, deviceId);

        await client.query("COMMIT");

        res.status(201).json({
            success: true,
            data: {
                order_id: order.id,
                ...pricing,
                device_id: deviceId,
            },
        });
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch {}
        if (error instanceof PricingError) {
            return res.status(400).json({
                success: false,
                code: error.code,
                message: error.message,
            });
        }
        next(error);
    } finally {
        client.release();
    }
};

/**
 * Grant course access to a user (Admin only)
 *
 * Identify the user by user_id, or enroll by email: an email that belongs to
 * an account is linked to it; an email with no account needs first_name and
 * last_name, and the account is created here (they get an email to set their
 * password). Never reports "already exists" for an email without a user.
 */
const grantCourseAccess = async (req, res, next) => {
    const client = await getClient();
    const run = client.query.bind(client);
    try {
        const { id: courseId } = req.params;
        const { user_id, email: rawEmail, access_start, access_end } = req.body;
        // Licence: Android unless the admin picks otherwise (web_access /
        // app_access flags; older admin builds only send web_access)
        const webAccess = req.body.web_access === true;
        const appAccess = req.body.app_access !== false;
        const firstName = String(req.body.first_name || "").trim();
        const lastName = String(req.body.last_name || "").trim();
        const adminId = req.user.id;

        // Validate required fields
        if ((!user_id && !rawEmail) || !access_start || !access_end) {
            return res.status(400).json({
                success: false,
                message:
                    "A user (or email), access_start and access_end are required",
            });
        }

        if (
            Number.isNaN(Date.parse(access_start)) ||
            Number.isNaN(Date.parse(access_end)) ||
            new Date(access_end) <= new Date(access_start)
        ) {
            return res.status(400).json({
                success: false,
                message: "Access end must be after access start",
            });
        }

        await client.query("BEGIN");

        // Check if course exists
        const courseCheck = await client.query(
            "SELECT id, name FROM courses WHERE id = $1 AND is_active = true",
            [courseId]
        );

        if (courseCheck.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }

        const course = courseCheck.rows[0];

        let user;
        let userCreated = false;

        if (user_id) {
            const userCheck = await client.query(
                "SELECT id, email, first_name, last_name FROM users WHERE id = $1",
                [user_id]
            );

            if (userCheck.rows.length === 0) {
                await client.query("ROLLBACK");
                return res.status(404).json({
                    success: false,
                    message: "User not found",
                });
            }

            user = userCheck.rows[0];
        } else {
            const email = canonicalEmail(rawEmail);
            if (!email) {
                await client.query("ROLLBACK");
                return res.status(400).json({
                    success: false,
                    message: "Please provide a valid email address",
                });
            }

            // users is the only account store: link to it if it's there
            const [found] = await findUsersByEmail(
                run,
                rawEmail,
                "id, email, first_name, last_name"
            );

            if (found) {
                user = found;
            } else {
                if (!firstName || !lastName) {
                    await client.query("ROLLBACK");
                    return res.status(404).json({
                        success: false,
                        code: "USER_NOT_FOUND",
                        message:
                            "No account uses this email yet. Enter the person's first and last name to create one.",
                    });
                }

                const created = await client.query(
                    `INSERT INTO users (email, password_hash, first_name, last_name, role, email_verified)
                     VALUES ($1, $2, $3, $4, 'user', false)
                     RETURNING id, email, first_name, last_name`,
                    [email, await unusablePasswordHash(), firstName, lastName]
                );
                user = created.rows[0];
                userCreated = true;
            }
        }

        // Already has access that hasn't ended (current or starting later):
        // same rule revokeCourseAccess uses, so a second grant can't add a
        // duplicate row for a future-dated period
        const existingAccess = await client.query(
            `SELECT id FROM course_access
             WHERE user_id = $1 AND course_id = $2 AND is_active = true
             AND access_end > CURRENT_TIMESTAMP`,
            [user.id, courseId]
        );

        if (existingAccess.rows.length > 0) {
            await client.query("ROLLBACK");
            return res.status(400).json({
                success: false,
                code: "ALREADY_HAS_ACCESS",
                message: `${user.email} already has current or upcoming access to this course. Remove it first to change the dates.`,
            });
        }

        // Create course access (without request_id since it's direct grant)
        const accessResult = await client.query(
            `INSERT INTO course_access (user_id, course_id, request_id, access_start, access_end, granted_by,
                                        app_access, web_access)
             VALUES ($1, $2, NULL, $3, $4, $5, $7, $6)
             RETURNING id, access_start, access_end, app_access, web_access`,
            [user.id, courseId, access_start, access_end, adminId, webAccess, appAccess]
        );

        // Unlock all videos for the course
        await client.query(
            `INSERT INTO video_progress (user_id, video_id, course_id, is_unlocked, unlocked_at)
             SELECT $1, v.id, $2, true, CURRENT_TIMESTAMP
             FROM videos v
             WHERE v.course_id = $2 AND v.is_active = true
             ON CONFLICT (user_id, video_id) 
             DO UPDATE SET is_unlocked = true, unlocked_at = CURRENT_TIMESTAMP`,
            [user.id, courseId]
        );

        // New account: a link to set their password (only the hash is stored)
        const setupToken = userCreated
            ? await issuePasswordToken(run, user.id, SETUP_TTL_HOURS)
            : null;

        await client.query("COMMIT");

        const userName =
            `${user.first_name || ""} ${user.last_name || ""}`.trim() ||
            user.email;

        // Create notification for user
        const { createNotification } = require("./notificationController");
        createNotification(
            user.id,
            "course_access_granted",
            "Course Access Granted! 🎉",
            `You have been granted access to "${course.name}". You can now access all course content.`,
            {
                course_id: courseId,
                course_name: course.name,
                access_start: access_start,
                access_end: access_end,
            }
        ).catch((err) => console.error("Failed to create notification:", err));

        let setupEmailSent = null;
        if (userCreated) {
            // One email for a new account: set your password + the course
            const mail = await sendAccountSetupEmail(
                user.email,
                userName,
                setupToken,
                course.name,
                "3 days"
            );
            setupEmailSent = Boolean(mail?.success);
        } else {
            sendCourseAccessApprovedEmail(
                user.email,
                userName,
                course.name,
                access_start,
                access_end
            ).catch((err) =>
                console.error(
                    "Failed to send course access approval email:",
                    err
                )
            );
        }

        let message = "Course access granted successfully";
        if (userCreated) {
            message = setupEmailSent
                ? `Account created for ${user.email} and course access granted. They were emailed a link to set their password.`
                : `Account created for ${user.email} and course access granted, but the set-password email could not be sent. Use "Send password reset link" on this user in the Users tab.`;
        }

        res.json({
            success: true,
            message,
            data: {
                ...accessResult.rows[0],
                user: {
                    id: user.id,
                    email: user.email,
                    first_name: user.first_name,
                    last_name: user.last_name,
                },
                user_created: userCreated,
                setup_email_sent: setupEmailSent,
            },
        });
    } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        // Same email enrolled by two admins at the same moment
        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                message:
                    "That email was registered a moment ago. Please try again to link it.",
            });
        }
        next(error);
    } finally {
        client.release();
    }
};

/**
 * Revoke course access from a user (Admin only)
 */
const revokeCourseAccess = async (req, res, next) => {
    const client = await getClient();
    try {
        const { id: courseId } = req.params;
        const { user_id } = req.body;

        if (!user_id) {
            return res.status(400).json({
                success: false,
                message: "user_id is required",
            });
        }

        await client.query("BEGIN");

        const courseCheck = await client.query(
            "SELECT id, name FROM courses WHERE id = $1 AND is_active = true",
            [courseId]
        );

        if (courseCheck.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Course not found",
            });
        }

        const userCheck = await client.query(
            "SELECT id, email, first_name, last_name FROM users WHERE id = $1",
            [user_id]
        );

        if (userCheck.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        const accessResult = await client.query(
            `UPDATE course_access
             SET is_active = false,
                 access_end = LEAST(access_end, CURRENT_TIMESTAMP)
             WHERE user_id = $1
             AND course_id = $2
             AND is_active = true
             AND access_end > CURRENT_TIMESTAMP
             RETURNING id`,
            [user_id, courseId]
        );

        if (accessResult.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "No active course access found for this user",
            });
        }

        await client.query("COMMIT");

        res.json({
            success: true,
            message: "Course access removed successfully",
            data: {
                revoked_count: accessResult.rows.length,
            },
        });
    } catch (error) {
        await client.query("ROLLBACK");
        next(error);
    } finally {
        client.release();
    }
};

module.exports = {
    getAllCourses,
    getFeaturedCourses,
    getCourseBySlug,
    createCourse,
    updateCourse,
    deleteCourse,
    purchaseCourse,
    grantCourseAccess,
    revokeCourseAccess,
};
