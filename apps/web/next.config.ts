import type { NextConfig } from "next";
import { SECURITY_HEADERS } from "./lib/security-headers";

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
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
