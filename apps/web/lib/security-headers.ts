/**
 * Baseline security headers applied to every web response. Shared by
 * `next.config.ts` (pages and route handlers) and `proxy.ts` (redirects and
 * 401 responses produced before routing).
 *
 * The CSP contains only directives that do not interfere with Next.js inline
 * hydration scripts: it blocks framing (clickjacking), `<base>` hijacking and
 * cross-origin form submissions.
 *
 * `Referrer-Policy: same-origin` (not `no-referrer`): browsers serialize a
 * same-origin form POST's `Origin` header as `null` under `no-referrer`,
 * which would make the CSRF Origin/Host check reject legitimate logins.
 */
export const SECURITY_HEADERS: { key: string; value: string }[] = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "same-origin" },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  },
];

export function applySecurityHeaders(headers: Headers): void {
  for (const header of SECURITY_HEADERS) {
    headers.set(header.key, header.value);
  }
}
