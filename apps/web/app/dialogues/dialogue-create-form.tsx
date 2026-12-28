"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { CSRF_HEADER_NAME } from "@stalcraft/shared";

interface SourceOption {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly tier: number;
}
interface QuestOption {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
}
interface StepOption {
  readonly id: string;
  readonly questId: string;
  readonly questSlug: string;
  readonly stepKey: string;
  readonly title: string;
}
interface Props {
  readonly csrfToken: string;
  readonly sources: readonly SourceOption[];
  readonly quests: readonly QuestOption[];
  readonly steps: readonly StepOption[];
}

export function DialogueCreateForm({ csrfToken, sources, quests, steps }: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError("");
    const values = new FormData(event.currentTarget);
    const payload = {
      questId: String(values.get("questId") ?? "") || null,
      stepId: String(values.get("stepId") ?? "") || null,
      nodeKey: String(values.get("nodeKey") ?? ""),
      speaker: String(values.get("speaker") ?? "npc"),
      npcName: String(values.get("npcName") ?? "") || null,
      text: String(values.get("text") ?? ""),
      position: Number(values.get("position") ?? 0),
      sourceId: String(values.get("sourceId") ?? ""),
      changeSummary: String(values.get("changeSummary") ?? "") || "Первичная запись диалога",
    };
    try {
      const response = await fetch("/api/dialogues", {
        method: "POST",
        headers: { "Content-Type": "application/json", [CSRF_HEADER_NAME]: csrfToken },
        body: JSON.stringify(payload),
      });
      const result = (await response.json().catch(() => ({}))) as {
        error?: string;
        dialogue?: { dialogueId?: string };
      };
      if (!response.ok || !result.dialogue?.dialogueId) {
        setError(result.error ?? "Не удалось создать диалог.");
        return;
      }
      router.push("/dialogues/" + result.dialogue.dialogueId);
      router.refresh();
    } catch {
      setError("Сетевая ошибка. Повторите отправку.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="source-form" onSubmit={submit}>
      <div className="form-grid">
        <div className="form-field">
          <label htmlFor="dialogue-node-key">Ключ первого узла</label>
          <input
            id="dialogue-node-key"
            name="nodeKey"
            required
            pattern="[a-z][a-z0-9_.-]{1,79}"
            maxLength={80}
            placeholder="intro"
          />
        </div>
        <div className="form-field">
          <label htmlFor="dialogue-quest">Задание</label>
          <select id="dialogue-quest" name="questId" defaultValue="">
            <option value="">Не привязано</option>
            {quests.map((quest) => (
              <option key={quest.id} value={quest.id}>
                {quest.title} · {quest.slug}
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label htmlFor="dialogue-step">Шаг задания (необязательно)</label>
          <select id="dialogue-step" name="stepId" defaultValue="">
            <option value="">Не привязан</option>
            {steps.map((step) => (
              <option key={step.id} value={step.id}>
                {step.questSlug} / {step.stepKey} · {step.title}
              </option>
            ))}
          </select>
          <p className="form-hint">Если выбран шаг, выберите то же задание в поле выше.</p>
        </div>
        <div className="form-field">
          <label htmlFor="dialogue-speaker">Говорящий</label>
          <select id="dialogue-speaker" name="speaker" defaultValue="npc">
            <option value="npc">NPC</option>
            <option value="player">Игрок</option>
            <option value="system">Система</option>
            <option value="narrator">Рассказчик</option>
            <option value="other">Другое</option>
          </select>
        </div>
        <div className="form-field">
          <label htmlFor="dialogue-npc-name">Имя NPC</label>
          <input id="dialogue-npc-name" name="npcName" maxLength={120} />
        </div>
        <div className="form-field">
          <label htmlFor="dialogue-position">Позиция</label>
          <input
            id="dialogue-position"
            name="position"
            type="number"
            min={0}
            max={10000}
            defaultValue={0}
            required
          />
        </div>
        <div className="form-field form-field-wide">
          <label htmlFor="dialogue-text">Текст первого узла</label>
          <textarea id="dialogue-text" name="text" required rows={4} maxLength={8000} />
        </div>
        <div className="form-field">
          <label htmlFor="dialogue-source">Источник</label>
          <select id="dialogue-source" name="sourceId" required defaultValue={sources[0]?.id ?? ""}>
            {sources.map((source) => (
              <option key={source.id} value={source.id}>
                {source.title} · {source.code} · S{source.tier}
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label htmlFor="dialogue-change-summary">Причина первичной записи</label>
          <input
            id="dialogue-change-summary"
            name="changeSummary"
            maxLength={2000}
            defaultValue="Первичная запись диалога"
          />
        </div>
      </div>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="form-actions">
        <button type="submit" disabled={pending || sources.length === 0}>
          {pending ? "Создание…" : "Создать диалог"}
        </button>
      </div>
    </form>
  );
}
