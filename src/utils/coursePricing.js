/**
 * Course checkout prices. All arithmetic is in paise (integers), so totals like
 * 999.99 + 0.01 come out exact. Prices always come from the database, never
 * from the client.
 *
 * courses.web_addon_price decides the website option:
 *   NULL / empty -> 'none'      app only, no website option offered
 *   0            -> 'included'  website playback comes free with the app
 *   > 0          -> 'paid'      optional "Also get website access (+₹X)"
 */

const toPaise = (value) => Math.round(Number(value) * 100);
const fromPaise = (paise) => (paise / 100).toFixed(2);

class PricingError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
        this.status = 400;
    }
}

const webOption = (course) => {
    const raw = course.web_addon_price;
    if (raw === null || raw === undefined || raw === "") return "none";
    return toPaise(raw) === 0 ? "included" : "paid";
};

// Rows from before the migration only have `price`
const appPriceOf = (course) => course.app_price ?? course.price ?? 0;

/**
 * Price of buying the course, optionally with the website add-on.
 */
const priceCourseCheckout = (course, { includeWebAddon = false } = {}) => {
    const option = webOption(course);
    if (includeWebAddon && option === "none") {
        throw new PricingError(
            "This course doesn't offer website access.",
            "WEB_ADDON_NOT_OFFERED"
        );
    }

    const appPaise = toPaise(appPriceOf(course));
    const addonPaise = option === "paid" && includeWebAddon ? toPaise(course.web_addon_price) : 0;
    if (!Number.isFinite(appPaise) || !Number.isFinite(addonPaise) || appPaise < 0 || addonPaise < 0) {
        throw new PricingError("This course has an invalid price.", "INVALID_PRICE");
    }

    return {
        kind: "course",
        web_option: option,
        app_price: fromPaise(appPaise),
        web_addon_price: fromPaise(addonPaise),
        includes_web_access: option === "included" || (option === "paid" && includeWebAddon),
        total: fromPaise(appPaise + addonPaise),
    };
};

/**
 * Price of adding website access to a course the customer already owns in
 * the app. 'included' costs nothing (granted straight away).
 */
const priceWebAddonUpgrade = (course) => {
    const option = webOption(course);
    if (option === "none") {
        throw new PricingError(
            "This course doesn't offer website access.",
            "WEB_ADDON_NOT_OFFERED"
        );
    }
    const addonPaise = option === "paid" ? toPaise(course.web_addon_price) : 0;
    return {
        kind: "web_addon",
        web_option: option,
        app_price: "0.00",
        web_addon_price: fromPaise(addonPaise),
        includes_web_access: true,
        total: fromPaise(addonPaise),
    };
};

module.exports = {
    PricingError,
    webOption,
    priceCourseCheckout,
    priceWebAddonUpgrade,
    toPaise,
};
