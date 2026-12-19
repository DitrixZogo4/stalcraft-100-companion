/**
 * Login page error messages keyed by the allow-listed `?error=` codes emitted
 * by `/api/auth/login` redirects.
 */
export const LOGIN_ERROR_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  invalid: "Неверный email или пароль.",
  rate_limited: "Слишком много неудачных попыток входа. Попробуйте позже.",
  csrf: "Проверка безопасности формы не пройдена. Обновите страницу и попробуйте снова.",
  internal: "Внутренняя ошибка. Попробуйте ещё раз.",
});

/**
 * Resolves an untrusted `?error=` query value against the own-property
 * allow-list above. Prototype-chain keys such as `__proto__`, `constructor`
 * or `toString` are not own properties and therefore resolve to `null`
 * instead of leaking objects/functions into the rendered page.
 */
export function resolveLoginErrorMessage(code: unknown): string | null {
  if (typeof code !== "string" || !Object.hasOwn(LOGIN_ERROR_MESSAGES, code)) {
    return null;
  }
  return LOGIN_ERROR_MESSAGES[code] ?? null;
}
