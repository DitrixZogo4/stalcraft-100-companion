import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { APP_NAME, CSRF_FIELD_NAME, SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getCsrfToken, validateSessionToken } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login");
  }

  const csrfToken = getCsrfToken();

  return (
    <main className="page">
      <h1>{APP_NAME}</h1>
      <p>
        Вы вошли как {session.account.displayName} ({session.account.email}).
      </p>
      <p>
        Каркас монорепозитория (этап 1). Приватный доступ владельца включён (T-103);
        игровые модули и базовый layout будут добавлены в следующих задачах.
      </p>
      <form className="logout-form" method="post" action="/api/auth/logout">
        <input type="hidden" name={CSRF_FIELD_NAME} value={csrfToken} />
        <button type="submit">Выйти</button>
      </form>
    </main>
  );
}
