import type { NextConfig } from "next";
const config: NextConfig = {
  serverExternalPackages: ["pg", "minio"],
  devIndicators: false,
  experimental: { turbopackFileSystemCacheForBuild: false, turbopackFileSystemCacheForDev: false },
  turbopack: { root: process.cwd() },
};
export default config;
