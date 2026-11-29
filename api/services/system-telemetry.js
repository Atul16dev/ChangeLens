import fs from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import { isMongoConnected } from "../db/mongodb.js";
import { getCloudinaryUsage } from "./cloudinary.js";
import { clearRepoCache, getGitHubRateLimitStatus, inspectRepoCache } from "./github.js";
import { parseAllowedOrigins } from "../utils/session-cookie.js";
import { analysesStore } from "../store.js";
import { otpRepository } from "../db/otp-repository.js";
import { userRepository } from "../db/user-repository.js";
import { User } from "../models/User.js";
import { Analysis } from "../models/Analysis.js";
import { Repository } from "../models/Repository.js";
import { Job } from "../models/Job.js";
import { Feedback } from "../models/Feedback.js";
import {
  evaluateAndNotifyQuotaAlerts,
  getQuotaAlertStatus,
} from "./quota-alert-monitor.js";

const TELEMETRY_CACHE_TTL_MS = 30 * 1000;

let cachedTelemetry = null;
let cachedAtMs = 0;

/**
 * Runtime counters for services that do not expose live quota endpoints (Gemini & SMTP),
 * plus request latency tracking for Express API.
 */
const runtimeTelemetry = {
  gemini: {
    callsToday: 0,
    successCount: 0,
    errorCount: 0,
    lastCallAt: null,
    lastStatus: null,
    dayKey: new Date().toISOString().slice(0, 10),
  },
  smtp: {
    sentToday: 0,
    failedToday: 0,
    lastSentAt: null,
    dayKey: new Date().toISOString().slice(0, 10),
  },
  api: {
    totalRequests: 0,
    serverErrors: 0,
  },
};

function rolloverDayCounter(bucket, keysToReset) {
  const today = new Date().toISOString().slice(0, 10);
  if (bucket.dayKey !== today) {
    bucket.dayKey = today;
    for (const k of keysToReset) {
      bucket[k] = 0;
    }
  }
}

/**
 * Maps numeric usage percentage (0-100+) into health status per threshold:
 * - Green ("healthy"): < 70%
 * - Yellow ("warning"): 70% - 85%
 * - Red ("critical"): > 85%
 *
 * @param {number | null | undefined} percent
 * @param {boolean} [configured=true]
 * @returns {"healthy" | "warning" | "critical" | "unconfigured"}
 */
export function classifyUsageStatus(percent, configured = true) {
  if (!configured) return "unconfigured";
  const value = typeof percent === "number" && Number.isFinite(percent) ? percent : 0;
  if (value > 85) return "critical";
  if (value >= 70) return "warning";
  return "healthy";
}

function clampPercent(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return 0;
  return Math.round(raw * 10) / 10;
}

export function recordGeminiTelemetry({ ok = true, statusCode = 200 } = {}) {
  rolloverDayCounter(runtimeTelemetry.gemini, ["callsToday", "successCount", "errorCount"]);
  runtimeTelemetry.gemini.callsToday += 1;
  if (ok) {
    runtimeTelemetry.gemini.successCount += 1;
  } else {
    runtimeTelemetry.gemini.errorCount += 1;
  }
  runtimeTelemetry.gemini.lastCallAt = new Date().toISOString();
  runtimeTelemetry.gemini.lastStatus = statusCode;
}

export function recordEmailTelemetry({ ok = true } = {}) {
  rolloverDayCounter(runtimeTelemetry.smtp, ["sentToday", "failedToday"]);
  if (ok) {
    runtimeTelemetry.smtp.sentToday += 1;
  } else {
    runtimeTelemetry.smtp.failedToday += 1;
  }
  runtimeTelemetry.smtp.lastSentAt = new Date().toISOString();
}

export function recordApiRequestTelemetry({ statusCode = 200 } = {}) {
  runtimeTelemetry.api.totalRequests += 1;
  if (statusCode >= 500) {
    runtimeTelemetry.api.serverErrors += 1;
  }
}

export function clearTelemetryCache() {
  cachedTelemetry = null;
  cachedAtMs = 0;
}

async function collectFrontendTelemetry() {
  const distIndexPath = path.resolve(process.cwd(), "frontend", "dist", "index.html");
  let bundleReady = false;
  try {
    await fs.access(distIndexPath);
    bundleReady = true;
  } catch {
    bundleReady = false;
  }

  const allowedOrigins = parseAllowedOrigins();
  // Active SPA entry / CORS load stays lightweight unless origins are missing
  const usagePercent = allowedOrigins.length > 0 ? 12 : 45;

  return {
    id: "frontend",
    label: "React Frontend SPA",
    category: "Client Tier",
    configured: true,
    usagePercent,
    status: classifyUsageStatus(usagePercent, true),
    primaryMetric: bundleReady ? "Production Build Ready" : "Vite Dev / Hybrid Mode",
    limitLabel: `${allowedOrigins.length} CORS Origin${allowedOrigins.length === 1 ? "" : "s"}`,
    details: {
      bundleBuilt: bundleReady,
      frontendUrl: process.env.FRONTEND_URL || process.env.FRONTEND_ORIGIN || "http://localhost:5173",
      allowedOrigins,
      cookieSameSite: (process.env.COOKIE_SAMESITE || "lax").toLowerCase(),
      cookieSecure: String(process.env.COOKIE_SECURE || "").toLowerCase() === "true",
    },
    recommendation: bundleReady
      ? "SPA bundle compiled and CORS origins configured."
      : "Run npm run build to generate frontend/dist before production hosting.",
  };
}

function collectExpressApiTelemetry() {
  const mem = process.memoryUsage();
  const heapUsedMB = Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10;
  const rssMB = Math.round((mem.rss / (1024 * 1024)) * 10) / 10;
  const quotaMB = Math.max(64, parseFloat(process.env.MEMORY_QUOTA_MB || "512") || 512);
  const usagePercent = clampPercent((rssMB / quotaMB) * 100);
  const status = classifyUsageStatus(usagePercent, true);

  let recommendation = "Express API memory footprint is well within safe limits.";
  if (status === "critical") {
    recommendation = "Server RSS memory exceeds 85%. Scale container RAM or enable worker pooling.";
  } else if (status === "warning") {
    recommendation = "Server memory is above 70%. Monitor large AST parses and SSE connections.";
  }

  return {
    id: "express-api",
    label: "Express API Gateway",
    category: "Core Server",
    configured: true,
    usagePercent,
    status,
    primaryMetric: `${rssMB} MB RSS`,
    limitLabel: `${quotaMB} MB Tier Limit`,
    details: {
      nodeVersion: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
      heapUsedMB,
      rssMB,
      memoryQuotaMB: quotaMB,
      totalRequests: runtimeTelemetry.api.totalRequests,
      serverErrors: runtimeTelemetry.api.serverErrors,
      port: Number(process.env.PORT || 5000),
    },
    recommendation,
  };
}

async function collectMongoTelemetry() {
  const quotaMB = Math.max(10, parseFloat(process.env.MONGO_QUOTA_MB || "512") || 512);
  const connected = isMongoConnected();

  if (!connected || !mongoose.connection?.db) {
    const inMemoryAnalyses = typeof analysesStore.size === "number" ? analysesStore.size : 0;
    const usagePercent = clampPercent((inMemoryAnalyses / 500) * 100);
    return {
      id: "mongodb",
      label: "MongoDB Atlas",
      category: "Primary Database",
      configured: Boolean(process.env.MONGODB_URI),
      connected: false,
      usagePercent,
      status: classifyUsageStatus(usagePercent, true),
      primaryMetric: "In-Memory Fallback",
      limitLabel: `${inMemoryAnalyses} cached runs (M0 target ${quotaMB} MB)`,
      details: {
        mode: "in-memory-fallback",
        quotaMB,
        dataSizeMB: 0,
        storageSizeMB: 0,
        indexSizeMB: 0,
        collections: {},
      },
      recommendation: process.env.MONGODB_URI
        ? "MongoDB URI is set but currently disconnected; background retry is active."
        : "Configure MONGODB_URI for persistent Atlas storage and telemetry.",
    };
  }

  try {
    const [stats, usersCount, analysesCount, reposCount, jobsCount, feedbacksCount] = await Promise.all([
      mongoose.connection.db.stats(),
      User.countDocuments().catch(() => 0),
      Analysis.countDocuments().catch(() => 0),
      Repository.countDocuments().catch(() => 0),
      Job.countDocuments().catch(() => 0),
      Feedback.countDocuments().catch(() => 0),
    ]);

    const dataSizeMB = Math.round(((stats.dataSize || 0) / (1024 * 1024)) * 100) / 100;
    const storageSizeMB = Math.round(((stats.storageSize || 0) / (1024 * 1024)) * 100) / 100;
    const indexSizeMB = Math.round(((stats.indexSize || 0) / (1024 * 1024)) * 100) / 100;
    const totalUsedMB = Math.round((storageSizeMB + indexSizeMB) * 100) / 100;
    const usagePercent = clampPercent((totalUsedMB / quotaMB) * 100);
    const status = classifyUsageStatus(usagePercent, true);

    let recommendation = "Atlas storage is healthy with ample headroom on current tier.";
    if (status === "critical") {
      recommendation = "MongoDB exceeds 85% capacity. Upgrade Atlas cluster (e.g. M10) or archive unpinned analyses.";
    } else if (status === "warning") {
      recommendation = "MongoDB crossed 70% threshold. Plan tier migration or prune stale job logs.";
    }

    return {
      id: "mongodb",
      label: "MongoDB Atlas",
      category: "Primary Database",
      configured: true,
      connected: true,
      usagePercent,
      status,
      primaryMetric: `${totalUsedMB} MB / ${quotaMB} MB`,
      limitLabel: `${stats.objects || 0} total docs`,
      details: {
        mode: "mongodb-atlas",
        dbName: mongoose.connection.name,
        quotaMB,
        dataSizeMB,
        storageSizeMB,
        indexSizeMB,
        totalUsedMB,
        collectionsCount: stats.collections || 0,
        collections: {
          users: usersCount,
          analyses: analysesCount,
          repositories: reposCount,
          jobs: jobsCount,
          feedbacks: feedbacksCount,
        },
      },
      recommendation,
    };
  } catch (err) {
    return {
      id: "mongodb",
      label: "MongoDB Atlas",
      category: "Primary Database",
      configured: true,
      connected: false,
      usagePercent: 0,
      status: "warning",
      primaryMetric: "Stats Unavailable",
      limitLabel: `${quotaMB} MB Tier`,
      details: { error: err.message },
      recommendation: "Could not read db.stats(); check Atlas user permissions.",
    };
  }
}

async function collectCloudinaryTelemetry() {
  const cloud = await getCloudinaryUsage();
  if (!cloud.configured) {
    return {
      id: "cloudinary",
      label: "Cloudinary Media",
      category: "Object & Avatar CDN",
      configured: false,
      usagePercent: 0,
      status: "unconfigured",
      primaryMetric: "Not Configured",
      limitLabel: "Optional (Avatars & Feedback Media)",
      details: { configured: false },
      recommendation: "Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET for cloud media CDN.",
    };
  }

  if (cloud.error) {
    return {
      id: "cloudinary",
      label: "Cloudinary Media",
      category: "Object & Avatar CDN",
      configured: true,
      usagePercent: 0,
      status: "warning",
      primaryMetric: "Usage API Delayed",
      limitLabel: cloud.plan || "Free Tier",
      details: cloud,
      recommendation: "Cloudinary Admin Usage API temporarily unreachable; uploads still continue.",
    };
  }

  const usagePercent = clampPercent(cloud.usagePercent || 0);
  const status = classifyUsageStatus(usagePercent, true);

  let recommendation = "Cloudinary media storage and monthly credits are within healthy limits.";
  if (status === "critical") {
    recommendation = "Cloudinary credits/storage above 85%. Upgrade plan or purge unused feedback videos.";
  } else if (status === "warning") {
    recommendation = "Cloudinary quota crossed 70%. Enable tighter upload compression or review media retention.";
  }

  return {
    id: "cloudinary",
    label: "Cloudinary Media",
    category: "Object & Avatar CDN",
    configured: true,
    usagePercent,
    status,
    primaryMetric: `${cloud.storageUsedMB} MB (${usagePercent}%)`,
    limitLabel: `${cloud.creditsUsed ?? 0} / ${cloud.creditsLimit ?? 25} Credits`,
    details: cloud,
    recommendation,
  };
}

async function collectGitHubTelemetry() {
  const gh = await getGitHubRateLimitStatus();
  const used = gh.limit > 0 ? Math.max(0, gh.limit - gh.remaining) : 0;
  const usagePercent = gh.limit > 0 ? clampPercent((used / gh.limit) * 100) : 0;
  const status = classifyUsageStatus(usagePercent, true);

  let recommendation = gh.hasToken
    ? "Authenticated GitHub token active (5,000 req/hr quota)."
    : "Unauthenticated mode (60 req/hr). Set GITHUB_TOKEN for 5,000 req/hr capacity.";
  if (status === "critical") {
    recommendation = "GitHub rate limit above 85% consumed! Rotate GITHUB_TOKEN or wait for reset window.";
  } else if (status === "warning") {
    recommendation = "GitHub hourly calls crossed 70%. Reduce sync polling or configure GitHub App token.";
  }

  return {
    id: "github",
    label: "GitHub REST API",
    category: "Repository & PR Sync",
    configured: true,
    usagePercent,
    status,
    primaryMetric: `${gh.remaining} / ${gh.limit} left`,
    limitLabel: gh.hasToken ? "Token Auth (5k/hr)" : "Public Limit (60/hr)",
    details: {
      ...gh,
      used,
    },
    recommendation,
  };
}

function collectGeminiTelemetry() {
  rolloverDayCounter(runtimeTelemetry.gemini, ["callsToday", "successCount", "errorCount"]);
  const hasKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim());
  const dailyLimit = Math.max(10, parseInt(process.env.GEMINI_DAILY_LIMIT || "1500", 10) || 1500);
  const callsToday = runtimeTelemetry.gemini.callsToday;
  const usagePercent = hasKey ? clampPercent((callsToday / dailyLimit) * 100) : 0;
  const status = classifyUsageStatus(usagePercent, hasKey);

  let recommendation = hasKey
    ? "Gemini AI calls are well within daily Flash RPD quota."
    : "GEMINI_API_KEY not set — deterministic offline explainer & assistant active.";
  if (hasKey && status === "critical") {
    recommendation = "Gemini daily request quota above 85%. Enable response caching or upgrade to paid billing tier.";
  } else if (hasKey && status === "warning") {
    recommendation = "Gemini usage crossed 70% of daily limit. Monitor chat & explainer call volume.";
  }

  return {
    id: "gemini",
    label: "Gemini AI Engine",
    category: "LLM Risk & Chat",
    configured: hasKey,
    usagePercent,
    status,
    primaryMetric: hasKey ? `${callsToday} / ${dailyLimit} calls today` : "Heuristic Fallback",
    limitLabel: hasKey ? `Model quota ~${dailyLimit}/day` : "No API Key Required",
    details: {
      configured: hasKey,
      dailyLimit,
      callsToday,
      successCount: runtimeTelemetry.gemini.successCount,
      errorCount: runtimeTelemetry.gemini.errorCount,
      lastCallAt: runtimeTelemetry.gemini.lastCallAt,
      lastStatus: runtimeTelemetry.gemini.lastStatus,
    },
    recommendation,
  };
}

function collectSmtpTelemetry() {
  rolloverDayCounter(runtimeTelemetry.smtp, ["sentToday", "failedToday"]);
  const configured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  const dailyLimit = Math.max(10, parseInt(process.env.SMTP_DAILY_LIMIT || "500", 10) || 500);
  const sentToday = runtimeTelemetry.smtp.sentToday;
  const usagePercent = configured ? clampPercent((sentToday / dailyLimit) * 100) : 0;
  const status = classifyUsageStatus(usagePercent, configured);

  let recommendation = configured
    ? "SMTP relay healthy and well below daily send limit."
    : "SMTP stream mode active (OTP logged locally). Set SMTP_* for live inbox delivery.";
  if (configured && status === "critical") {
    recommendation = "Daily SMTP volume exceeded 85%! Switch from Gmail SMTP to SendGrid/Resend/SES.";
  } else if (configured && status === "warning") {
    recommendation = "SMTP send volume crossed 70% of daily limit. Watch OTP resend bursts.";
  }

  return {
    id: "smtp",
    label: "SMTP Email Relay",
    category: "OTP & Invitations",
    configured,
    usagePercent,
    status,
    primaryMetric: configured ? `${sentToday} / ${dailyLimit} sent today` : "Dev Stream Transport",
    limitLabel: configured ? `${process.env.SMTP_HOST} (${dailyLimit}/day)` : "In-Memory Capture",
    details: {
      configured,
      host: process.env.SMTP_HOST || "streamTransport",
      dailyLimit,
      sentToday,
      failedToday: runtimeTelemetry.smtp.failedToday,
      lastSentAt: runtimeTelemetry.smtp.lastSentAt,
    },
    recommendation,
  };
}

/**
 * Builds actionable Smart "Upgrade Readiness" alerts for any database or API
 * hitting Warning (>=70%) or Critical (>85%) usage thresholds.
 *
 * @param {Array<object>} nodes
 */
export function buildUpgradeAlerts(nodes = []) {
  const alertTemplates = {
    mongodb: {
      warningTitle: "Database Threshold Reached",
      criticalTitle: "Critical Database Capacity",
      message:
        "Database threshold reached — consider upgrading Atlas cluster or archiving old unpinned analyses.",
      upgradeTarget: "MongoDB Atlas M10+",
    },
    cloudinary: {
      warningTitle: "Cloudinary Media Quota Warning",
      criticalTitle: "Critical Cloudinary Usage",
      message:
        "Media storage or credit threshold reached — consider upgrading Cloudinary plan or purging old feedback media.",
      upgradeTarget: "Cloudinary Plus",
    },
    github: {
      warningTitle: "GitHub API Rate Limit Running Low",
      criticalTitle: "Critical GitHub Rate Limit",
      message:
        "GitHub hourly request quota threshold reached — configure or rotate GITHUB_TOKEN for 5,000 req/hr.",
      upgradeTarget: "GitHub App / PAT",
    },
    gemini: {
      warningTitle: "Gemini AI Daily Quota High",
      criticalTitle: "Critical Gemini AI Quota",
      message:
        "Gemini AI daily request threshold reached — consider enabling paid billing tier or response caching.",
      upgradeTarget: "Gemini Paid Tier",
    },
    smtp: {
      warningTitle: "SMTP Email Limit Running High",
      criticalTitle: "Critical Daily Email Volume",
      message:
        "Daily SMTP send threshold reached — consider shifting to SendGrid, Resend, or Amazon SES.",
      upgradeTarget: "Dedicated Email Relay",
    },
    "express-api": {
      warningTitle: "API Server Memory Threshold Reached",
      criticalTitle: "Critical Server Memory Usage",
      message:
        "Node.js server RSS memory threshold reached — consider scaling container RAM or worker instances.",
      upgradeTarget: "Higher RAM Instance",
    },
  };

  return nodes
    .filter((n) => n.status === "warning" || n.status === "critical")
    .map((n) => {
      const tpl = alertTemplates[n.id];
      return {
        nodeId: n.id,
        label: n.label,
        title: tpl
          ? n.status === "critical"
            ? tpl.criticalTitle
            : tpl.warningTitle
          : `${n.label} Threshold Reached`,
        status: n.status,
        usagePercent: n.usagePercent,
        currentUsage: n.quotaSummary || n.primaryMetric,
        upgradeTarget: tpl?.upgradeTarget || "Higher Service Tier",
        message: tpl ? tpl.message : n.recommendation,
      };
    });
}

function buildQuotaBars(nodes = []) {
  const upgradeMap = {
    mongodb: "Atlas M10 (10 GB+)",
    cloudinary: "Cloudinary Plus",
    github: "GitHub PAT / App (5k+/hr)",
    gemini: "Gemini Paid Billing",
    smtp: "SendGrid / Resend / SES",
    "express-api": "1 GB+ Cloud Container",
  };

  const formattedMap = {
    mongodb: (n) =>
      n.connected
        ? `MongoDB Atlas: ${n.details?.totalUsedMB ?? 0} MB / ${n.details?.quotaMB ?? 512} MB (${n.usagePercent}%)`
        : `MongoDB Atlas: Fallback (${n.details?.quotaMB ?? 512} MB target · ${n.usagePercent}%)`,
    cloudinary: (n) =>
      n.configured
        ? `Cloudinary Media: ${n.details?.storageUsedMB ?? 0} MB / ${n.details?.storageLimitMB ?? 25600} MB (${n.usagePercent}%)`
        : "Cloudinary Media: Optional (Not Configured)",
    github: (n) =>
      `GitHub REST API: ${n.details?.used ?? 0} / ${n.details?.limit ?? 60} req (${n.usagePercent}%)`,
    gemini: (n) =>
      n.configured
        ? `Gemini AI: ${n.details?.callsToday ?? 0} / ${n.details?.dailyLimit ?? 1500} calls (${n.usagePercent}%)`
        : "Gemini AI: Heuristic Mode (No Key Set)",
    smtp: (n) =>
      n.configured
        ? `SMTP Relay: ${n.details?.sentToday ?? 0} / ${n.details?.dailyLimit ?? 500} emails (${n.usagePercent}%)`
        : "SMTP Relay: Dev Stream Mode (0 / 500)",
    "express-api": (n) =>
      `Express Server RAM: ${n.details?.rssMB ?? 0} MB / ${n.details?.memoryQuotaMB ?? 512} MB (${n.usagePercent}%)`,
  };

  return nodes
    .filter((n) => n.id !== "frontend")
    .map((n) => ({
      id: n.id,
      label: n.label,
      category: n.category,
      configured: n.configured,
      status: n.status,
      usagePercent: n.usagePercent,
      formattedSummary: formattedMap[n.id] ? formattedMap[n.id](n) : `${n.label}: ${n.primaryMetric}`,
      limitLabel: n.limitLabel,
      upgradeTarget: upgradeMap[n.id] || "Higher Tier",
    }));
}

function buildUtcDayBuckets(days = 7, now = new Date()) {
  const buckets = [];
  const baseUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(baseUtc.getTime() - i * 24 * 60 * 60 * 1000);
    const isoDate = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
    buckets.push({ date: isoDate, label, newUsers: 0, newAnalyses: 0 });
  }
  return {
    startDate: new Date(baseUtc.getTime() - (days - 1) * 24 * 60 * 60 * 1000),
    buckets,
  };
}

/**
 * Collects 7-day daily growth trend (new users & analyses per day) across
 * MongoDB Atlas or in-memory fallback stores.
 */
export async function collectGrowthTrend7d(now = new Date()) {
  const { startDate, buckets } = buildUtcDayBuckets(7, now);
  const byDate = Object.fromEntries(buckets.map((b) => [b.date, b]));

  if (isMongoConnected()) {
    try {
      const [userAgg, analysisAgg] = await Promise.all([
        User.aggregate([
          { $match: { createdAt: { $gte: startDate } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
              count: { $sum: 1 },
            },
          },
        ]),
        Analysis.aggregate([
          { $match: { createdAt: { $gte: startDate } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
              count: { $sum: 1 },
            },
          },
        ]),
      ]);

      for (const row of userAgg) {
        if (byDate[row._id]) byDate[row._id].newUsers += row.count || 0;
      }
      for (const row of analysisAgg) {
        if (byDate[row._id]) byDate[row._id].newAnalyses += row.count || 0;
      }
    } catch {
      // Keep zeroed buckets cleanly on read failure
    }
  } else {
    try {
      const [{ users = [] }, analysisDates] = await Promise.all([
        userRepository.listUsers({ limit: 100 }),
        Promise.resolve(analysesStore.getMemoryCreatedDatesSince(startDate)),
      ]);

      const cutoffMs = startDate.getTime();
      for (const u of users) {
        const ts = u?.created_at ? new Date(u.created_at).getTime() : NaN;
        if (Number.isFinite(ts) && ts >= cutoffMs) {
          const dayKey = new Date(ts).toISOString().slice(0, 10);
          if (byDate[dayKey]) byDate[dayKey].newUsers += 1;
        }
      }

      for (const d of analysisDates) {
        const dayKey = d.toISOString().slice(0, 10);
        if (byDate[dayKey]) byDate[dayKey].newAnalyses += 1;
      }
    } catch {
      // Safe fallback
    }
  }

  const totals = buckets.reduce(
    (acc, b) => {
      acc.newUsers += b.newUsers;
      acc.newAnalyses += b.newAnalyses;
      return acc;
    },
    { newUsers: 0, newAnalyses: 0 }
  );

  return {
    windowDays: 7,
    totals,
    days: buckets,
  };
}

/**
 * Executes 1-click hygiene cleanup requested by a Super Admin:
 * - expiredOtps: expired or consumed OTP challenges
 * - expiredSessions: expired Mongo session documents
 * - repoCache: stale temporary clones inside `.changelens-cache/repos`
 */
export async function runSuperAdminMaintenanceCleanup({ targets = ["all"] } = {}) {
  const requested = new Set(Array.isArray(targets) ? targets : ["all"]);
  const runAll = requested.has("all") || requested.size === 0;

  let expiredOtpsRemoved = 0;
  let expiredSessionsRemoved = 0;
  let repoCacheRemovedDirs = 0;
  let repoCacheFreedMB = 0;

  if (runAll || requested.has("expiredOtps")) {
    expiredOtpsRemoved = await otpRepository.purgeExpiredOrConsumed();
  }

  if (runAll || requested.has("expiredSessions")) {
    if (isMongoConnected() && mongoose.connection?.db) {
      try {
        const res = await mongoose.connection.db
          .collection("sessions")
          .deleteMany({ expires: { $lte: new Date() } });
        expiredSessionsRemoved = res?.deletedCount || 0;
      } catch {
        expiredSessionsRemoved = 0;
      }
    }
  }

  if (runAll || requested.has("repoCache")) {
    const cacheRes = await clearRepoCache();
    repoCacheRemovedDirs = cacheRes.removedDirs;
    repoCacheFreedMB = cacheRes.freedMB;
  }

  return {
    executedAt: new Date().toISOString(),
    expiredOtpsRemoved,
    expiredSessionsRemoved,
    repoCacheRemovedDirs,
    repoCacheFreedMB,
  };
}

/**
 * Collects live system architecture topology, database quotas, and API limits
 * with a 30s RAM cache unless forceRefresh=true.
 */
export async function getSystemTelemetry({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedTelemetry && now - cachedAtMs < TELEMETRY_CACHE_TTL_MS) {
    return {
      ...cachedTelemetry,
      cacheHit: true,
    };
  }

  const [frontend, expressApi, mongodb, cloudinary, github, growthTrend, repoCache] = await Promise.all([
    collectFrontendTelemetry(),
    Promise.resolve(collectExpressApiTelemetry()),
    collectMongoTelemetry(),
    collectCloudinaryTelemetry(),
    collectGitHubTelemetry(),
    collectGrowthTrend7d(),
    inspectRepoCache(),
  ]);

  const gemini = collectGeminiTelemetry();
  const smtp = collectSmtpTelemetry();

  const nodes = [frontend, expressApi, mongodb, cloudinary, github, gemini, smtp];
  const quotas = buildQuotaBars(nodes);
  const quotaById = Object.fromEntries(quotas.map((q) => [q.id, q.formattedSummary]));
  for (const node of nodes) {
    if (quotaById[node.id]) {
      node.quotaSummary = quotaById[node.id];
    }
  }

  const edges = [
    { id: "e-fe-api", source: "frontend", target: "express-api", label: "HTTPS / Session" },
    { id: "e-api-mongo", source: "express-api", target: "mongodb", label: "Mongoose Pool" },
    { id: "e-api-cloud", source: "express-api", target: "cloudinary", label: "Media CDN" },
    { id: "e-api-gh", source: "express-api", target: "github", label: "REST / OAuth" },
    { id: "e-api-gemini", source: "express-api", target: "gemini", label: "AI Explanations" },
    { id: "e-api-smtp", source: "express-api", target: "smtp", label: "OTP & Invites" },
  ];

  const counts = {
    healthy: nodes.filter((n) => n.status === "healthy").length,
    warning: nodes.filter((n) => n.status === "warning").length,
    critical: nodes.filter((n) => n.status === "critical").length,
    unconfigured: nodes.filter((n) => n.status === "unconfigured").length,
  };

  let overallStatus = "healthy";
  if (counts.critical > 0) overallStatus = "critical";
  else if (counts.warning > 0) overallStatus = "warning";

  const alerts = buildUpgradeAlerts(nodes);

  const payload = {
    generatedAt: new Date().toISOString(),
    cacheTtlSeconds: Math.floor(TELEMETRY_CACHE_TTL_MS / 1000),
    cacheHit: false,
    thresholds: {
      healthy: "< 70%",
      warning: "70% - 85%",
      critical: "> 85%",
    },
    overallStatus,
    counts,
    alerts,
    emailAlerts: getQuotaAlertStatus(),
    quotas,
    growthTrend,
    maintenance: {
      repoCache,
    },
    nodes,
    edges,
  };

  cachedTelemetry = payload;
  cachedAtMs = now;

  // Fire proactive >90% Super Admin alert emails (non-blocking, cooldown-protected)
  evaluateAndNotifyQuotaAlerts(payload)
    .then(() => {
      payload.emailAlerts = getQuotaAlertStatus();
    })
    .catch(() => {});

  return payload;
}
