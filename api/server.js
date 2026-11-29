import "./env.js";
import { connectMongoDB, closeMongoDB, isMongoConnected } from "./db/mongodb.js";
import { createApp } from "./app.js";
import { initBridgeRelay } from "./services/bridge-relay.js";
import { isCloudinaryConfigured } from "./services/cloudinary.js";
import { getSystemTelemetry } from "./services/system-telemetry.js";
import {
  startQuotaAlertMonitor,
  stopQuotaAlertMonitor,
} from "./services/quota-alert-monitor.js";

const PORT = process.env.PORT || 5000;

async function startServer() {
  // Initialize MongoDB connection if MONGODB_URI is configured
  if (process.env.MONGODB_URI) {
    try {
      console.log("🍃 [MongoDB] Connecting to MongoDB Atlas...");
      await connectMongoDB(process.env.MONGODB_URI);
    } catch (err) {
      console.error("⚠️ [MongoDB] Startup connection error:", err.message);
    }
  }

  const app = createApp();

  const server = app.listen(PORT, () => {
    console.log("=================================================");
    console.log("          CHANGELENS REST API SERVER             ");
    console.log("=================================================");
    console.log(`📡 Server running on http://localhost:${PORT}`);
    console.log(`🩺 Health check:      http://localhost:${PORT}/api/v1/health`);
    console.log(`🔍 Trigger Analysis:  POST http://localhost:${PORT}/api/v1/analyze`);
    console.log(`🌉 WebSocket Tunnel:  ws://localhost:${PORT}/api/v1/bridge/tunnel`);
    console.log(`🗄️ Database:          ${isMongoConnected() ? "🍃 MongoDB Atlas (Connected)" : "⚡ In-Memory (Dev/Test Fallback)"}`);
    console.log(`📧 Email Provider:    ${process.env.SMTP_HOST ? `${process.env.SMTP_HOST} (${process.env.SMTP_USER})` : "In-memory dev transport"}`);
    console.log(`☁️ Cloud Media:       ${isCloudinaryConfigured() ? `Cloudinary (${process.env.CLOUDINARY_CLOUD_NAME})` : "Local / Base64 Fallback"}`);
    console.log("=================================================\n");
  });

  server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
      console.error(`\n❌ [PORT CONFLICT] Port ${PORT} is already in use by another running Node process.`);
      console.error(`💡 To free port ${PORT}, run this in PowerShell:`);
      console.error(`   Get-Process -Id (Get-NetTCPConnection -LocalPort ${PORT}).OwningProcess | Stop-Process -Force\n`);
    } else {
      console.error("❌ Fatal server error:", err);
    }
    process.exit(1);
  });

  const bridgeRelay = initBridgeRelay(server);
  startQuotaAlertMonitor({ collectTelemetry: getSystemTelemetry });

  async function shutdown(signal) {
    console.log(`\n🛑 Received ${signal}. Closing server gracefully...`);
    stopQuotaAlertMonitor();
    try {
      await bridgeRelay.close();
    } catch {}
    try {
      await closeMongoDB();
    } catch {}
    server.close(() => {
      console.log("✅ ChangeLens API server closed.");
      process.exit(0);
    });
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

startServer().catch((err) => {
  console.error("❌ Fatal server startup error:", err);
  process.exit(1);
});
