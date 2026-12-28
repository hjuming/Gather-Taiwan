# 來聚一場：開發手冊

## 工作區

- 開發根目錄：`apps/join`
- Node：22 以上
- pnpm：10.33.2
- 前端：React 19 + Vite
- Runtime：Cloudflare Worker + static assets
- 資料庫：Supabase PostgreSQL，raw SQL migrations

## 本機檢查

```sh
pnpm typecheck
pnpm lint
pnpm test
pnpm test:security
pnpm build
pnpm smoke
pnpm e2e
```

`pnpm dev` 直接由 Vite 服務 SPA（不經 Worker；Worker 只負責 LINE 登入與公開聚會
feed，兩者都需要正式環境的 secrets）。開 `http://localhost:5173/app/`。

`pnpm e2e` 以 Playwright 對 `pnpm build` 的產物跑完整流程（發起聚會、加入名單、
報名、候補、主辦確認、出席人數變化），資料庫由 `e2e/mock-backend.mjs` 取代；同時
逐頁在 390 與 1440 寬檢查沒有橫向溢出、所有顏色與字級都落在設計 token 內。
`scripts/design-tokens.test.ts`（含在 `pnpm test`）檢查 `src/styles.css` 與主站
`/site.css` 只使用同一組 token。

不需要 Supabase 也能驗證 migration：在任一 PostgreSQL 16 上依序套用
`scripts/local-postgres-shim.sql`、`supabase/migrations/*.sql`，再跑
`psql -f scripts/verify-event-headcounts.sql`、`psql -f scripts/verify-review-fixes.sql`、
`psql -f scripts/verify-answers-and-offers.sql`、`psql -f scripts/verify-answer-edge-cases.sql`、
`psql -f scripts/verify-manual-removal-promotion.sql`、
`psql -f scripts/verify-manual-seat-lifecycle.sql` 與 `bash scripts/verify-seat-race.sh`（皆自我斷言，失敗即非零結束）。CI 的
`database` job 就是這樣跑。

## 2026-12-28 新版介面與出席人數

- 頁面收斂為：我的聚會（`/`）、登入、發起聚會、聚會頁。`/me/*` 併入首頁。
- 聚會頁最上方顯示出席人數；主辦人由名單計算，其他人經 `event_headcounts()` 讀取。
- `20261228010000_event_headcounts.sql` **尚未套用到雲端**。套用前賓客看不到人數，
  其餘功能不受影響（`getHeadcounts` 查不到函式時回傳空結果）。套用仍須走下方
  Migration 規則與雲端 DB Gate。
- 新建立的聚會一律 `roster_show_capacity = true`；既有聚會維持原值。

## 2026-12-28 PR #5 審查退修

新增三份 migration，**皆未套用到雲端**，須依序接在 `20261228010000` 之後：

1. `20261228020000_register_for_event_answers.sql`：帶自訂欄位答案報名會失敗
   （`field_key` 歧義 42702；補上後又因答案未寫入 `event_id` 而 23502）。
2. `20261228030000_event_fields_host_write_grant.sql`：主辦人寫入 `event_fields`
   會因 CHECK 用到的函式未授權而被拒。
3. `20261228040000_event_headcounts_held.sql`：`event_headcounts()` 多回傳 `held`
   （offered＋待主辦確認＋confirmed），頁面用它判斷「我要參加／排候補」，與席次引擎一致。

前端對應行為：

- 看不到的聚會（私密、撤邀後）不列入「我的聚會」，也不影響其他聚會。
- 建立聚會只用 owner／admin 身分；有多個時必須自己選。
- 讀取失敗一律原地「重試」；動作送出後一定回讀名單，回讀失敗時不再提供動作，
  只提供「重試」，避免重複送出。報名在同一份答案下重送會沿用同一個 idempotency key。
- supabase-js 會自動重試失敗的讀取（GET），所以畫面上的讀取錯誤代表重試後仍失敗。
- 已知限制：資料庫沒有讓使用者填生日的入口（`users.birth_date` 不開放更新）。
  業主 2026-12-28 裁定保留年齡限制、這次不蒐集生日：聚會頁寫明「N 歲以上（無法線上
  驗證年齡）」，被拒時提示聯絡主辦人。生日蒐集另案規劃。

### `pnpm verify:p1-02` 目前在任何 migration 狀態都無法通過

`scripts/verify-domain-schema.mjs` 是 P1-02 當時的時點檢查，未接進 CI。2026-12-28 在
PostgreSQL 16 加上只含三筆 P1-02 版本的暫時 ledger 實測：

| 已套用 migration | 結果 |
| --- | --- |
| 前 4 支（到 P1-02 為止） | 失敗：`anon/authenticated unexpectedly hold a whole-table canonical-table privilege.` 腳本預期 `event_fields` 已有 `authenticated` 的 DELETE，但那是第 5 支 `20260805190000_p1_04_default_deny_rls.sql` 才授與的 |
| 前 5 支以上（含全部 22 支） | 失敗：`P1-02 must not introduce P1-04 RLS policies.` 腳本要求沒有任何 RLS policy，而第 5 支起就有 |

兩個斷言指向不同時點，所以沒有任何狀態能同時滿足。這不是本次改版造成的，腳本也
沒有修改（改哪一個斷言是審查決定，不是實作決定）。在它修好之前，**不要把
`verify:p1-02` 列為 gate，也不要把它的失敗或略過寫成通過**。P1-02 內容的持續檢查是
`scripts/domain-schema-contract.test.ts`（含在 `pnpm test`），RLS 是
`pnpm verify:p1-04`。

`pnpm test` 沒有 `GATHER_JOIN_TEST_DATABASE_URL` 時會 skip 真 DB suite。不可將 skip 宣稱為
migration 或 concurrency PASS。

## 2026-12-28 PR #5 第二輪審查退修

再新增兩份 migration，**皆未套用到雲端**，須依序接在 `20261228040000` 之後：

1. `20261228050000_register_for_event_answer_rules.sql`：`register_for_event()` 判定答案的
   方式與報名表單（`src/lib/event-fields.ts`）一致。沒送、JSON null、只有空白的文字、
   空的多選都算沒有回答：必填就拒絕（22023），選填就不儲存；`false` 是是非題的回答；
   型別或選項不符一律拒絕。拒絕時整筆交易回復，不留報名、idempotency 或 outbox。
2. `20261228060000_event_headcounts_lapsed_offers.sql`：`held` 不再計入已過 24 小時、
   且沒有候補可以接手的 offered 席次（下一次報名的 sweep 會釋出它）。函式仍只讀取。

前端對應行為：

- 建立聚會：重試會先查是否已有主辦身分與同一個網址代碼的聚會，不會重建身分或聚會；
  同名身分以「名稱（代碼）」區分。
- 主辦加人：伺服器沒有回覆時，以回讀名單中「送出前不存在、內容相同的新列」判定是否
  已加入；名單讀不到時不能再送。資料庫的 `organizer_add_manual_participant()` 本身
  沒有 idempotency key，所以這是頁面層的保護。
- 報名：一次嘗試只在「還沒看到它產生的報名」期間沿用同一個 key；一旦回讀看到（即使
  已在別處取消），下一次就是新的嘗試。
- 公開清單：`/app/api/public-events` 回覆前以當下時間重核、附上 `closes_at`，快取時間
  不超過最近一場的截止時間；頁面依 `closes_at` 自行移除已截止的聚會。判斷用的是
  瀏覽者裝置的時鐘。
- 聯絡表單：送出中鎖定所有欄位；任何欄位超過 1800 字時，前端與後端都拒絕並說明，
  不再靜默截斷。

實測（模擬後端，390 寬）：聚會頁在讀取期間主要區塊是空的。讀取延遲 5 秒時空白約
5.1 秒；持續 503 且沒有 `Retry-After` 時，supabase-js 重試 3 次（共 4 個請求），約
7.1 秒後才出現「讀取失敗。重試」。是否加載入中畫面尚未決定。

## 2026-12-28 PR #5 第三輪審查退修

再新增一份 migration，**未套用到雲端**，接在 `20261228060000` 之後：

- `20261228070000_register_for_event_options_and_blank.sql`：選擇題的答案必須確實是
  題目的選項之一；選項是 NULL、空、不是陣列或不是字串時一律拒絕（先前比較結果為
  NULL 而被放行）。「空白」改為與表單 `trim()` 完全相同的字元集（含 U+FEFF）。

前端對應行為：

- 建立聚會：送出與回查都沒有回覆時，顯示「不確定有沒有建立成功」，不說建立失敗。
  之後若查到上一次其實已建立：表單沒改就前往那場聚會；表單改過就留在原頁，說明
  那場聚會的實際公開狀態與「這次的修改沒有套用」，不改寫、不另建。
- 主辦加人：伺服器沒有回覆時不再以姓名或聯絡方式比對名單（另一個分頁可能加了同名
  的人）。頁面改問主辦「不確定「某某」有沒有加入，請核對名單」，在回答之前一般的
  「加入」不能送出任何東西。答「已在名單上」就結束這一次，不送出；答「不在名單上，
  再加一次」才會重送那一筆。名單讀不到時只能先重試讀取。
  加入成功後只清掉送出的那份內容，等待期間輸入的下一位會保留。

## 2026-12-28 業主五項裁定

1. `20261228030000_event_fields_host_write_grant.sql` 保留：只讓登入者執行欄位名稱
   檢查函式，資料存取規則不變。
2. 年齡限制保留，明示無法驗齡，不新增生日蒐集（見上）。
3. 主辦移除手動加入者而釋出席位時，同一名額類別的候補優先：
   `20261228080000_manual_removal_promotes_waitlist.sql`（**未套用到雲端**，接在
   `20261228070000` 之後）。沿用席位引擎的 `sweep_event_locked()` 與
   `promote_next_waitlisted_locked()`，候補者收到 24 小時的保留席。
4. 同一個 idempotency key 同時送達、其中一個收到 23505 時，頁面先查原報名：查到就
   顯示它，查不到就提示「報名還沒確認，請再按一次」並沿用同一個 key，不會重複建單。
5. 聚會頁讀取期間顯示「正在讀取聚會」與已經讀到的資料（名稱、時間、地點），不顯示
   人數，也不提供按鈕。

**無帳號候補（業主同日裁定：先留位給主辦確認）**：排到候補最前面的若是主辦手動加入、
沒有帳號的名單，原本 `promote_next_waitlisted_locked()` 會因通知沒有收件人而失敗，
連帶讓釋出席位的動作失敗（實測：賓客無法取消報名）。
`20261228090000_manual_waitlist_seat_held_for_host.sql`（**未套用到雲端**）改為把席位
保留成「待主辦確認」：占名額、不計出席、沒有期限。主辦在名單上按「確認」就算出席，
按「釋出」則依序給下一位候補。有帳號的候補遞補方式不變。

`20261228100000_seat_engine_internals_not_callable.sql`（**未套用到雲端**）：
`sweep_event_locked()` 與 `promote_next_waitlisted_locked()` 建立時沒有收回預設執行
權限，任何人可經 API 直接呼叫遞補。現在只允許引擎自己的函式呼叫。

`20261228110000_no_notification_without_recipient.sql`（**未套用到雲端**）：
`emit_registration_event()` 遇到沒有帳號的名單不再排通知（原本會違反非空限制而失敗），
稽核照寫。整場取消 `cancel_event()` 因此不再被手動名單卡住；函式本身沒有改。

`20261228120000_manual_seat_release.sql`（**未套用到雲端**）：
- `organizer_edit_manual_participant()` 把占位的名單改成取消／移除時，席位依序遞補
  （原本只有移除會）；已不占位的名單重複操作不會多遞補一人。
- 新增 `organizer_release_manual_hold()`：只釋出「待主辦確認」的保留席，狀態已變
  （例如另一頁已確認）就拒絕。名單上的「釋出」改用它，舊頁不會誤刪已確認的人。

第 4 點補充：「報名還沒確認」只在動作後的讀回完成、且確實查無報名時才顯示；一旦讀到
報名就不再出現（之後取消也不會冒出來）。23505 之後「是否已報名」只看最新一次讀回的名單，不會同時顯示「你已報名」
與「報名還沒確認」。

## 2026-08-05 已更新項目

- `apps/join/vite.config.ts`
  - `test.environment` 維持 `node`，避免 `jsdom` 在 `dompurify` 與 `vitest` worker plugin
    併發下偶發失敗。
  - 保留 `cloudflare` plugin 的 staging / production 雙 config。
- `apps/join/src/security/security.test.tsx`
  - 補 `@vitest-environment jsdom`，讓 `renderToStaticMarkup`、`SafeExternalLink`
    在本機一致性穩定通過。
- `apps/join/index.html`
  - 加入 favicon 及 manifest 對應連結。
- `apps/join/public/`
  - 新增 `favicon_io/*` 與 `site.webmanifest`，並補上 `favicon.ico`。
- `apps/join/pnpm-lock.yaml`
  - 記錄 `jose` 升版到 `6.2.8`，為後續 dev-auth JWT/會話工單作基礎。

本輪驗證證據請沿用 evidence：

- `docs/evidence/p1-01-a-green.md`
- `docs/evidence/p1-01-b-green.md`
- `docs/evidence/p1-02-green.md`
- `apps/join/src/security/security.test.tsx`（本地 test suite）

## 後續作業建議順序

`P1-03`（dev-only auth harness）已完成正式驗收，證據見
`docs/evidence/p1-03-green.md`；尚未接線真實 Cloudflare Access，未部署。

1) 先做 `P1-04`（domain policies）
2) 同步補 `P1-06 / P1-08`（席次引擎與冪等）
3) 完成 `T-01b`（LINE callback 與 E2E）
4) 補齊 staging/production 部署與真實 Cloudflare Access 接線

## 2026-08-10 Supabase 恢復後的 LINE callback 交接

Supabase 操作已恢復並完成 LINE callback 所需的最小 production read-back。本輪也完成
`event_fields` 參加者端動態表單：

- `src/lib/event-fields.ts` 集中處理必填、選項白名單與 boolean 回答驗證。
- `EventPage` 讀取既有欄位並渲染五種既定 `field_type`，通過驗證後傳入既有
  `register_for_event(p_answers)`。
- `src/lib/event-fields.test.ts` 覆蓋缺漏必填、false boolean、單選白名單與複選白名單。

主辦端欄位建立／編輯 UI 尚未施工。LINE 正常授權 E2E 已 PASS，但拒絕、無 email、
incognito、過期 state/nonce、第二帳號等失敗矩陣仍是待辦。

本輪 P2-02 grant 以 Dashboard SQL 直接套用並完成 privilege read-back；本地
`20260810010000_p2_02_line_service_role_grants.sql` 仍須依 migration 流程補 ledger
同步，未同步前不得宣稱 migration ledger PASS。

## Migration 規則

1. 每個 schema 變更只能新增 `supabase/migrations/<UTC timestamp>_<name>.sql`。
2. migration 內不用 `IF NOT EXISTS` 吞掉部分套用；非明確冪等需求必須 fail-fast。
3. public table 當次 migration 就要啟用 RLS，並明確 grant/revoke。
4. 入庫前先跑 contract tests，遠端套用後再做 SQL read-back 與 Advisors。
5. 容量與報名狀態只能經單一席次引擎 RPC 改動，App role 不可直寫。
6. 已套用 migration 永不回改；修正必須新增 forward-only migration。P1-02 的 owner
   transfer 修正即保留為獨立 ledger 版本，避免本地檔與雲端 checksum 漂移。
7. P1-02 domain tables 尚無 policy 是刻意的 fail-closed Gate；只有 P1-04 驗收後才可
   grant 最小權限。不得為了 UI 開發先給 base-table DML。
8. LINE callback 的 server-only 存取另以 `20260810010000_p2_02_line_service_role_grants.sql`
   維持最小欄位 grant；不得把這些權限複製給 `anon`／`authenticated`，也不得把
   `service_role` key 放進前端。若以 Dashboard SQL 緊急套用，必須在控制紀錄標註
   「已套用但 ledger 尚待同步」，不可把直接執行當成 migration ledger PASS。

## Gather 雲端 DB Gate

`apps/join/.env.supabase.local` 是 `0600` 且被 Git ignore 的本機檔，只存放
project ref 與資料庫密碼。不得顯示、複製到文件、CI log 或 issue。

當前 Supabase CLI profile 屬於另一帳號，`supabase link` 會被 Gather org 拒絕。禁止用
當前 CLI token 選擇或猜測專案。P1-01-B bootstrap 使用官方 PostgreSQL
`psql`、Session pooler、SSL 與 `--single-transaction`；其 ledger 已由 `supabase migration list
--db-url` 與 `supabase db push --dry-run --db-url` 證明與 CLI 相容。後續 migration 優先
使用 CLI `--db-url` 模式管理 ledger，URL 只能由本機環境變數組合，不得印出。

每次遠端 Gate 必須留下：

- migration transaction 輸出
- `supabase_migrations.schema_migrations` 讀回
- RLS／privilege 負向測試
- 需要不變量時的雙連線併發測試
- Supabase Security/Performance Advisors 讀回（staging/production readiness 必須；未取得時
  以 `NOT_RUN` 記錄，不得宣稱部署 readiness PASS）

P1-02 行為 fixture 必須在 transaction 內建立且 rollback；不得把 synthetic auth user、
organizer 或 event 留在雲端。正式「免費、公開、不限額」預設活動須等待受支援身分
流程建立 owner，不能手寫 production `auth.users`。

## Git 切片

- 開發分支：`codex/gather-mvp`
- 每個可獨立驗收的 Gate 完成後，只 stage allowlist，提交後立即 push。
- 不 stage `.vscode/`、`.wrangler/`、`asset-risk-archive/` 或與 app Gate 無關的網站圖片。
- build PASS 不等於 CI／staging／production PASS；要分層記錄。
