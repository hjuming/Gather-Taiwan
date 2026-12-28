import { describe, expect, it } from "vitest";
import { classifySignUpFailure, signUpAttempt } from "./sign-up";

describe("classifySignUpFailure", () => {
  it("treats a failure without a database code as an unknown outcome", () => {
    expect(classifySignUpFailure(new TypeError("Failed to fetch"))).toEqual({ kind: "unknown" });
    expect(classifySignUpFailure({ code: "", message: "TypeError: Failed to fetch" })).toEqual({ kind: "unknown" });
    expect(classifySignUpFailure(null)).toEqual({ kind: "unknown" });
  });

  it("reads the registration back when it already exists or is in progress", () => {
    expect(classifySignUpFailure({ code: "23505", message: "an active registration already exists" })).toEqual({ kind: "exists" });
    expect(classifySignUpFailure({ code: "23505", message: "idempotency key reused with a different request" })).toEqual({ kind: "exists" });
    expect(classifySignUpFailure({ code: "55P03", message: "a request with this idempotency key is already in progress" })).toEqual({ kind: "exists" });
  });

  it("says age cannot be verified here and asks for no birth date", () => {
    expect(classifySignUpFailure({ code: "22023", message: "a birth date is required to register for this event" })).toEqual({
      kind: "refused",
      message: "這裡無法驗證年齡，報名請聯絡主辦人。",
    });
  });

  it.each([
    ["42501", "this event requires an invitation", "這場聚會僅限受邀者。"],
    ["42501", "registrant does not meet this event's minimum age", "未達這場聚會的年齡限制。"],
    ["55000", "registration is not open for this event", "報名已截止。"],
    ["22023", "a required field is missing an answer", "請填寫必填欄位。"],
    ["22023", "an answer does not fit its field", "有欄位的答案格式不對。"],
    ["42501", "registration is not available", "無法報名這場聚會。"],
    ["XX000", "something else", "報名失敗，請再試一次。"],
  ])("explains %s %s", (code, message, shown) => {
    expect(classifySignUpFailure({ code, message })).toEqual({ kind: "refused", message: shown });
  });
});

describe("signUpAttempt", () => {
  it("keeps the key while the same answers are sent again", () => {
    let made = 0;
    const key = () => `key-${++made}`;
    const first = signUpAttempt(null, { diet: "素" }, key);
    expect(first.key).toBe("key-1");
    expect(signUpAttempt(first, { diet: "素" }, key)).toBe(first);
    expect(signUpAttempt(first, { diet: "葷" }, key).key).toBe("key-2");
  });
});
