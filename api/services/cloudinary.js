import { v2 as cloudinary } from "cloudinary";

/**
 * Configure Cloudinary instance from environment variables.
 * Supports individual variables (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET)
 * or full connection string CLOUDINARY_URL.
 */
let isConfigured = false;

function initCloudinary() {
  if (isConfigured) return true;

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;
  const cloudinaryUrl = process.env.CLOUDINARY_URL;

  if (cloudinaryUrl) {
    cloudinary.config({ url: cloudinaryUrl });
    isConfigured = true;
    return true;
  }

  if (cloudName && apiKey && apiSecret) {
    cloudinary.config({
      cloud_name: cloudName.trim(),
      api_key: apiKey.trim(),
      api_secret: apiSecret.trim(),
      secure: true,
    });
    isConfigured = true;
    return true;
  }

  return false;
}

/**
 * Checks whether Cloudinary credentials are configured in the environment.
 * @returns {boolean}
 */
export function isCloudinaryConfigured() {
  return initCloudinary();
}

/**
 * Fetches live account usage & quota ratios from Cloudinary Admin Usage API.
 * Skips external HTTP calls when Cloudinary credentials are missing or in test env.
 */
export async function getCloudinaryUsage() {
  if (!initCloudinary()) {
    return { configured: false };
  }

  if (process.env.NODE_ENV === "test") {
    return {
      configured: true,
      plan: "Free (Test Snapshot)",
      storageUsedMB: 0,
      storageLimitMB: 25600,
      bandwidthUsedMB: 0,
      creditsUsed: 0,
      creditsLimit: 25,
      usagePercent: 0,
    };
  }

  try {
    const usage = await cloudinary.api.usage();
    const storageBytes = usage?.storage?.usage ?? 0;
    const storageLimitBytes = usage?.storage?.limit ?? 25 * 1024 * 1024 * 1024;
    const bandwidthBytes = usage?.bandwidth?.usage ?? 0;
    const creditsUsed = usage?.credits?.usage ?? 0;
    const creditsLimit = usage?.credits?.limit ?? 25;

    const storageUsedMB = Math.round((storageBytes / (1024 * 1024)) * 100) / 100;
    const storageLimitMB = Math.round((storageLimitBytes / (1024 * 1024)) * 100) / 100;
    const bandwidthUsedMB = Math.round((bandwidthBytes / (1024 * 1024)) * 100) / 100;

    const storagePct = storageLimitBytes > 0 ? (storageBytes / storageLimitBytes) * 100 : 0;
    const creditsPct = creditsLimit > 0 ? (creditsUsed / creditsLimit) * 100 : 0;
    const usagePercent = Math.round(Math.max(storagePct, creditsPct) * 10) / 10;

    return {
      configured: true,
      plan: usage?.plan || "Free",
      storageUsedMB,
      storageLimitMB,
      bandwidthUsedMB,
      creditsUsed: Math.round(creditsUsed * 100) / 100,
      creditsLimit,
      transformationsUsed: usage?.transformations?.usage ?? 0,
      usagePercent,
    };
  } catch (err) {
    return {
      configured: true,
      error: err?.message || "Failed to fetch Cloudinary usage",
      usagePercent: 0,
    };
  }
}

/**
 * Uploads or updates a user profile avatar on Cloudinary.
 * Applies automated facial gravity cropping to 320x320 and serves in modern WebP/AVIF formats (f_auto, q_auto).
 * Uses predictable public_id "user_<userId>" so re-uploads overwrite without bloating storage.
 *
 * @param {string} imageBase64OrUrl - Base64 data URI (data:image/jpeg;base64,...) or remote image URL
 * @param {string|number} userId - ChangeLens user identifier
 * @returns {Promise<string>} Secure HTTPS Cloudinary CDN URL
 */
export async function uploadAvatar(imageBase64OrUrl, userId) {
  if (!initCloudinary()) {
    throw new Error("Cloudinary is not configured. Please set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET.");
  }

  if (!imageBase64OrUrl || typeof imageBase64OrUrl !== "string") {
    throw new TypeError("Image payload must be a non-empty string.");
  }

  const safeUserId = String(userId || "anonymous").replace(/[^a-zA-Z0-9_-]/g, "_");

  try {
    const result = await cloudinary.uploader.upload(imageBase64OrUrl, {
      folder: "changelens/avatars",
      public_id: `user_${safeUserId}`,
      overwrite: true,
      invalidate: true,
      resource_type: "image",
      transformation: [
        { width: 320, height: 320, crop: "fill", gravity: "face" },
        { fetch_format: "auto", quality: "auto" },
      ],
    });

    return result.secure_url;
  } catch (err) {
    console.error("☁️ [Cloudinary Upload Error]:", err.message);
    throw new Error(`Failed to upload avatar to Cloudinary: ${err.message}`);
  }
}

/**
 * Extracts the Cloudinary public_id from a Cloudinary secure URL and deletes the asset.
 *
 * @param {string} urlOrPublicId - Cloudinary image URL or public_id
 * @returns {Promise<boolean>}
 */
export async function deleteAvatar(urlOrPublicId) {
  if (!initCloudinary() || !urlOrPublicId || typeof urlOrPublicId !== "string") {
    return false;
  }

  try {
    let publicId = urlOrPublicId;

    // If it's a URL like https://res.cloudinary.com/.../changelens/avatars/user_123.jpg
    if (urlOrPublicId.includes("cloudinary.com")) {
      const match = urlOrPublicId.match(/upload\/(?:v\d+\/)?(.+?)(?:\.[a-zA-Z0-9]+)?$/);
      if (match && match[1]) {
        publicId = match[1];
      }
    }

    await cloudinary.uploader.destroy(publicId, { invalidate: true });
    return true;
  } catch (err) {
    console.warn("☁️ [Cloudinary Delete Warning]:", err.message);
    return false;
  }
}

/**
 * Uploads a feedback attachment (screenshot image or short bug video) to Cloudinary.
 *
 * @param {string} dataUri - Base64 data URI (data:image/... or data:video/...)
 * @param {{ mediaType?: "image" | "video", userId?: string }} options
 * @returns {Promise<{ url: string, mediaType: "image" | "video", bytes: number, format: string }>}
 */
export async function uploadFeedbackMedia(dataUri, { mediaType = "image", userId = "guest" } = {}) {
  if (!initCloudinary()) {
    throw new Error("Cloudinary is not configured.");
  }

  if (!dataUri || typeof dataUri !== "string") {
    throw new TypeError("Media payload must be a non-empty string.");
  }

  const safeUserId = String(userId || "guest").replace(/[^a-zA-Z0-9_-]/g, "_");
  const resourceType = mediaType === "video" ? "video" : "image";

  try {
    const result = await cloudinary.uploader.upload(dataUri, {
      folder: "changelens/feedback",
      public_id: `fb_${safeUserId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      resource_type: resourceType,
      ...(resourceType === "image"
        ? { transformation: [{ quality: "auto", fetch_format: "auto" }] }
        : {}),
    });

    return {
      url: result.secure_url,
      mediaType: result.resource_type === "video" ? "video" : "image",
      bytes: result.bytes || 0,
      format: result.format || "",
    };
  } catch (err) {
    console.error("☁️ [Cloudinary Feedback Media Upload Error]:", err.message);
    throw new Error(`Failed to upload ${resourceType}: ${err.message}`);
  }
}
