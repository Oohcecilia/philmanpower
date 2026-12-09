/**
 * Resolve a static asset path for use in <img> tags.
 *
 * Prepends Vite's BASE_URL so that assets work correctly when the app is
 * served from a subdirectory (e.g. GitHub Pages at /philmanpower/).
 *
 * Usage:
 *   <img src={assetPath('/images/pages/hero-bg.jpg')} />
 *
 * During development (base: '/'), paths are unchanged.
 * In production (base: '/philmanpower/'), /images/foo.jpg becomes /philmanpower/images/foo.jpg.
 */
export function assetPath(path) {
  if (!path) return "";
  // External URLs – use as-is
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  // Data URIs – use as-is
  if (path.startsWith("data:")) return path;

  const base = import.meta.env.BASE_URL || "/";
  // Strip trailing slash from base, keep leading slash
  const normalizedBase = base.endsWith("/") ? base.slice(0, -1) : base;
  // Ensure path starts with /
  const normalizedPath = path.startsWith("/") ? path : "/" + path;

  return `${normalizedBase}${normalizedPath}`;
}
