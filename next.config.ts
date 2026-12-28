import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Nothing embeds Pump, and a page that can be framed can have its buttons
  // clicked by whoever is framing it — account deletion among them.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        ],
      },
    ];
  },
  images: {
    // Photos live in Vercel Blob, whose hostname is per-store
    // (<storeId>.public.blob.vercel-storage.com), so the subdomain is a
    // wildcard. Avatars from OAuth providers render through <Avatar>, which
    // is `unoptimized` — those hosts are outside our control and shouldn't
    // become an allowlist we have to maintain.
    remotePatterns: [
      {
        protocol: "https",
        hostname: "*.public.blob.vercel-storage.com",
      },
    ],
  },
};

export default nextConfig;
