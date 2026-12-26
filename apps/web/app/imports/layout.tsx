import type { JSX, ReactNode } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { validateOwnerSessionToken } from "@/lib/auth";

export const dynamic = "force-dynamic";

/**
 * Segment-level session guard for the private owner claims import area. It
 * runs before `loading.tsx`, so an invalid/expired session cookie gets a
 * proper redirect instead of a streamed loading shell.
 */
export default async function ImportsLayout({
  children,
}: {
  readonly children: ReactNode;
}): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateOwnerSessionToken(token) : null;
  if (!session) {
    redirect("/login?next=%2Fimports");
  }
  return <>{children}</>;
}
