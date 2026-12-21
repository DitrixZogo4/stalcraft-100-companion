import type { JSX } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD,
  CLAIM_IMPORT_MAX_FILE_BYTES,
  CLAIM_IMPORT_MAX_RECORDS,
} from "@stalcraft/core";
import { SESSION_COOKIE_NAME } from "@stalcraft/shared";
import { getCsrfToken, validateSessionToken } from "@/lib/auth";
import { ImportClient } from "./import-client";

export const dynamic = "force-dynamic";

export default async function ImportsPage(): Promise<JSX.Element> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  const session = token ? await validateSessionToken(token) : null;
  if (!session) {
    redirect("/login?next=%2Fimports");
  }

  const csrfToken = getCsrfToken();

  return (
    <main className="page monitoring-page sources-page claims-page imports-page">
      <p className="breadcrumb">
        <Link href="/">← Личный кабинет</Link>
        {" · "}
        <Link href="/claims">Утверждения (claims)</Link>
      </p>
      <header className="monitoring-header">
        <p className="eyebrow">Приватный импорт данных владельца</p>
        <h1>Импорт утверждений (claims)</h1>
        <p className="lead">
          Загрузка структурированного файла JSON или YAML с утверждениями и доказательствами. Ошибки
          не останавливают импорт: каждая запись проверяется и обрабатывается отдельно, а отчёт
          формируется по строкам. Импортированные утверждения всегда создаются в статусе
          unconfirmed.
        </p>
      </header>

      <section aria-labelledby="import-form-heading" className="monitoring-section">
        <h2 id="import-form-heading">Загрузка файла импорта</h2>
        <div className="info-card imports-format-card">
          <p>
            Формат файла: объект{" "}
            <code>{'{ schemaVersion: 1, kind: "claims", records: [...] }'}</code>. Каждая запись
            содержит <code>claimKey</code>, <code>subject</code> (<code>type</code>,{" "}
            <code>revisionId</code>), <code>value</code>, необязательные <code>notes</code> и{" "}
            <code>confidence</code> (допустимо только <code>unconfirmed</code> или отсутствие поля)
            и непустой массив <code>evidence</code>. Системные поля сервера (<code>verifiedAt</code>
            , <code>verifiedBy</code>, <code>needsReview</code>, <code>changedBy</code>,{" "}
            <code>requestId</code>, <code>auditLog</code> и другие) и неизвестные поля отклоняются,
            а не игнорируются.
          </p>
          <p>
            Лимиты: файл до {CLAIM_IMPORT_MAX_FILE_BYTES / 1024} КиБ, не более{" "}
            {CLAIM_IMPORT_MAX_RECORDS} записей, не более {CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD}{" "}
            доказательств на запись. Файл обрабатывается в памяти запроса и не сохраняется в
            публичном хранилище.
          </p>
        </div>
        <ImportClient
          csrfToken={csrfToken}
          maxFileBytes={CLAIM_IMPORT_MAX_FILE_BYTES}
          maxRecords={CLAIM_IMPORT_MAX_RECORDS}
          maxEvidencePerRecord={CLAIM_IMPORT_MAX_EVIDENCE_PER_RECORD}
        />
      </section>
    </main>
  );
}
