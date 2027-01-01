/**
 * A course's category, languages and free flag, as the admin sets them in
 * Course Create / Edit. The app and the website filter the course list by
 * category and language (GET /api/courses?category=...&language=...).
 *
 * Values arrive from JSON (the website's admin page) or multipart forms
 * (cover image uploads), so strings like "true" or '["Malayalam"]' are
 * accepted too. `undefined` always means "not sent" (an update leaves it).
 */

const CATEGORY_MAX_LENGTH = 100;
const LANGUAGE_MAX_LENGTH = 40;
const MAX_LANGUAGES = 10;

const tidy = (value) => String(value).replace(/\s+/g, " ").trim();

/** '' / null -> null (no category), otherwise the tidied name. */
const normalizeCategory = (value) => {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const text = tidy(value);
    return text || null;
};

/**
 * An array of language names (or a JSON array string, or "A, B") -> tidied
 * names, duplicates dropped whatever their case. '' / null -> [].
 */
const normalizeLanguages = (value) => {
    if (value === undefined) return undefined;
    if (value === null || value === "") return [];

    let list = value;
    if (typeof value === "string") {
        const text = value.trim();
        if (text.startsWith("[")) {
            try {
                list = JSON.parse(text);
            } catch {
                list = text.split(",");
            }
        } else {
            list = text.split(",");
        }
    }
    if (!Array.isArray(list)) list = [list];

    const seen = new Set();
    const names = [];
    for (const item of list) {
        if (item === null || item === undefined || typeof item === "object") continue;
        const name = tidy(item);
        const key = name.toLowerCase();
        if (!name || seen.has(key)) continue;
        seen.add(key);
        names.push(name);
    }
    return names;
};

/** true / "true" / "1" / "yes" / "on" -> true; false-ish -> false; undefined stays. */
const parseFlag = (value) => {
    if (value === undefined) return undefined;
    if (typeof value === "boolean") return value;
    return ["true", "1", "yes", "on"].includes(String(value).trim().toLowerCase());
};

/** Why a category/languages value is refused, or null if it's fine. */
const categoryProblem = (value) => {
    const category = normalizeCategory(value);
    if (category && category.length > CATEGORY_MAX_LENGTH) {
        return `Category must be ${CATEGORY_MAX_LENGTH} characters or less`;
    }
    return null;
};

const languagesProblem = (value) => {
    if (value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value)) {
        return "Languages must be a list of names";
    }
    const languages = normalizeLanguages(value) || [];
    if (languages.length > MAX_LANGUAGES) return `Choose at most ${MAX_LANGUAGES} languages`;
    if (languages.some((name) => name.length > LANGUAGE_MAX_LENGTH)) {
        return `Each language must be ${LANGUAGE_MAX_LENGTH} characters or less`;
    }
    return null;
};

/**
 * WHERE conditions for GET /courses?category=&language= (case-insensitive,
 * exact names). Returns SQL fragments that use $<startAt>... and their params.
 */
const courseListFilters = ({ category, language } = {}, startAt = 1) => {
    const conditions = [];
    const params = [];
    const wanted = (value) => (typeof value === "string" ? tidy(value) : "");

    if (wanted(category)) {
        params.push(wanted(category));
        conditions.push(`LOWER(category) = LOWER($${startAt + params.length - 1})`);
    }
    if (wanted(language)) {
        params.push(wanted(language));
        conditions.push(
            `EXISTS (SELECT 1 FROM unnest(languages) AS lang WHERE LOWER(lang) = LOWER($${startAt + params.length - 1}))`
        );
    }
    return { conditions, params };
};

module.exports = {
    CATEGORY_MAX_LENGTH,
    LANGUAGE_MAX_LENGTH,
    MAX_LANGUAGES,
    normalizeCategory,
    normalizeLanguages,
    parseFlag,
    categoryProblem,
    languagesProblem,
    courseListFilters,
};
