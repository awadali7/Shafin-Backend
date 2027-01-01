const crypto = require("crypto");
const { getClient } = require("../config/database");
const {
    getRazorpayClient,
    MIN_PAYMENT_PAISE,
    BELOW_MINIMUM_MESSAGE,
    razorpayErrorReason,
} = require("../config/razorpay");
const { createNotification } = require("./notificationController");
const { getSiteUrl } = require("../utils/helpers");
const {
    grantPaidCourseOrder,
    courseGrantNotification,
} = require("../utils/courseGrant");
const {
    sendCoursePurchaseSuccessEmail,
    sendProductExtraInfoEmail,
} = require("../config/email");

function toPaise(amountInRupees) {
    const n = Number(amountInRupees);
    if (!Number.isFinite(n)) return 0;
    return Math.round(n * 100);
}

function verifyRazorpayPaymentSignature({
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    key_secret,
}) {
    const payload = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expected = crypto
        .createHmac("sha256", key_secret)
        .update(payload)
        .digest("hex");
    return expected === razorpay_signature;
}

async function grantDigitalEntitlementsForOrder(
    client,
    orderId,
    userId,
    grantedBy
) {
    const itemsRes = await client.query(
        `SELECT oi.product_id, oi.product_type, p.product_extra_info_id, p.name 
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = $1`,
        [orderId]
    );

    const digitalIds = itemsRes.rows
        .filter((i) => i.product_type === "digital")
        .map((i) => i.product_id);

    for (const productId of digitalIds) {
        await client.query(
            `INSERT INTO product_entitlements (user_id, product_id, source, order_id, granted_by, note)
             VALUES ($1,$2,'order',$3,$4,$5)
             ON CONFLICT (user_id, product_id) DO NOTHING`,
            [userId, productId, orderId, grantedBy, "Granted by paid order"]
        );
    }

    // Dispatch Product Extra Info emails if any
    try {
        const userRes = await client.query(`SELECT email, first_name FROM users WHERE id = $1`, [userId]);
        const user = userRes.rows[0];
        // Same website address as every other email link (www., see getSiteUrl)
        const frontendUrl = getSiteUrl();

        for (const item of itemsRes.rows) {
            if (item.product_extra_info_id) {
                const extraInfoRes = await client.query(
                    `SELECT id, title, slug FROM product_extra_infos WHERE id = $1`,
                    [item.product_extra_info_id]
                );
                const extraInfo = extraInfoRes.rows[0];
                if (!extraInfo) continue;

                await client.query(
                    `INSERT INTO product_extra_info_access (user_id, product_extra_info_id, source, granted_by, note)
                     VALUES ($1, $2, 'order', $3, $4)
                     ON CONFLICT (user_id, product_extra_info_id) DO UPDATE
                     SET source = 'order',
                         note = EXCLUDED.note,
                         updated_at = CURRENT_TIMESTAMP`,
                    [
                        userId,
                        item.product_extra_info_id,
                        grantedBy,
                        `Granted by paid order for ${item.name}`,
                    ]
                );

                await sendProductExtraInfoEmail(
                    user.email,
                    user.first_name,
                    item.name,
                    extraInfo.title,
                    `${frontendUrl}/product-extra-info/${extraInfo.slug}`
                );
            }
        }
    } catch (e) {
        console.error("Failed to send Product Extra Info emails:", e);
    }
}

/**
 * User: create a Razorpay order for an internal order (pending)
 * body: { order_id }
 */
const createRazorpayOrder = async (req, res, next) => {
    const client = await getClient();
    try {
        const { order_id } = req.body || {};
        if (!order_id) {
            return res.status(400).json({
                success: false,
                message: "order_id is required",
            });
        }

        await client.query("BEGIN");

        const orderRes = await client.query(
            `SELECT id, user_id, status, total, payment_reference
             FROM orders
             WHERE id = $1
             LIMIT 1`,
            [order_id]
        );
        if (orderRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Order not found",
            });
        }

        const order = orderRes.rows[0];
        if (order.user_id !== req.user.id) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                message: "Not allowed",
            });
        }

        if (order.status !== "pending") {
            await client.query("ROLLBACK");
            return res.status(400).json({
                success: false,
                message: `Order is not pending (status: ${order.status})`,
            });
        }

        const keyId = process.env.RAZORPAY_KEY_ID;
        const keySecret = process.env.RAZORPAY_KEY_SECRET;
        if (!keyId || !keySecret) {
            await client.query("ROLLBACK");
            return res.status(500).json({
                success: false,
                message:
                    "Razorpay is not configured. Missing RAZORPAY_KEY_ID/RAZORPAY_KEY_SECRET.",
            });
        }

        const amount = toPaise(order.total);
        // Razorpay would refuse it (orders made before this check, shop items under ₹1)
        if (amount < MIN_PAYMENT_PAISE) {
            await client.query("ROLLBACK");
            return res.status(400).json({
                success: false,
                code: "AMOUNT_BELOW_MINIMUM",
                message: BELOW_MINIMUM_MESSAGE,
            });
        }

        const razorpay = getRazorpayClient();

        // If we already created a Razorpay order and stored it, reuse it
        if (
            order.payment_reference &&
            String(order.payment_reference).startsWith("order_")
        ) {
            await client.query("COMMIT");
            return res.json({
                success: true,
                data: {
                    key_id: keyId,
                    razorpay_order_id: order.payment_reference,
                    amount,
                    currency: "INR",
                    internal_order_id: order.id,
                },
            });
        }

        const rpOrder = await razorpay.orders.create({
            amount,
            currency: "INR",
            receipt: `order_${order.id.substring(0, 8)}`,
            notes: {
                internal_order_id: order.id,
                user_id: order.user_id,
            },
        });

        await client.query(
            `UPDATE orders
             SET payment_provider = 'razorpay',
                 payment_reference = $2
             WHERE id = $1`,
            [order.id, rpOrder.id]
        );

        await client.query("COMMIT");

        res.json({
            success: true,
            data: {
                key_id: keyId,
                razorpay_order_id: rpOrder.id,
                amount,
                currency: rpOrder.currency || "INR",
                internal_order_id: order.id,
            },
        });
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch {}
        // Razorpay said no: pass its reason on instead of "Server Error"
        const reason = razorpayErrorReason(error);
        if (reason) {
            console.error("Razorpay refused the order:", error);
            return res.status(502).json({
                success: false,
                code: "PAYMENT_PROVIDER_ERROR",
                message: `The payment could not be started: ${reason}`,
            });
        }
        next(error);
    } finally {
        client.release();
    }
};

/**
 * User: verify Razorpay payment and mark order paid (unlocks entitlements)
 * body: { internal_order_id, razorpay_order_id, razorpay_payment_id, razorpay_signature }
 */
const verifyRazorpayPayment = async (req, res, next) => {
    const client = await getClient();
    try {
        const {
            internal_order_id,
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
        } = req.body || {};

        if (
            !internal_order_id ||
            !razorpay_order_id ||
            !razorpay_payment_id ||
            !razorpay_signature
        ) {
            return res.status(400).json({
                success: false,
                message:
                    "internal_order_id, razorpay_order_id, razorpay_payment_id, razorpay_signature are required",
            });
        }

        const keySecret = process.env.RAZORPAY_KEY_SECRET;
        if (!keySecret) {
            return res.status(500).json({
                success: false,
                message: "Missing RAZORPAY_KEY_SECRET",
            });
        }

        const ok = verifyRazorpayPaymentSignature({
            razorpay_order_id,
            razorpay_payment_id,
            razorpay_signature,
            key_secret: keySecret,
        });

        if (!ok) {
            return res.status(400).json({
                success: false,
                message: "Invalid payment signature",
            });
        }

        await client.query("BEGIN");

        const orderRes = await client.query(
            `SELECT id, user_id, status, payment_reference, total
             FROM orders
             WHERE id = $1
             LIMIT 1`,
            [internal_order_id]
        );
        if (orderRes.rows.length === 0) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Order not found",
            });
        }

        const order = orderRes.rows[0];
        if (order.user_id !== req.user.id) {
            await client.query("ROLLBACK");
            return res.status(403).json({
                success: false,
                message: "Not allowed",
            });
        }

        // Optional safety: ensure the razorpay_order_id matches what we stored
        if (
            order.payment_reference &&
            order.payment_reference !== razorpay_order_id
        ) {
            await client.query("ROLLBACK");
            return res.status(400).json({
                success: false,
                message: "Payment order mismatch",
            });
        }

        if (order.status === "paid") {
            // Already paid, skip
            await client.query("COMMIT");
            return res.json({
                success: true,
                message: "Order already marked as paid",
            });
        }

        await client.query(
            `UPDATE orders
             SET status = 'paid',
                 payment_provider = 'razorpay',
                 payment_reference = $2,
                 updated_at = NOW()
             WHERE id = $1`,
            [order.id, razorpay_payment_id]
        );

        // Reduce stock for physical products (only when payment succeeds!)
        const orderItemsRes = await client.query(
            `SELECT oi.product_id, oi.quantity, p.product_type
             FROM order_items oi
             JOIN products p ON p.id = oi.product_id
             WHERE oi.order_id = $1 AND p.product_type = 'physical'`,
            [order.id]
        );

        for (const item of orderItemsRes.rows) {
            await client.query(
                `UPDATE products
                 SET stock_quantity = GREATEST(COALESCE(stock_quantity, 0) - $1, 0)
                 WHERE id = $2`,
                [item.quantity, item.product_id]
            );
        }

        // Grant entitlements based on order type
        // Check if this is a course order or product order
        const courseGrant = await grantPaidCourseOrder(client, order, {
            grantedBy: req.user.id,
        });

        if (courseGrant) {
            // Course order: access granted by grantPaidCourseOrder (utils/courseGrant.js)
            const { courseId, courseName, accessEnd } = courseGrant;
            const grantText = courseGrantNotification(courseGrant);

            // Create notification for course purchase success
            createNotification(
                order.user_id,
                "course_access_granted",
                grantText.title,
                grantText.message,
                {
                    course_id: courseId,
                    course_name: courseName,
                    order_id: order.id,
                    payment_id: razorpay_payment_id,
                    access_start: new Date().toISOString(),
                    access_end: accessEnd.toISOString(),
                }
            ).catch((err) =>
                console.error("Failed to create purchase notification:", err)
            );

            try {
                const userRes = await client.query(
                    `SELECT email, first_name, last_name FROM users WHERE id = $1`,
                    [order.user_id]
                );
                const user = userRes.rows[0];
                const userName =
                    `${user?.first_name || ""} ${user?.last_name || ""}`.trim() ||
                    user?.email ||
                    "Customer";

                if (user?.email) {
                    await sendCoursePurchaseSuccessEmail(
                        user.email,
                        userName,
                        courseName,
                        String(order.id),
                        accessEnd.toISOString()
                    );
                }
            } catch (err) {
                console.error(
                    "Failed to send course purchase confirmation email:",
                    err
                );
            }
        } else {
            // This is a product order - grant digital entitlements
            await grantDigitalEntitlementsForOrder(
                client,
                order.id,
                order.user_id,
                req.user.id
            );

            // Get product details for notification
            const productsRes = await client.query(
                `SELECT 
                    oi.product_id,
                    oi.product_type,
                    oi.quantity,
                    oi.unit_price,
                    p.name as product_name
                 FROM order_items oi
                 LEFT JOIN products p ON oi.product_id = p.id
                 WHERE oi.order_id = $1`,
                [order.id]
            );

            const products = productsRes.rows;
            const productNames = products
                .map((p) => p.product_name || `Product ${p.product_id}`)
                .join(", ");
            const productCount = products.length;

            // Create product purchase notification
            createNotification(
                order.user_id,
                "product_purchased",
                "Product Purchase Successful! 🎉",
                productCount === 1
                    ? `You've successfully purchased "${productNames}". You can now access your digital product.`
                    : `You've successfully purchased ${productCount} products: ${productNames}. You can now access your digital products.`,
                {
                    order_id: order.id,
                    payment_id: razorpay_payment_id,
                    amount: order.total,
                    products: products.map((p) => ({
                        product_id: p.product_id,
                        product_name: p.product_name || `Product ${p.product_id}`,
                        product_type: p.product_type,
                        quantity: p.quantity,
                        price: p.unit_price,
                    })),
                    product_count: productCount,
                }
            ).catch((err) =>
                console.error("Failed to create product purchase notification:", err)
            );
        }

        await client.query("COMMIT");

        res.json({
            success: true,
            message: "Payment verified and order marked as paid",
        });
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch {}
        next(error);
    } finally {
        client.release();
    }
};

/**
 * Razorpay webhook handler
 * Verifies signature with RAZORPAY_WEBHOOK_SECRET.
 * Handles multiple payment events:
 * - payment.captured: Mark order as paid and grant entitlements
 * - payment.failed: Mark order as failed
 * - order.paid: Alternative confirmation for paid orders
 * - refund.created: Mark refund initiated
 * - refund.processed: Mark refund completed
 */
const razorpayWebhook = async (req, res, next) => {
    const client = await getClient();
    try {
        const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
        if (!webhookSecret) {
            return res.status(500).send("Missing RAZORPAY_WEBHOOK_SECRET");
        }

        const signature = req.headers["x-razorpay-signature"];
        const body = req.body; // raw Buffer
        if (!signature || !Buffer.isBuffer(body)) {
            return res.status(400).send("Invalid webhook payload");
        }

        const expected = crypto
            .createHmac("sha256", webhookSecret)
            .update(body)
            .digest("hex");

        if (expected !== signature) {
            return res.status(400).send("Invalid signature");
        }

        const payload = JSON.parse(body.toString("utf8"));
        const event = payload?.event;

        // Handle different event types
        switch (event) {
            case "payment.captured":
            case "order.paid": {
                // Handle successful payment
                const entity =
                    payload?.payload?.payment?.entity ||
                    payload?.payload?.order?.entity;
                const razorpayOrderId = entity?.order_id || entity?.id;
                const razorpayPaymentId =
                    entity?.id || entity?.payments?.[0]?.id;

                if (!razorpayOrderId) {
                    return res.status(200).send("No order_id");
                }

                await client.query("BEGIN");

                const orderRes = await client.query(
                    `SELECT id, user_id, status
                     FROM orders
                     WHERE payment_provider = 'razorpay'
                     AND payment_reference = $1
                     LIMIT 1`,
                    [razorpayOrderId]
                );

                if (orderRes.rows.length === 0) {
                    await client.query("ROLLBACK");
                    return res.status(200).send("No matching internal order");
                }

                const order = orderRes.rows[0];

                if (order.status === "paid") {
                    // Already processed
                    await client.query("COMMIT");
                    return res.status(200).send("OK");
                }

                await client.query(
                    `UPDATE orders
                     SET status = 'paid',
                         payment_provider = 'razorpay',
                         payment_reference = COALESCE($2, payment_reference),
                         updated_at = NOW()
                     WHERE id = $1`,
                    [order.id, razorpayPaymentId || null]
                );

                // Reduce stock for physical products (only when payment succeeds!)
                const orderItemsRes = await client.query(
                    `SELECT oi.product_id, oi.quantity, p.product_type
                     FROM order_items oi
                     JOIN products p ON p.id = oi.product_id
                     WHERE oi.order_id = $1 AND p.product_type = 'physical'`,
                    [order.id]
                );

                for (const item of orderItemsRes.rows) {
                    await client.query(
                        `UPDATE products
                         SET stock_quantity = GREATEST(COALESCE(stock_quantity, 0) - $1, 0)
                         WHERE id = $2`,
                        [item.quantity, item.product_id]
                    );
                }

                // Grant entitlements based on order type
                const courseGrant = await grantPaidCourseOrder(client, order, {
                    grantedBy: null,
                });

                if (courseGrant) {
                    // Course order: access granted by grantPaidCourseOrder (utils/courseGrant.js)
                    const { courseId, courseName, accessEnd } = courseGrant;
                    const grantText = courseGrantNotification(courseGrant);

                    // Create notification for course purchase success (from webhook)
                    createNotification(
                        order.user_id,
                        "course_access_granted",
                        grantText.title,
                        grantText.message,
                        {
                            course_id: courseId,
                            course_name: courseName,
                            order_id: order.id,
                            payment_id: razorpayPaymentId || null,
                            access_start: new Date().toISOString(),
                            access_end: accessEnd.toISOString(),
                        }
                    ).catch((err) =>
                        console.error(
                            "Failed to create purchase notification:",
                            err
                        )
                    );

                    try {
                        const userRes = await client.query(
                            `SELECT email, first_name, last_name FROM users WHERE id = $1`,
                            [order.user_id]
                        );
                        const user = userRes.rows[0];
                        const userName =
                            `${user?.first_name || ""} ${user?.last_name || ""}`.trim() ||
                            user?.email ||
                            "Customer";

                        if (user?.email) {
                            await sendCoursePurchaseSuccessEmail(
                                user.email,
                                userName,
                                courseName,
                                String(order.id),
                                accessEnd.toISOString()
                            );
                        }
                    } catch (err) {
                        console.error(
                            "Failed to send course purchase confirmation email:",
                            err
                        );
                    }
                } else {
                    // This is a product order - grant digital entitlements
                    await grantDigitalEntitlementsForOrder(
                        client,
                        order.id,
                        order.user_id,
                        null
                    );

                    // Get product details for notification
                    const productsRes = await client.query(
                        `SELECT 
                            oi.product_id,
                            oi.product_type,
                            oi.quantity,
                            oi.unit_price,
                            p.name as product_name
                         FROM order_items oi
                         LEFT JOIN products p ON oi.product_id = p.id
                         WHERE oi.order_id = $1`,
                        [order.id]
                    );

                    const products = productsRes.rows;
                    const productNames = products
                        .map((p) => p.product_name || `Product ${p.product_id}`)
                        .join(", ");
                    const productCount = products.length;

                    // Create product purchase notification (from webhook)
                    createNotification(
                        order.user_id,
                        "product_purchased",
                        "Product Purchase Successful! 🎉",
                        productCount === 1
                            ? `You've successfully purchased "${productNames}". You can now access your digital product.`
                            : `You've successfully purchased ${productCount} products: ${productNames}. You can now access your digital products.`,
                        {
                            order_id: order.id,
                            payment_id: razorpayPaymentId || null,
                            amount: order.total,
                            products: products.map((p) => ({
                                product_id: p.product_id,
                                product_name: p.product_name || `Product ${p.product_id}`,
                                product_type: p.product_type,
                                quantity: p.quantity,
                                price: p.unit_price,
                            })),
                            product_count: productCount,
                        }
                    ).catch((err) =>
                        console.error(
                            "Failed to create product purchase notification:",
                            err
                        )
                    );
                }

                await client.query("COMMIT");

                return res.status(200).send("OK");
            }

            case "payment.failed": {
                // Handle failed payment
                const entity = payload?.payload?.payment?.entity;
                const razorpayOrderId = entity?.order_id;
                const failureReason = entity?.error_description || entity?.error_reason || "Payment failed";

                if (!razorpayOrderId) {
                    return res.status(200).send("No order_id");
                }

                await client.query("BEGIN");

                const orderRes = await client.query(
                    `SELECT id, user_id, status, total
                     FROM orders
                     WHERE payment_provider = 'razorpay'
                     AND payment_reference = $1
                     LIMIT 1`,
                    [razorpayOrderId]
                );

                if (orderRes.rows.length === 0) {
                    await client.query("ROLLBACK");
                    return res.status(200).send("No matching internal order");
                }

                const order = orderRes.rows[0];

                // Only update if still pending
                if (order.status === "pending") {
                    await client.query(
                        `UPDATE orders
                         SET status = 'failed',
                             updated_at = NOW()
                         WHERE id = $1`,
                        [order.id]
                    );

                    // Check if this is a course order
                    const courseOrderCheck = await client.query(
                        `SELECT course_id, course_name FROM course_orders WHERE order_id = $1`,
                        [order.id]
                    );

                    if (courseOrderCheck.rows.length > 0) {
                        // Course purchase failed
                        const courseName = courseOrderCheck.rows[0].course_name || "Course";
                        createNotification(
                            order.user_id,
                            "payment_failed",
                            "Course Purchase Failed ❌",
                            `Your payment for "${courseName}" failed. Reason: ${failureReason}. Please try again.`,
                            {
                                order_id: order.id,
                                course_id: courseOrderCheck.rows[0].course_id,
                                course_name: courseName,
                                failure_reason: failureReason,
                                amount: order.total,
                            }
                        ).catch((err) =>
                            console.error(
                                "Failed to create payment failure notification:",
                                err
                            )
                        );
                    } else {
                        // Regular order failed
                        createNotification(
                            order.user_id,
                            "payment_failed",
                            "Payment Failed ❌",
                            `Your payment of ₹${order.total} failed. Reason: ${failureReason}. Please try again.`,
                            {
                                order_id: order.id,
                                failure_reason: failureReason,
                                amount: order.total,
                            }
                        ).catch((err) =>
                            console.error(
                                "Failed to create payment failure notification:",
                                err
                            )
                        );
                    }
                }

                await client.query("COMMIT");
                return res.status(200).send("OK");
            }

            case "refund.created":
            case "refund.processed": {
                // Handle refunds (optional - for future implementation)
                // You can add refund tracking logic here
                return res.status(200).send("OK");
            }

            default:
                // Ignore other events
                return res.status(200).send("Ignored");
        }
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch {}
        // Log error but return 200 to prevent Razorpay from retrying
        console.error("Webhook error:", error);
        return res.status(200).send("Error processed");
    } finally {
        client.release();
    }
};

module.exports = {
    createRazorpayOrder,
    verifyRazorpayPayment,
    razorpayWebhook,
};
