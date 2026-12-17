import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getMonitoringJobRuns, parseMonitoringJobRunsQuery } from "@stalcraft/core";
import { getDb, validateSessionToken } from "@/lib/auth";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

/**
 * Private owner-only paginated history of `job_runs` with validated filters.
 * Query parameters: status, jobType, sourceId (UUID), from/to (YYYY-MM-DD UTC
 * days, inclusive), page (1..10000), pageSize (1..100).
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
  }
  try {
    const session = await validateSessionToken(token);
    if (!session) {
      return NextResponse.json(
        { error: "unauthorized" },
        { status: 401, headers: NO_STORE_HEADERS },
      );
    }
    const parsed = parseMonitoringJobRunsQuery(request.nextUrl.searchParams);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "invalid_query", issues: parsed.issues },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    const page = await getMonitoringJobRuns(getDb(), parsed.query);
    return NextResponse.json(page, { status: 200, headers: NO_STORE_HEADERS });
  } catch {
    console.error(JSON.stringify({ service: "stalcraft-web", event: "monitoring_job_runs_error" }));
    return NextResponse.json({ error: "internal" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}
