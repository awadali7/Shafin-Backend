const Razorpay = require("razorpay");

function getRazorpayClient() {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;

    if (!keyId || !keySecret) {
        throw new Error(
            "Razorpay is not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET."
        );
    }

    return new Razorpay({
        key_id: keyId,
        key_secret: keySecret,
    });
}

// Razorpay won't create an order below ₹1 (amounts are in paise)
const MIN_PAYMENT_PAISE = 100;
const BELOW_MINIMUM_MESSAGE =
    "The minimum online payment is ₹1, so this can't be paid online. Please contact us to buy it.";

/**
 * The reason Razorpay gave for refusing a request, or null. Its SDK rejects
 * with a plain { statusCode, error: { code, description } } object, which has
 * no .message (the error handler then only says "Server Error").
 */
const razorpayErrorReason = (error) =>
    typeof error?.error?.description === "string" && error.error.description.trim()
        ? error.error.description.trim()
        : null;

module.exports = {
    getRazorpayClient,
    MIN_PAYMENT_PAISE,
    BELOW_MINIMUM_MESSAGE,
    razorpayErrorReason,
};
