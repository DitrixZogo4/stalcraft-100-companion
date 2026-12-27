import type { JSX, ReactNode } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { validateOwnerSessionToken } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function QuestsLayout({
  children,
}: {
  readonly children: ReactNode;
}): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateOwnerSessionToken(token) : null;
  if (!session) {
    redirect("/login?next=%2Fquests");
  }
  return <>{children}</>;
}
