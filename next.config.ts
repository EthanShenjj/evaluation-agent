import type { NextConfig } from "next";
const config: NextConfig = {
  serverExternalPackages: ["pg", "minio"],
  devIndicators: false,
  logging: { incomingRequests: { ignore: [/\/api\/v1\/workbuddy\/oauth\b/] } },
  experimental: { turbopackFileSystemCacheForBuild: false, turbopackFileSystemCacheForDev: false },
  turbopack: { root: process.cwd() },
};
export default config;
