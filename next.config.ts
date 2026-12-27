import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  reactCompiler: true,
  experimental: {
    cpus: 1,
    // Styles arrive with the HTML instead of one round trip later. The whole
    // sheet is small, and in-app navigation does not reload it.
    inlineCss: true,
  },
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
