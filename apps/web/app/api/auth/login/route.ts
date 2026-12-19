import { NextResponse, type NextRequest } from "next/server";
import { ZodError } from "zod";
import {
  CSRF_FIELD_NAME,
  CSRF_HEADER_NAME,
  LOGIN_PATH,
  SESSION_COOKIE_NAME,
} from "@stalcraft/shared";
import { authenticateWithPassword } from "@stalcraft/core";
import {
  AUTH_NO_STORE_HEADERS,
  getClientIp,
  getDb,
  getUserAgent,
  isCsrfTokenValid,
  isSameOrigin,
  sanitizeNextPath,
  sessionCookieOptions,
} from "@/lib/auth";

interface ParsedLoginBody {
  email: string;
  password: string;
  csrfToken: string | null;
  next: string;
  isJson: boolean;
}

async function parseLoginBody(request: NextRequest): Promise<ParsedLoginBody | null> {
  const contentType = request.headers.get("content-type") ?? "";
  const headerToken = request.headers.get(CSRF_HEADER_NAME);
  if (contentType.includes("application/json")) {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return null;
    }
    if (!body || typeof body !== "object") {
      return null;
    }
    const record = body as Record<string, unknown>;
    const token =
      typeof record[CSRF_FIELD_NAME] === "string" ? record[CSRF_FIELD_NAME] : headerToken;
    return {
      email: typeof record.email === "string" ? record.email : "",
      password: typeof record.password === "string" ? record.password : "",
      csrfToken: token ?? null,
      next: sanitizeNextPath(typeof record.next === "string" ? record.next : "/"),
      isJson: true,
    };
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return null;
  }
  const email = form.get("email");
  const password = form.get("password");
  const csrf = form.get(CSRF_FIELD_NAME);
  const next = form.get("next");
  return {
    email: typeof email === "string" ? email : "",
    password: typeof password === "string" ? password : "",
    csrfToken: typeof csrf === "string" ? csrf : headerToken,
    next: sanitizeNextPath(typeof next === "string" ? next : "/"),
    isJson: false,
  };
}

function loginErrorResponse(
  isJson: boolean,
  status: number,
  error: string,
  request: NextRequest,
  options: { next?: string; retryAfterSeconds?: number } = {},
): NextResponse {
  if (!isJson) {
    const loginUrl = new URL(LOGIN_PATH, request.url);
    loginUrl.searchParams.set("error", error);
    if (options.next && options.next !== "/") {
      loginUrl.searchParams.set("next", options.next);
    }
    const response = NextResponse.redirect(loginUrl, {
      status: 303,
      headers: AUTH_NO_STORE_HEADERS,
    });
    if (options.retryAfterSeconds !== undefined) {
      response.headers.set("Retry-After", String(options.retryAfterSeconds));
    }
    return response;
  }
  const response = NextResponse.json({ error }, { status, headers: AUTH_NO_STORE_HEADERS });
  if (options.retryAfterSeconds !== undefined) {
    response.headers.set("Retry-After", String(options.retryAfterSeconds));
  }
  return response;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const body = await parseLoginBody(request);
  if (!body) {
    return NextResponse.json(
      { error: "invalid_request" },
      { status: 400, headers: AUTH_NO_STORE_HEADERS },
    );
  }
  if (!isSameOrigin(request) || !isCsrfTokenValid(body.csrfToken)) {
    return loginErrorResponse(body.isJson, 403, "csrf", request, { next: body.next });
  }

  try {
    const result = await authenticateWithPassword(getDb(), {
      email: body.email,
      password: body.password,
      ip: getClientIp(request),
      userAgent: getUserAgent(request),
    });

    if (result.status === "rate_limited") {
      return loginErrorResponse(body.isJson, 429, "rate_limited", request, {
        next: body.next,
        retryAfterSeconds: result.retryAfterSeconds,
      });
    }
    if (result.status === "invalid_credentials") {
      return loginErrorResponse(body.isJson, 401, "invalid", request, { next: body.next });
    }

    const response = body.isJson
      ? NextResponse.json(
          { ok: true, account: result.account },
          { status: 200, headers: AUTH_NO_STORE_HEADERS },
        )
      : NextResponse.redirect(new URL(body.next, request.url), {
          status: 303,
          headers: AUTH_NO_STORE_HEADERS,
        });
    response.cookies.set(SESSION_COOKIE_NAME, result.token, sessionCookieOptions(result.expiresAt));
    return response;
  } catch (error) {
    if (error instanceof ZodError) {
      return loginErrorResponse(body.isJson, 401, "invalid", request, { next: body.next });
    }
    console.error(JSON.stringify({ service: "stalcraft-web", event: "login_route_error" }));
    return loginErrorResponse(body.isJson, 500, "internal", request, { next: body.next });
  }
}
