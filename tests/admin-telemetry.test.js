process.env.NODE_ENV = "test";
process.env.SUPER_ADMIN_EMAILS = "owner-telemetry@changelens.io";

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createApp } from "../api/app.js";
import { userRepository } from "../api/db/user-repository.js";
import { otpRepository } from "../api/db/otp-repository.js";
import { hashPassword } from "../api/services/hash.js";
import { clearSentEmails, getSentEmails } from "../api/services/email.js";
import {
  buildUpgradeAlerts,
  classifyUsageStatus,
  clearTelemetryCache,
  getSystemTelemetry,
  recordEmailTelemetry,
  recordGeminiTelemetry,
} from "../api/services/system-telemetry.js";
import {
  clearQuotaAlertCooldowns,
  evaluateAndNotifyQuotaAlerts,
} from "../api/services/quota-alert-monitor.js";

test("System Telemetry & Flowchart Architecture Suite", async (t) => {
  userRepository.clearMemory();
  clearSentEmails();
  clearTelemetryCache();

  const app = createApp();
  let server;
  let baseUrl;

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      const address = server.address();
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    userRepository.clearMemory();
    clearSentEmails();
    clearTelemetryCache();
  });

  const password = "Password@123";
  const passwordHash = await hashPassword(password);

  await userRepository.create({
    name: "Super Owner",
    email: "owner-telemetry@changelens.io",
    passwordHash,
    role: "superadmin",
    isEmailVerified: 1,
  });

  await userRepository.create({
    name: "Regular Admin",
    email: "staff-admin@example.com",
    passwordHash,
    role: "admin",
    permissions: { canManageUsers: true, canViewAnalytics: true },
    isEmailVerified: 1,
  });

  await userRepository.create({
    name: "Standard Developer",
    email: "dev-user@example.com",
    passwordHash,
    role: "user",
    isEmailVerified: 1,
  });

  async function login(email) {
    const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie");
    const match = setCookie?.match(/changelens\.sid=([^;]+)/);
    return match ? `changelens.sid=${match[1]}` : "";
  }

  await t.test("classifyUsageStatus applies Green (<70), Yellow (70-85), and Red (>85) thresholds", () => {
    assert.equal(classifyUsageStatus(0), "healthy");
    assert.equal(classifyUsageStatus(69.9), "healthy");
    assert.equal(classifyUsageStatus(70), "warning");
    assert.equal(classifyUsageStatus(85), "warning");
    assert.equal(classifyUsageStatus(85.1), "critical");
    assert.equal(classifyUsageStatus(98), "critical");
    assert.equal(classifyUsageStatus(50, false), "unconfigured");
  });

  await t.test("buildUpgradeAlerts triggers smart alerts for >=70% warning and >85% critical nodes", () => {
    const emptyAlerts = buildUpgradeAlerts([
      { id: "mongodb", label: "MongoDB Atlas", status: "healthy", usagePercent: 18 },
    ]);
    assert.equal(emptyAlerts.length, 0);

    const mongoWarningAlerts = buildUpgradeAlerts([
      {
        id: "mongodb",
        label: "MongoDB Atlas",
        status: "warning",
        usagePercent: 80,
        quotaSummary: "MongoDB Atlas: 409.6 MB / 512 MB (80%)",
      },
      {
        id: "github",
        label: "GitHub REST API",
        status: "critical",
        usagePercent: 92,
      },
    ]);

    assert.equal(mongoWarningAlerts.length, 2);
    assert.equal(mongoWarningAlerts[0].title, "Database Threshold Reached");
    assert.match(mongoWarningAlerts[0].message, /Database threshold reached/i);
    assert.equal(mongoWarningAlerts[1].status, "critical");
  });

  await t.test("runtime telemetry counters record Gemini and SMTP activity cleanly", async () => {
    recordGeminiTelemetry({ ok: true, statusCode: 200 });
    recordEmailTelemetry({ ok: true });

    const snapshot = await getSystemTelemetry({ forceRefresh: true });
    const geminiNode = snapshot.nodes.find((n) => n.id === "gemini");
    const smtpNode = snapshot.nodes.find((n) => n.id === "smtp");

    assert.ok(geminiNode);
    assert.ok(smtpNode);
    assert.ok(geminiNode.details.callsToday >= 1);
    assert.ok(smtpNode.details.sentToday >= 1);
  });

  await t.test("GET /api/v1/admin/telemetry enforces Super Admin access only", async () => {
    const unauthRes = await fetch(`${baseUrl}/api/v1/admin/telemetry`);
    assert.equal(unauthRes.status, 401);

    const devCookie = await login("dev-user@example.com");
    const devRes = await fetch(`${baseUrl}/api/v1/admin/telemetry`, {
      headers: { Cookie: devCookie },
    });
    assert.equal(devRes.status, 403);

    const adminCookie = await login("staff-admin@example.com");
    const adminRes = await fetch(`${baseUrl}/api/v1/admin/telemetry`, {
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminRes.status, 403);
  });

  await t.test("Super Admin receives complete flowchart topology and cache/refresh behavior", async () => {
    clearTelemetryCache();
    const superCookie = await login("owner-telemetry@changelens.io");

    const firstRes = await fetch(`${baseUrl}/api/v1/admin/telemetry`, {
      headers: { Cookie: superCookie },
    });
    assert.equal(firstRes.status, 200);
    const firstJson = await firstRes.json();
    assert.equal(firstJson.success, true);
    assert.equal(firstJson.data.cacheHit, false);

    const nodeIds = firstJson.data.nodes.map((n) => n.id);
    assert.deepEqual(nodeIds, [
      "frontend",
      "express-api",
      "mongodb",
      "cloudinary",
      "github",
      "gemini",
      "smtp",
    ]);

    const edgeTargets = firstJson.data.edges.map((e) => `${e.source}->${e.target}`);
    assert.ok(edgeTargets.includes("frontend->express-api"));
    assert.ok(edgeTargets.includes("express-api->mongodb"));
    assert.ok(edgeTargets.includes("express-api->cloudinary"));
    assert.ok(edgeTargets.includes("express-api->github"));
    assert.ok(edgeTargets.includes("express-api->gemini"));
    assert.ok(edgeTargets.includes("express-api->smtp"));

    assert.ok(Array.isArray(firstJson.data.quotas));
    const mongoQuota = firstJson.data.quotas.find((q) => q.id === "mongodb");
    assert.ok(mongoQuota);
    assert.match(mongoQuota.formattedSummary, /MongoDB Atlas:/);

    const secondRes = await fetch(`${baseUrl}/api/v1/admin/telemetry`, {
      headers: { Cookie: superCookie },
    });
    const secondJson = await secondRes.json();
    assert.equal(secondJson.data.cacheHit, true);

    const forceRes = await fetch(`${baseUrl}/api/v1/admin/telemetry?refresh=true`, {
      headers: { Cookie: superCookie },
    });
    const forceJson = await forceRes.json();
    assert.equal(forceJson.data.cacheHit, false);
  });

  await t.test("evaluateAndNotifyQuotaAlerts emails Super Admins when >90% threshold exceeded and respects cooldown", async () => {
    clearSentEmails();
    clearQuotaAlertCooldowns();

    // Below threshold (90%) -> no alert email sent
    const belowRes = await evaluateAndNotifyQuotaAlerts({
      nodes: [
        { id: "mongodb", label: "MongoDB Atlas", configured: true, status: "critical", usagePercent: 90 },
      ],
    });
    assert.equal(belowRes.sentCount, 0);
    assert.equal(getSentEmails().length, 0);

    // Above threshold (>90%) -> sends email to Super Admins (not regular admin/dev)
    const now = Date.now();
    const spikePayload = {
      generatedAt: new Date(now).toISOString(),
      nodes: [
        {
          id: "mongodb",
          label: "MongoDB Atlas",
          configured: true,
          status: "critical",
          usagePercent: 93.4,
          quotaSummary: "MongoDB Atlas: 478.2 MB / 512 MB (93.4%)",
          recommendation: "Database threshold reached — consider upgrading Atlas cluster.",
        },
        {
          id: "smtp",
          label: "SMTP Email Relay",
          configured: true,
          status: "healthy",
          usagePercent: 10,
          details: { sentToday: 50, dailyLimit: 500 },
        },
      ],
      alerts: [],
    };

    const firstAlert = await evaluateAndNotifyQuotaAlerts(spikePayload, { nowMs: now });
    assert.deepEqual(firstAlert.alertedNodes, ["mongodb"]);
    assert.deepEqual(firstAlert.recipients, ["owner-telemetry@changelens.io"]);
    assert.equal(firstAlert.sentCount, 1);

    const emails = getSentEmails();
    assert.equal(emails.length, 1);
    assert.equal(emails[0].to, "owner-telemetry@changelens.io");
    assert.match(emails[0].subject, /MongoDB Atlas reached 93\.4% capacity/);

    // Immediate repeat check inside 12h cooldown -> suppressed
    const repeatAlert = await evaluateAndNotifyQuotaAlerts(spikePayload, { nowMs: now + 60_000 });
    assert.equal(repeatAlert.sentCount, 0);
    assert.equal(getSentEmails().length, 1);

    // Recovery <= 90% clears cooldown cleanly
    await evaluateAndNotifyQuotaAlerts(
      {
        nodes: [{ id: "mongodb", label: "MongoDB Atlas", configured: true, status: "healthy", usagePercent: 45 }],
      },
      { nowMs: now + 120_000 }
    );

    const reSpike = await evaluateAndNotifyQuotaAlerts(spikePayload, { nowMs: now + 180_000 });
    assert.equal(reSpike.sentCount, 1);
    assert.equal(getSentEmails().length, 2);

    // Exhausted SMTP safeguard skips sending without crashing
    const exhaustedSmtp = await evaluateAndNotifyQuotaAlerts(
      {
        nodes: [
          { id: "github", label: "GitHub REST API", configured: true, status: "critical", usagePercent: 96 },
          {
            id: "smtp",
            label: "SMTP Email Relay",
            configured: true,
            status: "critical",
            usagePercent: 100,
            details: { sentToday: 500, dailyLimit: 500 },
          },
        ],
      },
      { nowMs: now + 240_000 }
    );
    assert.equal(exhaustedSmtp.sentCount, 0);
    assert.equal(exhaustedSmtp.skippedReason, "SMTP_LIMIT_EXHAUSTED");
  });

  await t.test("growthTrend returns 7 daily buckets and POST /maintenance/cleanup is Super Admin only", async () => {
    clearTelemetryCache();
    const superCookie = await login("owner-telemetry@changelens.io");
    const adminCookie = await login("staff-admin@example.com");

    // Telemetry includes 7-day daily growth trend
    const telRes = await fetch(`${baseUrl}/api/v1/admin/telemetry?refresh=true`, {
      headers: { Cookie: superCookie },
    });
    assert.equal(telRes.status, 200);
    const telJson = await telRes.json();
    assert.equal(telJson.data.growthTrend.days.length, 7);
    assert.ok(telJson.data.growthTrend.totals.newUsers >= 3);

    // Non-Super-Admin forbidden on cleanup
    const unauthClean = await fetch(`${baseUrl}/api/v1/admin/maintenance/cleanup`, { method: "POST" });
    assert.equal(unauthClean.status, 401);

    const staffClean = await fetch(`${baseUrl}/api/v1/admin/maintenance/cleanup`, {
      method: "POST",
      headers: { Cookie: adminCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ targets: ["all"] }),
    });
    assert.equal(staffClean.status, 403);

    // Seed expired OTP and dummy temp repo cache directory
    await otpRepository.createChallenge({
      email: "expired@example.com",
      purpose: "email_verification",
      otpHash: "dummyhash",
      ttlMs: -5000,
    });

    const tmpCacheRoot = await fs.mkdtemp(path.join(os.tmpdir(), "changelens-clean-test-"));
    const dummyRepoDir = path.join(tmpCacheRoot, "repos", "sample_repo");
    await fs.mkdir(dummyRepoDir, { recursive: true });
    await fs.writeFile(path.join(dummyRepoDir, "index.js"), "console.log('cached');");

    const prevCacheDir = process.env.CHANGELENS_CACHE_DIR;
    process.env.CHANGELENS_CACHE_DIR = tmpCacheRoot;

    try {
      const superClean = await fetch(`${baseUrl}/api/v1/admin/maintenance/cleanup`, {
        method: "POST",
        headers: { Cookie: superCookie, "Content-Type": "application/json" },
        body: JSON.stringify({ targets: ["all"] }),
      });
      assert.equal(superClean.status, 200);
      const cleanJson = await superClean.json();
      assert.equal(cleanJson.success, true);
      assert.ok(cleanJson.data.expiredOtpsRemoved >= 1);
      assert.equal(cleanJson.data.repoCacheRemovedDirs, 1);
    } finally {
      if (prevCacheDir === undefined) delete process.env.CHANGELENS_CACHE_DIR;
      else process.env.CHANGELENS_CACHE_DIR = prevCacheDir;
      await fs.rm(tmpCacheRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
});
