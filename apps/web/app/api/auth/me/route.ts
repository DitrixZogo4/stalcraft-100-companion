import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { AUTH_NO_STORE_HEADERS, validateSessionToken } from "@/lib/auth";

export async function GET(request: NextRequest): Promise<NextResponse> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return NextResponse.json(
      { error: "unauthorized" },
      { status: 401, headers: AUTH_NO_STORE_HEADERS },
    );
  }
  try {
    const session = await validateSessionToken(token);
    if (!session) {
      return NextResponse.json(
        { error: "unauthorized" },
        { status: 401, headers: AUTH_NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      {
        account: session.account,
        expiresAt: session.expiresAt.toISOString(),
      },
      { status: 200, headers: AUTH_NO_STORE_HEADERS },
    );
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "me_route_error" }));
    return NextResponse.json(
      { error: "internal" },
      { status: 500, headers: AUTH_NO_STORE_HEADERS },
    );
  }
}
