import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  APP_NAME,
  CSRF_FIELD_NAME,
  LOGIN_PATH,
  SESSION_COOKIE_NAME,
} from "@stalcraft/shared";
import { hasOwnerAccount } from "@stalcraft/core";
import {
  getCsrfToken,
  getDb,
  sanitizeNextPath,
  validateSessionToken,
} from "@/lib/auth";

export const dynamic = "force-dynamic";

const ERROR_MESSAGES: Record<string, string> = {
  invalid: "Неверный email или пароль.",
  rate_limited: "Слишком много неудачных попыток входа. Попробуйте позже.",
  csrf: "Проверка безопасности формы не пройдена. Обновите страницу и попробуйте снова.",
  internal: "Внутренняя ошибка. Попробуйте ещё раз.",
};

interface LoginPageProps {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (token) {
    const session = await validateSessionToken(token);
    if (session) {
      redirect("/");
    }
  }

  const params = await searchParams;
  const errorCode = typeof params.error === "string" ? params.error : undefined;
  const errorMessage = errorCode ? ERROR_MESSAGES[errorCode] : undefined;
  const nextRaw = typeof params.next === "string" ? params.next : "/";
  const nextPath = sanitizeNextPath(nextRaw);

  const ownerExists = await hasOwnerAccount(getDb());
  const csrfToken = ownerExists ? getCsrfToken() : null;

  return (
    <main className="page auth-page">
      <h1>{APP_NAME}</h1>
      <h2>Вход владельца</h2>
      {errorMessage ? (
        <p className="form-error" role="alert">
          {errorMessage}
        </p>
      ) : null}
      {ownerExists && csrfToken ? (
        <form className="auth-form" method="post" action="/api/auth/login">
          <input type="hidden" name={CSRF_FIELD_NAME} value={csrfToken} />
          <input type="hidden" name="next" value={nextPath} />
          <label htmlFor="email">Email</label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
            maxLength={254}
          />
          <label htmlFor="password">Пароль</label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={1024}
          />
          <button type="submit">Войти</button>
        </form>
      ) : (
        <div className="auth-bootstrap-hint">
          <p>
            Аккаунт владельца ещё не создан. Регистрация через интерфейс отключена —
            выполните одноразовую настройку локально в терминале:
          </p>
          <pre>pnpm auth:bootstrap</pre>
          <p>
            Скрипт запросит email и пароль (или возьмёт их из переменных{" "}
            <code>OWNER_EMAIL</code> и <code>OWNER_PASSWORD</code>) и создаст единственного
            владельца. Повторный запуск после создания аккаунта заблокирован.
          </p>
        </div>
      )}
      <p className="auth-footer">
        <a href={LOGIN_PATH}>Обновить страницу входа</a>
      </p>
    </main>
  );
}
