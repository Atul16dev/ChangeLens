import { userRepository } from "../db/user-repository.js";
import { getSuperAdminEmails } from "./admin-auth.js";
import { sendQuotaAlertEmail } from "./email.js";

const DEFAULT_THRESHOLD_PERCENT = 90;
const DEFAULT_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MONITOR_INTERVAL_MS = 15 * 60 * 1000;

/**
 * Per-service cooldown map: nodeId -> last alert epoch timestamp (ms)
 */
const alertCooldowns = new Map();
let lastDispatchedAt = null;
let totalAlertsSent = 0;
let monitorTimer = null;

function getThresholdPercent(override) {
  if (typeof override === "number" && Number.isFinite(override)) return override;
  const parsed = parseFloat(process.env.QUOTA_EMAIL_THRESHOLD_PERCENT || String(DEFAULT_THRESHOLD_PERCENT));
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 100 ? parsed : DEFAULT_THRESHOLD_PERCENT;
}

function getCooldownMs(override) {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) return override;
  const parsed = parseInt(process.env.QUOTA_ALERT_COOLDOWN_MS || String(DEFAULT_COOLDOWN_MS), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_COOLDOWN_MS;
}

export function clearQuotaAlertCooldowns() {
  alertCooldowns.clear();
  lastDispatchedAt = null;
  totalAlertsSent = 0;
}

export function getQuotaAlertStatus() {
  const thresholdPercent = getThresholdPercent();
  const cooldownMs = getCooldownMs();
  return {
    enabled: true,
    thresholdPercent,
    cooldownHours: Math.round((cooldownMs / (60 * 60 * 1000)) * 10) / 10,
    lastDispatchedAt,
    totalAlertsSent,
    activeCooldownServices: Array.from(alertCooldowns.keys()),
  };
}

/**
 * Resolves all deduplicated active Super Admin email recipients from both
 * environment config (SUPER_ADMIN_EMAILS) and user records.
 */
export async function resolveSuperAdminRecipients() {
  const recipients = new Set(getSuperAdminEmails());

  try {
    const res = await userRepository.listUsers({ role: "superadmin", limit: 100 });
    const users = res?.users || [];
    for (const u of users) {
      const cleanEmail = typeof u?.email === "string" ? u.email.trim().toLowerCase() : "";
      const isActive = u?.status !== "banned" && u?.status !== "suspended";
      const isVerified = u?.is_email_verified === undefined || Boolean(u.is_email_verified);
      if (cleanEmail && isActive && isVerified) {
        recipients.add(cleanEmail);
      }
    }
  } catch {
    // Env SUPER_ADMIN_EMAILS still works even if user repository is unavailable
  }

  return Array.from(recipients);
}

/**
 * Evaluates a telemetry snapshot and emails Super Admins whenever any configured
 * service exceeds the >90% threshold (subject to per-service cooldown & SMTP self-guard).
 */
export async function evaluateAndNotifyQuotaAlerts(
  telemetryPayload,
  { nowMs = Date.now(), cooldownMs, thresholdPercent } = {}
) {
  const nodes = telemetryPayload?.nodes || [];
  const effectiveThreshold = getThresholdPercent(thresholdPercent);
  const effectiveCooldown = getCooldownMs(cooldownMs);

  // Clear cooldown for services that have recovered back <= threshold
  for (const node of nodes) {
    if (typeof node.usagePercent === "number" && node.usagePercent <= effectiveThreshold) {
      alertCooldowns.delete(node.id);
    }
  }

  const exceedingNodes = nodes.filter(
    (n) =>
      n.configured !== false &&
      typeof n.usagePercent === "number" &&
      n.usagePercent > effectiveThreshold
  );

  const pendingNodes = exceedingNodes.filter((n) => {
    const prevMs = alertCooldowns.get(n.id);
    return prevMs === undefined || nowMs - prevMs >= effectiveCooldown;
  });

  if (pendingNodes.length === 0) {
    return { alertedNodes: [], recipients: [], sentCount: 0, skippedReason: null };
  }

  // SMTP self-protection: do not attempt email dispatch if daily SMTP cap is completely exhausted
  const smtpNode = nodes.find((n) => n.id === "smtp");
  if (
    smtpNode?.configured &&
    typeof smtpNode.details?.sentToday === "number" &&
    typeof smtpNode.details?.dailyLimit === "number" &&
    smtpNode.details.sentToday >= smtpNode.details.dailyLimit
  ) {
    console.warn("⚠️ [QuotaAlertMonitor] SMTP daily limit exhausted; skipping alert email.");
    return {
      alertedNodes: pendingNodes.map((n) => n.id),
      recipients: [],
      sentCount: 0,
      skippedReason: "SMTP_LIMIT_EXHAUSTED",
    };
  }

  const recipients = await resolveSuperAdminRecipients();
  if (recipients.length === 0) {
    return {
      alertedNodes: pendingNodes.map((n) => n.id),
      recipients: [],
      sentCount: 0,
      skippedReason: "NO_SUPER_ADMIN_RECIPIENTS",
    };
  }

  // Lock cooldown before sending so transient SMTP errors cannot spam retries
  for (const node of pendingNodes) {
    alertCooldowns.set(node.id, nowMs);
  }

  const alertById = new Map((telemetryPayload?.alerts || []).map((a) => [a.nodeId, a]));
  const alertPayloads = pendingNodes.map((node) => {
    const existing = alertById.get(node.id);
    return (
      existing || {
        nodeId: node.id,
        label: node.label,
        status: node.status,
        usagePercent: node.usagePercent,
        currentUsage: node.quotaSummary || node.primaryMetric,
        upgradeTarget: "Higher Service Tier",
        message: node.recommendation || `${node.label} exceeded ${effectiveThreshold}% capacity.`,
      }
    );
  });

  let sentCount = 0;
  for (const email of recipients) {
    try {
      await sendQuotaAlertEmail({
        to: email,
        alerts: alertPayloads,
        generatedAt: telemetryPayload?.generatedAt || new Date(nowMs).toISOString(),
      });
      sentCount += 1;
    } catch (err) {
      console.error(`⚠️ [QuotaAlertMonitor] Failed sending alert to ${email}:`, err.message || err);
    }
  }

  if (sentCount > 0) {
    lastDispatchedAt = new Date(nowMs).toISOString();
    totalAlertsSent += sentCount;
  }

  return {
    alertedNodes: pendingNodes.map((n) => n.id),
    recipients,
    sentCount,
    skippedReason: null,
  };
}

/**
 * Starts periodic background quota checks so Super Admins are notified even when
 * no one has the /admin dashboard open.
 */
export function startQuotaAlertMonitor({ collectTelemetry, intervalMs = DEFAULT_MONITOR_INTERVAL_MS } = {}) {
  if (process.env.NODE_ENV === "test" || typeof collectTelemetry !== "function") {
    return null;
  }

  stopQuotaAlertMonitor();

  const safeInterval = Math.max(60 * 1000, intervalMs);
  monitorTimer = setInterval(async () => {
    try {
      await collectTelemetry({ forceRefresh: true });
    } catch (err) {
      console.warn("⚠️ [QuotaAlertMonitor] Background check error:", err.message || err);
    }
  }, safeInterval);

  if (typeof monitorTimer.unref === "function") {
    monitorTimer.unref();
  }

  return monitorTimer;
}

export function stopQuotaAlertMonitor() {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
}
