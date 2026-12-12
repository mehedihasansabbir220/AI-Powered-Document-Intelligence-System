import type { NextConfig } from "next";

// Configuration comes from the repository-root .env, loaded by src/server/env.ts on first use
// (shared with the worker and the Python engine).

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // Lets a production build be verified (NEXT_DIST_DIR=.next-verify next build) while `next dev` uses .next.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  serverExternalPackages: ["bullmq", "ioredis", "pg"],
  experimental: { serverActions: { bodySizeLimit: "2mb" } },
  async headers() {
    return [{ source: "/(.*)", headers: securityHeaders }];
  },
};

export default nextConfig;
