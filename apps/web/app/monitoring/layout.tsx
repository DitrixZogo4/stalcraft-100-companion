import type { JSX, ReactNode } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { validateOwnerSessionToken } from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * Segment-level session guard for the monitoring dashboard. It runs before the
 * `loading.tsx` suspense boundary, so an invalid/expired session cookie gets a
 * proper redirect response instead of a streamed loading shell.
 */
export default async function MonitoringLayout({
  children,
}: {
  readonly children: ReactNode;
}): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateOwnerSessionToken(token) : null;
  if (!session) {
    redirect("/login?next=%2Fmonitoring");
  }
  return <>{children}</>;
}
