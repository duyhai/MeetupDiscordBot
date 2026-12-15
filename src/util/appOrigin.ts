/**
 * An HTTPS origin from a config var, or the fallback when the var is unset,
 * blank or not an https:// URL. Only the origin is kept (no path, no
 * trailing slash), matching what browsers send in the Origin header.
 */
export function httpsOriginOr(
  raw: string | undefined,
  fallback: string,
): string {
  const value = raw?.trim();
  if (!value) {
    return fallback;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) {
      return fallback;
    }
    return url.origin;
  } catch {
    return fallback;
  }
}
