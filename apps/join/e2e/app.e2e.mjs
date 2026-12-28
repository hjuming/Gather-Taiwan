// End-to-end checks against the production build, with the database
// replaced by e2e/mock-backend.mjs. Run with `pnpm e2e`.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { createBackend, installBackend, makeEvent, makeRegistration, nextId, GUEST, HOST, ORGANIZER } from "./mock-backend.mjs";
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

/** A time `days` from now, so listed gatherings never age out of the list. */
const inDays = (days, hours = 0) => new Date(Date.now() + (days * 24 + hours) * 3600000).toISOString();

/**
 * `publicEvents` replaces the worker's /app/api/public-events reply: a
 * function returning { status, body } or the string "abort".
 */
async function open(path, { user = HOST, state = createBackend(), viewport = { width: 390, height: 844 }, publicEvents = null } = {}) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await installBackend(page, state, { user });
  await page.route("**/app/api/public-events", (route) => {
    const custom = publicEvents?.();
    if (custom === "abort") return route.abort("connectionreset");
    if (custom) return route.fulfill({ status: custom.status ?? 200, contentType: "application/json", body: JSON.stringify(custom.body) });
    return route.fulfill({
      contentType: "application/json",
      body: JSON.stringify(
        state.events
          .filter((event) => event.slug !== "event-past")
          .map(({ slug, title, starts_at, ends_at, location_name, capacity }) => ({ slug, title, starts_at, ends_at, location_name, capacity, going: 4 })),
      ),
    });
  });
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

// ---------------------------------------------------------------------------
// Review round 1 (PR #5): each test below failed before its fix.
// ---------------------------------------------------------------------------

const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** GUEST is registered for a private gathering they can no longer see. */
function withRevokedInvite(state = createBackend()) {
  const secret = makeEvent({ slug: "event-secret", title: "私房晚餐", visibility: "private", starts_at: state.events[0].starts_at, ends_at: state.events[0].ends_at });
  state.events.push(secret);
  state.registrations.push(makeRegistration(secret, { user_id: GUEST.id, display_name_snapshot: GUEST.name }));
  state.hidden.add(`${GUEST.id}:${secret.id}`);
  return { state, secret };
}

for (const width of [390, 1440]) {
  test(`P1-01 home survives a registration whose gathering is no longer visible (${width}px)`, async () => {
    // Only the invisible one: the page renders, lists nothing, leaks nothing.
    const only = withRevokedInvite();
    only.state.registrations = only.state.registrations.filter((row) => row.user_id !== GUEST.id || row.event_id === only.secret.id);
    const alone = await open("/app/", { user: GUEST, state: only.state, viewport: { width, height: 900 } });
    await alone.page.getByRole("heading", { name: "我的聚會" }).waitFor();
    await alone.page.waitForLoadState("networkidle");
    assert.equal(await alone.page.getByRole("alert").count(), 0);
    assert.equal(await alone.page.getByText("私房晚餐").count(), 0);
    assert.deepEqual(alone.errors, []);
    await alone.close();

    // Mixed with a visible one: the visible one is still listed.
    const mixed = withRevokedInvite();
    const { page, state, errors, close } = await open("/app/", { user: GUEST, state: mixed.state, viewport: { width, height: 900 } });
    await page.getByRole("link", { name: /市場早餐/ }).waitFor();
    assert.equal(await page.getByText("私房晚餐").count(), 0);
    assert.equal(await page.getByRole("alert").count(), 0);

    // Access returns: after a refresh the gathering is listed again.
    state.hidden.clear();
    await page.reload();
    await page.getByRole("link", { name: /私房晚餐/ }).waitFor();
    await page.getByRole("link", { name: /市場早餐/ }).waitFor();

    // And revoked again while signed in: a refresh drops it without an error.
    state.hidden.add(`${GUEST.id}:${mixed.secret.id}`);
    await page.reload();
    await page.getByRole("link", { name: /市場早餐/ }).waitFor();
    assert.equal(await page.getByText("私房晚餐").count(), 0);
    assert.deepEqual(errors, []);
    await close();
  });
}

test("P1-02 a gathering is created under an identity that may create it, never a staff one", async () => {
  // GUEST is staff of the host's organizer (older row) and owns their own.
  const state = createBackend();
  const own = nextId();
  state.organizers.push({ id: own, slug: "xiaomei", display_name: "小美的局", owner: GUEST.id });
  state.memberships.push({ organizer_id: ORGANIZER, user_id: GUEST.id, role: "staff", created_at: "2025-01-01T00:00:00Z" });
  const { page, close } = await open("/app/events/new", { user: GUEST, state });
  await page.getByLabel("名稱").fill("員工也能辦自己的局");
  await page.getByLabel("地點", { exact: true }).fill("巷口");
  assert.equal(await page.getByLabel("主辦身分").count(), 0, "one usable identity needs no question");
  await page.getByRole("button", { name: "建立聚會" }).click();
  await page.getByRole("heading", { name: "員工也能辦自己的局" }).waitFor();
  assert.equal(state.events.at(-1).organizer_id, own);
  await close();
});

test("P1-02 with several usable identities the host has to pick one", async () => {
  const state = createBackend();
  const second = nextId();
  state.organizers.push({ id: second, slug: "club", display_name: "熱炒同好會", owner: "someone-else" });
  state.memberships.push({ organizer_id: second, user_id: HOST.id, role: "admin", created_at: "2026-02-01T00:00:00Z" });
  const { page, close } = await open("/app/events/new", { state });
  await page.getByLabel("名稱").fill("同好會聚餐");
  await page.getByLabel("地點", { exact: true }).fill("巷口");
  const identity = page.getByLabel("主辦身分");
  await identity.waitFor();
  assert.equal(await identity.inputValue(), "", "nothing is preselected");
  await page.getByRole("button", { name: "建立聚會" }).click();
  assert.equal(state.events.length, 3, "cannot submit without choosing");
  await identity.selectOption({ label: "熱炒同好會" });
  await page.getByRole("button", { name: "建立聚會" }).click();
  await page.getByRole("heading", { name: "同好會聚餐" }).waitFor();
  assert.equal(state.events.at(-1).organizer_id, second);
  await close();
});

test("P1-02 a first-time host gets their own identity; a failed lookup blocks creation until retried", async () => {
  const state = createBackend();
  state.faults.push({ on: "GET /rest/v1/organizer_members", times: 99, kind: "status" });
  const { page, close } = await open("/app/events/new", { user: GUEST, state });
  await page.getByLabel("名稱").fill("第一次辦");
  await page.getByLabel("地點", { exact: true }).fill("巷口");
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByRole("button", { name: "建立聚會" }).isDisabled(), true);
  state.faults.length = 0;
  await page.getByRole("button", { name: "重試" }).click();
  await page.getByRole("button", { name: "建立聚會" }).click();
  await page.getByRole("heading", { name: "第一次辦" }).waitFor();
  assert.equal(state.organizers.at(-1).owner, GUEST.id);
  assert.equal(state.events.at(-1).organizer_id, state.organizers.at(-1).id);
  assert.equal(await page.getByLabel("名稱").count(), 0);
  await close();
});

test("P1-03 a failed sign-up form load offers a retry instead of an empty page", async () => {
  const state = createBackend();
  state.faults.push({ on: "GET /rest/v1/event_fields", times: 99, kind: "status" });
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByRole("button", { name: "我要參加" }).count(), 0, "no sign-up on incomplete data");
  state.faults.length = 0;
  await page.getByRole("button", { name: "重試" }).click();
  await page.getByRole("button", { name: "我要參加" }).waitFor();
  assert.equal(await page.getByRole("alert").count(), 0);
  await close();
});

test("P1-03 a sign-up that went through is not asked for again when the read-back fails", async () => {
  const state = createBackend();
  state.fields.push({ id: nextId(), event_id: state.events[0].id, field_key: "diet", label: "飲食禁忌", field_type: "short_text", is_required: true, options: null, position: 1 });
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByLabel("飲食禁忌").fill("不吃牛");
  // The registration lands; every read after it fails.
  state.faults.push({ on: "GET /rest/v1/registrations", times: 99, kind: "status" });
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("讀不到最新狀態。").waitFor();
  assert.equal(await page.getByRole("button", { name: "我要參加" }).count(), 0, "no second sign-up while the outcome is unknown");
  state.faults.length = 0;
  await page.getByRole("button", { name: "重試" }).click();
  await page.getByText("你已報名").waitFor();
  assert.equal(state.registrations.filter((row) => row.user_id === GUEST.id && row.event_id === state.events[0].id).length, 1);
  assert.deepEqual(state.answers.map((answer) => answer.value), ["不吃牛"]);
  await close();
});

test("P1-03 a sign-up whose response is lost is looked up, and a failed one keeps the answers", async () => {
  const lostState = createBackend();
  lostState.faults.push({ on: "rpc/register_for_event", times: 1, kind: "lost" });
  const lost = await open("/app/e/event-rechao", { user: GUEST, state: lostState });
  await lost.page.getByRole("button", { name: "我要參加" }).click();
  await lost.page.getByText("你已報名").waitFor();
  assert.equal(await lost.page.getByRole("button", { name: "我要參加" }).count(), 0);
  await lost.close();

  // Never reached the server: answers stay, the same click works again, once.
  const state = createBackend();
  state.fields.push({ id: nextId(), event_id: state.events[0].id, field_key: "diet", label: "飲食禁忌", field_type: "short_text", is_required: true, options: null, position: 1 });
  state.faults.push({ on: "rpc/register_for_event", times: 1, kind: "abort" });
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("請填寫：飲食禁忌").waitFor();
  await page.getByLabel("飲食禁忌").fill("不吃牛");
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByLabel("飲食禁忌").inputValue(), "不吃牛");
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("你已報名").waitFor();
  assert.equal(state.registrations.filter((row) => row.user_id === GUEST.id && row.event_id === state.events[0].id).length, 1);
  await close();
});

test("P1-03 the host's typed guest stays when adding fails", async () => {
  const state = createBackend();
  state.faults.push({ on: "rpc/organizer_add_manual_participant", times: 1, kind: "abort" });
  const { page, close } = await open("/app/e/event-rechao", { state });
  await page.getByLabel("姓名").fill("新朋友");
  await page.getByRole("button", { name: "加入" }).click();
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByLabel("姓名").inputValue(), "新朋友");
  // The outcome is unknown, so the ordinary button is closed; the host
  // confirms the name is missing, and that sends it again.
  assert.equal(await page.getByRole("button", { name: "加入", exact: true }).isDisabled(), true);
  await page.getByRole("button", { name: "不在名單上，再加一次" }).click();
  await page.getByRole("listitem").filter({ hasText: "新朋友" }).waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="姓名"]').value === "");
  assert.equal(state.registrations.filter((row) => row.manual_display_name === "新朋友").length, 1);
  await close();
});

test("P2-02 seats that are offered or awaiting the host count as taken", async () => {
  // 4 confirmed + 1 awaiting the host = 5 held of 5.
  const state = createBackend();
  state.events[0].capacity = 5;
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByRole("button", { name: "排候補" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "我要參加" }).count(), 0);
  assert.equal(await headcount(page).textContent(), "4 / 5");
  await page.getByRole("button", { name: "排候補" }).click();
  await page.getByText("你在候補名單").waitFor();
  await close();
});

test("P2-02 with the count hidden the page does not guess, and shows what the database decided", async () => {
  const state = createBackend();
  state.events[0].capacity = 5;
  state.events[0].roster_show_capacity = false;
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("你在候補名單").waitFor();
  assert.equal(await page.getByLabel("出席人數").count(), 0);
  await close();
});

test("older gatherings keep working: password, age limit, invite-only, host approval, fee", async () => {
  // Private with a password.
  const locked = withRevokedInvite();
  locked.state.registrations = locked.state.registrations.filter((row) => row.event_id !== locked.secret.id);
  locked.state.passwords["event-secret"] = "open-sesame";
  locked.state.hidden.add(`null:${locked.secret.id}`); // signed-out visitors cannot see it either
  const { page, close } = await open("/app/e/event-secret", { user: GUEST, state: locked.state });
  await page.getByRole("heading", { name: "找不到這場聚會" }).waitFor();
  await page.getByLabel("聚會密碼").fill("wrong");
  await page.getByRole("button", { name: "解鎖" }).click();
  await page.getByText("密碼不對。").waitFor();
  await page.getByLabel("聚會密碼").fill("open-sesame");
  await page.getByRole("button", { name: "解鎖" }).click();
  await page.getByRole("heading", { name: "私房晚餐" }).waitFor();
  await close();

  // Signed out: the unlock goes through sign-in and comes back.
  const anonymous = await open("/app/e/event-secret", { user: null, state: locked.state });
  await anonymous.page.getByLabel("聚會密碼").fill("open-sesame");
  await anonymous.page.getByRole("button", { name: "解鎖" }).click();
  await anonymous.page.getByRole("heading", { name: "登入" }).waitFor();
  assert.equal(new URL(anonymous.page.url()).searchParams.get("redirect"), "/e/event-secret");
  await anonymous.close();

  // Age limit and invite-only: stated up front, and the refusal is explained.
  const aged = createBackend();
  aged.events[0].min_age = 18;
  const adult = await open("/app/e/event-rechao", { user: GUEST, state: aged });
  await adult.page.getByText("18 歲以上（無法線上驗證年齡）").waitFor();
  await adult.page.getByRole("button", { name: "我要參加" }).click();
  await adult.page.getByText("這裡無法驗證年齡，報名請聯絡主辦人。").waitFor();
  await adult.close();

  const invited = createBackend();
  invited.events[0].invite_only = true;
  const outsider = await open("/app/e/event-rechao", { user: GUEST, state: invited });
  await outsider.page.getByText("僅限受邀").waitFor();
  await outsider.page.getByRole("button", { name: "我要參加" }).click();
  await outsider.page.getByText("這場聚會僅限受邀者。").waitFor();
  await outsider.close();

  // Host approval: the guest waits, the host confirms.
  const approval = createBackend();
  approval.events[0].confirmation_mode = "organizer_confirmed";
  const waiting = await open("/app/e/event-rechao", { user: GUEST, state: approval });
  await waiting.page.getByRole("button", { name: "我要參加" }).click();
  await waiting.page.getByText("等主辦確認中").waitFor();
  await waiting.close();
  const host = await open("/app/e/event-rechao", { state: approval });
  await host.page.getByText("待確認 2").waitFor();
  await host.page.getByRole("listitem").filter({ hasText: GUEST.name }).getByRole("button", { name: "確認" }).click();
  await host.page.getByText("待確認 1").waitFor();
  await host.close();

  // Fee: a confirmed guest can declare payment, once.
  const paid = createBackend();
  paid.events[0].payment_instructions = "現場付現";
  const payer = await open("/app/e/event-rechao", { user: GUEST, state: paid });
  await payer.page.getByText("每人 NT$").waitFor();
  await payer.page.getByRole("button", { name: "我要參加" }).click();
  await payer.page.getByRole("button", { name: "我已付款" }).click();
  await payer.page.getByRole("button", { name: "我已付款" }).waitFor({ state: "detached" });
  assert.ok(paid.registrations.find((row) => row.user_id === GUEST.id && row.event_id === paid.events[0].id).payment_declared_at);
  await payer.close();
});

test("refresh and back keep the gathering page correct", async () => {
  const { page, close } = await open("/app/", { user: GUEST });
  await page.getByRole("link", { name: /市場早餐/ }).click();
  await page.getByText("你已報名").waitFor();
  await page.reload();
  await page.getByText("你已報名").waitFor();
  await page.goBack();
  await page.getByRole("heading", { name: "我的聚會" }).waitFor();
  await page.getByRole("link", { name: /市場早餐/ }).waitFor();
  await close();
});

test("P1-04 the public list tells 'none' from 'could not load', and can retry", async () => {
  let reply = () => "abort";
  const { page, close } = await open("/", { user: null, publicEvents: () => reply() });
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByRole("heading", { name: "正在相招" }).isVisible(), true);
  // An unknown count is not shown as a number.
  reply = () => ({ body: [{ slug: "a", title: "港邊晚餐", starts_at: inDays(8, 0), ends_at: inDays(8, 3), location_name: "正濱漁港", capacity: 8, going: null }] });
  await page.getByRole("button", { name: "重試" }).click();
  const row = page.getByRole("link", { name: /港邊晚餐/ });
  await row.waitFor();
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.doesNotMatch(await row.textContent(), /人$/);
  await close();

  for (const status of [502, 500]) {
    const failed = await open("/gatherings/", { user: null, publicEvents: () => ({ status, body: { error: "public_events_unavailable" } }) });
    await failed.page.getByRole("alert").waitFor();
    await failed.close();
  }

  const none = await open("/", { user: null, publicEvents: () => ({ body: [] }) });
  await none.page.waitForLoadState("networkidle");
  assert.equal(await none.page.getByRole("heading", { name: "正在相招" }).isVisible(), false);
  assert.equal(await none.page.getByRole("alert").count(), 0);
  await none.close();
});

test("P2-03 the contact form hides what was typed once sent, and keeps it when sending fails", async () => {
  const { page, close } = await open("/contact/", { user: null });
  let posts = 0;
  let release;
  let reply = { status: 500, body: { ok: false, error: "寄送失敗，請稍後再試。" } };
  await page.route("**/api/contact", async (route) => {
    posts += 1;
    await new Promise((resolve) => { release = resolve; });
    return route.fulfill({ status: reply.status, contentType: "application/json", body: JSON.stringify(reply.body) });
  });
  await page.getByLabel("名字").fill("阿明");
  await page.getByLabel("電子信箱").fill("ming@example.test");
  await page.getByLabel("合作類型").selectOption("店家或場地方");
  await page.getByLabel("想一起做什麼").fill("想辦一場港邊晚餐");
  const submit = page.locator("[data-contact-form] [type=submit]");

  // Sending: the button says so and a second submit does nothing.
  await submit.click();
  await page.getByRole("button", { name: "送出中" }).waitFor();
  assert.equal(await submit.isDisabled(), true);
  await page.locator("[data-contact-form]").evaluate((form) => form.requestSubmit());
  release();

  // Failed: message shown, everything typed still there, button usable again.
  await page.getByRole("alert").waitFor();
  assert.equal(await page.getByLabel("名字").inputValue(), "阿明");
  assert.equal(await page.getByLabel("想一起做什麼").inputValue(), "想辦一場港邊晚餐");
  assert.equal(await submit.isDisabled(), false);
  assert.equal(await submit.textContent(), "送出訊息");
  assert.equal(posts, 1);

  // Sent: the form and the personal details in it are gone from the page.
  reply = { status: 200, body: { ok: true } };
  await submit.click();
  await page.getByRole("button", { name: "送出中" }).waitFor();
  release();
  await page.getByText("收到了，我們會用電子信箱回覆。").waitFor();
  assert.equal(await page.locator("[data-contact-form]").isVisible(), false);
  assert.equal(await page.getByText("ming@example.test").count(), 0);
  assert.equal(await page.getByLabel("電子信箱").inputValue(), "");
  assert.equal(posts, 2);
  await close();
});

// ---------------------------------------------------------------------------
// Review round 2 (PR #5 at a508e4d): each test below failed before its fix.
// ---------------------------------------------------------------------------

const BOTH = [390, 1440];
const dietField = (state) => ({ id: nextId(), event_id: state.events[0].id, field_key: "diet", label: "飲食禁忌", field_type: "short_text", is_required: true, options: null, position: 1 });
const guestRows = (state, statuses) =>
  state.registrations.filter((row) => row.user_id === GUEST.id && row.event_id === state.events[0].id && (!statuses || statuses.includes(row.status)));

for (const width of BOTH) {
  const viewport = { width, height: 900 };

  test(`R2-A a first-time host who retries a failed creation still has one identity (${width}px)`, async () => {
    const state = createBackend();
    state.faults.push({ on: "POST /rest/v1/events", times: 1, kind: "status" });
    const { page, close } = await open("/app/events/new", { user: GUEST, state, viewport });
    await page.getByLabel("名稱").fill("第一次辦");
    await page.getByLabel("地點", { exact: true }).fill("巷口");
    await page.getByRole("button", { name: "建立聚會" }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByLabel("名稱").inputValue(), "第一次辦", "the form keeps what was typed");
    await page.getByRole("button", { name: "建立聚會" }).click();
    await page.getByRole("heading", { name: "第一次辦" }).waitFor();
    assert.equal(state.organizers.filter((organizer) => organizer.owner === GUEST.id).length, 1);
    assert.equal(state.events.filter((event) => event.title === "第一次辦").length, 1);

    await page.goto(`${origin}/app/events/new`);
    await page.getByLabel("名稱").waitFor();
    await page.waitForLoadState("networkidle");
    assert.equal(await page.getByLabel("主辦身分").count(), 0, "one identity, so nothing to choose");
    await close();
  });

  test(`R2-A a gathering whose creation reply is lost is found, not created twice (${width}px)`, async () => {
    const state = createBackend();
    state.faults.push({ on: "POST /rest/v1/events", times: 1, kind: "lost" });
    const { page, close } = await open("/app/events/new", { state, viewport });
    await page.getByLabel("名稱").fill("回覆遺失的聚會");
    await page.getByLabel("地點", { exact: true }).fill("巷口");
    await page.getByRole("button", { name: "建立聚會" }).click();
    await page.getByRole("heading", { name: "回覆遺失的聚會" }).waitFor();
    assert.equal(state.events.filter((event) => event.title === "回覆遺失的聚會").length, 1);
    await close();

    // Lost, and the look-up fails too: the next click must reuse the same
    // gathering rather than make a second one.
    const blind = createBackend();
    blind.faults.push({ on: "POST /rest/v1/events", times: 1, kind: "lost" }, { on: "GET /rest/v1/events", times: 99, kind: "status" });
    const second = await open("/app/events/new", { state: blind, viewport });
    await second.page.getByLabel("名稱").fill("回覆遺失的聚會");
    await second.page.getByLabel("地點", { exact: true }).fill("巷口");
    await second.page.getByRole("button", { name: "建立聚會" }).click();
    await second.page.getByRole("alert").waitFor();
    blind.faults.length = 0;
    await second.page.getByRole("button", { name: "建立聚會" }).click();
    await second.page.getByRole("heading", { name: "回覆遺失的聚會" }).waitFor();
    assert.equal(blind.events.filter((event) => event.title === "回覆遺失的聚會").length, 1);
    await second.close();
  });

  test(`R2-B a guest add the server never answered must be checked before anything is added again (${width}px)`, async () => {
    const state = createBackend();
    const named = (name) => state.registrations.filter((row) => row.manual_display_name === name && row.status === "confirmed");
    const adds = () => state.requests.filter((request) => request.includes("organizer_add_manual_participant")).length;
    const add = page => page.getByRole("button", { name: "加入", exact: true });
    const onList = (page) => page.getByRole("button", { name: "已在名單上" });
    const addAgain = (page) => page.getByRole("button", { name: "不在名單上，再加一次" });
    state.faults.push({ on: "rpc/organizer_add_manual_participant", times: 1, kind: "lost" });
    const { page, close } = await open("/app/e/event-rechao", { state, viewport });
    await page.getByLabel("姓名").fill("新朋友");
    await page.getByLabel("聯絡方式（選填）").fill("0900");
    await add(page).click();
    // It landed, but the page was not told. It asks, and until answered the
    // ordinary button cannot send anything.
    await page.getByRole("listitem").filter({ hasText: "新朋友" }).waitFor();
    await page.getByText("不確定「新朋友」有沒有加入，請核對名單。").waitFor();
    assert.equal(await add(page).isDisabled(), true, "the ordinary add is closed while unsettled");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, "the question fits the width");
    assert.equal(await page.getByLabel("姓名").inputValue(), "新朋友");
    const sentSoFar = adds();
    await add(page).click({ force: true }).catch(() => {});
    await page.locator("form").first().press("Enter").catch(() => {});
    await page.getByLabel("姓名").press("Enter");
    await page.waitForTimeout(300);
    assert.equal(adds(), sentSoFar, "pressing add or Enter sends nothing");
    assert.equal(named("新朋友").length, 1);

    // The host sees the name on the list: that ends it, with nothing sent.
    await onList(page).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="姓名"]').value === "");
    assert.equal(await page.getByText(/不確定/).count(), 0);
    assert.equal(adds(), sentSoFar);
    assert.equal(named("新朋友").length, 1);

    // A second person of that name is a new action, typed and sent as such.
    await page.getByLabel("姓名").fill("新朋友");
    await add(page).click();
    await page.waitForFunction(() => [...document.querySelectorAll("li")].filter((li) => li.textContent.includes("新朋友")).length === 2);
    assert.equal(named("新朋友").length, 2);
    assert.equal(await page.getByText(/不確定/).count(), 0);

    // No answer and no list: only re-reading is possible.
    state.faults.push({ on: "rpc/organizer_add_manual_participant", times: 1, kind: "lost" }, { on: "GET /rest/v1/registrations", times: 99, kind: "status" });
    await page.getByLabel("姓名").fill("晚到的人");
    await add(page).click();
    await page.getByText("讀不到最新狀態。").waitFor();
    assert.equal(await add(page).isDisabled(), true);
    assert.equal(await onList(page).count(), 0, "nothing to answer until the list is read");
    assert.equal(await addAgain(page).count(), 0);
    state.faults.length = 0;
    await page.getByRole("button", { name: "重試" }).click();
    await page.getByRole("listitem").filter({ hasText: "晚到的人" }).waitFor();
    await page.getByText("不確定「晚到的人」有沒有加入，請核對名單。").waitFor();
    assert.equal(await add(page).isDisabled(), true);
    await onList(page).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="姓名"]').value === "");
    assert.equal(named("晚到的人").length, 1);

    // Never reached the server. The host sees the name is missing and says
    // so; that, and only that, sends it again.
    state.faults.push({ on: "rpc/organizer_add_manual_participant", times: 1, kind: "abort" });
    await page.getByLabel("姓名").fill("沒送出的人");
    await add(page).click();
    await page.getByText("不確定「沒送出的人」有沒有加入，請核對名單。").waitFor();
    assert.equal(named("沒送出的人").length, 0);
    // The next guest can be drafted meanwhile; it is not what gets sent.
    await page.getByLabel("姓名").fill("下一位草稿");
    await addAgain(page).click();
    await page.getByRole("listitem").filter({ hasText: "沒送出的人" }).waitFor();
    await page.waitForFunction(() => !document.body.innerText.includes("不確定"));
    assert.equal(named("沒送出的人").length, 1);
    assert.equal(named("下一位草稿").length, 0);
    assert.equal(await page.getByLabel("姓名").inputValue(), "下一位草稿");
    assert.equal(await add(page).isDisabled(), false);
    await close();
  });

  test(`R3-A a gathering made by an unanswered try is shown, not silently swapped for the edited form (${width}px)`, async () => {
    const state = createBackend();
    state.faults.push({ on: "POST /rest/v1/events", times: 1, kind: "lost" }, { on: "GET /rest/v1/events", times: 99, kind: "status" });
    const { page, close } = await open("/app/events/new", { state, viewport });
    await page.getByLabel("名稱").fill("結果不明的聚會");
    await page.getByLabel("地點", { exact: true }).fill("原地點");
    await page.getByLabel("公開在聚場地圖").check();
    await page.getByRole("button", { name: "建立聚會" }).click();
    // Not known to have failed, so it must not say so.
    await page.getByRole("alert").waitFor();
    const first = await page.getByRole("alert").textContent();
    assert.doesNotMatch(first, /建立失敗/);
    assert.match(first, /不確定/);

    state.faults.length = 0;
    await page.getByLabel("地點", { exact: true }).fill("新地點");
    await page.getByLabel("公開在聚場地圖").uncheck();
    await page.getByRole("button", { name: "建立聚會" }).click();
    // Stays on the form, says what exists and that the edits were not applied.
    const notice = page.getByRole("alert").filter({ hasText: "已經建立" });
    await notice.waitFor();
    assert.match(await notice.textContent(), /公開在聚場地圖/);
    assert.match(await notice.textContent(), /沒有套用/);
    assert.match(page.url(), /\/app\/events\/new$/);
    assert.equal(await page.getByLabel("地點", { exact: true }).inputValue(), "新地點");
    assert.equal(await page.getByLabel("公開在聚場地圖").isChecked(), false);
    const made = state.events.filter((event) => event.title === "結果不明的聚會");
    assert.equal(made.length, 1);
    assert.deepEqual([made[0].visibility, made[0].location_name], ["public", "原地點"]);

    // Asking again changes nothing; the link goes to what was made.
    await page.getByRole("button", { name: "建立聚會" }).click();
    await notice.waitFor();
    assert.equal(state.events.filter((event) => event.title === "結果不明的聚會").length, 1);
    await notice.getByRole("link").click();
    await page.getByRole("heading", { name: "結果不明的聚會" }).waitFor();
    await close();

    // An unlisted original is described as such.
    const quiet = createBackend();
    quiet.faults.push({ on: "POST /rest/v1/events", times: 1, kind: "lost" }, { on: "GET /rest/v1/events", times: 99, kind: "status" });
    const other = await open("/app/events/new", { state: quiet, viewport });
    await other.page.getByLabel("名稱").fill("沒公開的聚會");
    await other.page.getByLabel("地點", { exact: true }).fill("原地點");
    await other.page.getByRole("button", { name: "建立聚會" }).click();
    await other.page.getByRole("alert").waitFor();
    quiet.faults.length = 0;
    await other.page.getByLabel("公開在聚場地圖").check();
    await other.page.getByRole("button", { name: "建立聚會" }).click();
    await other.page.getByRole("alert").filter({ hasText: "已經建立（未公開）" }).waitFor();
    assert.equal(quiet.events.find((event) => event.title === "沒公開的聚會").visibility, "unlisted");
    await other.close();
  });

  test(`R3-B another page's same-named guest is not taken for this page's failed add (${width}px)`, async () => {
    const state = createBackend();
    const named = (name) => state.registrations.filter((row) => row.manual_display_name === name && row.status === "confirmed");
    const { page, close } = await open("/app/e/event-rechao", { state, viewport });
    await page.getByLabel("姓名").fill("陳小華");
    // Meanwhile another page adds a different person of the same name.
    state.registrations.push(makeRegistration(state.events[0], { manual_display_name: "陳小華", added_by_user_id: HOST.id }));
    state.faults.push({ on: "rpc/organizer_add_manual_participant", times: 1, kind: "abort" });
    await page.getByRole("button", { name: "加入" }).click();
    await page.getByText("不確定「陳小華」有沒有加入，請核對名單。").waitFor();
    assert.equal(await page.getByLabel("姓名").inputValue(), "陳小華", "the name stays for the host to check");
    assert.equal(named("陳小華").length, 1);
    // The one on the list is somebody else's: this page's guest is added only on saying so.
    assert.equal(await page.getByRole("button", { name: "加入", exact: true }).isDisabled(), true);
    await page.getByRole("button", { name: "不在名單上，再加一次" }).click();
    await page.waitForFunction(() => [...document.querySelectorAll("li")].filter((li) => li.textContent.includes("陳小華")).length === 2);
    assert.equal(named("陳小華").length, 2);
    await close();
  });

  test(`R3-B what is typed while the list reloads after an add is kept (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/e/event-rechao", { state, viewport });
    await page.getByLabel("姓名").fill("第一位");
    await page.getByLabel("聯絡方式（選填）").fill("0911");
    state.faults.push({ on: "GET /rest/v1/registrations", times: 1, kind: "slow", ms: 1700 });
    await page.getByRole("button", { name: "加入" }).click();
    await page.waitForTimeout(400);
    await page.getByLabel("姓名").fill("下一位");
    await page.getByLabel("聯絡方式（選填）").fill("0922");
    await page.getByRole("listitem").filter({ hasText: "第一位" }).waitFor();
    await page.getByRole("button", { name: "加入" }).and(page.locator(":enabled")).waitFor();
    assert.equal(await page.getByLabel("姓名").inputValue(), "下一位");
    assert.equal(await page.getByLabel("聯絡方式（選填）").inputValue(), "0922");
    assert.equal(state.registrations.filter((row) => row.manual_display_name === "第一位").length, 1);
    await close();
  });

  test(`R2-C a sign-up cancelled elsewhere can be made again from the stale page (${width}px)`, async () => {
    // Signed up fine; every read-back fails; meanwhile cancelled in another tab.
    const state = createBackend();
    const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state, viewport });
    await page.getByRole("button", { name: "我要參加" }).waitFor();
    state.faults.push({ on: "GET /rest/v1/registrations", times: 99, kind: "status" });
    await page.getByRole("button", { name: "我要參加" }).click();
    await page.getByText("讀不到最新狀態。").waitFor();
    guestRows(state, ["confirmed"])[0].status = "cancelled";
    state.faults.length = 0;
    await page.getByRole("button", { name: "重試" }).click();
    await page.getByRole("button", { name: "我要參加" }).click();
    await page.getByText("你已報名").waitFor();
    assert.equal(guestRows(state, ["confirmed"]).length, 1);
    assert.equal(guestRows(state).length, 2, "the cancelled row stays, a new one is made");
    await close();

    // Same, but the sign-up's own reply was lost, so the page still holds
    // the old key when the retry is clicked.
    const lost = createBackend();
    const other = await open("/app/e/event-rechao", { user: GUEST, state: lost, viewport });
    await other.page.getByRole("button", { name: "我要參加" }).waitFor();
    lost.faults.push({ on: "rpc/register_for_event", times: 1, kind: "lost" }, { on: "GET /rest/v1/registrations", times: 99, kind: "status" });
    await other.page.getByRole("button", { name: "我要參加" }).click();
    await other.page.getByText("讀不到最新狀態。").waitFor();
    guestRows(lost, ["confirmed"])[0].status = "cancelled";
    lost.faults.length = 0;
    await other.page.getByRole("button", { name: "重試" }).click();
    await other.page.getByRole("button", { name: "我要參加" }).click();
    await other.page.getByText("你已報名").waitFor();
    assert.equal(guestRows(lost, ["confirmed"]).length, 1);
    await other.close();
  });
}

test("R2-C an unconfirmed sign-up sent again does not make a second registration", async () => {
  const state = createBackend();
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByRole("button", { name: "我要參加" }).waitFor();
  state.faults.push({ on: "rpc/register_for_event", times: 1, kind: "lost" }, { on: "GET /rest/v1/registrations", times: 99, kind: "status" });
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("讀不到最新狀態。").waitFor();
  state.faults.length = 0;
  await page.getByRole("button", { name: "重試" }).click();
  await page.getByText("你已報名").waitFor();
  assert.equal(guestRows(state).length, 1);
  await close();
});

test("R2-A identities with the same name can be told apart", async () => {
  const state = createBackend();
  const twin = nextId();
  state.organizers.push({ id: twin, slug: "aming-2", display_name: HOST.name, owner: "someone-else" });
  state.memberships.push({ organizer_id: twin, user_id: HOST.id, role: "admin", created_at: "2026-02-01T00:00:00Z" });
  const { page, close } = await open("/app/events/new", { state });
  await page.getByLabel("主辦身分").waitFor();
  const options = await page.getByLabel("主辦身分").locator("option:not([disabled])").allTextContents();
  assert.equal(options.length, 2);
  assert.equal(new Set(options).size, 2, `options must differ: ${options.join(" / ")}`);
  await close();
});

test("R2-D a blank answer to a required question is not sent as an answer", async () => {
  const state = createBackend();
  state.fields.push(dietField(state));
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByLabel("飲食禁忌").fill("   ");
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("請填寫：飲食禁忌").waitFor();
  assert.equal(guestRows(state).length, 0);
  assert.equal(state.requests.filter((request) => request.includes("register_for_event")).length, 0);
  await close();
});

test("R2-E a run-out offer does not make the page promise the waitlist", async () => {
  // 3 seats: 2 confirmed, 1 offer that ran out an hour ago, nobody waiting.
  const freeable = () => {
    const state = createBackend();
    const event = state.events[1];
    event.capacity = 3;
    state.registrations.push(makeRegistration(event, { user_id: nextId(), status: "offered", offer_expires_at: new Date(Date.now() - 3600000).toISOString() }));
    return { state, event };
  };
  const free = freeable();
  free.state.registrations = free.state.registrations.filter((row) => row.user_id !== GUEST.id);
  free.state.registrations.push(makeRegistration(free.event, { manual_display_name: "王小明" }));
  const { page, close } = await open("/app/e/event-breakfast", { user: GUEST, state: free.state });
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("你已報名").waitFor();
  await close();

  // Same, but someone is waiting: the freed seat is theirs, so it is full.
  const taken = freeable();
  taken.state.registrations = taken.state.registrations.filter((row) => row.user_id !== GUEST.id);
  taken.state.registrations.push(
    makeRegistration(taken.event, { manual_display_name: "王小明" }),
    makeRegistration(taken.event, { user_id: nextId(), status: "waitlisted" }),
  );
  const queued = await open("/app/e/event-breakfast", { user: GUEST, state: taken.state });
  await queued.page.getByRole("button", { name: "排候補" }).click();
  await queued.page.getByText("你在候補名單").waitFor();
  await queued.close();
});

test("R2-F a listed gathering leaves the public list when its sign-up closes", async () => {
  // Times are set when the page asks, so page start-up does not eat into them.
  const later = new Date(Date.now() + 86400000).toISOString();
  const row = (slug, title, closesIn) => ({ slug, title, starts_at: later, ends_at: later, closes_at: new Date(Date.now() + closesIn).toISOString(), location_name: "巷口", capacity: 8, going: 1 });
  for (const path of ["/", "/gatherings/"]) {
    const { page, close } = await open(path, {
      user: null,
      publicEvents: () => ({ body: [row("past", "早就截止", -1000), row("soon", "快截止了", 3000), row("open", "還能報名", 86400000)] }),
    });
    // In the reply but already closed (a cached reply): never drawn.
    await page.getByRole("link", { name: /快截止了/ }).waitFor();
    assert.equal(await page.getByRole("link", { name: /早就截止/ }).count(), 0);
    // Closes while the page is open: taken off without a reload.
    await page.getByRole("link", { name: /快截止了/ }).waitFor({ state: "detached", timeout: 8000 });
    await page.getByRole("link", { name: /還能報名/ }).waitFor();
    await close();
  }

  // The last one closes: the section goes with it.
  const { page, close } = await open("/", { user: null, publicEvents: () => ({ body: [row("soon", "快截止了", 3000)] }) });
  await page.getByRole("heading", { name: "正在相招" }).waitFor();
  await page.getByRole("heading", { name: "正在相招" }).waitFor({ state: "hidden", timeout: 8000 });
  await close();
});

test("R2-G the contact form refuses a message the mail would cut, and locks while sending", async () => {
  const { page, close } = await open("/contact/", { user: null });
  const posts = [];
  let release;
  await page.route("**/api/contact", async (route) => {
    posts.push(route.request().postDataJSON());
    await new Promise((resolve) => { release = resolve; });
    return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ ok: false, error: "寄送失敗" }) });
  });
  const send = page.locator("[data-contact-form] [type=submit]");
  await page.getByLabel("名字").fill("阿明");
  await page.getByLabel("電子信箱").fill("ming@example.test");
  await page.getByLabel("合作類型").selectOption("店家或場地方");

  // One character over what the mail keeps: said so, nothing sent, nothing cut.
  await page.getByLabel("想一起做什麼").fill("字".repeat(1801));
  await send.click();
  assert.match(await page.getByRole("alert").textContent(), /想一起做什麼.*1800.*1801/);
  assert.equal(posts.length, 0);
  assert.equal((await page.getByLabel("想一起做什麼").inputValue()).length, 1801);

  // Exactly the limit goes out whole, and cannot be edited on the way.
  await page.getByLabel("想一起做什麼").fill("字".repeat(1800));
  await send.click();
  await page.getByRole("button", { name: "送出中" }).waitFor();
  for (const label of ["名字", "電子信箱", "電話或 LINE（選填）", "合作類型", "想一起做什麼"]) {
    assert.equal(await page.getByLabel(label).isDisabled(), true, `${label} is locked while sending`);
  }
  assert.equal(posts.length, 1);
  assert.equal(posts[0].message, "字".repeat(1800));
  assert.deepEqual([posts[0].name, posts[0].email, posts[0].role, posts[0].page], ["阿明", "ming@example.test", "店家或場地方", "Gather Taiwan Contact"]);

  // Failed: unlocked, and everything typed is still there.
  release();
  await page.getByText("寄送失敗").waitFor();
  assert.equal(await page.getByLabel("想一起做什麼").isDisabled(), false);
  assert.equal((await page.getByLabel("想一起做什麼").inputValue()).length, 1800);
  assert.equal(await page.getByLabel("名字").inputValue(), "阿明");
  await close();
});

// ---------------------------------------------------------------------------
// Owner rulings of 2026-12-28 (items 4 and 5).
// ---------------------------------------------------------------------------

test("O4 the same sign-up arriving twice shows the registration it made, without a second one", async () => {
  // This request lost the race: the database says 23505 and the twin made the registration.
  const state = createBackend();
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByRole("button", { name: "我要參加" }).waitFor();
  state.faults.push({ on: "rpc/register_for_event", times: 1, kind: "conflict-after" });
  await page.getByRole("button", { name: "我要參加" }).click();
  await page.getByText("你已報名").waitFor();
  assert.equal(await page.getByRole("alert").count(), 0);
  assert.equal(guestRows(state).length, 1);
  await close();

  // 23505 but no registration to be found: say it is not confirmed, and
  // let the same request be sent again rather than make another.
  const none = createBackend();
  const other = await open("/app/e/event-rechao", { user: GUEST, state: none });
  await other.page.getByRole("button", { name: "我要參加" }).waitFor();
  none.faults.push({ on: "rpc/register_for_event", times: 1, kind: "conflict" });
  await other.page.getByRole("button", { name: "我要參加" }).click();
  await other.page.getByText("報名還沒確認，請再按一次。").waitFor();
  assert.equal(guestRows(none).length, 0);
  await other.page.getByRole("button", { name: "我要參加" }).click();
  await other.page.getByText("你已報名").waitFor();
  assert.equal(guestRows(none).length, 1);
  const keys = none.requests.filter((request) => request.includes("register_for_event"));
  assert.equal(keys.length, 2);
  await other.close();
});

for (const width of [390, 1440]) {
  test(`O4 a late read never leaves "registered" and "unconfirmed" on screen together (${width}px)`, async () => {
    // The sign-up landed and was answered 23505; the first read afterwards
    // is from before it, later reads show it.
    const state = createBackend();
    const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state, viewport: { width, height: 900 } });
    await page.getByRole("button", { name: "我要參加" }).waitFor();
    state.faults.push({ on: "rpc/register_for_event", times: 1, kind: "conflict-after" }, { on: "GET /rest/v1/registrations", times: 1, kind: "empty" });
    await page.getByRole("button", { name: "我要參加" }).click();
    await page.waitForFunction(() => /你已報名|報名還沒確認/.test(document.body.innerText));
    const both = () => page.evaluate(() => document.body.innerText.includes("你已報名") && document.body.innerText.includes("報名還沒確認"));
    assert.equal(await both(), false);
    // Whatever the page showed first, pressing on ends at one registration.
    if (await page.getByRole("button", { name: "我要參加" }).count()) await page.getByRole("button", { name: "我要參加" }).click();
    await page.getByText("你已報名").waitFor();
    assert.equal(await both(), false);
    assert.equal(await page.getByText("報名還沒確認").count(), 0);
    assert.equal(guestRows(state).length, 1);
    await close();
  });

  test(`O4 "unconfirmed" is said only after a finished read found nothing, and never lingers (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state, viewport: { width, height: 900 } });
    await page.getByRole("button", { name: "我要參加" }).waitFor();
    state.faults.push({ on: "rpc/register_for_event", times: 1, kind: "conflict-after" }, { on: "GET /rest/v1/registrations", times: 1, kind: "slow", ms: 1800 });
    await page.getByRole("button", { name: "我要參加" }).click();
    // While the read is still out, nothing is claimed either way.
    for (const wait of [450, 450, 450]) {
      await page.waitForTimeout(wait);
      assert.equal(await page.getByText("報名還沒確認").count(), 0, "no verdict before the read is back");
    }
    await page.getByText("你已報名").waitFor();
    assert.equal(await page.getByText("報名還沒確認").count(), 0);
    // Cancelling afterwards must not bring the old sentence back.
    await page.getByRole("button", { name: "取消報名" }).click();
    await page.getByRole("button", { name: "我要參加" }).waitFor();
    assert.equal(guestRows(state, ["cancelled"]).length, 1);
    assert.equal(await page.getByText("報名還沒確認").count(), 0);
    assert.equal(await page.getByRole("alert").count(), 0);
    // And signing up again works, as a new registration.
    await page.getByRole("button", { name: "我要參加" }).click();
    await page.getByText("你已報名").waitFor();
    assert.equal(guestRows(state, ["confirmed"]).length, 1);
    await close();
  });

  test(`O3 releasing from a page that is behind does not remove a guest confirmed meanwhile (${width}px)`, async () => {
    const state = createBackend();
    const held = makeRegistration(state.events[0], { manual_display_name: "等位的人", status: "pending_organizer_confirmation", added_by_user_id: HOST.id });
    state.registrations.push(held);
    const { page, close } = await open("/app/e/event-rechao", { state, viewport: { width, height: 900 } });
    page.on("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "釋出等位的人" }).waitFor();
    held.status = "confirmed"; // confirmed from another page
    await page.getByRole("button", { name: "釋出等位的人" }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(held.status, "confirmed", "the guest is still on the list");
    // The list has been read again: the entry is an ordinary guest now.
    await page.getByRole("button", { name: "移除等位的人" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "釋出等位的人" }).count(), 0);
    await close();
  });

  test(`O3 a waiting entry without an account gets its seat held for the host to confirm or release (${width}px)`, async () => {
    const lineUp = () => {
      const state = createBackend();
      const event = state.events[0];
      // Full: 4 confirmed + 1 awaiting the host. 等位的人 (added by the host) waits, then 小美.
      event.capacity = 5;
      state.registrations.push(
        makeRegistration(event, { manual_display_name: "等位的人", status: "waitlisted", waitlisted_at: new Date(Date.now() - 2000).toISOString(), added_by_user_id: HOST.id }),
        makeRegistration(event, { user_id: GUEST.id, display_name_snapshot: GUEST.name, status: "waitlisted", waitlisted_at: new Date(Date.now() - 1000).toISOString() }),
      );
      return state;
    };
    const item = (page, name) => page.getByRole("listitem").filter({ hasText: name });
    const viewport = { width, height: 900 };

    // The host removes a seated guest: the seat is held, not counted as attending.
    const kept = lineUp();
    const { page, close } = await open("/app/e/event-rechao", { state: kept, viewport });
    page.on("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "移除王小明" }).click();
    await item(page, "等位的人").getByText("待確認").waitFor();
    assert.equal(await headcount(page).textContent(), "3 / 5");
    await item(page, "小美").getByText("候補").waitFor();
    assert.equal(await item(page, "等位的人").getByRole("button", { name: "婉拒" }).count(), 0);
    // Option 1: confirm.
    await item(page, "等位的人").getByRole("button", { name: "確認" }).click();
    await page.waitForFunction(() => document.querySelector('[aria-label="出席人數"] strong').textContent === "4 / 5");
    assert.equal(kept.registrations.find((row) => row.manual_display_name === "等位的人").status, "confirmed");
    assert.equal(kept.registrations.find((row) => row.user_id === GUEST.id && row.event_id === kept.events[0].id).status, "waitlisted");
    await close();

    // Option 2: release. The next in line is offered the seat.
    const released = lineUp();
    const second = await open("/app/e/event-rechao", { state: released, viewport });
    second.page.on("dialog", (dialog) => dialog.accept());
    await second.page.getByRole("button", { name: "移除王小明" }).click();
    await item(second.page, "等位的人").getByText("待確認").waitFor();
    await second.page.getByRole("button", { name: "釋出等位的人" }).click();
    await item(second.page, "小美").getByText("等對方回覆").waitFor();
    assert.equal(await item(second.page, "等位的人").count(), 0);
    assert.equal(released.registrations.find((row) => row.manual_display_name === "等位的人").status, "removed_by_organizer");
    assert.equal(await second.page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await second.close();
  });
}

for (const width of [390, 1440]) {
  test(`O5 a gathering that is still loading says so, with no count and no buttons (${width}px)`, async () => {
    const viewport = { width, height: 900 };
    const quiet = async (page) => {
      assert.equal(await page.getByLabel("出席人數").count(), 0, "no count is guessed");
      assert.equal(await page.getByRole("button", { name: /我要參加|排候補|取消報名|加入/ }).count(), 0, "no action is offered");
    };

    // Nothing is known yet.
    const state = createBackend();
    state.faults.push({ on: "GET /rest/v1/events", times: 1, kind: "slow", ms: 2500 });
    const { page, close } = await open("/app/e/event-rechao", { state, viewport });
    await page.getByRole("status").filter({ hasText: "正在讀取聚會" }).waitFor({ timeout: 1500 });
    await quiet(page);
    await page.getByLabel("出席人數").waitFor();
    assert.equal(await page.getByRole("status").count(), 0);
    await close();

    // The gathering is known, who is coming is not: show what there is.
    const slow = createBackend();
    slow.faults.push({ on: "GET /rest/v1/registrations", times: 1, kind: "slow", ms: 2500 });
    const second = await open("/app/e/event-rechao", { user: GUEST, state: slow, viewport });
    await second.page.getByRole("heading", { name: "週五熱炒" }).waitFor({ timeout: 1500 });
    await second.page.getByRole("status").filter({ hasText: "正在讀取聚會" }).waitFor({ timeout: 1500 });
    await quiet(second.page);
    await second.page.getByRole("button", { name: "我要參加" }).waitFor();
    assert.equal(await second.page.getByRole("status").count(), 0);
    await second.close();
  });
}

// Long titles, at every width: unbroken Latin, a URL, long Chinese, mixed.
const LONG_TITLES = [
  "A".repeat(60),
  "https://example.test/a/very/long/path/that/does/not/break/anywhere/at/all/index.html",
  "一場名字非常非常非常非常非常非常非常非常非常非常非常非常非常非常非常長的聚會",
  `${"週五".repeat(8)}${"Supercalifragilistic".repeat(3)}熱炒局`,
];
const WIDTHS = [320, 375, 390, 768, 1440];

test("P2-04 long titles never widen the page", async () => {
  for (const width of WIDTHS) {
    for (const title of LONG_TITLES) {
      const viewport = { width, height: 900 };
      const listed = await open("/", {
        user: null,
        viewport,
        publicEvents: () => ({ body: [{ slug: "long", title, starts_at: inDays(8, 0), ends_at: inDays(8, 3), location_name: title, capacity: 8, going: 3 }] }),
      });
      await listed.page.getByRole("link", { name: /3 \/ 8 人/ }).waitFor();
      assert.ok((await overflow(listed.page)) <= 0, `static list, ${width}px, ${title.slice(0, 12)}`);
      await listed.close();

      const state = createBackend();
      state.events[0].title = title;
      state.events[0].location_name = title;
      state.registrations[1].manual_display_name = title;
      state.registrations[1].manual_contact = title;
      for (const path of ["/app/", "/app/e/event-rechao"]) {
        const { page, close } = await open(path, { state, viewport });
        await page.getByText(title).first().waitFor();
        await page.waitForLoadState("networkidle");
        assert.ok((await overflow(page)) <= 0, `${path}, ${width}px, ${title.slice(0, 12)}`);
        await close();
      }
    }
  }
});

// Every page, at every width: nothing overflows, and every rendered colour
// and font size is one of the design tokens.
const legacy = () => {
  const state = createBackend();
  Object.assign(state.events[0], { min_age: 18, invite_only: true, confirmation_mode: "organizer_confirmed", payment_instructions: "現場付現，或轉帳 000-000000000" });
  state.fields.push(
    { id: nextId(), event_id: state.events[0].id, field_key: "diet", label: "飲食禁忌", field_type: "short_text", is_required: true, options: null, position: 1 },
    { id: nextId(), event_id: state.events[0].id, field_key: "ride", label: "交通方式", field_type: "single_choice", is_required: false, options: ["自行前往", "需要接送"], position: 2 },
  );
  return state;
};
const failing = (on) => () => {
  const state = createBackend();
  state.faults.push({ on, times: 99, kind: "status" });
  return state;
};
const PAGES = [
  ["/", null],
  ["/gatherings/", null],
  ["/neo-rechao/", null],
  ["/moonlight-bbq/", null],
  ["/contact/", null],
  ["/app/", null],
  ["/app/", HOST],
  ["/app/", GUEST],
  ["/app/auth", null],
  ["/app/events/new", HOST],
  ["/app/e/event-rechao", HOST],
  ["/app/e/event-rechao", GUEST],
  ["/app/e/event-rechao", null],
  ["/app/e/event-past", HOST],
  ["/app/e/no-such-gathering", GUEST],
  ["/app/e/event-rechao", GUEST, legacy],
  ["/app/e/event-rechao", HOST, legacy],
  ["/app/", HOST, failing("GET /rest/v1/events")],
  ["/app/e/event-rechao", GUEST, failing("GET /rest/v1/events")],
  ["/app/e/event-rechao", GUEST, failing("GET /rest/v1/event_fields")],
  ["/app/events/new", HOST, failing("GET /rest/v1/organizer_members")],
];
const COLOURS = ["rgb(31, 26, 23)", "rgb(107, 98, 90)", "rgb(221, 213, 198)", "rgb(251, 246, 234)", "rgb(163, 54, 42)"];
const SIZES = ["13px", "16px", "20px", "28px", "44px"];

for (const width of WIDTHS) {
  test(`every page fits ${width}px and stays on the design tokens`, async () => {
    for (const [path, user, makeState = createBackend] of PAGES) {
      const { page, errors, close } = await open(path, { user, state: makeState(), viewport: { width, height: 900 } });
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
