"use client";

import type { JSX } from "react";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { CSRF_HEADER_NAME } from "@stalcraft/shared";
import {
  CHOICE_CONSEQUENCE_TARGET_KIND,
  type ChoiceConsequenceType,
  type DialogueDetail,
  type DialogueNodeSummary,
  type DialogueOptionSummary,
} from "@stalcraft/core";

interface SourceOption {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly tier: number;
}
interface QuestOption {
  readonly id: string;
  readonly label: string;
}
interface StepOption {
  readonly id: string;
  readonly label: string;
}
interface ItemOption {
  readonly id: string;
  readonly label: string;
}
interface Props {
  readonly csrfToken: string;
  readonly dialogue: DialogueDetail;
  readonly sources: readonly SourceOption[];
  readonly quests: readonly QuestOption[];
  readonly steps: readonly StepOption[];
  readonly items: readonly ItemOption[];
}

const SPEAKERS = [
  ["npc", "NPC"],
  ["player", "Игрок"],
  ["system", "Система"],
  ["narrator", "Рассказчик"],
  ["other", "Другое"],
] as const;
const CONSEQUENCE_TYPES = [
  ["reward", "Награда"],
  ["reputation", "Репутация"],
  ["quest_unlock", "Открывает задание"],
  ["quest_block", "Блокирует задание"],
  ["dialogue_change", "Изменение диалога"],
  ["item", "Предмет"],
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

export function DialogueEditor({ csrfToken, dialogue, sources, quests, steps, items }: Props) {
  const router = useRouter();
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const base = "/api/dialogues/" + dialogue.dialogueId;

  async function send(
    event: FormEvent<HTMLFormElement>,
    key: string,
    url: string,
    build: (values: FormData) => Record<string, unknown>,
    successMessage = "Запись сохранена как новая ревизия. История не перезаписана.",
  ) {
    event.preventDefault();
    if (pending !== null) return;
    setPending(key);
    setNotice(null);
    const form = event.currentTarget;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", [CSRF_HEADER_NAME]: csrfToken },
        body: JSON.stringify(build(new FormData(form))),
      });
      const result = (await response.json().catch(() => ({}))) as {
        error?: string;
        claim?: { id?: string };
      };
      if (!response.ok) {
        setNotice({ error: true, text: result.error ?? "Операция не выполнена." });
        return;
      }
      form.reset();
      setNotice({ error: false, text: successMessage });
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

  function NodeCard({ node }: { readonly node: DialogueNodeSummary }) {
    return (
      <article className="source-card dialogue-node-card" key={node.id}>
        <header className="source-card-header">
          <div>
            <p className="eyebrow">Узел · {node.nodeKey}</p>
            <h2>
              {node.revision?.npcName ? node.revision.npcName + " · " : ""}
              {node.revision?.speaker ?? "Без ревизии"}
            </h2>
          </div>
          {node.revision ? (
            <span className="badge badge-muted">
              rev {node.revision.revisionNo} · {confidenceLabel(node.revision.confidence)}
            </span>
          ) : null}
        </header>
        <p className="dialogue-line-text">{node.revision?.text ?? "Текст узла не добавлен."}</p>
        {node.revision ? (
          <p className="form-hint">
            Источник: <code>{node.revision.sourceId}</code> · позиция {node.revision.position}
          </p>
        ) : null}

        <details className="dialogue-details">
          <summary>Добавить новую ревизию узла</summary>
          <form
            className="source-form quest-inline-form"
            onSubmit={(event) =>
              send(
                event,
                "node-revision:" + node.id,
                base + "/nodes/" + node.id + "/revisions",
                (values) => ({
                  speaker: String(values.get("speaker") ?? "npc"),
                  npcName: String(values.get("npcName") ?? "") || null,
                  text: String(values.get("text") ?? ""),
                  position: Number(values.get("position") ?? 0),
                  sourceId: String(values.get("sourceId") ?? ""),
                  changeSummary: String(values.get("changeSummary") ?? ""),
                }),
              )
            }
          >
            <div className="form-grid">
              <div className="form-field">
                <label>Говорящий</label>
                <select name="speaker" defaultValue={node.revision?.speaker ?? "npc"}>
                  {SPEAKERS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="form-field">
                <label>Имя NPC</label>
                <input name="npcName" maxLength={120} defaultValue={node.revision?.npcName ?? ""} />
              </div>
              <div className="form-field">
                <label>Позиция</label>
                <input
                  name="position"
                  type="number"
                  min={0}
                  max={10000}
                  defaultValue={node.revision?.position ?? 0}
                />
              </div>
              <div className="form-field form-field-wide">
                <label>Текст</label>
                <textarea
                  name="text"
                  required
                  maxLength={8000}
                  rows={3}
                  defaultValue={node.revision?.text ?? ""}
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
            </div>
            <div className="form-actions">
              <button type="submit" disabled={pending !== null || sources.length === 0}>
                {pending === "node-revision:" + node.id ? "Сохранение…" : "Сохранить ревизию узла"}
              </button>
            </div>
          </form>
        </details>

        <section className="dialogue-options-section">
          <h3>Варианты ответа · {node.options.length}</h3>
          {node.options.map((option) => (
            <OptionCard
              key={option.id}
              option={option}
              node={node}
              pending={pending}
              onSend={send}
              base={base}
              sourceSelect={sourceSelect}
            />
          ))}
          <details className="dialogue-details">
            <summary>Добавить вариант ответа</summary>
            <form
              className="source-form quest-inline-form"
              onSubmit={(event) =>
                send(
                  event,
                  "option:" + node.id,
                  base + "/nodes/" + node.id + "/options",
                  (values) => ({
                    optionKey: String(values.get("optionKey") ?? ""),
                    text: String(values.get("text") ?? ""),
                    position: Number(values.get("position") ?? 0),
                    nextNodeId: String(values.get("nextNodeId") ?? "") || null,
                    requirement: parseJsonObject(
                      String(values.get("requirement") ?? ""),
                      "Требование",
                    ),
                    isRecommended: false,
                    recommendationReason: null,
                    sourceId: String(values.get("sourceId") ?? ""),
                    changeSummary:
                      String(values.get("changeSummary") ?? "") || "Первичная запись варианта",
                  }),
                  "Вариант добавлен как unconfirmed. Для рекомендации сначала создайте claim с evidence и подтвердите его через административное ревью.",
                )
              }
            >
              <div className="form-grid">
                <div className="form-field">
                  <label>Ключ варианта</label>
                  <input
                    name="optionKey"
                    required
                    pattern="[a-z][a-z0-9_.-]{1,79}"
                    maxLength={80}
                  />
                </div>
                <div className="form-field">
                  <label>Позиция</label>
                  <input name="position" type="number" min={0} max={10000} defaultValue={0} />
                </div>
                <div className="form-field form-field-wide">
                  <label>Текст варианта</label>
                  <textarea name="text" required maxLength={2000} rows={2} />
                </div>
                <div className="form-field">
                  <label>Следующий узел</label>
                  <select name="nextNodeId" defaultValue="">
                    <option value="">Завершить ветку</option>
                    {dialogue.nodes
                      .filter((target) => target.id !== node.id)
                      .map((target) => (
                        <option key={target.id} value={target.id}>
                          {target.nodeKey} · {target.revision?.text.slice(0, 60)}
                        </option>
                      ))}
                  </select>
                </div>
                <div className="form-field">
                  <label>Требование (JSON, необязательно)</label>
                  <textarea
                    name="requirement"
                    className="code-input"
                    rows={2}
                    placeholder='{"faction":"stalker"}'
                  />
                </div>
                <div className="form-field">
                  <label>Источник</label>
                  {sourceSelect()}
                </div>
                <div className="form-field">
                  <label>Причина</label>
                  <input
                    name="changeSummary"
                    maxLength={2000}
                    defaultValue="Первичная запись варианта"
                  />
                </div>
              </div>
              <div className="form-actions">
                <button type="submit" disabled={pending !== null || sources.length === 0}>
                  Добавить вариант
                </button>
              </div>
            </form>
          </details>
        </section>
      </article>
    );
  }

  function OptionCard({
    option,
    node,
    pending: optionPending,
    onSend,
    base: optionBase,
    sourceSelect: selectSource,
  }: {
    readonly option: DialogueOptionSummary;
    readonly node: DialogueNodeSummary;
    readonly pending: string | null;
    readonly onSend: typeof send;
    readonly base: string;
    readonly sourceSelect: (name?: string) => JSX.Element;
  }) {
    return (
      <article className="dialogue-option-card" key={option.id}>
        <header className="source-card-header">
          <div>
            <h4>{option.optionKey}</h4>
            <p className="dialogue-option-text">{option.revision?.text ?? "Текст отсутствует."}</p>
          </div>
          {option.revision?.isRecommended ? (
            <span className="badge badge-success">Рекомендуемый выбор</span>
          ) : (
            <span className="badge badge-muted">Не рекомендован</span>
          )}
        </header>
        {option.revision ? (
          <>
            <p className="form-hint">
              rev {option.revision.revisionNo} · {confidenceLabel(option.revision.confidence)}
              {option.revision.nextNodeKey
                ? " · далее: " + option.revision.nextNodeKey
                : " · конец ветки"}
              {" · source: "}
              <code>{option.revision.sourceId}</code>
            </p>
            {option.revision.recommendationReason ? (
              <p className="dialogue-recommendation-reason">
                {option.revision.recommendationReason}
              </p>
            ) : null}
            {option.revision.requirement ? (
              <pre className="snapshot-preview">
                {JSON.stringify(option.revision.requirement, null, 2)}
              </pre>
            ) : null}
            <div className="dialogue-supporting-claims">
              <strong>Утверждения и доказательства:</strong>
              {option.revision.supportingClaims.length === 0 ? (
                <span>Claim ещё не создан.</span>
              ) : (
                option.revision.supportingClaims.map((claim) => (
                  <span key={claim.id}>
                    <Link href={"/claims/" + claim.id}>{claim.claimKey}</Link>
                    {" · "}
                    {confidenceLabel(claim.confidence)}
                    {" · evidence: "}
                    {claim.evidenceCount}
                  </span>
                ))
              )}
            </div>
            <details className="dialogue-details">
              <summary>Добавить claim с evidence для этого варианта</summary>
              <form
                className="source-form quest-inline-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const values = new FormData(event.currentTarget);
                  const payload = {
                    subject: {
                      type: "dialogue_option_revision_id",
                      revisionId: option.revision!.id,
                    },
                    claimKey: (
                      "dialogue.option." +
                      option.optionKey +
                      "." +
                      option.revision!.revisionNo
                    ).slice(0, 100),
                    value: {
                      text: option.revision!.text,
                      position: option.revision!.position,
                      nextNodeId: option.revision!.nextNodeId,
                      requirement: option.revision!.requirement,
                    },
                    confidence: "unconfirmed",
                    notes:
                      String(values.get("notes") ?? "") ||
                      "Доказательство для возможной рекомендации варианта диалога.",
                    evidence: [
                      {
                        sourceId: String(values.get("sourceId") ?? ""),
                        snapshotId: null,
                        url: String(values.get("url") ?? ""),
                        quote: String(values.get("quote") ?? "") || null,
                        locator: String(values.get("locator") ?? "") || null,
                        seenAt: null,
                      },
                    ],
                  };
                  void (async () => {
                    if (optionPending !== null) return;
                    setPending("claim:" + option.id);
                    setNotice(null);
                    try {
                      const response = await fetch("/api/claims", {
                        method: "POST",
                        headers: {
                          "Content-Type": "application/json",
                          [CSRF_HEADER_NAME]: csrfToken,
                        },
                        body: JSON.stringify(payload),
                      });
                      const result = (await response.json().catch(() => ({}))) as {
                        error?: string;
                        claim?: { id: string };
                      };
                      if (!response.ok || !result.claim?.id) {
                        setNotice({
                          error: true,
                          text: result.error ?? "Не удалось создать claim.",
                        });
                        return;
                      }
                      setNotice({
                        error: false,
                        text: "Claim создан как unconfirmed. Перейдите к нему и подтвердите только после проверки источника.",
                      });
                      router.push("/claims/" + result.claim.id);
                    } catch {
                      setNotice({
                        error: true,
                        text: "Не удалось создать claim из-за сетевой ошибки.",
                      });
                    } finally {
                      setPending(null);
                    }
                  })();
                }}
              >
                <div className="form-grid">
                  <div className="form-field">
                    <label>Источник evidence</label>
                    {selectSource()}
                  </div>
                  <div className="form-field">
                    <label>URL источника</label>
                    <input
                      name="url"
                      required
                      type="url"
                      maxLength={2048}
                      placeholder="https://..."
                    />
                  </div>
                  <div className="form-field form-field-wide">
                    <label>Цитата</label>
                    <textarea name="quote" rows={2} maxLength={4000} />
                  </div>
                  <div className="form-field">
                    <label>Локатор (таймкод/секция)</label>
                    <input name="locator" maxLength={1000} />
                  </div>
                  <div className="form-field">
                    <label>Примечание</label>
                    <input name="notes" maxLength={2000} />
                  </div>
                </div>
                <p className="form-hint">
                  Claim будет создан только как unconfirmed. Для рекомендации перейдите в карточку
                  claim, выполните явное ревью и вернитесь к диалогу.
                </p>
                <div className="form-actions">
                  <button type="submit" disabled={optionPending !== null || sources.length === 0}>
                    {optionPending === "claim:" + option.id
                      ? "Создание claim…"
                      : "Создать claim с evidence"}
                  </button>
                </div>
              </form>
            </details>
            <details className="dialogue-details">
              <summary>Новая ревизия варианта / рекомендация</summary>
              <form
                className="source-form quest-inline-form"
                onSubmit={(event) =>
                  onSend(
                    event,
                    "option-revision:" + option.id,
                    optionBase + "/options/" + option.id + "/revisions",
                    (values) => ({
                      text: String(values.get("text") ?? ""),
                      position: Number(values.get("position") ?? 0),
                      nextNodeId: String(values.get("nextNodeId") ?? "") || null,
                      requirement: parseJsonObject(
                        String(values.get("requirement") ?? ""),
                        "Требование",
                      ),
                      isRecommended: values.get("isRecommended") === "on",
                      recommendationReason:
                        String(values.get("recommendationReason") ?? "") || null,
                      sourceId: String(values.get("sourceId") ?? ""),
                      changeSummary: String(values.get("changeSummary") ?? ""),
                    }),
                    "Создана новая ревизия. Рекомендация возможна только при verified claim с evidence на идентичное содержимое.",
                  )
                }
              >
                <div className="form-grid">
                  <div className="form-field form-field-wide">
                    <label>Текст</label>
                    <textarea
                      name="text"
                      required
                      maxLength={2000}
                      rows={2}
                      defaultValue={option.revision.text}
                    />
                  </div>
                  <div className="form-field">
                    <label>Позиция</label>
                    <input
                      name="position"
                      type="number"
                      min={0}
                      max={10000}
                      defaultValue={option.revision.position}
                    />
                  </div>
                  <div className="form-field">
                    <label>Следующий узел</label>
                    <select name="nextNodeId" defaultValue={option.revision.nextNodeId ?? ""}>
                      <option value="">Завершить ветку</option>
                      {dialogue.nodes
                        .filter((target) => target.id !== node.id)
                        .map((target) => (
                          <option key={target.id} value={target.id}>
                            {target.nodeKey}
                          </option>
                        ))}
                    </select>
                  </div>
                  <div className="form-field form-field-wide">
                    <label>Требование JSON</label>
                    <textarea
                      name="requirement"
                      rows={2}
                      className="code-input"
                      defaultValue={JSON.stringify(option.revision.requirement ?? {}, null, 2)}
                    />
                  </div>
                  <div className="form-field">
                    <label>Источник</label>
                    {selectSource()}
                  </div>
                  <div className="form-field">
                    <label>Причина изменения</label>
                    <input name="changeSummary" required maxLength={2000} />
                  </div>
                  <div className="form-field form-field-wide">
                    <label>
                      Причина рекомендации (необязательно, но обязательно при включении)
                    </label>
                    <input
                      name="recommendationReason"
                      maxLength={2000}
                      placeholder="Почему этот выбор лучше всего подтверждён"
                    />
                  </div>
                  <label className="checkbox-field">
                    <input type="checkbox" name="isRecommended" /> Отметить как рекомендуемый
                  </label>
                </div>
                <p className="form-hint">
                  Чтобы включить рекомендацию, сперва создайте claim на текущую ревизию, подтвердите
                  его в /claims и только затем сохраните новую ревизию с теми же текстом, позицией,
                  переходом и требованием. PostgreSQL проверяет это повторно.
                </p>
                <div className="form-actions">
                  <button type="submit" disabled={optionPending !== null || sources.length === 0}>
                    {optionPending === "option-revision:" + option.id
                      ? "Сохранение…"
                      : "Сохранить ревизию варианта"}
                  </button>
                </div>
              </form>
            </details>
          </>
        ) : null}

        <section className="dialogue-consequences-section">
          <h5>Последствия выбора · {option.consequences.length}</h5>
          {option.consequences.map((consequence) => (
            <div className="dialogue-consequence-row" key={consequence.id}>
              <strong>{consequence.consequenceKey}</strong>
              <span>
                {consequence.revision?.consequenceType ?? "Без ревизии"} ·{" "}
                {consequence.revision?.description ?? ""}
              </span>
              {consequence.revision ? (
                <p className="form-hint">
                  rev {consequence.revision.revisionNo} ·{" "}
                  {confidenceLabel(consequence.revision.confidence)}
                  {consequence.revision.isPositive === null
                    ? ""
                    : consequence.revision.isPositive
                      ? " · положительное"
                      : " · отрицательное"}
                  {" · source: "}
                  <code>{consequence.revision.sourceId}</code>
                </p>
              ) : null}
              <details className="dialogue-details">
                <summary>Новая ревизия последствия</summary>
                <form
                  className="source-form quest-inline-form"
                  onSubmit={(event) =>
                    onSend(
                      event,
                      "consequence-revision:" + consequence.id,
                      optionBase + "/consequences/" + consequence.id + "/revisions",
                      (values) => ({
                        consequenceType: String(values.get("consequenceType") ?? "other"),
                        targetQuestRevisionId:
                          String(values.get("targetQuestRevisionId") ?? "") || null,
                        targetStepRevisionId:
                          String(values.get("targetStepRevisionId") ?? "") || null,
                        targetItemRevisionId:
                          String(values.get("targetItemRevisionId") ?? "") || null,
                        params:
                          parseJsonObject(String(values.get("params") ?? ""), "Параметры") ?? {},
                        description: String(values.get("description") ?? ""),
                        isPositive:
                          values.get("isPositive") === ""
                            ? null
                            : values.get("isPositive") === "true",
                        sourceId: String(values.get("sourceId") ?? ""),
                        changeSummary: String(values.get("changeSummary") ?? ""),
                      }),
                    )
                  }
                >
                  <ConsequenceFields
                    quests={quests}
                    items={items}
                    sourceSelect={selectSource}
                    revision={consequence.revision}
                  />
                  <div className="form-actions">
                    <button type="submit" disabled={optionPending !== null || sources.length === 0}>
                      Сохранить ревизию последствия
                    </button>
                  </div>
                </form>
              </details>
            </div>
          ))}
          <details className="dialogue-details">
            <summary>Добавить последствие</summary>
            <form
              className="source-form quest-inline-form"
              onSubmit={(event) =>
                onSend(
                  event,
                  "consequence:" + option.id,
                  optionBase + "/options/" + option.id + "/consequences",
                  (values) => ({
                    consequenceKey: String(values.get("consequenceKey") ?? ""),
                    consequenceType: String(values.get("consequenceType") ?? "other"),
                    targetQuestRevisionId:
                      String(values.get("targetQuestRevisionId") ?? "") || null,
                    targetStepRevisionId: String(values.get("targetStepRevisionId") ?? "") || null,
                    targetItemRevisionId: String(values.get("targetItemRevisionId") ?? "") || null,
                    params: parseJsonObject(String(values.get("params") ?? ""), "Параметры") ?? {},
                    description: String(values.get("description") ?? ""),
                    isPositive:
                      values.get("isPositive") === "" ? null : values.get("isPositive") === "true",
                    sourceId: String(values.get("sourceId") ?? ""),
                    changeSummary:
                      String(values.get("changeSummary") ?? "") || "Первичная запись последствия",
                  }),
                  "Последствие сохранено как unconfirmed. Тип последствия определяет обязательную целевую ревизию; шаги не используются как прямые цели.",
                )
              }
            >
              <div className="form-field">
                <label>Ключ последствия</label>
                <input
                  name="consequenceKey"
                  required
                  pattern="[a-z][a-z0-9_.-]{1,79}"
                  maxLength={80}
                />
              </div>
              <ConsequenceFields
                quests={quests}
                items={items}
                sourceSelect={selectSource}
              />
              <div className="form-actions">
                <button type="submit" disabled={optionPending !== null || sources.length === 0}>
                  Добавить последствие
                </button>
              </div>
            </form>
          </details>
        </section>
      </article>
    );
  }

  return (
    <div className="dialogue-editor">
      {notice ? (
        <p className={notice.error ? "form-error" : "form-success"} role="status">
          {notice.text}
        </p>
      ) : null}

      <section className="source-card dialogue-edit-card">
        <h2>Добавить следующий узел диалога</h2>
        <form
          className="source-form"
          onSubmit={(event) =>
            send(
              event,
              "node-create",
              base + "/nodes",
              (values) => ({
                nodeKey: String(values.get("nodeKey") ?? ""),
                stepId: String(values.get("stepId") ?? "") || null,
                speaker: String(values.get("speaker") ?? "npc"),
                npcName: String(values.get("npcName") ?? "") || null,
                text: String(values.get("text") ?? ""),
                position: Number(values.get("position") ?? 0),
                sourceId: String(values.get("sourceId") ?? ""),
                changeSummary: String(values.get("changeSummary") ?? "") || "Новый узел диалога",
              }),
              "Узел добавлен в диалог.",
            )
          }
        >
          <div className="form-grid">
            <div className="form-field">
              <label>Ключ узла</label>
              <input name="nodeKey" required pattern="[a-z][a-z0-9_.-]{1,79}" maxLength={80} />
            </div>
            <div className="form-field">
              <label>Шаг задания</label>
              <select name="stepId" defaultValue="">
                <option value="">Не привязан</option>
                {steps.map((step) => (
                  <option key={step.id} value={step.id}>
                    {step.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label>Говорящий</label>
              <select name="speaker" defaultValue="npc">
                {SPEAKERS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </div>
            <div className="form-field">
              <label>Имя NPC</label>
              <input name="npcName" maxLength={120} />
            </div>
            <div className="form-field">
              <label>Позиция</label>
              <input
                name="position"
                type="number"
                min={0}
                max={10000}
                defaultValue={dialogue.nodes.length}
              />
            </div>
            <div className="form-field form-field-wide">
              <label>Текст узла</label>
              <textarea name="text" required maxLength={8000} rows={3} />
            </div>
            <div className="form-field">
              <label>Источник</label>
              {sourceSelect()}
            </div>
            <div className="form-field">
              <label>Причина</label>
              <input name="changeSummary" maxLength={2000} defaultValue="Новый узел диалога" />
            </div>
          </div>
          <div className="form-actions">
            <button type="submit" disabled={pending !== null || sources.length === 0}>
              Добавить узел
            </button>
          </div>
        </form>
      </section>

      <section className="monitoring-section dialogue-nodes-section">
        <h2>Дерево диалога</h2>
        <div className="dialogue-node-list">
          {dialogue.nodes.map((node) => (
            <NodeCard key={node.id} node={node} />
          ))}
        </div>
      </section>
    </div>
  );
}

function ConsequenceFields({
  quests,
  items,
  sourceSelect,
  revision,
}: {
  readonly quests: readonly QuestOption[];
  readonly items: readonly ItemOption[];
  readonly sourceSelect: (name?: string) => JSX.Element;
  readonly revision?: DialogueOptionSummary["consequences"][number]["revision"];
}) {
  const [selectedType, setSelectedType] = useState<ChoiceConsequenceType>(
    revision?.consequenceType ?? "other",
  );
  const targetKind = CHOICE_CONSEQUENCE_TARGET_KIND[selectedType];
  const paramsPlaceholder =
    selectedType === "reputation"
      ? '{"faction":"bar","amount":120}'
      : selectedType === "reward"
        ? '{"currency":10000,"items":["..."],"details":"..."}'
        : selectedType === "dialogue_change"
          ? '{"npc":"...","change":"..."}'
          : "{}";

  return (
    <div className="form-grid">
      <div className="form-field">
        <label>Тип последствия</label>
        <select
          name="consequenceType"
          value={selectedType}
          onChange={(event) => setSelectedType(event.target.value as ChoiceConsequenceType)}
        >
          {CONSEQUENCE_TYPES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {targetKind === "quest" ? (
        <div className="form-field">
          <label>Целевая ревизия задания</label>
          <select
            name="targetQuestRevisionId"
            required
            defaultValue={revision?.targetQuestRevisionId ?? ""}
          >
            <option value="" disabled>
              Выберите задание
            </option>
            {quests.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {targetKind === "item" ? (
        <div className="form-field">
          <label>Целевая ревизия предмета</label>
          <select
            name="targetItemRevisionId"
            required
            defaultValue={revision?.targetItemRevisionId ?? ""}
          >
            <option value="" disabled>
              Выберите предмет
            </option>
            {items.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      <p className="form-hint form-field-wide">
        {targetKind === "quest"
          ? "Для открытия или блокировки необходимо указать ровно одну целевую ревизию задания."
          : targetKind === "item"
            ? "Для последствия типа «Предмет» необходимо указать ровно одну целевую ревизию предмета."
            : selectedType === "reputation"
              ? "Целевой ссылки нет. Укажите фракцию и величину изменения репутации в params."
              : selectedType === "reward"
                ? "Целевой ссылки нет. Общие и составные награды описывайте в params; конкретный предмет фиксируйте отдельным последствием типа «Предмет»."
                : selectedType === "dialogue_change"
                  ? "Целевой ссылки нет: изменение реплики или реакции описывается в params и описании."
                  : "Для этого типа целевая ревизия не задаётся; опишите эффект в params и описании."}
      </p>
      <div className="form-field form-field-wide">
        <label>Описание последствия</label>
        <textarea
          name="description"
          rows={2}
          required
          maxLength={4000}
          defaultValue={revision?.description ?? ""}
        />
      </div>
      <div className="form-field form-field-wide">
        <label>Параметры JSON</label>
        <textarea
          name="params"
          rows={2}
          className="code-input"
          placeholder={paramsPlaceholder}
          defaultValue={JSON.stringify(revision?.params ?? {}, null, 2)}
        />
      </div>
      <div className="form-field">
        <label>Влияние</label>
        <select
          name="isPositive"
          defaultValue={
            revision?.isPositive === null || revision?.isPositive === undefined
              ? ""
              : revision.isPositive
                ? "true"
                : "false"
          }
        >
          <option value="">Не определено</option>
          <option value="true">Положительное</option>
          <option value="false">Отрицательное</option>
        </select>
      </div>
      <div className="form-field">
        <label>Источник</label>
        {sourceSelect()}
      </div>
      <div className="form-field">
        <label>Причина изменения</label>
        <input
          name="changeSummary"
          maxLength={2000}
          defaultValue={revision ? "" : "Первичная запись последствия"}
        />
      </div>
    </div>
  );
}: {
  readonly quests: readonly QuestOption[];
  readonly steps: readonly StepOption[];
  readonly items: readonly ItemOption[];
  readonly sourceSelect: (name?: string) => JSX.Element;
  readonly revision?: DialogueOptionSummary["consequences"][number]["revision"];
}) {
  return (
    <div className="form-grid">
      <div className="form-field">
        <label>Тип последствия</label>
        <select name="consequenceType" defaultValue={revision?.consequenceType ?? "other"}>
          {CONSEQUENCE_TYPES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="form-field">
        <label>Целевая ревизия задания</label>
        <select name="targetQuestRevisionId" defaultValue={revision?.targetQuestRevisionId ?? ""}>
          <option value="">Нет</option>
          {quests.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </div>
      <div className="form-field">
        <label>Целевая ревизия шага</label>
        <select name="targetStepRevisionId" defaultValue={revision?.targetStepRevisionId ?? ""}>
          <option value="">Нет</option>
          {steps.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </div>
      <div className="form-field">
        <label>Целевая ревизия предмета</label>
        <select name="targetItemRevisionId" defaultValue={revision?.targetItemRevisionId ?? ""}>
          <option value="">Нет</option>
          {items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
      </div>
      <div className="form-field form-field-wide">
        <label>Описание последствия</label>
        <textarea
          name="description"
          rows={2}
          required
          maxLength={4000}
          defaultValue={revision?.description ?? ""}
        />
      </div>
      <div className="form-field form-field-wide">
        <label>Параметры JSON</label>
        <textarea
          name="params"
          rows={2}
          className="code-input"
          defaultValue={JSON.stringify(revision?.params ?? {}, null, 2)}
        />
      </div>
      <div className="form-field">
        <label>Влияние</label>
        <select
          name="isPositive"
          defaultValue={
            revision?.isPositive === null || revision?.isPositive === undefined
              ? ""
              : revision.isPositive
                ? "true"
                : "false"
          }
        >
          <option value="">Не определено</option>
          <option value="true">Положительное</option>
          <option value="false">Отрицательное</option>
        </select>
      </div>
      <div className="form-field">
        <label>Источник</label>
        {sourceSelect()}
      </div>
      <div className="form-field">
        <label>Причина изменения</label>
        <input
          name="changeSummary"
          maxLength={2000}
          defaultValue={revision ? "" : "Первичная запись последствия"}
        />
      </div>
      <p className="form-hint form-field-wide">
        Согласно текущему DB CHECK можно указать не более одной точной ревизии цели. Строгая матрица
        consequence_type ↔ target остаётся открытым вопросом T-307. Новые факты получают
        confidence=unconfirmed.
      </p>
    </div>
  );
}
