import { chromium } from "playwright";
import { createBackend, installBackend, eventSummary, GUEST, HOST } from "./mock-backend.mjs";
import { startServer } from "./serve.mjs";
const out = process.argv[2];
const only = process.argv[3];
const server = await startServer();
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
const pages = [
  ["home", "/app/", HOST], ["auth", "/app/auth", null], ["new", "/app/events/new", HOST],
  ["event-host", "/app/e/event-rechao", HOST], ["event-guest", "/app/e/event-rechao", GUEST],
  ["edit", "/app/e/event-rechao/edit", HOST], ["hosting", "/app/me/hosting", HOST],
  ["registrations", "/app/me/registrations", GUEST], ["password", "/app/account/password", HOST],
];
for (const [name, path, user] of pages) {
  if (only && !only.split(",").includes(name)) continue;
  for (const width of [390, 1440]) {
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page = await context.newPage();
    const state = createBackend();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await installBackend(page, state, { user });
    await page.route("**/app/api/event-summary**", (route) => {
      const summary = eventSummary(state, new URL(route.request().url()).searchParams.get("slug"));
      return route.fulfill({ status: summary ? 200 : 404, contentType: "application/json", body: JSON.stringify(summary ?? { error: "not_found" }) });
    });
    await page.goto(origin + path);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${out}/${name}-${width}.png`, fullPage: true });
    const h = await page.evaluate(() => document.documentElement.scrollHeight);
    console.log(name, width, "height", h, errors.length ? "ERRORS " + errors.join(" | ") : "");
    await context.close();
  }
}
await browser.close(); server.close();
