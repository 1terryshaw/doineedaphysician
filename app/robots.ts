import { MetadataRoute } from "next";
import verticalConfig from "@/lib/vertical.config";

export default function robots(): MetadataRoute.Robots {
  const baseUrl = `https://${verticalConfig.domain}`;
  return {
    rules: [
      { userAgent: "*", allow: "/", disallow: "/claim" },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
  };
}
