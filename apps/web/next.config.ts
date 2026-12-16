import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: [
    "@stalcraft/shared",
    "@stalcraft/core",
    "@stalcraft/db",
    "@stalcraft/sources",
    "@stalcraft/map",
    "@stalcraft/ui",
  ],
};

export default nextConfig;
