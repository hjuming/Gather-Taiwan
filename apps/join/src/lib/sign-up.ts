/**
 * What a failed sign-up means. The database answers with a code when it
 * turned the request down; no code means no answer arrived, so the sign-up
 * may or may not have been recorded.
 */
export type SignUpFailure =
  /** Turned down, with the reason to show. */
  | { kind: "refused"; message: string }
  /** The same person or the same request is already recorded: read it back. */
  | { kind: "exists" }
  /** No answer: read the registration back before saying anything. */
  | { kind: "unknown" };

export const SIGN_UP_UNCONFIRMED = "報名還沒確認，請再按一次。";

export function classifySignUpFailure(error: unknown): SignUpFailure {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof message === "string" ? message : "";
  if (typeof code !== "string" || code === "") return { kind: "unknown" };
  // 23505: an active registration exists, or this request was already sent.
  // 55P03: this request is still being handled.
  if (code === "23505" || code === "55P03") return { kind: "exists" };
  if (text.includes("requires an invitation")) return { kind: "refused", message: "這場聚會僅限受邀者。" };
  if (text.includes("birth date")) return { kind: "refused", message: "這裡無法驗證年齡，報名請聯絡主辦人。" };
  if (text.includes("minimum age")) return { kind: "refused", message: "未達這場聚會的年齡限制。" };
  if (text.includes("not open")) return { kind: "refused", message: "報名已截止。" };
  if (text.includes("required field")) return { kind: "refused", message: "請填寫必填欄位。" };
  if (text.includes("does not fit")) return { kind: "refused", message: "有欄位的答案格式不對。" };
  if (text.includes("not available")) return { kind: "refused", message: "無法報名這場聚會。" };
  return { kind: "refused", message: "報名失敗，請再試一次。" };
}

export interface SignUpAttempt {
  answers: string;
  key: string;
}

/**
 * One attempt keeps one idempotency key for as long as the same answers are
 * sent, so pressing the button again after a lost answer cannot create a
 * second registration. Different answers are a different request.
 */
export function signUpAttempt(
  previous: SignUpAttempt | null,
  answers: unknown,
  newKey: () => string,
): SignUpAttempt {
  const sent = JSON.stringify(answers);
  return previous && previous.answers === sent ? previous : { answers: sent, key: newKey() };
}
