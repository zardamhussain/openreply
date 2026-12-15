import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  output: "standalone",
  reactCompiler: true,
  experimental: {
    cpus: 1,
  },
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
