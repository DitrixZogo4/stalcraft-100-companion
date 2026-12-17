import { NextResponse, type NextRequest } from "next/server";
import {
  CSRF_FIELD_NAME,
  CSRF_HEADER_NAME,
  LOGIN_PATH,
  SESSION_COOKIE_NAME,
} from "@stalcraft/shared";
import { logAuthEvent, revokeSessionByToken } from "@stalcraft/core";
import { clearSessionCookieOptions, getDb, isCsrfTokenValid, isSameOrigin } from "@/lib/auth";

async function parseLogoutBody(
  request: NextRequest,
): Promise<{ csrfToken: string | null; isJson: boolean } | null> {
  const contentType = request.headers.get("content-type") ?? "";
  const headerToken = request.headers.get(CSRF_HEADER_NAME);
  if (contentType.includes("application/json")) {
    if ((request.headers.get("content-length") ?? "0") === "0") {
      return { csrfToken: headerToken, isJson: true };
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return null;
    }
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const token =
      typeof record[CSRF_FIELD_NAME] === "string" ? record[CSRF_FIELD_NAME] : headerToken;
    return { csrfToken: token ?? null, isJson: true };
  }
  if (!contentType.includes("form")) {
    return { csrfToken: headerToken, isJson: false };
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return null;
  }
  const csrf = form.get(CSRF_FIELD_NAME);
  return {
    csrfToken: typeof csrf === "string" ? csrf : headerToken,
    isJson: false,
  };
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const body = await parseLogoutBody(request);
  if (!body) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
  if (!isSameOrigin(request) || !isCsrfTokenValid(body.csrfToken)) {
    if (body.isJson) {
      return NextResponse.json({ error: "csrf" }, { status: 403 });
    }
    return new NextResponse("Forbidden", { status: 403 });
  }

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    if (body.isJson) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
    return NextResponse.redirect(new URL(LOGIN_PATH, request.url), 303);
  }

  try {
    const revoked = await revokeSessionByToken(getDb(), token);
    if (revoked) {
      logAuthEvent("auth_logout");
    }
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "logout_route_error" }));
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }

  const response = body.isJson
    ? NextResponse.json({ ok: true }, { status: 200 })
    : NextResponse.redirect(new URL(LOGIN_PATH, request.url), 303);
  response.cookies.set(SESSION_COOKIE_NAME, "", clearSessionCookieOptions());
  return response;
}
