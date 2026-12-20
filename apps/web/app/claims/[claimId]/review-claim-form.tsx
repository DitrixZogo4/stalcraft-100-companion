"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent, type JSX } from "react";
import type { ClaimConfidence, ClaimReviewDecision } from "@stalcraft/core";
import { formatTier } from "@/lib/monitoring/format";
import {
  CLAIM_CONFIDENCE_CRITERIA,
  CLAIM_CONFIDENCE_LABELS,
  CLAIM_REVIEW_DECISION_CONFIDENCES,
  CLAIM_REVIEW_DECISION_OPTIONS,
  describeClaimIssue,
  describeClaimReviewError,
  formatClaimIssueLine,
} from "@/lib/claims/format";

interface ValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

interface ReviewClaimResponse {
  readonly error?: string;
  readonly issues?: ValidationIssue[];
}

export interface ReviewEvidenceOption {
  readonly id: string;
  readonly sourceTitle: string;
  readonly sourceCode: string;
  readonly sourceTier: number;
  readonly isManual: boolean;
}

const DEFAULT_CONFIDENCE_BY_DECISION: Record<ClaimReviewDecision, ClaimConfidence> = {
  confirm: "community",
  reject: "unconfirmed",
  dispute: "disputed",
  mark_outdated: "outdated",
};

export function ReviewClaimForm({
  claimId,
  csrfToken,
  evidence,
  needsReview,
}: {
  readonly claimId: string;
  readonly csrfToken: string;
  readonly evidence: readonly ReviewEvidenceOption[];
  readonly needsReview: boolean;
}): JSX.Element {
  const router = useRouter();
  const [decision, setDecision] = useState<ClaimReviewDecision>("confirm");
  const [confidence, setConfidence] = useState<ClaimConfidence>(
    DEFAULT_CONFIDENCE_BY_DECISION.confirm,
  );
  const [selectedEvidence, setSelectedEvidence] = useState<readonly string[]>([]);
  const [criteriaConfirmed, setCriteriaConfirmed] = useState(false);
  const [independenceConfirmed, setIndependenceConfirmed] = useState(false);
  const [noContradictionConfirmed, setNoContradictionConfirmed] = useState(false);
  const [gameChangeConfirmed, setGameChangeConfirmed] = useState(false);
  const [clearNeedsReview, setClearNeedsReview] = useState(false);
  const [reason, setReason] = useState("");
  const [valueText, setValueText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [issues, setIssues] = useState<readonly ValidationIssue[]>([]);

  const allowedConfidences = CLAIM_REVIEW_DECISION_CONFIDENCES[decision];
  const showIndependence = confidence === "verified_multi";
  const showNoContradiction = confidence === "verified_multi" || confidence === "community";
  const showGameChange = confidence === "outdated";

  function resetConfirmations(): void {
    setCriteriaConfirmed(false);
    setIndependenceConfirmed(false);
    setNoContradictionConfirmed(false);
    setGameChangeConfirmed(false);
  }

  function handleDecisionChange(next: ClaimReviewDecision): void {
    setDecision(next);
    setConfidence(DEFAULT_CONFIDENCE_BY_DECISION[next]);
    resetConfirmations();
  }

  function toggleEvidence(id: string): void {
    setSelectedEvidence((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) {
      return;
    }
    setErrorMessage(null);
    setSuccessMessage(null);
    setIssues([]);

    const payload: Record<string, unknown> = {
      decision,
      confidence,
      reason,
      evidenceIds: selectedEvidence,
      criteriaConfirmed,
      independenceConfirmed,
      noContradictionConfirmed,
      gameChangeConfirmed,
    };
    if (needsReview && clearNeedsReview) {
      payload.clearNeedsReview = true;
    }
    const trimmedValue = valueText.trim();
    if (trimmedValue.length > 0) {
      let parsedValue: unknown;
      try {
        parsedValue = JSON.parse(trimmedValue);
      } catch {
        setIssues([
          {
            path: "value",
            code: "invalid_value",
            message: "Значение value должно быть корректным JSON.",
          },
        ]);
        setErrorMessage("Проверьте поле value: это должен быть корректный JSON.");
        return;
      }
      if (parsedValue === null) {
        setIssues([
          {
            path: "value",
            code: "invalid_value",
            message: "Значение value не может быть null.",
          },
        ]);
        setErrorMessage("Проверьте поле value: null недопустим.");
        return;
      }
      payload.value = parsedValue;
    }

    setSubmitting(true);
    try {
      const response = await fetch(`/api/claims/${claimId}/review`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
        body: JSON.stringify(payload),
      });
      const data = (await response.json().catch(() => null)) as ReviewClaimResponse | null;
      if (response.status === 401) {
        router.replace(`/login?next=${encodeURIComponent(`/claims/${claimId}`)}`);
        return;
      }
      if (response.status === 200) {
        setSuccessMessage(
          "Решение сохранено: статус обновлён, запись добавлена в историю и журнал аудита.",
        );
        setReason("");
        setValueText("");
        setSelectedEvidence([]);
        setClearNeedsReview(false);
        resetConfirmations();
        router.refresh();
        return;
      }
      if (response.status === 400 && data && Array.isArray(data.issues) && data.issues.length > 0) {
        setIssues(data.issues);
        setErrorMessage("Проверьте заполнение формы: найдены ошибки.");
        return;
      }
      if (response.status === 403) {
        setErrorMessage(describeClaimReviewError("csrf"));
        return;
      }
      if (response.status === 404) {
        setErrorMessage(describeClaimReviewError(data?.error ?? "not_found"));
        return;
      }
      if (response.status === 409) {
        setErrorMessage(describeClaimReviewError(data?.error));
        return;
      }
      if (response.status === 400) {
        setErrorMessage(
          data?.error
            ? describeClaimIssue({ code: data.error, message: data.error })
            : "Проверьте заполнение формы: найдены ошибки.",
        );
        return;
      }
      setErrorMessage(describeClaimReviewError(data?.error));
    } catch {
      setErrorMessage("Не удалось отправить запрос. Проверьте соединение и попробуйте ещё раз.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      className="source-form claim-review-form"
      onSubmit={handleSubmit}
      aria-label="Форма административного ревью"
      data-claim-id={claimId}
    >
      {errorMessage ? (
        <div className="form-error" role="alert">
          <p>{errorMessage}</p>
          {issues.length > 0 ? (
            <ul className="form-issues">
              {issues.map((issue, index) => (
                <li key={`${issue.path}-${issue.code}-${index}`}>{formatClaimIssueLine(issue)}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {successMessage ? (
        <p className="form-success" role="status">
          {successMessage}
        </p>
      ) : null}

      <div className="form-grid">
        <div className="form-field">
          <label htmlFor="review-decision">Решение владельца</label>
          <select
            id="review-decision"
            name="decision"
            value={decision}
            onChange={(event) => handleDecisionChange(event.target.value as ClaimReviewDecision)}
          >
            {CLAIM_REVIEW_DECISION_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>

        <div className="form-field">
          <label htmlFor="review-confidence">Целевой статус достоверности</label>
          <select
            id="review-confidence"
            name="confidence"
            value={confidence}
            onChange={(event) => setConfidence(event.target.value as ClaimConfidence)}
          >
            {allowedConfidences.map((option) => (
              <option key={option} value={option}>
                {CLAIM_CONFIDENCE_LABELS[option]} ({option})
              </option>
            ))}
          </select>
          <p className="form-hint" id="review-confidence-criteria">
            {CLAIM_CONFIDENCE_CRITERIA[confidence]}
          </p>
        </div>
      </div>

      <fieldset className="claim-fieldset">
        <legend>Проверенные доказательства</legend>
        {evidence.length === 0 ? (
          <p className="form-hint">
            У утверждения нет доказательств в claim_sources. Для статуса выше unconfirmed сначала
            добавьте доказательства.
          </p>
        ) : (
          <ul className="claim-evidence-checklist">
            {evidence.map((item, index) => (
              <li key={item.id}>
                <label className="checkbox-field" htmlFor={`review-evidence-${item.id}`}>
                  <input
                    id={`review-evidence-${item.id}`}
                    type="checkbox"
                    name="evidenceIds"
                    value={item.id}
                    checked={selectedEvidence.includes(item.id)}
                    onChange={() => toggleEvidence(item.id)}
                  />
                  <span>
                    Доказательство #{index + 1}: {item.sourceTitle} (<code>{item.sourceCode}</code>,{" "}
                    {formatTier(item.sourceTier)}
                    {item.isManual ? ", manual_owner_observation" : ""})
                    <br />
                    <code className="mono-small">{item.id}</code>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <p className="form-hint">
          Отметьте только те доказательства, которые вы действительно проверили. Несколько
          доказательств из одного source_id не считаются независимыми источниками; tier, тип и URL
          сами по себе статус не подтверждают.
        </p>
      </fieldset>

      <fieldset className="claim-fieldset">
        <legend>Явные подтверждения владельца</legend>
        <label className="checkbox-field" htmlFor="review-criteria-confirmed">
          <input
            id="review-criteria-confirmed"
            type="checkbox"
            name="criteriaConfirmed"
            checked={criteriaConfirmed}
            onChange={(event) => setCriteriaConfirmed(event.target.checked)}
          />
          <span>
            Я проверил(а) выбранные доказательства и подтверждаю, что критерии статуса «
            {CLAIM_CONFIDENCE_LABELS[confidence]}» выполнены.
          </span>
        </label>
        {showIndependence ? (
          <label className="checkbox-field" htmlFor="review-independence-confirmed">
            <input
              id="review-independence-confirmed"
              type="checkbox"
              name="independenceConfirmed"
              checked={independenceConfirmed}
              onChange={(event) => setIndependenceConfirmed(event.target.checked)}
            />
            <span>
              Выбранные источники независимы: минимум два разных source_id уровня S1–S2 (не
              manual_owner_observation).
            </span>
          </label>
        ) : null}
        {showNoContradiction ? (
          <label className="checkbox-field" htmlFor="review-no-contradiction-confirmed">
            <input
              id="review-no-contradiction-confirmed"
              type="checkbox"
              name="noContradictionConfirmed"
              checked={noContradictionConfirmed}
              onChange={(event) => setNoContradictionConfirmed(event.target.checked)}
            />
            <span>Противоречий между выбранными доказательствами и источниками S0–S1 нет.</span>
          </label>
        ) : null}
        {showGameChange ? (
          <label className="checkbox-field" htmlFor="review-game-change-confirmed">
            <input
              id="review-game-change-confirmed"
              type="checkbox"
              name="gameChangeConfirmed"
              checked={gameChangeConfirmed}
              onChange={(event) => setGameChangeConfirmed(event.target.checked)}
            />
            <span>Причина устаревания связана с изменением игры или версии.</span>
          </label>
        ) : null}
      </fieldset>

      <div className="form-field form-field-wide">
        <label htmlFor="review-reason">Причина решения (обязательно)</label>
        <textarea
          id="review-reason"
          name="reason"
          rows={3}
          required
          minLength={10}
          maxLength={2000}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          aria-describedby="review-reason-hint"
          placeholder="Например: сверил цитату с официальным патчноутом и проверил оба источника."
        />
        <p id="review-reason-hint" className="form-hint">
          От 10 до 2000 символов. Причина сохраняется в claim_history и audit_log без изменений.
        </p>
      </div>

      <div className="form-field form-field-wide">
        <label htmlFor="review-value">Новое значение value (JSON, необязательно)</label>
        <textarea
          id="review-value"
          name="value"
          rows={3}
          className="code-input"
          spellCheck={false}
          value={valueText}
          onChange={(event) => setValueText(event.target.value)}
          aria-describedby="review-value-hint"
          placeholder="Оставьте пустым, чтобы не изменять value"
        />
        <p id="review-value-hint" className="form-hint">
          Если поле заполнено, значение утверждения будет заменено на этот JSON; изменение попадёт в
          claim_history и audit_log. Значение null недопустимо.
        </p>
      </div>

      {needsReview ? (
        <div className="form-field form-field-wide">
          <label className="checkbox-field" htmlFor="review-clear-needs-review">
            <input
              id="review-clear-needs-review"
              type="checkbox"
              name="clearNeedsReview"
              checked={clearNeedsReview}
              onChange={(event) => setClearNeedsReview(event.target.checked)}
            />
            <span>Снять флаг needs_review: вопрос рассмотрен и закрыт этим решением.</span>
          </label>
          <p className="form-hint">
            Флаг needs_review не снимается автоматически. Он будет снят только при этой явной
            отметке, и это попадёт в историю и аудит.
          </p>
        </div>
      ) : null}

      <div className="form-actions">
        <button type="submit" disabled={submitting}>
          {submitting ? "Сохранение…" : "Сохранить решение ревью"}
        </button>
        <span className="form-hint">
          Reviewer и verified_at определяются сервером из вашей сессии; системные поля из браузера
          не принимаются.
        </span>
      </div>
    </form>
  );
}
