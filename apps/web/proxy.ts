import { NextResponse, type NextRequest } from "next/server";
import {
  AUTH_API_PREFIX,
  LOGIN_PATH,
  PUBLIC_HEALTH_PATH,
  SESSION_COOKIE_NAME,
} from "@stalcraft/shared";
import { applySecurityHeaders } from "./lib/security-headers";

/**
 * Centralized optimistic route protection (Next.js 16 `proxy.ts`, Node.js
 * runtime). It only checks for the presence of the session cookie:
 * - pages without a cookie are redirected to `/login?next=...`;
 * - API routes without a cookie receive 401 JSON.
 *
 * Actual session validation (signature/hash lookup, expiry, account state) is
 * always performed against PostgreSQL in server components/route handlers via
 * `validateSession()` — the proxy is an optimization, not the only defense.
 * `/login` is always reachable and `/api/auth/*` handlers enforce their own
 * session/CSRF checks, so redirect loops are impossible.
 */
function withSecurityHeaders(response: NextResponse): NextResponse {
  applySecurityHeaders(response.headers);
  return response;
}

export function proxy(request: NextRequest): NextResponse {
  const { pathname, search } = request.nextUrl;

  if (
    pathname === LOGIN_PATH ||
    pathname === PUBLIC_HEALTH_PATH ||
    pathname.startsWith(AUTH_API_PREFIX)
  ) {
    return withSecurityHeaders(NextResponse.next());
  }

  const hasSessionCookie = Boolean(request.cookies.get(SESSION_COOKIE_NAME)?.value);
  if (hasSessionCookie) {
    return withSecurityHeaders(NextResponse.next());
  }

  if (pathname.startsWith("/api/")) {
    return withSecurityHeaders(
      NextResponse.json(
        { error: "unauthorized" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      ),
    );
  }

  const loginUrl = new URL(LOGIN_PATH, request.url);
  if (pathname !== "/" || search) {
    loginUrl.searchParams.set("next", `${pathname}${search}`);
  }
  return withSecurityHeaders(NextResponse.redirect(loginUrl));
}

export const config = {
  // Exclude only concrete Next.js internals and root static files. Arbitrary
  // paths containing a dot (e.g. /api/v1/export.json, /guide/v1.2) must still
  // pass through the proxy and stay protected.
  matcher: [
    "/((?!_next/static|_next/image|_next/webpack-hmr|favicon\\.ico$|robots\\.txt$|sitemap\\.xml$).*)",
  ],
};
