require("dotenv").config();
const app = require("./src/app");
const { ensureRequiredSchema } = require("./src/config/database");
const { deviceHeaderGraceActive } = require("./src/utils/deviceIdentity");

const PORT = process.env.PORT || 3000;

async function startServer() {
    await ensureRequiredSchema();

    app.listen(PORT, () => {
        console.log(`🚀 Server is running on port ${PORT}`);
        console.log(`📝 Environment: ${process.env.NODE_ENV || "development"}`);
        console.log(`🌐 API: http://localhost:${PORT}/api`);
        // Older Courses app builds don't send X-Device-Id (see utils/deviceIdentity.js)
        console.log(
            deviceHeaderGraceActive()
                ? `📱 App X-Device-Id header: optional until ${process.env.DEVICE_HEADER_GRACE_UNTIL}`
                : "📱 App X-Device-Id header: required"
        );
    });
}

startServer().catch((error) => {
    console.error("❌ Failed to start server:", error);
    process.exit(1);
});
