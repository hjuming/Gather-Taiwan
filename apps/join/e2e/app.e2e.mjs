// End-to-end checks against the production build, with the database
// replaced by e2e/mock-backend.mjs. Run with `pnpm e2e`.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { createBackend, installBackend, GUEST, HOST } from "./mock-backend.mjs";
import { startServer } from "./serve.mjs";

let server;
let browser;
let origin;

before(async () => {
  server = await startServer();
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
});

async function open(path, { user = HOST, state = createBackend(), viewport = { width: 390, height: 844 } } = {}) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await installBackend(page, state, { user });
  await page.route("**/app/api/public-events", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(
        state.events
          .filter((event) => event.slug !== "event-past")
          .map(({ slug, title, starts_at, ends_at, location_name, capacity }) => ({ slug, title, starts_at, ends_at, location_name, capacity, going: 4 })),
      ),
    }),
  );
  await page.goto(origin + path);
  return { page, state, errors, close: () => context.close() };
}

const headcount = (page) => page.getByLabel("出席人數").locator("strong");

test("a host creates a gathering and counts who is coming", async () => {
  const { page, state, errors, close } = await open("/app/events/new");
  await page.getByLabel("名稱").fill("港邊晚餐");
  await page.getByLabel("地點", { exact: true }).fill("正濱漁港");
  await page.getByLabel("人數上限（選填）").fill("3");
  await page.getByRole("button", { name: "建立聚會" }).click();

  await page.getByRole("heading", { name: "港邊晚餐" }).waitFor();
  assert.match(page.url(), /\/app\/e\/event-\d{8}-[a-z0-9]{4}$/);
  assert.equal(await headcount(page).textContent(), "0 / 3");
  const created = state.events.at(-1);
  assert.equal(created.roster_show_capacity, true);
  assert.equal(created.visibility, "unlisted");
  assert.equal(created.capacity, 3);

  await page.getByLabel("姓名").fill("王小明");
  await page.getByRole("button", { name: "加入" }).click();
  await page.getByText("王小明").waitFor();
  assert.equal(await headcount(page).textContent(), "1 / 3");

  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("你已報名").waitFor();
  assert.equal(await headcount(page).textContent(), "2 / 3");

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "移除王小明" }).click();
  await page.getByText("王小明").waitFor({ state: "detached" });
  assert.equal(await headcount(page).textContent(), "1 / 3");
  assert.deepEqual(errors, []);
  await close();
});

test("a guest joins, sees the count change, and leaves", async () => {
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST });
  await page.getByRole("heading", { name: "週五熱炒" }).waitFor();
  assert.equal(await headcount(page).textContent(), "4 / 12");
  assert.equal(await page.getByRole("heading", { name: "名單" }).count(), 0, "guests never see the roster");

  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("你已報名").waitFor();
  assert.equal(await headcount(page).textContent(), "5 / 12");

  await page.getByRole("button", { name: "取消報名" }).click();
  await page.getByRole("button", { name: "我要參加" }).waitFor();
  assert.equal(await headcount(page).textContent(), "4 / 12");
  await close();
});

test("a full gathering offers the waitlist", async () => {
  const state = createBackend();
  state.events[0].capacity = 4;
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByRole("button", { name: "排候補" }).click();
  await page.getByText("你在候補名單").waitFor();
  assert.equal(await headcount(page).textContent(), "4 / 4");
  await page.getByText("候補 1").waitFor();
  await close();
});

test("the host confirms a pending guest", async () => {
  const { page, close } = await open("/app/e/event-rechao");
  await page.getByText("待確認 1").waitFor();
  assert.equal(await headcount(page).textContent(), "4 / 12");
  await page.getByRole("button", { name: "確認", exact: true }).click();
  await page.getByText("待確認 1").waitFor({ state: "detached" });
  assert.equal(await headcount(page).textContent(), "5 / 12");
  await close();
});

test("a signed-out visitor sees the count and is sent to sign in", async () => {
  const { page, close } = await open("/app/e/event-rechao", { user: null });
  await headcount(page).waitFor();
  assert.equal(await headcount(page).textContent(), "4 / 12");
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByRole("heading", { name: "登入" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("redirect"), "/e/event-rechao");
  await close();
});

test("a gathering that does not share its count shows none to guests", async () => {
  const state = createBackend();
  state.events[0].roster_show_capacity = false;
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByRole("button", { name: "我要參加" }).waitFor();
  assert.equal(await page.getByLabel("出席人數").count(), 0);
  await close();
});

test("a cancelled or unknown gathering says so", async () => {
  const state = createBackend();
  state.events[0].status = "cancelled";
  const cancelled = await open("/app/e/event-rechao", { user: GUEST, state });
  await cancelled.page.getByText("這場聚會已取消").waitFor();
  assert.equal(await cancelled.page.getByRole("button", { name: "我要參加" }).count(), 0);
  await cancelled.close();

  const missing = await open("/app/e/nope", { user: null });
  await missing.page.getByRole("heading", { name: "找不到這場聚會" }).waitFor();
  await missing.close();
});

test("home lists my gatherings with their counts", async () => {
  const host = await open("/app/");
  const row = host.page.getByRole("link", { name: /週五熱炒/ });
  await row.waitFor();
  assert.match(await row.textContent(), /4 \/ 12 人/);
  assert.match(await host.page.getByRole("link", { name: /市場早餐/ }).textContent(), /2 人/);
  await host.close();

  const guest = await open("/app/", { user: GUEST });
  assert.match(await guest.page.getByRole("link", { name: /市場早餐/ }).textContent(), /已報名/);
  await guest.close();

  const anonymous = await open("/app/", { user: null });
  await anonymous.page.getByRole("link", { name: "發起一場聚會" }).click();
  await anonymous.page.getByRole("heading", { name: "登入" }).waitFor();
  await anonymous.close();
});

test("a gathering page loads in five requests, none of them an auth check", async () => {
  const { page, state, close } = await open("/app/e/event-rechao");
  await page.getByText("張雅婷").waitFor();
  const calls = state.requests.filter((request) => request.includes("/rest/v1/"));
  assert.deepEqual(calls.toSorted(), [
    "GET /rest/v1/event_fields",
    "GET /rest/v1/events",
    "GET /rest/v1/registrations",
    "POST /rest/v1/rpc/event_headcounts",
    "POST /rest/v1/rpc/is_organizer_admin",
  ]);
  assert.equal(state.requests.filter((request) => request.includes("/auth/v1/user")).length, 0);
  await close();
});

test("the static home lists public gatherings and links into the app", async () => {
  const { page, close } = await open("/", { user: null });
  const row = page.getByRole("link", { name: /週五熱炒/ });
  await row.waitFor();
  assert.match(await row.textContent(), /4 \/ 12 人/);
  assert.equal(await row.getAttribute("href"), "/app/e/event-rechao");
  assert.equal(await page.getByRole("link", { name: "發起一場聚會" }).getAttribute("href"), "/app/events/new");
  await close();
});

test("the contact form posts and confirms", async () => {
  const { page, close } = await open("/contact/", { user: null });
  let posted;
  await page.route("**/api/contact", (route) => {
    posted = route.request().postDataJSON();
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });
  await page.getByLabel("名字").fill("阿明");
  await page.getByLabel("電子信箱").fill("ming@example.test");
  await page.getByLabel("合作類型").selectOption("店家或場地方");
  await page.getByLabel("想一起做什麼").fill("想辦一場港邊晚餐");
  await page.getByRole("button", { name: "送出訊息" }).click();
  await page.getByText("收到了，我們會用電子信箱回覆。").waitFor();
  assert.deepEqual(posted, {
    page: "Gather Taiwan Contact",
    name: "阿明",
    email: "ming@example.test",
    phone: "",
    role: "店家或場地方",
    message: "想辦一場港邊晚餐",
  });
  await close();
});

// Every page, at both widths: nothing overflows, and every rendered
// colour and font size is one of the design tokens.
const PAGES = [
  ["/", null],
  ["/gatherings/", null],
  ["/neo-rechao/", null],
  ["/moonlight-bbq/", null],
  ["/contact/", null],
  ["/app/", null],
  ["/app/", HOST],
  ["/app/auth", null],
  ["/app/events/new", HOST],
  ["/app/e/event-rechao", HOST],
  ["/app/e/event-rechao", GUEST],
];
const COLOURS = ["rgb(31, 26, 23)", "rgb(107, 98, 90)", "rgb(221, 213, 198)", "rgb(251, 246, 234)", "rgb(163, 54, 42)"];
const SIZES = ["13px", "16px", "20px", "28px", "44px"];

for (const width of [390, 1440]) {
  test(`every page fits ${width}px and stays on the design tokens`, async () => {
    for (const [path, user] of PAGES) {
      const { page, errors, close } = await open(path, { user, viewport: { width, height: 900 } });
      await page.waitForLoadState("networkidle");
      const report = await page.evaluate(
        ({ colours, sizes }) => {
          const off = new Set();
          for (const node of document.querySelectorAll("body, body *")) {
            if (["SCRIPT", "OPTION"].includes(node.tagName) || node.type === "hidden") continue;
            const style = getComputedStyle(node);
            if (!sizes.includes(style.fontSize)) off.add(`${node.tagName} font-size ${style.fontSize}`);
            for (const property of ["color", "backgroundColor", "borderTopColor"]) {
              const value = style[property];
              if (value !== "rgba(0, 0, 0, 0)" && !colours.includes(value)) off.add(`${node.tagName} ${property} ${value}`);
            }
            if (style.backgroundImage !== "none") off.add(`${node.tagName} background-image`);
            if (style.boxShadow !== "none") off.add(`${node.tagName} box-shadow`);
          }
          return { off: [...off], overflow: document.documentElement.scrollWidth - window.innerWidth };
        },
        { colours: COLOURS, sizes: SIZES },
      );
      assert.deepEqual(report.off, [], `${path} at ${width}px`);
      assert.ok(report.overflow <= 0, `${path} overflows ${width}px by ${report.overflow}px`);
      assert.deepEqual(errors, [], path);
      await close();
    }
  });
}
