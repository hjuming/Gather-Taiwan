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
  await page.getByRole("button", { name: "加入" }).click();
  await page.getByRole("listitem").filter({ hasText: "新朋友" }).waitFor();
  assert.equal(await page.getByLabel("姓名").inputValue(), "");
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
  await adult.page.getByText("18 歲以上").waitFor();
  await adult.page.getByRole("button", { name: "我要參加" }).click();
  await adult.page.getByText("這場聚會有年齡限制，請聯絡主辦人。").waitFor();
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
  reply = () => ({ body: [{ slug: "a", title: "港邊晚餐", starts_at: "2027-01-05T10:30:00.000Z", ends_at: "2027-01-05T13:30:00.000Z", location_name: "正濱漁港", capacity: 8, going: null }] });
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
        publicEvents: () => ({ body: [{ slug: "long", title, starts_at: "2027-01-05T10:30:00.000Z", ends_at: "2027-01-05T13:30:00.000Z", location_name: title, capacity: 8, going: 3 }] }),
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
