import { describe, expect, it } from "vitest";
import { addDays, defaultEventDate, formatCount, formatFee, formatWhen, taipeiNow, taipeiToIso } from "./format";

describe("formatWhen", () => {
  it("shows Taipei time on a 24-hour clock", () => {
    const text = formatWhen("2026-08-10T10:30:00.000Z", "2026-08-10T13:30:00.000Z");
    expect(text).toBe("2026年8月10日 週一 18:30–21:30");
    expect(text).not.toContain("下午");
  });

  it("repeats the date when a gathering ends on another day", () => {
    expect(formatWhen("2026-08-10T12:00:00.000Z", "2026-08-10T17:00:00.000Z")).toBe(
      "2026年8月10日 週一 20:00–2026年8月11日 週二 01:00",
    );
  });
});

describe("Taipei date helpers", () => {
  it("reads the Taipei calendar date, not the UTC one", () => {
    expect(taipeiNow(new Date("2026-08-10T17:00:00.000Z"))).toEqual({ date: "2026-08-11", hour: 1 });
  });

  it("converts Taipei wall time to an absolute timestamp", () => {
    expect(taipeiToIso("2026-08-10", "18:30")).toBe("2026-08-10T10:30:00.000Z");
  });

  it("adds days across a month boundary", () => {
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
  });
});

describe("defaultEventDate", () => {
  it("offers today before the evening and tomorrow after it has begun", () => {
    expect(defaultEventDate(new Date("2026-08-10T07:00:00.000Z"))).toBe("2026-08-10");
    expect(defaultEventDate(new Date("2026-08-10T11:00:00.000Z"))).toBe("2026-08-11");
  });
});

describe("labels", () => {
  it("hides a zero fee", () => {
    expect(formatFee("0.00")).toBeNull();
    expect(formatFee("1500.00")).toBe("NT$ 1,500");
  });

  it("shows capacity only when there is one", () => {
    expect(formatCount(4, 12)).toBe("4 / 12");
    expect(formatCount(4, null)).toBe("4");
  });
});
