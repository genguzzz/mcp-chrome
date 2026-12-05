/**
 * Origin / Host validation for the local HTTP API.
 *
 * Kept separate from server/index.ts so it can be unit tested without pulling in
 * the MCP transports, agent engines and db.
 */

/**
 * Check a request `Origin` against an allowlist.
 *
 * String entries are compared as origins (scheme + hostname, any port) rather
 * than with `startsWith`: the old prefix match let `http://127.0.0.1.evil.com`
 * through, and with `credentials: true` that origin got
 * `access-control-allow-origin` reflected back (upstream #383 / #384 / #400).
 * RegExp entries (extension origins) are tested against the raw origin.
 */
export function isOriginAllowed(origin: string, patterns: readonly (string | RegExp)[]): boolean {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return false;
  }

  return patterns.some((pattern) => {
    if (pattern instanceof RegExp) {
      return pattern.test(origin);
    }
    let parsedPattern: URL;
    try {
      parsedPattern = new URL(pattern);
    } catch {
      return false;
    }
    return (
      parsedOrigin.protocol === parsedPattern.protocol &&
      parsedOrigin.hostname === parsedPattern.hostname
    );
  });
}

/**
 * Check a `Host` header (`hostname[:port]`) against an allowlist of hostnames.
 * A missing Host header (HTTP/1.0, some raw clients) is allowed.
 */
export function isHostAllowed(host: string | undefined, hostnames: readonly string[]): boolean {
  if (!host) return true;
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  return hostnames.includes(hostname.toLowerCase());
}
