const nodemailer = require("nodemailer");
const { getSiteUrl } = require("../utils/helpers");
require("dotenv").config();

// Create reusable transporter object
const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST,
    port: parseInt(process.env.EMAIL_PORT || "587"),
    secure: process.env.EMAIL_PORT === "465", // true for 465, false for other ports
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS,
    },
});

// Verify connection configuration (only if email is configured)
if (
    process.env.EMAIL_USER &&
    process.env.EMAIL_PASS &&
    process.env.EMAIL_USER !== "your-email@gmail.com"
) {
    transporter.verify((error, success) => {
        if (error) {
            console.warn(
                "⚠️  Email service configuration error (emails will not be sent):",
                error.message
            );
        } else {
            console.log("✅ Email service is ready to send messages");
        }
    });
} else {
    console.log(
        "ℹ️  Email service not configured (using placeholder credentials)"
    );
}

/**
 * Send email
 */
const sendEmail = async (to, subject, html, text = "") => {
    const fromName = process.env.EMAIL_FROM_NAME || "DiagTools India";

    // Skip email sending if email is not properly configured
    if (
        !process.env.EMAIL_USER ||
        !process.env.EMAIL_PASS ||
        process.env.EMAIL_USER === "your-email@gmail.com"
    ) {
        console.warn(
            `⚠️  Email not sent (service not configured): ${subject} to ${to}`
        );
        return { success: false, message: "Email service not configured" };
    }

    try {
        const info = await transporter.sendMail({
            from: `"${fromName}" <${process.env.EMAIL_FROM}>`,
            to,
            subject,
            text,
            html,
        });

        console.log("✅ Email sent:", info.messageId);
        return { success: true, messageId: info.messageId };
    } catch (error) {
        console.error("❌ Error sending email:", error.message);
        // Don't throw error, just log it so the app doesn't crash
        return { success: false, error: error.message };
    }
};

/**
 * Send welcome email
 */
const sendWelcomeEmail = async (userEmail, userName) => {
    const subject = "Welcome to E-Learning Platform!";
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">Welcome to E-Learning Platform!</h2>
            <p>Hi ${userName},</p>
            <p>Thank you for registering with us. You can now explore our courses and start learning!</p>
            <p>Best regards,<br>E-Learning Platform Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send course access approved email
 */
const sendCourseAccessApprovedEmail = async (
    userEmail,
    userName,
    courseName,
    accessStart,
    accessEnd
) => {
    const subject = `Course Access Approved: ${courseName}`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">Course Access Approved!</h2>
            <p>Hi ${userName},</p>
            <p>Great news! Your request for <strong>${courseName}</strong> has been approved.</p>
            <p><strong>Access Period:</strong></p>
            <ul>
                <li>Start: ${new Date(accessStart).toLocaleString()}</li>
                <li>End: ${new Date(accessEnd).toLocaleString()}</li>
            </ul>
            <p>You can now access all course content. Happy learning!</p>
            <p>Best regards,<br>E-Learning Platform Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send course purchase success email
 */
const sendCoursePurchaseSuccessEmail = async (
    userEmail,
    userName,
    courseName,
    orderNumber,
    accessEnd
) => {
    const subject = `Course Purchase Confirmed: ${courseName}`;
    const frontendUrl = getSiteUrl();
    const coursesUrl = `${frontendUrl}/courses`;
    const accessText = accessEnd
        ? `Your access is active until ${new Date(accessEnd).toLocaleDateString()}.`
        : "Your access is now active.";

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #28a745;">Course Purchase Confirmed!</h2>
            <p>Hi ${userName},</p>
            <p>Your payment for <strong>${courseName}</strong> has been received successfully.</p>

            <div style="background-color: #d4edda; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>Order ID:</strong> ${orderNumber}</p>
                <p style="margin: 8px 0 0;">${accessText}</p>
            </div>

            <p>You can now start learning right away from your course library.</p>

            <div style="text-align: center; margin: 24px 0;">
                <a href="${coursesUrl}" style="background-color: #B00000; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">Browse My Courses</a>
            </div>

            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;

    return await sendEmail(userEmail, subject, html);
};

/**
 * Send course access rejected email
 */
const sendCourseAccessRejectedEmail = async (
    userEmail,
    userName,
    courseName,
    reason = ""
) => {
    const subject = `Course Access Request: ${courseName}`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">Course Access Request Update</h2>
            <p>Hi ${userName},</p>
            <p>Unfortunately, your request for <strong>${courseName}</strong> has been rejected.</p>
            ${reason ? `<p><strong>Reason:</strong> ${reason}</p>` : ""}
            <p>If you have any questions, please contact our support team.</p>
            <p>Best regards,<br>E-Learning Platform Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send password reset email
 * @param {string} expiresIn how long the link works, e.g. "1 hour"
 */
const sendPasswordResetEmail = async (
    userEmail,
    userName,
    resetToken,
    expiresIn = "1 hour"
) => {
    const resetUrl = `${getSiteUrl()}/reset-password?token=${resetToken}`;
    const subject = "Password Reset Request";
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">Password Reset Request</h2>
            <p>Hi ${escapeHtml(userName)},</p>
            <p>A password reset was requested for your DiagTools account. Click the link below to choose a new password:</p>
            <p><a href="${resetUrl}" style="background-color: #B00000; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px;">Reset Password</a></p>
            <p>This link will expire in ${escapeHtml(expiresIn)} and can be used once.</p>
            <p>If you didn't request this, you can ignore this email: your password stays the same.</p>
            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Account created by an admin: email a link to set the first password.
 * @param {string|null} courseName course they were enrolled in, if any
 * @param {string} expiresIn how long the link works, e.g. "3 days"
 */
const sendAccountSetupEmail = async (
    userEmail,
    userName,
    setupToken,
    courseName = null,
    expiresIn = "3 days"
) => {
    const setupUrl = `${getSiteUrl()}/reset-password?token=${setupToken}&setup=1`;
    const subject = "Your DiagTools account is ready: set your password";
    const courseLine = courseName
        ? `<p>You have been enrolled in <strong>${escapeHtml(courseName)}</strong>.</p>`
        : "";
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">Welcome to DiagTools</h2>
            <p>Hi ${escapeHtml(userName)},</p>
            <p>An account has been created for you on DiagTools with this email address.</p>
            ${courseLine}
            <p>Click the button below to set your password, then log in with this email address.</p>
            <p><a href="${setupUrl}" style="background-color: #B00000; color: white; padding: 10px 20px; text-decoration: none; border-radius: 5px;">Set Password</a></p>
            <p>This link will expire in ${escapeHtml(expiresIn)}. If it does, use "Forgot password?" on the login screen to get a new one.</p>
            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * One-time code for a website account: sign-up, email verification or
 * password reset (utils/otp.js). The code is only ever in this email.
 */
const ACCOUNT_CODE_COPY = {
    signup: {
        subject: "Your DiagTools sign-up code",
        intro: "Use this code to finish creating your DiagTools account:",
    },
    verify_email: {
        subject: "Verify your email for DiagTools",
        intro: "Use this code to verify your email address:",
    },
    reset_password: {
        subject: "Your DiagTools password reset code",
        intro: "Use this code to choose a new password:",
    },
};

const sendAccountCodeEmail = async (userEmail, userName, code, purpose, ttlMinutes) => {
    const copy = ACCOUNT_CODE_COPY[purpose] || ACCOUNT_CODE_COPY.verify_email;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">${copy.subject}</h2>
            <p>Hi ${escapeHtml(userName || "there")},</p>
            <p>${copy.intro}</p>
            <p style="font-size: 32px; font-weight: bold; letter-spacing: 8px; margin: 24px 0;">${escapeHtml(code)}</p>
            <p>It expires in ${escapeHtml(ttlMinutes)} minutes. Don't share it with anyone: DiagTools staff will never ask for it.</p>
            <p>If you didn't ask for this, you can ignore this email.</p>
            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, copy.subject, html, `${copy.intro} ${code} (expires in ${ttlMinutes} minutes)`);
};

// App signup names are user-supplied and emailed to any address typed in,
// so escape them rather than letting someone send HTML from our domain.
const escapeHtml = (value) =>
    String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

/**
 * Send Pinout app verification code (signup or password reset)
 */
const sendAppOtpEmail = async (
    userEmail,
    userName,
    otp,
    purpose,
    expiresInMinutes = 10
) => {
    const isSignup = purpose === "signup";
    const subject = isSignup
        ? `${otp} is your Pinout app verification code`
        : `${otp} is your Pinout app password reset code`;
    const intro = isSignup
        ? "Use this code to verify your email and create your Pinout app account:"
        : "Use this code to reset your Pinout app password:";
    const footer = isSignup
        ? "If you didn't sign up for the Pinout app, you can ignore this email."
        : "If you didn't ask to reset your password, you can ignore this email.";
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">Pinout App</h2>
            <p>Hi ${escapeHtml(userName)},</p>
            <p>${intro}</p>
            <p style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #111;">${otp}</p>
            <p>This code will expire in ${expiresInMinutes} minutes.</p>
            <p>${footer}</p>
            <p>Best regards,<br>DiagTools Team</p>
        </div>
    `;
    const text = `Your Pinout app code is ${otp}. It expires in ${expiresInMinutes} minutes.`;
    return await sendEmail(userEmail, subject, html, text);
};

/**
 * Send Pinout app access approved email
 */
const sendAppAccessApprovedEmail = async (userEmail, userName, serialNumber) => {
    const subject = "Your Pinout app access is approved";
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #28a745;">✅ Pinout App Access Approved</h2>
            <p>Hi ${escapeHtml(userName)},</p>
            <p>Your serial number <strong>${escapeHtml(serialNumber)}</strong> has been verified.</p>
            <p>Open the Pinout app to start using it.</p>
            <p>Best regards,<br>DiagTools Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send Pinout app access rejected email
 */
const sendAppAccessRejectedEmail = async (
    userEmail,
    userName,
    serialNumber,
    reason
) => {
    const subject = "Your Pinout app request needs attention";
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #dc3545;">⚠️ Pinout App Request Not Approved</h2>
            <p>Hi ${escapeHtml(userName)},</p>
            <p>We couldn't verify the serial number <strong>${escapeHtml(serialNumber)}</strong> on your Pinout app account.</p>
            ${
                reason
                    ? `<div style="background-color: #f8d7da; border-left: 4px solid #dc3545; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>Reason:</strong></p>
                <p style="margin: 10px 0;">${escapeHtml(reason)}</p>
            </div>`
                    : ""
            }
            <p>You can open the Pinout app and submit the correct serial number.</p>
            <p>Best regards,<br>DiagTools Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

// "desktop - Chrome on Windows", escaped; sessions saved without details still read sensibly
const describeLoginDevice = (info) =>
    `${escapeHtml(info?.deviceType || "Device")} - ${escapeHtml(
        info?.browser || "Unknown browser"
    )} on ${escapeHtml(info?.os || "Unknown OS")}`;

/**
 * Send multiple device login warning email
 *
 * @param {object} currentDevice getDeviceInfo() of the new login
 * @param {object[]} previousDevices ended user_sessions rows:
 *   { device_info (JSONB), ip_address, last_activity }
 */
const sendMultipleDeviceWarningEmail = async (
    userEmail,
    userName,
    currentDevice,
    previousDevices = []
) => {
    const subject = "⚠️ New Device Login Detected";
    const deviceList = previousDevices
        .map((session) => {
            const lastActive = session.last_activity
                ? new Date(session.last_activity).toLocaleString()
                : "unknown";
            return `
        <li>
            <strong>${describeLoginDevice(session.device_info)}</strong><br>
            <small>IP: ${escapeHtml(session.ip_address || "unknown")} | Last active: ${escapeHtml(
                lastActive
            )}</small>
        </li>
    `;
        })
        .join("");

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">⚠️ New Device Login Detected</h2>
            <p>Hi ${escapeHtml(userName)},</p>
            <p>We detected a login from a new device. Your previous session has been logged out for security.</p>
            
            <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
                <h3 style="margin-top: 0; color: #856404;">New Login Details:</h3>
                <p>
                    <strong>Device:</strong> ${describeLoginDevice(currentDevice)}<br>
                    <strong>Time:</strong> ${new Date().toLocaleString()}
                </p>
            </div>

            ${
                previousDevices.length > 0
                    ? `
            <div style="background-color: #f8f9fa; padding: 15px; margin: 20px 0;">
                <h3 style="margin-top: 0;">Previous Active Sessions (now logged out):</h3>
                <ul style="margin: 10px 0; padding-left: 20px;">
                    ${deviceList}
                </ul>
            </div>
            `
                    : ""
            }

            <p><strong>If this wasn't you:</strong></p>
            <ul>
                <li>Change your password immediately</li>
                <li>Review your account security settings</li>
                <li>Contact support if you notice any suspicious activity</li>
            </ul>

            <p>Best regards,<br>E-Learning Platform Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send KYC approved email
 */
const sendKYCApprovedEmail = async (userEmail, userName, kycType = "Student KYC") => {
    const subject = `${kycType} Verification Approved!`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #28a745;">✅ ${kycType} Verification Approved!</h2>
            <p>Hi ${userName},</p>
            <p>Great news! Your ${kycType} verification has been approved.</p>
            
            ${kycType === "Student KYC" ? `
            <div style="background-color: #d4edda; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>You can now:</strong></p>
                <ul style="margin: 10px 0;">
                    <li>Purchase courses directly</li>
                    <li>Buy regular products</li>
                    <li>Upgrade to Business Owner to purchase KYC-required products</li>
                </ul>
            </div>
            ` : `
            <div style="background-color: #d4edda; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>You can now:</strong></p>
                <ul style="margin: 10px 0;">
                    <li>Purchase courses</li>
                    <li>Buy all products including KYC-required items</li>
                    <li>Place bulk orders</li>
                </ul>
            </div>
            `}
            
            <p>Start exploring our platform and make your first purchase!</p>
            <p>Best regards,<br>E-Learning Platform Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send KYC rejected email
 */
const sendKYCRejectedEmail = async (userEmail, userName, reason, kycType = "Student KYC") => {
    const subject = `${kycType} Verification Needs Review`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #dc3545;">⚠️ ${kycType} Verification Needs Review</h2>
            <p>Hi ${userName},</p>
            <p>We've reviewed your ${kycType} submission and unfortunately we need some clarification.</p>
            
            <div style="background-color: #f8d7da; border-left: 4px solid #dc3545; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>Reason:</strong></p>
                <p style="margin: 10px 0;">${reason}</p>
            </div>
            
            <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>What's next?</strong></p>
                <ul style="margin: 10px 0;">
                    <li>Review the reason above</li>
                    <li>Prepare the required documents</li>
                    <li>Resubmit your ${kycType} information</li>
                </ul>
            </div>
            
            <p>If you have any questions, please contact our support team.</p>
            <p>Best regards,<br>E-Learning Platform Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send KYC pending email (when submitted)
 */
const sendKYCPendingEmail = async (userEmail, userName, kycType = "Student KYC") => {
    const subject = `${kycType} Submitted Successfully`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">📋 ${kycType} Submitted!</h2>
            <p>Hi ${userName},</p>
            <p>Thank you for submitting your ${kycType} information.</p>
            
            <div style="background-color: #fff3cd; border-left: 4px solid #ffc107; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>What happens next?</strong></p>
                <p style="margin: 10px 0;">Our team will review your submission during business hours (9 AM - 6 PM, business days). You'll receive an email notification once your verification is approved.</p>
            </div>
            
            <div style="background-color: #d1ecf1; border-left: 4px solid #17a2b8; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>Review Time:</strong></p>
                <p style="margin: 10px 0;">Usually within 1-2 business days</p>
            </div>
            
            <p>Thank you for your patience!</p>
            <p>Best regards,<br>E-Learning Platform Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send Order Confirmed / Paid Email
 */
const sendOrderConfirmedEmail = async (userEmail, userName, orderNumber, orderTotal) => {
    const subject = `Order Confirmed – #${orderNumber}`;
    const frontendUrl = getSiteUrl();
    const orderUrl = `${frontendUrl}/orders`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #28a745;">✅ Order Confirmed!</h2>
            <p>Hi ${userName},</p>
            <p>Great news! Your order <strong>#${orderNumber}</strong> has been confirmed and payment received.</p>

            <div style="background-color: #d4edda; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>Order Total:</strong> ₹${Number(orderTotal).toFixed(2)}</p>
            </div>

            <p>We will notify you once your order has been shipped. You can track your order status from your account.</p>

            <div style="text-align: center; margin: 24px 0;">
                <a href="${orderUrl}" style="background-color: #B00000; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">View My Orders</a>
            </div>

            <p>Thank you for shopping with us!</p>
            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send Order Shipped Email
 */
const sendOrderShippedEmail = async (
    userEmail,
    userName,
    orderNumber,
    trackingNumber,
    trackingUrl,
    estimatedDelivery,
    courierService,
    originCity,
    destinationCity
) => {
    const subject = `Your Order #${orderNumber} Has Been Shipped!`;
    const frontendUrl = getSiteUrl();
    const orderUrl = `${frontendUrl}/orders`;
    const trackingSection = trackingNumber
        ? `
        <div style="background-color: #cce5ff; border-left: 4px solid #004085; padding: 15px; margin: 20px 0;">
            <p style="margin: 0;"><strong>Tracking Number:</strong> ${trackingNumber}</p>
            ${courierService ? `<p style="margin: 6px 0 0;"><strong>Courier:</strong> ${courierService}</p>` : ""}
            ${originCity && destinationCity ? `<p style="margin: 6px 0 0;"><strong>Route:</strong> ${originCity} → ${destinationCity}</p>` : ""}
            ${estimatedDelivery ? `<p style="margin: 6px 0 0;"><strong>Estimated Delivery:</strong> ${new Date(estimatedDelivery).toDateString()}</p>` : ""}
            ${trackingUrl ? `<p style="margin: 12px 0 0;"><a href="${trackingUrl}" style="background-color: #004085; color: white; padding: 8px 16px; text-decoration: none; border-radius: 4px;">Track Package</a></p>` : ""}
        </div>
        `
        : "";
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #004085;">📦 Your Order Has Been Shipped!</h2>
            <p>Hi ${userName},</p>
            <p>Your order <strong>#${orderNumber}</strong> is on its way to you.</p>
            ${trackingSection}
            <div style="text-align: center; margin: 24px 0;">
                <a href="${orderUrl}" style="background-color: #B00000; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">View My Orders</a>
            </div>
            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send Order Delivered Email
 */
const sendOrderDeliveredEmail = async (userEmail, userName, orderNumber) => {
    const subject = `Your Order #${orderNumber} Has Been Delivered!`;
    const frontendUrl = getSiteUrl();
    const orderUrl = `${frontendUrl}/orders`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #28a745;">🎉 Order Delivered!</h2>
            <p>Hi ${userName},</p>
            <p>Your order <strong>#${orderNumber}</strong> has been successfully delivered.</p>

            <div style="background-color: #d4edda; border-left: 4px solid #28a745; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;">We hope you enjoy your purchase! If you have any issues with the delivery, please contact our support team.</p>
            </div>

            <div style="text-align: center; margin: 24px 0;">
                <a href="${orderUrl}" style="background-color: #B00000; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">View My Orders</a>
            </div>

            <p>Thank you for shopping with us!</p>
            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send Order Status Update Email (cancelled, refunded, dispatched, or generic)
 */
const sendOrderStatusUpdateEmail = async (userEmail, userName, orderNumber, status) => {
    const statusLabels = {
        cancelled: { label: "Cancelled", color: "#dc3545", icon: "❌", bg: "#f8d7da", border: "#dc3545" },
        refunded: { label: "Refunded", color: "#6f42c1", icon: "💰", bg: "#e8d5fb", border: "#6f42c1" },
        dispatched: { label: "Dispatched", color: "#4763c8", icon: "🚚", bg: "#dce3fb", border: "#4763c8" },
    };
    const info = statusLabels[status] || { label: status.charAt(0).toUpperCase() + status.slice(1), color: "#495057", icon: "📋", bg: "#f8f9fa", border: "#6c757d" };

    const subject = `Order #${orderNumber} Status Update: ${info.label}`;
    const frontendUrl = getSiteUrl();
    const orderUrl = `${frontendUrl}/orders`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: ${info.color};">${info.icon} Order ${info.label}</h2>
            <p>Hi ${userName},</p>
            <p>Your order <strong>#${orderNumber}</strong> status has been updated to <strong>${info.label}</strong>.</p>

            <div style="background-color: ${info.bg}; border-left: 4px solid ${info.border}; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;">If you have any questions about your order, please contact our support team.</p>
            </div>

            <div style="text-align: center; margin: 24px 0;">
                <a href="${orderUrl}" style="background-color: #B00000; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">View My Orders</a>
            </div>

            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send Tracking Info Updated Email (no status change — just tracking details added/edited)
 */
const sendTrackingUpdatedEmail = async (
    userEmail,
    userName,
    orderNumber,
    trackingNumber,
    trackingUrl,
    estimatedDelivery
) => {
    const subject = `Tracking Update for Your Order #${orderNumber}`;
    const frontendUrl = getSiteUrl();
    const orderUrl = `${frontendUrl}/orders`;

    const deliveryLine = estimatedDelivery
        ? `<p style="margin: 6px 0 0;"><strong>Estimated Delivery:</strong> ${new Date(estimatedDelivery).toDateString()}</p>`
        : "";

    const trackBtn = trackingUrl
        ? `<p style="margin: 12px 0 0;"><a href="${trackingUrl}" style="background-color: #004085; color: white; padding: 8px 16px; text-decoration: none; border-radius: 4px; display: inline-block;">Track Package</a></p>`
        : "";

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #004085;">🔍 Tracking Information Updated</h2>
            <p>Hi ${userName},</p>
            <p>The shipping details for your order <strong>#${orderNumber}</strong> have been updated.</p>

            <div style="background-color: #cce5ff; border-left: 4px solid #004085; padding: 15px; margin: 20px 0;">
                <p style="margin: 0;"><strong>Tracking Number:</strong> ${trackingNumber}</p>
                ${deliveryLine}
                ${trackBtn}
            </div>

            <p>You can also view your full order details from your account.</p>

            <div style="text-align: center; margin: 24px 0;">
                <a href="${orderUrl}" style="background-color: #B00000; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">View My Orders</a>
            </div>

            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send Product Extra Information Email
 */
const sendProductExtraInfoEmail = async (
    userEmail,
    userName,
    productName,
    extraInfoTitle,
    accessUrl
) => {
    const subject = `You got access to ${extraInfoTitle || productName || 'your product information'}`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">Product Extra Information Access</h2>
            <p>Hi ${userName},</p>
            <p>You got access to <strong>${extraInfoTitle || productName || 'this product information'}</strong>.</p>
            <p>You can now view the title, content, images, and PDF files on the protected page.</p>

            ${accessUrl
                ? `<div style="background-color: #f8f9fa; padding: 15px; margin: 20px 0; text-align: center;">
                <a href="${accessUrl}" style="background-color: #B00000; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">Open ${extraInfoTitle || 'Extra Information'}</a>
            </div>
            <p>Please log in to your account first if access requires authentication.</p>`
                : `<p>The shared package includes rich text, images, and PDF files. Please contact support if you need help accessing it.</p>`}

            <p>If you have any questions, please contact our support team.</p>
            <p>Best regards,<br>E-Learning Platform Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

/**
 * Send digital file access granted email
 */
const sendDigitalFileAccessEmail = async (
    userEmail,
    userName,
    fileName,
    accessStart,
    accessEnd
) => {
    const subject = `You got access to ${fileName}`;
    const frontendUrl = getSiteUrl();
    const downloadsUrl = `${frontendUrl}/downloads`;
    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #B00000;">Digital File Access Granted</h2>
            <p>Hi ${userName},</p>
            <p>You have been granted access to <strong>${fileName}</strong>.</p>
            <p><strong>Access Period:</strong></p>
            <ul>
                <li>Start: ${new Date(accessStart).toLocaleString()}</li>
                <li>End: ${new Date(accessEnd).toLocaleString()}</li>
            </ul>
            <div style="text-align: center; margin: 24px 0;">
                <a href="${downloadsUrl}" style="background-color: #B00000; color: white; padding: 12px 24px; text-decoration: none; border-radius: 5px; font-weight: bold; display: inline-block;">Go to My Downloads</a>
            </div>
            <p>Best regards,<br>DiagTools India Team</p>
        </div>
    `;
    return await sendEmail(userEmail, subject, html);
};

module.exports = {
    sendEmail,
    sendWelcomeEmail,
    sendCourseAccessApprovedEmail,
    sendCoursePurchaseSuccessEmail,
    sendCourseAccessRejectedEmail,
    sendPasswordResetEmail,
    sendAccountSetupEmail,
    sendAccountCodeEmail,
    sendAppOtpEmail,
    sendAppAccessApprovedEmail,
    sendAppAccessRejectedEmail,
    sendMultipleDeviceWarningEmail,
    sendKYCApprovedEmail,
    sendKYCRejectedEmail,
    sendKYCPendingEmail,
    sendProductExtraInfoEmail,
    sendDigitalFileAccessEmail,
    sendOrderConfirmedEmail,
    sendOrderShippedEmail,
    sendOrderDeliveredEmail,
    sendOrderStatusUpdateEmail,
    sendTrackingUpdatedEmail,
};
