import dotenv from "dotenv";

dotenv.config();

const rawClientUrls = (process.env.CLIENT_URL || "http://localhost:3000")
  .split(",")
  .map((u) => u.trim().replace(/\/$/, ""))
  .filter(Boolean);

const vercelUrl = process.env.VERCEL_URL
  ? `https://${process.env.VERCEL_URL.replace(/^https?:\/\//, "").replace(/\/$/, "")}`
  : "";

const betterAuthUrl = (
  process.env.BETTER_AUTH_URL ||
  rawClientUrls[0] ||
  `http://localhost:${process.env.PORT || 5000}`
).replace(/\/$/, "");

const isProd =
  process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);

const devOrigins = isProd ? [] : ["http://localhost:3000", "http://localhost:5000"];

const trustedOrigins = Array.from(
  new Set(
    [
      ...rawClientUrls,
      betterAuthUrl,
      vercelUrl,
      ...devOrigins,
      "https://bechedaw-mart.vercel.app",
      "https://bechedaw-mart-api.vercel.app",
    ].filter(Boolean)
  )
);

const rawBetterAuthSecret = (process.env.BETTER_AUTH_SECRET || "").trim();
if (
  isProd &&
  (!rawBetterAuthSecret ||
    rawBetterAuthSecret.length < 32 ||
    rawBetterAuthSecret.includes("replace_with") ||
    rawBetterAuthSecret.includes("dev-fallback"))
) {
  throw new Error(
    "FATAL: BETTER_AUTH_SECRET must be set to a strong 32+ character secret in production."
  );
}

export const env = {
  port: Number(process.env.PORT) || 5000,
  nodeEnv: process.env.NODE_ENV || "development",
  isProd,
  mongodbUri: process.env.MONGODB_URI || "",
  betterAuthSecret:
    rawBetterAuthSecret ||
    "bechedaw-dev-fallback-secret-change-in-production-32chars",
  betterAuthUrl,
  clientUrl: rawClientUrls[0] || "http://localhost:3000",
  trustedOrigins,
  googleClientId: process.env.GOOGLE_CLIENT_ID || "",
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || "",
  geminiApiKey: process.env.GEMINI_API_KEY || "",
  geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME || "",
  cloudinaryApiKey: process.env.CLOUDINARY_API_KEY || "",
  cloudinaryApiSecret: process.env.CLOUDINARY_API_SECRET || "",
};
