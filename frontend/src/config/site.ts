/**
 * Configurable public site origin for canonical URLs, Open Graph tags, and JSON-LD.
 * Set VITE_SITE_ORIGIN when migrating to a custom domain (e.g., https://balancedlife.org).
 */
const viteEnv = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;

export const SITE_ORIGIN = (
  viteEnv?.VITE_SITE_ORIGIN || "https://balanced-life-reader.pages.dev"
).replace(/\/+$/, "");

export const SITE_NAME = "The Balanced Life Devotional";
export const PUBLISHER_NAME = "Cossy Teens Consult Enterprises";
export const AUTHOR_NAME = "Mrs. Adindu Ogechukwu Constance Nwisi";

export function buildCanonicalUrl(pathname: string): string {
  const cleanPath = pathname === "/" ? "/" : pathname.replace(/\/+$/, "");
  return `${SITE_ORIGIN}${cleanPath}`;
}
