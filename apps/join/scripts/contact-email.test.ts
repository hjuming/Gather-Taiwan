// The contact endpoint lives outside this app (Cloudflare Pages Functions at
// the repository root) but is checked here, where the test runner is.
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module without types
import { buildGatherTaiwanContactEmail } from "../../../functions/_shared/gather-email.js";

const body = (overrides: Record<string, unknown> = {}) => ({
  name: "阿明",
  email: "ming@example.test",
  phone: "",
  role: "店家或場地方",
  page: "Gather Taiwan Contact",
  message: "想辦一場港邊晚餐",
  ...overrides,
});

describe("contact email", () => {
  it("sends a message of exactly the limit whole", () => {
    const message = "字".repeat(1800);

    const built = buildGatherTaiwanContactEmail(body({ message })) as { params: Record<string, string> };

    expect(JSON.stringify(built.params)).toContain(message);
  });

  it.each(["message", "name", "phone", "role"])("refuses an over-long %s instead of cutting it", (field) => {
    const built = buildGatherTaiwanContactEmail(body({ [field]: "字".repeat(1801) })) as { error?: string; status?: number };

    expect(built.status).toBe(400);
    expect(built.error).toMatch(/1800/);
  });

  it("measures length after trimming, as the mail is built from trimmed text", () => {
    const built = buildGatherTaiwanContactEmail(body({ message: `  ${"字".repeat(1800)}  ` })) as { error?: string };

    expect(built.error).toBeUndefined();
  });

  it("still asks for an email and a message", () => {
    expect((buildGatherTaiwanContactEmail(body({ email: "nope" })) as { status: number }).status).toBe(400);
    expect((buildGatherTaiwanContactEmail(body({ message: "   " })) as { status: number }).status).toBe(400);
  });
});
