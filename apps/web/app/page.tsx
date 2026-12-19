import Link from "next/link";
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
      <section className="hero-card">
        <p className="eyebrow">Личный кабинет владельца</p>
        <h1>{APP_NAME}</h1>
        <p className="lead">
          Приватный компаньон для полного (100%) прохождения STALCRAFT: X: пошаговые гайды,
          ветвления диалогов и последствия выборов, карта тайников и коллекций, центр бесплатных
          наград и персональный чек-лист.
        </p>
      </section>

      <section className="info-card">
        <h2>Статус разработки</h2>
        <p>
          Идёт этап 1 — базовая инфраструктура: монорепозиторий, PostgreSQL 18 + Drizzle, приватный
          доступ владельца и health-check уже работают.
        </p>
        <p>
          Игровые модули ещё разрабатываются: гайдов, заданий, карты и наград в приложении пока нет.
          Они появятся в следующих этапах.
        </p>
      </section>

      <section className="info-card">
        <h2>Мониторинг источников</h2>
        <p>
          Приватный дашборд владельца: источники, расписания мониторинга и история фоновых заданий
          из <code>job_runs</code>. Только просмотр и диагностика.
        </p>
        <p>
          <Link className="button-link" href="/monitoring">
            Открыть мониторинг источников
          </Link>
        </p>
      </section>

      <section className="info-card">
        <h2>Реестр источников</h2>
        <p>
          Приватный CRUD источников владельца: карточки, редактирование, деактивация и история
          снимков. Источники не удаляются физически, а снимки остаются неизменяемыми (append-only).
        </p>
        <p>
          <Link className="button-link" href="/sources">
            Открыть реестр источников
          </Link>
        </p>
      </section>

      <section className="info-card">
        <h2>Владелец</h2>
        <p>
          Вы вошли как {session.account.displayName} ({session.account.email}).
        </p>
        <form className="logout-form" method="post" action="/api/auth/logout">
          <input type="hidden" name={CSRF_FIELD_NAME} value={csrfToken} />
          <button type="submit">Выйти</button>
        </form>
      </section>
    </main>
  );
}
