import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Overview is part of the home page now. Temporary, so that browsers do not
  // keep the redirect if the page ever comes back.
  async redirects() {
    return [
      { source: "/overview", destination: "/dashboard", permanent: false },
    ];
  },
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
