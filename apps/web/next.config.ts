import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: true,
  serverExternalPackages: ["@node-rs/argon2", "pg"],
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
