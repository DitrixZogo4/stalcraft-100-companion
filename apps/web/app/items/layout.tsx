import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { validateOwnerSessionToken } from "@/lib/auth";

export default async function ItemsLayout({ children }: { readonly children: React.ReactNode }) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateOwnerSessionToken(token) : null;
  if (!session) {
    redirect("/login");
  }
  return children;
}
