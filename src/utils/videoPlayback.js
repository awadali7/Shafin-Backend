const { detectVideoPlatform, formatVideoEmbedUrl } = require("./helpers");

/**
 * Where to play a lesson, after the server has authorized it.
 *
 * Lessons are YouTube/Vimeo embeds today. Those links can't be made to expire:
 * the server only controls *who gets* them. If lessons move to a host with
 * signed URLs (Bunny Stream, Cloudflare Stream, Mux...), sign them here with a
 * short expiry and return signed: true + expires_at; callers don't change.
 */
const getPlaybackSource = (videoUrl) => {
    const provider = detectVideoPlatform(videoUrl);
    return {
        provider: provider === "unknown" ? "other" : provider,
        url: formatVideoEmbedUrl(videoUrl),
        signed: false,
        expires_at: null,
    };
};

module.exports = { getPlaybackSource };
