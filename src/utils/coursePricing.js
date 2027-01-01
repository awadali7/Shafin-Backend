/**
 * Course checkout prices. All arithmetic is in paise (integers), so totals like
 * 999.99 + 0.01 come out exact. Prices always come from the database, never
 * from the client.
 *
 * Licences sold at checkout:
 *   'web'     Web licence: courses.web_price (NULL = not sold website-only)
 *   'android' Android licence: courses.app_price
 *   'both'    Web + Android: app_price + web_addon_price
 *
 * courses.web_addon_price decides the website option with Android:
 *   NULL / empty -> 'none'      Android only, no Web + Android
 *   0            -> 'included'  website playback comes free with Android
 *   > 0          -> 'paid'      Web + Android costs app_price + add-on
 */

const { MIN_PAYMENT_PAISE, BELOW_MINIMUM_MESSAGE } = require("../config/razorpay");

const LICENCE_TYPES = Object.freeze(["web", "android", "both"]);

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

const isUnset = (value) => value === null || value === undefined || value === "";

/** Web licence price, or null when the course isn't sold website-only. */
const webPriceOf = (course) => (isUnset(course.web_price) ? null : course.web_price);

/**
 * What each licence costs for a course (strings, rupees), null = not sold.
 * Shown on the course page; checkout recomputes it from the database.
 */
const licenceOptions = (course) => {
    const option = webOption(course);
    const appPaise = toPaise(appPriceOf(course));
    const web = webPriceOf(course);
    return {
        web: web === null ? null : fromPaise(toPaise(web)),
        android: fromPaise(appPaise),
        both:
            option === "none"
                ? null
                : fromPaise(appPaise + (option === "paid" ? toPaise(course.web_addon_price) : 0)),
        // Android already includes the website (add-on price 0)
        android_includes_web: option === "included",
    };
};

const checkPaise = (...values) => {
    if (values.some((p) => !Number.isFinite(p) || p < 0)) {
        throw new PricingError("This course has an invalid price.", "INVALID_PRICE");
    }
};

/**
 * Price of buying the course as a licence. licenceType defaults from the
 * older include_web_addon flag ('both' when ticked, else 'android').
 */
const priceLicenceCheckout = (course, { licenceType, includeWebAddon = false } = {}) => {
    const type = licenceType || (includeWebAddon ? "both" : "android");
    if (!LICENCE_TYPES.includes(type)) {
        throw new PricingError("Choose a Web, Android or Web + Android licence.", "INVALID_LICENCE_TYPE");
    }

    if (type === "web") {
        const web = webPriceOf(course);
        if (web === null) {
            throw new PricingError(
                "This course isn't sold as a website-only licence.",
                "WEB_LICENCE_NOT_OFFERED"
            );
        }
        const webPaise = toPaise(web);
        checkPaise(webPaise);
        return {
            kind: "course",
            licence_type: "web",
            web_option: webOption(course),
            app_price: "0.00",
            web_addon_price: "0.00",
            web_price: fromPaise(webPaise),
            includes_app_access: false,
            includes_web_access: true,
            total: fromPaise(webPaise),
        };
    }

    const appPricing = priceCourseCheckout(course, { includeWebAddon: type === "both" });
    return {
        ...appPricing,
        // Android with the website included free is a Web + Android licence
        licence_type: appPricing.includes_web_access ? "both" : "android",
        web_price: "0.00",
        includes_app_access: true,
    };
};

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
    checkPaise(appPaise, addonPaise);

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

/**
 * A checkout that goes to Razorpay must be at least ₹1. Throws a PricingError
 * (400 AMOUNT_BELOW_MINIMUM) before any order is created.
 */
const assertPayableOnline = (pricing) => {
    if (toPaise(pricing.total) < MIN_PAYMENT_PAISE) {
        throw new PricingError(BELOW_MINIMUM_MESSAGE, "AMOUNT_BELOW_MINIMUM");
    }
    return pricing;
};

/**
 * Can a paid course actually be bought? It needs an Android or Website
 * licence of at least ₹1 (a course with every price 0 is a free course).
 */
const hasPayableLicence = (course) => {
    const androidPaise = toPaise(appPriceOf(course));
    const web = webPriceOf(course);
    const webPaise = web === null ? 0 : toPaise(web);
    return androidPaise >= MIN_PAYMENT_PAISE || webPaise >= MIN_PAYMENT_PAISE;
};

module.exports = {
    LICENCE_TYPES,
    hasPayableLicence,
    PricingError,
    assertPayableOnline,
    webOption,
    licenceOptions,
    priceLicenceCheckout,
    priceCourseCheckout,
    priceWebAddonUpgrade,
    toPaise,
};
