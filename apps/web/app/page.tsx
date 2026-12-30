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
          Базовая инфраструктура, источники и административное ревью утверждений уже работают. Начат
          этап 3: создаётся редактор заданий, цепочек, шагов, условий и наград на основе
          неизменяемых ревизий.
        </p>
        <p>
          Этап 2 (источники, достоверность и импорт) завершён. В T-302 доступны первые приватные
          страницы заданий и цепочек; карта, диалоги и публикация гайдов будут отдельными задачами.
        </p>
        <p>
          В рамках T-206 проверена официальная база предметов EXBO (STALZONE, GitHub). Для неё
          доступен отдельный предварительный просмотр и ручное применение проверенного архива;
          исходный источник остаётся выключенным, автоматический опрос не запускается.
        </p>
        <p>
          <Link className="button-link" href="/items">
            Открыть импорт предметов EXBO
          </Link>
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
        <h2>Административное ревью утверждений</h2>
        <p>
          Приватный разбор утверждений (claims): доказательства из claim_sources, текущий статус
          достоверности, отдельный флаг needs_review, решение владельца с обязательной причиной и
          неизменяемая история решений в claim_history и audit_log.
        </p>
        <p>
          <Link className="button-link" href="/claims">
            Открыть ревью утверждений
          </Link>
        </p>
      </section>

      <section className="info-card">
        <h2>Импорт утверждений (JSON/YAML)</h2>
        <p>
          Приватный импорт структурированных файлов JSON или YAML с утверждениями и
          доказательствами: Preview без записи в базу, построчная валидация, отчёт по каждой записи
          и отдельное применение валидных записей в статусе unconfirmed.
        </p>
        <p>
          <Link className="button-link" href="/imports">
            Открыть импорт утверждений
          </Link>
        </p>
      </section>

      <section className="info-card">
        <h2>Диалоговые деревья и последствия выбора</h2>
        <p>
          Приватный редактор разговоров NPC: последовательность узлов и реплик, варианты ответа,
          переходы, точные последствия и история ревизий. Рекомендации вариантов доступны только
          после отдельного подтверждения claim по официальным или нескольким независимым источникам.
        </p>
        <p>
          <Link className="button-link" href="/dialogues">
            Открыть диалоги
          </Link>
        </p>
      </section>

      <section className="info-card">
        <h2>Персонажи и прохождения</h2>
        <p>
          Профили сталкеров и бандитов: собственная история фракций, отдельные прохождения,
          привязка к опубликованным версиям гайдов и сохранение прогресса каждого персонажа.
        </p>
        <p>
          <Link className="button-link" href="/characters">
            Открыть персонажей
          </Link>
        </p>
      </section>

      <section className="info-card">
        <h2>Задания и цепочки прохождения</h2>
        <p>
          Приватный редактор заданий: ревизии со ссылками на источники, упорядоченные шаги, условия,
          награды и зависимости между заданиями. Циклы в prerequisite/unlocks блокируются на уровне
          PostgreSQL.
        </p>
        <p>
          <Link className="button-link" href="/quests">
            Открыть задания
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
      <section className="panel">
        <h2>Каталог предметов EXBO</h2>
        <p>Проверка официального датасета и предварительный просмотр без сохранения данных.</p>
        <p>
          <a href="/items">Открыть проверку предметов →</a>
        </p>
      </section>
    </main>
  );
}
