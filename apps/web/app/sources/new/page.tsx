import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getCsrfToken, validateSessionToken } from "@/lib/auth";
import { CreateSourceForm } from "./create-source-form";

export const dynamic = "force-dynamic";

export default async function NewSourcePage(): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login?next=%2Fsources%2Fnew");
  }
  const csrfToken = getCsrfToken();

  return (
    <main className="page monitoring-page sources-page">
      <p className="breadcrumb">
        <Link href="/sources">← Реестр источников</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">Новый источник</p>
        <h1>Добавить источник</h1>
        <p className="lead">
          Источник создаётся в безопасном неактивном состоянии. Расписания, задания мониторинга и
          HTTP-запросы к сайтам не создаются и не запускаются: подключение и проверка источников
          выполняются отдельной задачей владельца (T-206).
        </p>
      </header>

      <section aria-labelledby="create-source-heading" className="monitoring-section">
        <h2 id="create-source-heading">Параметры источника</h2>
        <div className="source-card">
          <CreateSourceForm csrfToken={csrfToken} />
        </div>
      </section>
    </main>
  );
}
