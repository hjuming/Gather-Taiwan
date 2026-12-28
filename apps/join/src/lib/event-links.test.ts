import { describe, expect, it } from "vitest";
import { getEventShareText, getGoogleMapsSearchUrl } from "./event-links";

const event = {
  title: "迎新晚會",
  starts_at: "2026-08-10T10:30:00.000Z",
  ends_at: "2026-08-10T13:30:00.000Z",
  location_name: "金色三麥",
  location_address: "台北市中山區",
  fee_amount: "1000",
  capacity: 30,
};
const url = "https://gather.wedopr.com/app/e/welcome";

describe("getGoogleMapsSearchUrl", () => {
  it("searches by venue name and address", () => {
    expect(getGoogleMapsSearchUrl(event)).toBe(
      `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent("金色三麥 台北市中山區")}`,
    );
  });

  it("returns null with nothing to search for", () => {
    expect(getGoogleMapsSearchUrl({ location_name: " ", location_address: null })).toBeNull();
  });
});

describe("getEventShareText", () => {
  it("lists the facts and ends with the link", () => {
    expect(getEventShareText(event, url)).toBe(
      [
        "迎新晚會",
        "時間：2026年8月10日 週一 18:30–21:30",
        "地點：金色三麥　台北市中山區",
        "費用：NT$ 1,000",
        "名額：30 人",
        "",
        url,
      ].join("\n"),
    );
  });

  it("leaves out a zero fee, an open capacity and a missing place", () => {
    const text = getEventShareText(
      { ...event, fee_amount: "0", capacity: null, location_name: null, location_address: null },
      url,
    );
    expect(text).toBe(["迎新晚會", "時間：2026年8月10日 週一 18:30–21:30", "", url].join("\n"));
  });
});
