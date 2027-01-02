// End-to-end checks against the production build, with the database
// replaced by e2e/mock-backend.mjs. Run with `pnpm build && pnpm e2e`.
// The mock follows the SQL functions' checks and messages; what the real
// database does is checked by scripts/verify-*.sql, not here.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { createBackend, eventSummary, installBackend, makeRegistration, GUEST, HOST } from "./mock-backend.mjs";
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

const WIDTHS = [390, 1440];

async function open(path, { user = HOST, state = createBackend(), width = 390 } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("dialog", (dialog) => dialog.accept());
  await installBackend(page, state, { user });
  await page.route("**/app/api/event-summary**", (route) => {
    // What the Worker answers when its read of the database fails.
    if (state.summaryDown) return route.fulfill({ status: 502, contentType: "application/json", body: '{"error":"event_summary_unavailable"}' });
    const summary = eventSummary(state, new URL(route.request().url()).searchParams.get("slug"));
    return route.fulfill({ status: summary ? 200 : 404, contentType: "application/json", body: JSON.stringify(summary ?? { error: "not_found" }) });
  });
  await page.goto(origin + path);
  return { page, state, errors, close: () => context.close() };
}

const rechao = (state) => state.events.find((event) => event.slug === "event-rechao");
const rowsOf = (state, userId, statuses) =>
  state.registrations.filter((row) => row.event_id === rechao(state).id && row.user_id === userId && statuses.includes(row.status));
const signUp = (page) => page.getByRole("button", { name: "我要報名" });
const UNCONFIRMED = "報名還沒確認";
// A valid 1x1 PNG: the cover picker checks the file's signature.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

test("the gathering page leads with the attendance count", async () => {
  const { page, errors, close } = await open("/app/e/event-rechao", { user: GUEST });
  const count = page.getByLabel("出席人數").locator("strong").first();
  await count.waitFor();
  // The seed has 4 confirmed and 1 awaiting the host: attendance is 4.
  assert.equal((await count.textContent()).replace(/\s/g, ""), "4/12");
  // The count comes before the details, directly under the title.
  const order = await page.evaluate(() => {
    const all = [...document.querySelectorAll("h1, [aria-label='出席人數'], #event-details")];
    return all.map((node) => node.tagName === "H1" ? "title" : node.id || "count");
  });
  assert.deepEqual(order, ["title", "count", "event-details"]);
  assert.deepEqual(errors, []);
  await close();
});

test("a guest signs up, is counted, and cancels", async () => {
  const { page, state, close } = await open("/app/e/event-rechao", { user: GUEST });
  await signUp(page).click();
  await page.getByRole("button", { name: "取消我的報名" }).waitFor();
  assert.equal(rowsOf(state, GUEST.id, ["confirmed"]).length, 1);
  await page.getByRole("button", { name: "取消我的報名" }).click();
  await signUp(page).waitFor();
  assert.equal(rowsOf(state, GUEST.id, ["confirmed"]).length, 0);
  await close();
});

for (const width of WIDTHS) {
  test(`a gathering that is still loading says so, with no count and no buttons (${width}px)`, async () => {
    const state = createBackend();
    state.faults.push({ on: "GET /rest/v1/events", times: 1, kind: "slow", ms: 1500 });
    const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state, width });
    await page.getByText("正在讀取聚會").waitFor();
    assert.equal(await page.getByLabel("出席人數").count(), 0);
    assert.equal(await page.locator("main button, .page button").count(), 0);
    await signUp(page).waitFor();
    assert.equal(await page.getByText("正在讀取聚會").count(), 0);
    await close();
  });

  test(`"unconfirmed" is said only after a finished read found nothing, and never lingers (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state, width });
    await signUp(page).waitFor();
    // The sign-up is recorded, the answer says "duplicate", and the read
    // that settles it takes 1.8 s.
    state.faults.push(
      { on: "rpc/register_for_event", times: 1, kind: "conflict-after" },
      { on: "GET /rest/v1/registrations", times: 1, kind: "slow", ms: 1800 },
    );
    await page.getByRole("button", { name: "我要報名" }).click();
    for (const wait of [450, 450, 450]) {
      await page.waitForTimeout(wait);
      assert.equal(await page.getByText(UNCONFIRMED).count(), 0, "no verdict before the read is back");
    }
    await page.getByRole("button", { name: "取消我的報名" }).waitFor();
    assert.equal(await page.getByText(UNCONFIRMED).count(), 0);
    assert.equal(rowsOf(state, GUEST.id, ["confirmed"]).length, 1);
    // Cancelling afterwards must not bring the sentence back.
    await page.getByRole("button", { name: "取消我的報名" }).click();
    await signUp(page).waitFor();
    assert.equal(await page.getByText(UNCONFIRMED).count(), 0);
    // And signing up again is a new registration.
    await signUp(page).click();
    await page.getByRole("button", { name: "取消我的報名" }).waitFor();
    assert.equal(rowsOf(state, GUEST.id, ["confirmed"]).length, 1);
    assert.equal(rowsOf(state, GUEST.id, ["cancelled"]).length, 1);
    await close();
  });

  test(`releasing from a page that is behind does not remove a guest confirmed meanwhile (${width}px)`, async () => {
    const state = createBackend();
    const held = makeRegistration(rechao(state), { manual_display_name: "候補阿姨", added_by_user_id: HOST.id, status: "pending_organizer_confirmation" });
    state.registrations.push(held);
    const { page, close } = await open("/app/e/event-rechao", { state, width });
    await page.getByRole("button", { name: "釋出候補阿姨" }).waitFor();
    // Another device confirms the entry before this page hears of it.
    held.status = "confirmed";
    await page.getByRole("button", { name: "釋出候補阿姨" }).click();
    await page.getByText("沒有釋出，請看更新後的名單。").waitFor();
    assert.equal(held.status, "confirmed");
    assert.equal(await page.getByRole("button", { name: "釋出候補阿姨" }).count(), 0);
    await page.getByRole("button", { name: "移除候補阿姨" }).waitFor();
    await close();
  });

  test(`a held seat for an entry without an account can be confirmed or released (${width}px)`, async () => {
    const state = createBackend();
    const event = rechao(state);
    const first = makeRegistration(event, { manual_display_name: "阿嬤", added_by_user_id: HOST.id, status: "pending_organizer_confirmation" });
    const second = makeRegistration(event, { manual_display_name: "阿公", added_by_user_id: HOST.id, status: "pending_organizer_confirmation" });
    const waiting = makeRegistration(event, { manual_display_name: "鄰居", added_by_user_id: HOST.id, status: "waitlisted", waitlisted_at: new Date().toISOString() });
    state.registrations.push(first, second, waiting);
    const { page, close } = await open("/app/e/event-rechao", { state, width });
    await page.getByRole("button", { name: "確認阿嬤" }).click();
    await page.getByRole("button", { name: "移除阿嬤" }).waitFor();
    assert.equal(first.status, "confirmed");
    await page.getByRole("button", { name: "釋出阿公" }).click();
    // The next in line gets the seat held, not confirmed.
    await page.getByRole("button", { name: "確認鄰居" }).waitFor();
    assert.equal(second.status, "removed_by_organizer");
    assert.equal(waiting.status, "pending_organizer_confirmation");
    await close();
  });

  test(`a gathering whose creation answer is lost is found, not created twice (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/events/new", { state, width });
    await page.getByLabel("活動名稱").fill("週三桌遊");
    await page.getByLabel("地點名稱").fill("巷口咖啡");
    const before = state.events.length;
    state.faults.push({ on: "POST /rest/v1/events", times: 1, kind: "lost" });
    await page.getByRole("button", { name: "建立聚會" }).click();
    await page.waitForURL(/\/app\/e\/event-/);
    await page.getByRole("heading", { level: 1, name: "週三桌遊" }).waitFor();
    assert.equal(state.events.length, before + 1);
    await close();
  });

  test(`R8 a count that cannot be read is said so, and can be read again (${width}px)`, async () => {
    const state = createBackend();
    state.summaryDown = true;
    const { page, close } = await open("/app/e/event-rechao", { state, width, user: GUEST });
    await page.getByRole("heading", { level: 1 }).waitFor();
    await page.getByText("人數沒有讀到。").waitFor();
    assert.equal(await page.locator(".event-hero [aria-label='出席人數']").count(), 0);
    // The rest of the page still works: sign-up does not depend on the count.
    await page.getByRole("button", { name: "我要報名" }).waitFor();
    state.summaryDown = false;
    await page.getByRole("button", { name: "重讀人數" }).click();
    const count = page.locator(".event-hero [aria-label='出席人數'] strong");
    await count.waitFor();
    assert.equal((await count.textContent()).replace(/\s/g, ""), "4/12");
    assert.equal(await page.getByText("人數沒有讀到。").count(), 0);
    await close();
  });

  test(`R7 a gathering made with the defaults shows its count, limit or no limit (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/events/new", { state, width });
    assert.equal(await page.getByLabel("顯示人數").isChecked(), true);
    await page.getByLabel("活動名稱").fill("預設聚會");
    await page.getByLabel("地點名稱").fill("巷口咖啡");
    await page.getByRole("button", { name: "建立聚會" }).click();
    await page.getByRole("heading", { level: 1, name: "預設聚會" }).waitFor();
    const made = state.events.at(-1);
    assert.equal(made.roster_show_capacity, true);
    const count = page.getByLabel("出席人數").first();
    await count.waitFor();
    assert.equal((await count.textContent()).replace(/\s/g, ""), `0/${made.capacity}人`);

    // Without a limit there is still a count to show.
    made.capacity = null;
    await page.reload();
    await page.getByRole("heading", { level: 1, name: "預設聚會" }).waitFor();
    await count.waitFor();
    assert.equal((await count.textContent()).replace(/\s/g, ""), "已有0人");
    await close();

    // A visitor sees the same line.
    const visitor = await open(`/app/e/${made.slug}`, { state, width, user: GUEST });
    await visitor.page.getByRole("heading", { level: 1, name: "預設聚會" }).waitFor();
    assert.equal((await visitor.page.getByLabel("出席人數").first().textContent()).replace(/\s/g, ""), "已有0人");
    await visitor.close();
  });

  test(`R7 the host can hide the count, and show it again from the edit page (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/events/new", { state, width });
    await page.getByLabel("活動名稱").fill("不顯示人數");
    await page.getByLabel("地點名稱").fill("巷口咖啡");
    await page.getByLabel("顯示人數").uncheck();
    await page.getByRole("button", { name: "建立聚會" }).click();
    await page.getByRole("heading", { level: 1, name: "不顯示人數" }).waitFor();
    const made = state.events.at(-1);
    assert.equal(made.roster_show_capacity, false);
    // The page has finished reading (the sign-up section is up) and shows no count under the title.
    await page.locator("#event-details").waitFor();
    assert.equal(await page.locator(".event-hero [aria-label='出席人數']").count(), 0);
    await close();

    const visitor = await open(`/app/e/${made.slug}`, { state, width, user: GUEST });
    await visitor.page.getByRole("button", { name: "我要報名" }).waitFor();
    assert.equal(await visitor.page.locator(".event-hero [aria-label='出席人數']").count(), 0);
    await visitor.close();

    const editor = await open(`/app/e/${made.slug}/edit`, { state, width });
    const toggle = editor.page.getByLabel("顯示人數");
    await toggle.waitFor();
    assert.equal(await toggle.isChecked(), false);
    await toggle.check();
    await editor.page.getByRole("button", { name: "儲存修改" }).click();
    await editor.page.getByRole("heading", { level: 1, name: "不顯示人數" }).waitFor();
    await editor.page.locator(".event-hero [aria-label='出席人數']").waitFor();
    assert.equal(made.roster_show_capacity, true);
    await editor.close();
  });

  test(`R1 attendance, held seats and the waiting list are counted apart, the same everywhere (${width}px)`, async () => {
    const state = createBackend();
    const event = rechao(state);
    event.capacity = 2;
    state.registrations = state.registrations.filter((row) => row.event_id !== event.id);
    const held = makeRegistration(event, { manual_display_name: "保留阿姨", added_by_user_id: HOST.id, status: "pending_organizer_confirmation" });
    state.registrations.push(
      makeRegistration(event, { user_id: HOST.id, display_name_snapshot: HOST.name }),
      held,
      makeRegistration(event, { user_id: GUEST.id, display_name_snapshot: GUEST.name, status: "waitlisted", waitlisted_at: new Date().toISOString() }),
    );
    const compact = async (locator) => (await locator.textContent()).replace(/\s/g, "");

    const hosting = await open("/app/me/hosting", { state, width });
    const card = hosting.page.locator(".hosted-event-card", { hasText: "週五熱炒" });
    assert.equal(await compact(card.getByLabel("出席人數")), "1/2人");
    await card.getByText("保留中 1・候補 1").waitFor();
    await hosting.close();

    const { page, close } = await open("/app/e/event-rechao", { state, width });
    const stats = page.getByLabel("參加者統計");
    await stats.getByText("佔用名額").waitFor();
    assert.equal(await compact(page.getByLabel("出席人數").locator("strong").first()), "1/2");
    assert.equal(await compact(stats), "出席人數1/2佔用名額2候補1");
    await page.getByText("個名額保留中，等你確認或釋出").waitFor();
    // The entry waiting on the host is listed first.
    assert.match(await page.locator(".roster-entry").first().textContent(), /保留阿姨/);

    // Confirming it changes every count on the page together.
    await page.getByRole("button", { name: "確認保留阿姨" }).click();
    await page.getByRole("button", { name: "移除保留阿姨" }).waitFor();
    assert.equal(await compact(stats), "出席人數2/2佔用名額2候補1");
    await page.waitForFunction(() => document.querySelector("[aria-label='出席人數'] strong")?.textContent.replace(/\s/g, "") === "2/2");
    assert.equal(await page.getByText("個名額保留中").count(), 0);
    await close();
  });

  test(`R2 an add nobody answered locks on that guest and can only be re-checked, never doubled (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/e/event-rechao", { state, width });
    await page.getByLabel("姓名").fill("大舅");
    // The add is recorded, its answer is lost, and the list cannot be read.
    state.faults.push(
      { on: "rpc/organizer_add_manual_participant_once", times: 1, kind: "lost" },
      { on: "GET /rest/v1/registrations", times: 999, kind: "status" },
    );
    await page.getByRole("button", { name: "加入", exact: true }).click();
    await page.getByText("還不知道「大舅」有沒有加入").waitFor();
    assert.equal(await page.getByRole("button", { name: "加入", exact: true }).count(), 0, "adding again is not offered");
    assert.equal(await page.getByLabel("姓名").isDisabled(), true);
    assert.equal(await page.getByLabel("姓名").inputValue(), "大舅");
    assert.equal(state.registrations.filter((row) => row.manual_display_name === "大舅").length, 1);

    // The network comes back; re-checking finds the entry and adds nothing.
    state.faults.length = 0;
    await page.getByRole("button", { name: "重查" }).click();
    await page.getByRole("button", { name: "移除大舅" }).waitFor();
    assert.equal(state.registrations.filter((row) => row.manual_display_name === "大舅").length, 1);
    assert.equal(await page.getByLabel("姓名").inputValue(), "");
    // A second guest with the same name is a new request, and allowed.
    await page.getByLabel("姓名").fill("大舅");
    await page.getByRole("button", { name: "加入", exact: true }).click();
    await page.waitForFunction(() => document.querySelectorAll("[aria-label='移除大舅']").length === 2);
    assert.equal(state.registrations.filter((row) => row.manual_display_name === "大舅").length, 2);
    await close();
  });

  test(`R2 an add that never reached the database is made once by the re-check (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/e/event-rechao", { state, width });
    await page.getByLabel("姓名").fill("二舅");
    state.faults.push({ on: "rpc/organizer_add_manual_participant_once", times: 1, kind: "abort" });
    await page.getByRole("button", { name: "加入", exact: true }).click();
    await page.getByText("還不知道「二舅」有沒有加入").waitFor();
    assert.equal(state.registrations.filter((row) => row.manual_display_name === "二舅").length, 0);
    await page.getByRole("button", { name: "重查" }).click();
    await page.getByRole("button", { name: "移除二舅" }).waitFor();
    assert.equal(state.registrations.filter((row) => row.manual_display_name === "二舅").length, 1);
    await close();
  });

  test(`R3 no sign-up is offered until the visitor's own registration has been read (${width}px)`, async () => {
    const state = createBackend();
    state.registrations.push(makeRegistration(rechao(state), { user_id: GUEST.id, display_name_snapshot: GUEST.name }));
    state.faults.push({ on: "GET /rest/v1/registrations", times: 1, kind: "slow", ms: 1800 });
    const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state, width });
    await page.getByText("正在讀取報名狀態").waitFor();
    // What is known of the gathering is already on screen.
    await page.getByRole("heading", { level: 1, name: "週五熱炒" }).waitFor();
    for (const wait of [340, 400, 400]) {
      await page.waitForTimeout(wait);
      assert.equal(await signUp(page).count(), 0, "no sign-up while the registration is unread");
    }
    await page.getByRole("button", { name: "取消我的報名" }).waitFor();
    assert.equal(await signUp(page).count(), 0);
    await close();
  });

  test(`R3 a form or registration that cannot be read offers a retry, not a sign-up (${width}px)`, async () => {
    for (const on of ["GET /rest/v1/event_fields", "GET /rest/v1/registrations"]) {
      const state = createBackend();
      state.faults.push({ on, times: 999, kind: "status" });
      const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state, width });
      await page.getByText("報名狀態沒有讀到。").waitFor();
      assert.equal(await signUp(page).count(), 0, on);
      await page.getByRole("heading", { level: 1, name: "週五熱炒" }).waitFor();
      state.faults.length = 0;
      await page.getByRole("button", { name: "再讀一次" }).click();
      await signUp(page).waitFor();
      await close();
    }
  });

  test(`R3 a sign-up that stood but could not be read back is re-checked, not sent again (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state, width });
    await signUp(page).waitFor();
    state.faults.push(
      { on: "rpc/register_for_event", times: 1, kind: "lost" },
      { on: "GET /rest/v1/registrations", times: 999, kind: "status" },
    );
    await signUp(page).click();
    await page.getByText("還不知道報名有沒有成立").waitFor();
    assert.equal(rowsOf(state, GUEST.id, ["confirmed"]).length, 1, "the sign-up did stand");
    assert.equal(await signUp(page).count(), 0, "pressing sign-up again is not offered");
    assert.equal(await page.getByText(UNCONFIRMED).count(), 0, "and nobody is told to press again");
    // Still unreadable: still only the re-check.
    await page.getByRole("button", { name: "重查" }).click();
    await page.getByRole("button", { name: "重查" }).waitFor();
    assert.equal(await signUp(page).count(), 0);
    state.faults.length = 0;
    await page.getByRole("button", { name: "重查" }).click();
    await page.getByRole("button", { name: "取消我的報名" }).waitFor();
    assert.equal(rowsOf(state, GUEST.id, ["confirmed"]).length, 1);
    await close();
  });

  test(`R4 a gathering found again after a lost answer still gets its picture (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/events/new", { state, width });
    await page.getByLabel("活動名稱").fill("週四讀書會");
    await page.getByLabel("地點名稱").fill("巷口咖啡");
    await page.locator("#coverImageUpload").setInputFiles({ name: "cover.png", mimeType: "image/png", buffer: PNG });
    await page.getByText("已選擇「cover.png」").waitFor();
    const before = state.events.length;
    state.faults.push({ on: "POST /rest/v1/events", times: 1, kind: "lost" });
    await page.getByRole("button", { name: "建立聚會" }).click();
    await page.waitForURL(/\/app\/e\/event-[^/]+$/);
    assert.equal(state.events.length, before + 1, "not created twice");
    assert.equal(state.uploads.length, 1, "the picture was uploaded for the gathering that exists");
    const made = state.events.at(-1);
    assert.ok(state.uploads[0].includes(made.id));
    assert.match(made.cover_image_url ?? "", /cover|\.png/);
    await close();
  });

  test(`R4 when that picture cannot be uploaded the page says so instead of going quiet (${width}px)`, async () => {
    const state = createBackend();
    const { page, close } = await open("/app/events/new", { state, width });
    await page.getByLabel("活動名稱").fill("週日野餐");
    await page.getByLabel("地點名稱").fill("河濱公園");
    await page.locator("#coverImageUpload").setInputFiles({ name: "cover.png", mimeType: "image/png", buffer: PNG });
    await page.getByText("已選擇「cover.png」").waitFor();
    const before = state.events.length;
    state.faults.push(
      { on: "POST /rest/v1/events", times: 1, kind: "lost" },
      { on: "POST /storage/v1/object", times: 999, kind: "status" },
    );
    await page.getByRole("button", { name: "建立聚會" }).click();
    await page.waitForURL(/\/edit\?coverUpload=failed/);
    await page.getByRole("alert").first().waitFor();
    assert.equal(state.events.length, before + 1);
    await close();
  });

  test(`every page fits ${width}px without sideways scrolling (${width}px)`, async () => {
    const long = "超級長的聚會名稱".repeat(12) + "https://example.com/" + "a".repeat(120);
    for (const [path, user] of [
      ["/app/", HOST], ["/app/auth", null], ["/app/events/new", HOST], ["/app/e/event-rechao", HOST],
      ["/app/e/event-rechao", GUEST], ["/app/e/event-rechao/edit", HOST], ["/app/me/hosting", HOST],
      ["/app/me/registrations", GUEST], ["/app/account/password", HOST],
    ]) {
      const state = createBackend();
      rechao(state).title = long;
      state.registrations.push(makeRegistration(rechao(state), { manual_display_name: long, added_by_user_id: HOST.id }));
      state.registrations.push(makeRegistration(rechao(state), { user_id: GUEST.id, display_name_snapshot: GUEST.name }));
      const { page, errors, close } = await open(path, { user, state, width });
      await page.waitForTimeout(700);
      const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
      assert.ok(scroll <= client, `${path} is ${scroll}px wide in a ${client}px window`);
      assert.deepEqual(errors, [], path);
      await close();
    }
  });
}

test("an age-limited gathering says age cannot be checked and asks for no birth date", async () => {
  const state = createBackend();
  rechao(state).min_age = 18;
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByText("18 歲以上（無法線上驗證年齡）").waitFor();
  await signUp(page).click();
  await page.getByText("這裡無法驗證年齡，報名請聯絡主辦人。").waitFor();
  assert.equal(await page.locator("input[type=date]").count(), 0);
  assert.equal(rowsOf(state, GUEST.id, ["confirmed", "waitlisted", "pending_organizer_confirmation"]).length, 0);
  await close();
});

test("a sign-up with no answer keeps its key, so pressing again registers once", async () => {
  const state = createBackend();
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await signUp(page).waitFor();
  // The sign-up never reaches the database, and the read-back finds nothing.
  state.faults.push({ on: "rpc/register_for_event", times: 1, kind: "abort" });
  await signUp(page).click();
  await page.getByText(UNCONFIRMED).waitFor();
  await signUp(page).click();
  await page.getByRole("button", { name: "取消我的報名" }).waitFor();
  assert.equal(await page.getByText(UNCONFIRMED).count(), 0);
  const keys = state.requests.filter((request) => request.includes("register_for_event"));
  assert.equal(rowsOf(state, GUEST.id, ["confirmed"]).length, 1);
  assert.ok(keys.length >= 2);
  assert.equal(state.idempotency.size, 1, "both tries carried the same key");
  await close();
});

test("my gatherings lists each one with its attendance", async () => {
  const { page, close } = await open("/app/me/hosting");
  const card = page.locator(".hosted-event-card", { hasText: "週五熱炒" });
  await card.getByLabel("出席人數").waitFor();
  assert.equal((await card.getByLabel("出席人數").textContent()).replace(/\s/g, ""), "4/12人");
  await card.getByText("保留中 1").waitFor();
  await close();
});

test("a gathering that failed to load says so and can be read again", async () => {
  const state = createBackend();
  // Reads are retried by the client, so the fault has to outlast the retries.
  state.faults.push({ on: "GET /rest/v1/events", times: 99, kind: "status" });
  const { page, close } = await open("/app/e/event-rechao", { user: GUEST, state });
  await page.getByText("沒有讀到聚會").waitFor();
  state.faults.length = 0;
  await page.getByRole("button", { name: "再讀一次" }).click();
  await signUp(page).waitFor();
  await close();
});

test("home offers one thing first: start a gathering", async () => {
  const { page, close } = await open("/app/", { user: null });
  const first = page.locator(".page a").first();
  assert.equal(await first.textContent(), "發起一場聚會");
  await close();
});
