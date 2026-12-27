"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CSRF_HEADER_NAME } from "@stalcraft/shared";
import type { QuestDetail, QuestSummary } from "@stalcraft/core";

interface SourceOption {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly tier: number;
  readonly isActive: boolean;
}
interface ItemOption {
  readonly id: string;
  readonly label: string;
}

interface Props {
  readonly csrfToken: string;
  readonly quest: QuestDetail;
  readonly targets: readonly QuestSummary[];
  readonly sources: readonly SourceOption[];
  readonly items: readonly ItemOption[];
}

const STEP_TYPES = [
  ["talk", "Разговор"],
  ["visit", "Посещение"],
  ["collect", "Сбор"],
  ["kill", "Уничтожение"],
  ["deliver", "Доставка"],
  ["choose", "Выбор"],
  ["use", "Использование"],
  ["other", "Другое"],
] as const;
const EDGE_RELATIONS = [
  ["prerequisite", "Требуется перед заданием"],
  ["unlocks", "Открывает задание"],
  ["excludes", "Исключает"],
  ["alternative", "Альтернатива"],
] as const;
const CONDITION_TYPES = [
  ["has_item", "Наличие предмета"],
  ["choice_made", "Сделанный выбор"],
  ["quest_done", "Завершённое задание"],
  ["faction", "Сторона или фракция"],
  ["reputation", "Репутация"],
  ["other", "Другое"],
] as const;
const REWARD_TYPES = [
  ["item", "Предмет"],
  ["currency", "Валюта"],
  ["reputation", "Репутация"],
  ["experience", "Опыт"],
  ["cosmetic", "Косметика"],
  ["access", "Доступ"],
  ["other", "Другое"],
] as const;

function parseJsonObject(raw: string, label: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(label + ": некорректный JSON.");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(label + ": требуется JSON-объект.");
  }
  return value as Record<string, unknown>;
}

function relationLabel(relation: string): string {
  return EDGE_RELATIONS.find(([value]) => value === relation)?.[1] ?? relation;
}

function confidenceLabel(confidence: string): string {
  const labels: Record<string, string> = {
    unconfirmed: "Не подтверждено",
    community: "Сообщество",
    verified_official: "Официально подтверждено",
    verified_multi: "Подтверждено несколькими источниками",
    disputed: "Оспаривается",
    outdated: "Устарело",
  };
  return labels[confidence] ?? confidence;
}

export function QuestEditor({ csrfToken, quest, targets, sources, items }: Props) {
  const router = useRouter();
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ readonly error: boolean; readonly text: string } | null>(
    null,
  );

  async function send(
    event: FormEvent<HTMLFormElement>,
    key: string,
    url: string,
    build: (values: FormData) => Record<string, unknown>,
  ): Promise<void> {
    event.preventDefault();
    if (pending !== null) return;
    setPending(key);
    setNotice(null);
    const form = event.currentTarget;
    try {
      const payload = build(new FormData(form));
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          [CSRF_HEADER_NAME]: csrfToken,
        },
        body: JSON.stringify(payload),
      });
      const result = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        setNotice({ error: true, text: result.error ?? "Операция не выполнена." });
        return;
      }
      form.reset();
      setNotice({
        error: false,
        text: "Сохранена новая ревизия. Исторические данные не изменены.",
      });
      router.refresh();
    } catch (error) {
      setNotice({
        error: true,
        text: error instanceof Error ? error.message : "Не удалось выполнить операцию.",
      });
    } finally {
      setPending(null);
    }
  }

  const sourceSelect = (name = "sourceId") => (
    <select name={name} required defaultValue={sources[0]?.id ?? ""}>
      {sources.map((source) => (
        <option key={source.id} value={source.id}>
          {source.title} · {source.code} · S{source.tier}
        </option>
      ))}
    </select>
  );

  return (
    <div className="quest-editor">
      {notice ? (
        <p className={notice.error ? "form-error" : "form-success"} role="status">
          {notice.text}
        </p>
      ) : null}

      <section className="source-card quest-edit-card">
        <header className="source-card-header">
          <div>
            <h2>Новая ревизия задания</h2>
            <p className="source-code">
              Существующая ревизия остаётся неизменной; confidence новой записи — unconfirmed.
            </p>
          </div>
          <span className="badge badge-muted">Ревизия {quest.revision?.revisionNo ?? 0}</span>
        </header>
        <form
          className="source-form"
          onSubmit={(event) =>
            send(event, "quest-revision", "/api/quests/" + quest.id + "/revisions", (values) => ({
              title: String(values.get("title") ?? ""),
              summary: String(values.get("summary") ?? "") || null,
              levelHint: String(values.get("levelHint") ?? "") || null,
              sourceId: String(values.get("sourceId") ?? ""),
              changeSummary: String(values.get("changeSummary") ?? "") || "Обновление задания",
            }))
          }
        >
          <div className="form-grid">
            <div className="form-field">
              <label>Название</label>
              <input
                name="title"
                required
                maxLength={200}
                defaultValue={quest.revision?.title ?? ""}
              />
            </div>
            <div className="form-field">
              <label>Подсказка по уровню</label>
              <input
                name="levelHint"
                maxLength={120}
                defaultValue={quest.revision?.levelHint ?? ""}
              />
            </div>
            <div className="form-field form-field-wide">
              <label>Краткое описание</label>
              <textarea
                name="summary"
                rows={3}
                maxLength={4000}
                defaultValue={quest.revision?.summary ?? ""}
              />
            </div>
            <div className="form-field">
              <label>Источник</label>
              {sourceSelect()}
            </div>
            <div className="form-field">
              <label>Причина изменения</label>
              <input
                name="changeSummary"
                required
                maxLength={2000}
                placeholder="Что изменилось и почему"
              />
            </div>
          </div>
          <div className="form-actions">
            <button type="submit" disabled={pending !== null || sources.length === 0}>
              {pending === "quest-revision" ? "Сохранение…" : "Создать ревизию"}
            </button>
          </div>
        </form>
      </section>

      <section className="source-card quest-edit-card">
        <h2>Добавить шаг</h2>
        <form
          className="source-form"
          onSubmit={(event) =>
            send(event, "step", "/api/quests/" + quest.id + "/steps", (values) => ({
              stepKey: String(values.get("stepKey") ?? ""),
              title: String(values.get("title") ?? ""),
              description: String(values.get("description") ?? ""),
              stepType: String(values.get("stepType") ?? "other"),
              sourceId: String(values.get("sourceId") ?? ""),
              changeSummary: String(values.get("changeSummary") ?? "") || "Первичная запись шага",
            }))
          }
        >
          <div className="form-grid">
            <div className="form-field">
              <label>Ключ шага</label>
              <input
                name="stepKey"
                required
                maxLength={80}
                pattern="[a-z][a-z0-9_.-]{1,79}"
                placeholder="talk-to-npc"
              />
            </div>
            <div className="form-field">
              <label>Тип шага</label>
              <select name="stepType" defaultValue="talk">
                {STEP_TYPES.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field form-field-wide">
              <label>Заголовок</label>
              <input name="title" required maxLength={200} />
            </div>
            <div className="form-field form-field-wide">
              <label>Инструкция</label>
              <textarea name="description" rows={3} required maxLength={8000} />
            </div>
            <div className="form-field">
              <label>Источник</label>
              {sourceSelect()}
            </div>
          </div>
          <div className="form-actions">
            <button type="submit" disabled={pending !== null || sources.length === 0}>
              {pending === "step" ? "Добавление…" : "Добавить шаг"}
            </button>
          </div>
        </form>
      </section>

      <section className="source-card quest-edit-card">
        <h2>Связать с другим заданием</h2>
        <p className="form-hint">
          prerequisite и unlocks образуют направленный граф. Активные циклы запрещены на уровне API
          и PostgreSQL. excludes и alternative не участвуют в проверке циклов.
        </p>
        <form
          className="source-form"
          onSubmit={(event) =>
            send(event, "edge", "/api/quests/" + quest.id + "/edges", (values) => ({
              toQuestId: String(values.get("toQuestId") ?? ""),
              relation: String(values.get("relation") ?? "prerequisite"),
              condition: parseJsonObject(String(values.get("condition") ?? ""), "Условие связи"),
              sourceId: String(values.get("sourceId") ?? ""),
              changeSummary: String(values.get("changeSummary") ?? "") || "Первичная запись связи",
            }))
          }
        >
          <div className="form-grid">
            <div className="form-field">
              <label>Связанное задание</label>
              <select name="toQuestId" required defaultValue="">
                <option value="" disabled>
                  Выберите задание
                </option>
                {targets
                  .filter((target) => target.id !== quest.id)
                  .map((target) => (
                    <option key={target.id} value={target.id}>
                      {target.revision?.title ?? target.slug} · {target.slug}
                    </option>
                  ))}
              </select>
            </div>
            <div className="form-field">
              <label>Тип связи</label>
              <select name="relation" defaultValue="prerequisite">
                {EDGE_RELATIONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field form-field-wide">
              <label>Дополнительное условие (JSON, необязательно)</label>
              <textarea
                name="condition"
                rows={2}
                className="code-input"
                placeholder='{"faction":"stalker"}'
              />
            </div>
            <div className="form-field">
              <label>Источник</label>
              {sourceSelect()}
            </div>
          </div>
          <div className="form-actions">
            <button
              type="submit"
              disabled={pending !== null || sources.length === 0 || targets.length < 2}
            >
              {pending === "edge" ? "Добавление…" : "Добавить связь"}
            </button>
          </div>
        </form>
      </section>

      {quest.outgoingEdges.length > 0 ? (
        <section className="source-card quest-edit-card">
          <h2>Текущие исходящие связи</h2>
          {quest.outgoingEdges.map((edge) => (
            <div className="quest-edge-editor-row" key={edge.id}>
              <div className="quest-edge-editor-header">
                <strong>
                  {edge.fromQuestSlug} → {edge.toQuestSlug}
                </strong>
                <span className="badge badge-muted">{relationLabel(edge.relation)}</span>
              </div>
              {edge.revision ? (
                <p className="form-hint">
                  rev {edge.revision.revisionNo} · {confidenceLabel(edge.revision.confidence)} ·
                  source <code>{edge.revision.sourceId}</code>
                </p>
              ) : null}
              <details className="quest-revision-details">
                <summary>Новая ревизия условия связи</summary>
                <form
                  className="source-form quest-inline-form"
                  onSubmit={(event) =>
                    send(
                      event,
                      "edge-revision:" + edge.id,
                      "/api/quests/" + quest.id + "/edges/" + edge.id + "/revisions",
                      (values) => ({
                        condition: parseJsonObject(
                          String(values.get("condition") ?? ""),
                          "Условие связи",
                        ),
                        sourceId: String(values.get("sourceId") ?? ""),
                        changeSummary: String(values.get("changeSummary") ?? ""),
                      }),
                    )
                  }
                >
                  <div className="form-field">
                    <label>Условие JSON (необязательно)</label>
                    <textarea
                      name="condition"
                      rows={2}
                      className="code-input"
                      defaultValue={JSON.stringify(edge.revision?.condition ?? {}, null, 2)}
                    />
                  </div>
                  <div className="form-field">
                    <label>Источник</label>
                    {sourceSelect()}
                  </div>
                  <div className="form-field">
                    <label>Причина изменения</label>
                    <input name="changeSummary" required maxLength={2000} />
                  </div>
                  <div className="form-actions">
                    <button type="submit" disabled={pending !== null || sources.length === 0}>
                      {pending === "edge-revision:" + edge.id
                        ? "Сохранение…"
                        : "Сохранить ревизию связи"}
                    </button>
                  </div>
                </form>
              </details>
            </div>
          ))}
        </section>
      ) : null}

      <section className="monitoring-section quest-steps-section">
        <h2>Шаги и связанные данные</h2>
        {quest.steps.length === 0 ? <p className="empty-state">Шаги пока не добавлены.</p> : null}
        <div className="quest-step-list">
          {quest.steps.map((step) => (
            <article key={step.id} className="source-card quest-step-card">
              <header className="source-card-header">
                <div>
                  <h3>
                    {step.position + 1}. {step.revision?.title ?? step.stepKey}
                  </h3>
                  <p className="source-code">
                    <code>{step.stepKey}</code> · {step.revision?.stepType ?? "без ревизии"}
                  </p>
                </div>
                {step.revision ? (
                  <span className="badge badge-muted">
                    {confidenceLabel(step.revision.confidence)}
                  </span>
                ) : null}
              </header>
              <p>{step.revision?.description ?? "Описание отсутствует."}</p>
              {step.revision ? (
                <p className="form-hint">
                  Источник ревизии: <code>{step.revision.sourceId}</code> · rev{" "}
                  {step.revision.revisionNo}
                </p>
              ) : null}
              <details className="quest-revision-details">
                <summary>Добавить новую ревизию шага</summary>
                <form
                  className="source-form quest-inline-form"
                  onSubmit={(event) =>
                    send(
                      event,
                      "step-revision:" + step.id,
                      "/api/quests/" + quest.id + "/steps/" + step.id + "/revisions",
                      (values) => ({
                        title: String(values.get("title") ?? ""),
                        description: String(values.get("description") ?? ""),
                        stepType: String(values.get("stepType") ?? "other"),
                        sourceId: String(values.get("sourceId") ?? ""),
                        changeSummary: String(values.get("changeSummary") ?? ""),
                      }),
                    )
                  }
                >
                  <div className="form-grid">
                    <div className="form-field">
                      <label>Название</label>
                      <input
                        name="title"
                        required
                        maxLength={200}
                        defaultValue={step.revision?.title ?? ""}
                      />
                    </div>
                    <div className="form-field">
                      <label>Тип шага</label>
                      <select name="stepType" defaultValue={step.revision?.stepType ?? "other"}>
                        {STEP_TYPES.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="form-field form-field-wide">
                      <label>Инструкция</label>
                      <textarea
                        name="description"
                        rows={3}
                        required
                        maxLength={8000}
                        defaultValue={step.revision?.description ?? ""}
                      />
                    </div>
                    <div className="form-field">
                      <label>Источник</label>
                      {sourceSelect()}
                    </div>
                    <div className="form-field">
                      <label>Причина изменения</label>
                      <input
                        name="changeSummary"
                        required
                        maxLength={2000}
                        placeholder="Что изменилось и почему"
                      />
                    </div>
                  </div>
                  <div className="form-actions">
                    <button type="submit" disabled={pending !== null || sources.length === 0}>
                      {pending === "step-revision:" + step.id
                        ? "Сохранение…"
                        : "Сохранить новую ревизию"}
                    </button>
                  </div>
                </form>
              </details>

              <div className="quest-nested-grid">
                <section className="quest-nested-section">
                  <h4>Условия · {step.conditions.length}</h4>
                  {step.conditions.map((condition) => (
                    <div className="quest-fact-row" key={condition.id}>
                      <strong>{condition.conditionKey}</strong>
                      <span>
                        {condition.revision?.conditionType ?? "без ревизии"} ·{" "}
                        {condition.revision ? confidenceLabel(condition.revision.confidence) : "—"}
                      </span>
                      {condition.revision?.description ? (
                        <p>{condition.revision.description}</p>
                      ) : null}
                      {condition.revision ? (
                        <pre className="snapshot-preview">
                          {JSON.stringify(condition.revision.params, null, 2)}
                        </pre>
                      ) : null}
                      <details className="quest-revision-details">
                        <summary>Новая ревизия условия</summary>
                        <form
                          className="source-form quest-inline-form"
                          onSubmit={(event) =>
                            send(
                              event,
                              "condition-revision:" + condition.id,
                              "/api/quests/" +
                                quest.id +
                                "/steps/" +
                                step.id +
                                "/conditions/" +
                                condition.id +
                                "/revisions",
                              (values) => ({
                                conditionType: String(values.get("conditionType") ?? "other"),
                                params:
                                  parseJsonObject(
                                    String(values.get("params") ?? ""),
                                    "Параметры условия",
                                  ) ?? {},
                                description: String(values.get("description") ?? "") || null,
                                sourceId: String(values.get("sourceId") ?? ""),
                                changeSummary: String(values.get("changeSummary") ?? ""),
                              }),
                            )
                          }
                        >
                          <div className="form-field">
                            <label>Тип условия</label>
                            <select
                              name="conditionType"
                              defaultValue={condition.revision?.conditionType ?? "other"}
                            >
                              {CONDITION_TYPES.map(([value, label]) => (
                                <option key={value} value={value}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="form-field">
                            <label>Параметры JSON</label>
                            <textarea
                              name="params"
                              rows={2}
                              className="code-input"
                              defaultValue={JSON.stringify(
                                condition.revision?.params ?? {},
                                null,
                                2,
                              )}
                            />
                          </div>
                          <div className="form-field">
                            <label>Описание</label>
                            <input
                              name="description"
                              maxLength={2000}
                              defaultValue={condition.revision?.description ?? ""}
                            />
                          </div>
                          <div className="form-field">
                            <label>Источник</label>
                            {sourceSelect()}
                          </div>
                          <div className="form-field">
                            <label>Причина изменения</label>
                            <input name="changeSummary" required maxLength={2000} />
                          </div>
                          <div className="form-actions">
                            <button
                              type="submit"
                              disabled={pending !== null || sources.length === 0}
                            >
                              {pending === "condition-revision:" + condition.id
                                ? "Сохранение…"
                                : "Сохранить ревизию"}
                            </button>
                          </div>
                        </form>
                      </details>
                    </div>
                  ))}
                  <form
                    className="source-form quest-inline-form"
                    onSubmit={(event) =>
                      send(
                        event,
                        "condition:" + step.id,
                        "/api/quests/" + quest.id + "/steps/" + step.id + "/conditions",
                        (values) => ({
                          conditionKey: String(values.get("conditionKey") ?? ""),
                          conditionType: String(values.get("conditionType") ?? "other"),
                          params:
                            parseJsonObject(
                              String(values.get("params") ?? ""),
                              "Параметры условия",
                            ) ?? {},
                          description: String(values.get("description") ?? "") || null,
                          sourceId: String(values.get("sourceId") ?? ""),
                          changeSummary: "Первичная запись условия",
                        }),
                      )
                    }
                  >
                    <div className="form-field">
                      <label>Ключ условия</label>
                      <input
                        name="conditionKey"
                        required
                        maxLength={80}
                        pattern="[a-z][a-z0-9_.-]{1,79}"
                      />
                    </div>
                    <div className="form-field">
                      <label>Тип</label>
                      <select name="conditionType" defaultValue="other">
                        {CONDITION_TYPES.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="form-field">
                      <label>Параметры JSON</label>
                      <textarea name="params" rows={2} className="code-input" placeholder="{}" />
                    </div>
                    <div className="form-field">
                      <label>Описание</label>
                      <input name="description" maxLength={2000} />
                    </div>
                    <div className="form-field">
                      <label>Источник</label>
                      {sourceSelect()}
                    </div>
                    <div className="form-actions">
                      <button type="submit" disabled={pending !== null || sources.length === 0}>
                        {pending === "condition:" + step.id ? "Сохранение…" : "Добавить условие"}
                      </button>
                    </div>
                  </form>
                </section>

                <section className="quest-nested-section">
                  <h4>Награды · {step.rewards.length}</h4>
                  {step.rewards.map((reward) => (
                    <div className="quest-fact-row" key={reward.id}>
                      <strong>{reward.rewardKey}</strong>
                      <span>
                        {reward.revision?.rewardType ?? "без ревизии"}
                        {reward.revision?.itemName ? " · " + reward.revision.itemName : ""}
                        {reward.revision?.amount ? " · " + reward.revision.amount : ""}
                        {reward.revision?.isOptimal ? " · оптимальная" : ""}
                      </span>
                      {reward.revision?.note ? <p>{reward.revision.note}</p> : null}
                      <details className="quest-revision-details">
                        <summary>Новая ревизия награды</summary>
                        <form
                          className="source-form quest-inline-form"
                          onSubmit={(event) =>
                            send(
                              event,
                              "reward-revision:" + reward.id,
                              "/api/quests/" +
                                quest.id +
                                "/steps/" +
                                step.id +
                                "/rewards/" +
                                reward.id +
                                "/revisions",
                              (values) => ({
                                rewardType: String(values.get("rewardType") ?? "other"),
                                itemRevisionId: String(values.get("itemRevisionId") ?? "") || null,
                                amount: String(values.get("amount") ?? "") || null,
                                note: String(values.get("note") ?? "") || null,
                                isOptimal: values.get("isOptimal") === "on",
                                sourceId: String(values.get("sourceId") ?? ""),
                                changeSummary: String(values.get("changeSummary") ?? ""),
                              }),
                            )
                          }
                        >
                          <div className="form-field">
                            <label>Тип награды</label>
                            <select
                              name="rewardType"
                              defaultValue={reward.revision?.rewardType ?? "other"}
                            >
                              {REWARD_TYPES.map(([value, label]) => (
                                <option key={value} value={value}>
                                  {label}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="form-field form-field-wide">
                            <label>Ревизия предмета (только для типа «Предмет»)</label>
                            <select
                              name="itemRevisionId"
                              defaultValue={reward.revision?.itemRevisionId ?? ""}
                            >
                              <option value="">Не выбрана</option>
                              {items.map((item) => (
                                <option key={item.id} value={item.id}>
                                  {item.label}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="form-field">
                            <label>Количество</label>
                            <input
                              name="amount"
                              inputMode="decimal"
                              pattern="[0-9]+([.][0-9]{1,3})?"
                              defaultValue={reward.revision?.amount ?? ""}
                            />
                          </div>
                          <div className="form-field">
                            <label>Примечание</label>
                            <input
                              name="note"
                              maxLength={2000}
                              defaultValue={reward.revision?.note ?? ""}
                            />
                          </div>
                          <label className="checkbox-field">
                            <input
                              type="checkbox"
                              name="isOptimal"
                              defaultChecked={reward.revision?.isOptimal ?? false}
                            />
                            Оптимальная награда
                          </label>
                          <div className="form-field">
                            <label>Источник</label>
                            {sourceSelect()}
                          </div>
                          <div className="form-field">
                            <label>Причина изменения</label>
                            <input name="changeSummary" required maxLength={2000} />
                          </div>
                          <div className="form-actions">
                            <button
                              type="submit"
                              disabled={pending !== null || sources.length === 0}
                            >
                              {pending === "reward-revision:" + reward.id
                                ? "Сохранение…"
                                : "Сохранить ревизию"}
                            </button>
                          </div>
                        </form>
                      </details>
                    </div>
                  ))}
                  <form
                    className="source-form quest-inline-form"
                    onSubmit={(event) =>
                      send(
                        event,
                        "reward:" + step.id,
                        "/api/quests/" + quest.id + "/steps/" + step.id + "/rewards",
                        (values) => ({
                          rewardKey: String(values.get("rewardKey") ?? ""),
                          rewardType: String(values.get("rewardType") ?? "other"),
                          itemRevisionId: String(values.get("itemRevisionId") ?? "") || null,
                          amount: String(values.get("amount") ?? "") || null,
                          note: String(values.get("note") ?? "") || null,
                          isOptimal: values.get("isOptimal") === "on",
                          sourceId: String(values.get("sourceId") ?? ""),
                          changeSummary: "Первичная запись награды",
                        }),
                      )
                    }
                  >
                    <div className="form-field">
                      <label>Ключ награды</label>
                      <input
                        name="rewardKey"
                        required
                        maxLength={80}
                        pattern="[a-z][a-z0-9_.-]{1,79}"
                      />
                    </div>
                    <div className="form-field">
                      <label>Тип</label>
                      <select name="rewardType" defaultValue="other">
                        {REWARD_TYPES.map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="form-field form-field-wide">
                      <label>Ревизия предмета (только для типа «Предмет»)</label>
                      <select name="itemRevisionId" defaultValue="">
                        <option value="">Не выбрана</option>
                        {items.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="form-field">
                      <label>Количество</label>
                      <input
                        name="amount"
                        inputMode="decimal"
                        pattern="[0-9]+([.][0-9]{1,3})?"
                        placeholder="1"
                      />
                    </div>
                    <div className="form-field">
                      <label>Примечание</label>
                      <input name="note" maxLength={2000} />
                    </div>
                    <label className="checkbox-field">
                      <input type="checkbox" name="isOptimal" />
                      Оптимальная награда
                    </label>
                    <div className="form-field">
                      <label>Источник</label>
                      {sourceSelect()}
                    </div>
                    <div className="form-actions">
                      <button type="submit" disabled={pending !== null || sources.length === 0}>
                        {pending === "reward:" + step.id ? "Сохранение…" : "Добавить награду"}
                      </button>
                    </div>
                  </form>
                </section>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
