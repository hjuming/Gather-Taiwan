# 來聚一場：開發手冊

## Phase 1 release baseline（2026-08-24）

- Current Wave 0：`CLOSED（evidence-boundary closure）`；Wave 1：`ACCEPTED／CLOSED（Release baseline）`；Wave 2：`BLOCKED／未啟動`。
- `pnpm verify:release-baseline` 依序執行 `typecheck`、`lint`、`test`、`test:security`、`build`、`smoke`，寫出 `.reports/release-baseline.json`。
- 這個 hermetic baseline 會移除 `GATHER_JOIN_TEST_DATABASE_URL`，因此 DB suite 是預期的 `NOT_RUN`，不代表 migration、Supabase 或 concurrency PASS。
- 報告同時記錄 branch、HEAD、upstream、working tree、diff check、CI metadata、deployment/source metadata 與各 evidence boundary；缺少外部資料時維持 `NOT_VERIFIED`／`NOT_RUN`。
- CI 會固定 checkout PR head SHA，並以 `.reports/release-baseline-provenance.json` 綁定 baseline report artifact、commit SHA 與 CI run URL；manifest 的 `exactMatch` 必須為 `PASS`。
- 下一個開發波次是 Wave 2 organizer roster closure；先做 read-only code discovery，再由 owner 凍結 source／test／docs exact allowlist。既有 RPC／RLS 基礎不代表 app API／UI／測試已完成。

## [HISTORICAL／SUPERSEDED] Wave 0 closeout handoff（2026-08-18）

本次 handoff evidence base：`codex/gather-mvp@69dab0c`；接手時先重新 read-back branch／HEAD／working tree。這次 handoff 只整理文件，
不代表 Wave 0 已關閉；Wave 1 仍 blocked。

### 已驗證 evidence

- `LOCAL / isolated`：fixture cleanup zero-residue；phase-aware concurrency one-shot `PASS confirmed=1 waitlisted=5`；既有 regression `179 passed / 1 skipped`，typecheck／lint／build PASS。
- `REMOTE / read-back`：catalog `33`；`20260815060000_manual_roster_capacity_seat_engine_fix.sql` 與 `20260818121055_event_invitation_targets_force_rls.sql` present；function `9/9` conforming；ACL PASS；RLS `8/8` enabled＋forced；aggregate `0`。
- `CI / read-only`：PR #1／run `32150304903` 的 `verify`、`local-supabase`、Cloudflare Pages check 均 PASS。
- `STAGING / read-only`：`gather-join-staging` version `82b00639-298b-4f73-aa91-d3169c75258a`；100% traffic；workers.dev homepage `200`；無 Access assertion 的 `/__dev/session` `403`。
- `PRODUCTION / read-only`：Pages source `69dab0c`；`https://f4febb0d.neo-rechao.pages.dev` 與 `https://gather.wedopr.com` 均 `200`；此為 docs-only auto deployment，不代表 runtime source release。

### 尚未驗收與禁止事項

- 文件同步後的 independent Fresh review 尚未完成；只有 Fresh 明確 `ACCEPTED` 才可將 Wave 0 標記 CLOSED。
- `staging.join.gather.wedopr.com` 尚無 DNS／custom domain／zone route，canonical staging host／同源瀏覽器 UAT 必須標 `UNVERIFIED`。
- 不重跑 concurrency verifier；不新增 remote migration；不做 reset／rollback／broad cleanup；不修改 593 kB bundle warning；不輸出 secrets、token、密碼或個資。

完整狀態、證據連結與下一步見 `../../docs/squad/NEXT-TEAM-KICKOFF.md`、`../../docs/squad/LEDGER.md` 與 `../../implementation-control-log.md`。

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
```

有真 PostgreSQL URL 時執行 P1-02 schema 行為 gate：

```sh
GATHER_JOIN_TEST_DATABASE_URL='postgresql://…' pnpm verify:p1-02
```

此 gate 讀回 migration ledger、enum、RLS／ACL／policy、payment boundary 與 indexes，
再於 rollback transaction 內驗證 owner transfer、membership identity、active unique、
合法／非法狀態轉移、開始後 INSERT 拒絕、跨活動 FK、2/29、DST、時區拒絕及付款
證明型欄位拒絕。

`pnpm test` 沒有 `GATHER_JOIN_TEST_DATABASE_URL` 時會 skip 真 DB suite。不可將 skip 宣稱為
migration 或 concurrency PASS。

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

`P1-04` domain policies 已完成正式雲端 9/9 驗證；LINE 正常授權 production
E2E 亦已 PASS。後續不得再把這兩項列為待施工。

1) canonical hardening A 已套用並完成遠端 ledger/read-back；容量 `SUM(seats)`、attending
   邀請者計入容量、strict FIFO 與 pool release-before-promote 已覆蓋。8 搶 3、41 搶 40
   真實並發與 token／RLS rollback verifier 均 PASS。
2) 多席 strict-FIFO、兩池 deadline merge 與 capacity RPC 冪等的 rollback-only verifier 已 PASS。
   B migration 已套用並完成 direct UPDATE revoke、容量 RPC ACL 與正式 Worker／前端 read-back；
   `authenticated` 及前端已不能直接更新 `capacity`、`invite_reserved_seats`、`invite_pool_deadline`、
   `invite_pool_released_at`。P1-06/P1-08 仍以既有核心席次／併發證據作 conditional closure，
   不把未完成的完整 failure matrix 或 event_fields UI 放大為已完成。
3) 完成 LINE 拒絕授權、無 email、incognito、過期 `state`/`nonce` 與第二個獨立帳號 E2E
4) 補齊真實 Cloudflare Access 接線與獨立 staging 驗收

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
7. P1-04 已對 domain tables 建立最小 policy／欄位 grant 與 scoped RPC；base-table
   direct DML 與尚未開放的流程仍維持 fail-closed。不得為了 UI 開發額外放寬。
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

## 2026-12-28 接在正式分支之後的資料庫修正（**未套用到雲端**）

這四支接在 `20260824130743` 之後，全部 forward-only，不改任何既有資料列：

| migration | 用途 |
| --- | --- |
| `20261228010000_event_fields_host_write_grant.sql` | 主辦新增報名問題時會撞上「permission denied for function」；補上名稱檢查函式的執行權限。 |
| `20261228020000_register_for_event_answers.sql` | 帶答案的報名自 `20260805240000` 起一律 42702 失敗；改寫答案區塊，判定方式與表單一致（空白、必填、型別、選項）。其餘沿用 `20260814175513`。 |
| `20261228030000_manual_waitlist_seat_held_for_host.sql` | 業主 2026-12-28 裁定：無帳號候補遞補時「先留位給主辦確認」，不自動算出席；新增 `organizer_release_manual_hold()` 專用釋出。主辦自己加入或改成已確認的名單，結果不變。 |
| `20261228040000_event_headcounts.sql` | `event_headcounts()`：只回傳人數，供清單一次查多場；計算方式與 `event_capacity_usage()` 一致（含回覆出席的受邀者）。 |

本機驗證（任一 PostgreSQL 16，不需要 Supabase）：

```sh
psql -f scripts/local-postgres-shim.sql
for f in supabase/migrations/*.sql; do psql -v ON_ERROR_STOP=1 -f "$f"; done
for f in verify-event-headcounts verify-review-fixes verify-answers-and-offers \
         verify-answer-edge-cases verify-manual-removal-promotion verify-manual-seat-lifecycle; do
  psql -f scripts/$f.sql
done
bash scripts/verify-seat-race.sh   # 會寫入再刪除，不可對正式庫執行
```

`scripts/verify-manual-roster-capacity.mjs` 會在交易內重新套用 `20260815060000`，因此它驗的是
那一支 migration 當時的行為（無帳號候補直接確認），不是套用 `20261228030000` 之後的最終狀態。
最終狀態以 `verify-manual-removal-promotion.sql` 與 `verify-manual-seat-lifecycle.sql` 為準。

## 2026-12-30 複驗退修（未套用到雲端）

接在 20261228 的四支之後，再新增兩支 forward-only migration，都只新增或替換函式，不改既有資料：

| 檔案 | 用途 |
| --- | --- |
| `20261230010000_event_headcounts_by_pool.sql` | `event_headcounts` 依名額類別與合池時點計算逾期邀請，清理（sweep）前後數字一致 |
| `20261230020000_manual_add_once.sql` | `organizer_add_manual_participant_once`：同一次代填請求只建一筆；不同請求可同名 |

人數的定義，全站一致：

- **出席（going）**：已確認的席位，加上回覆出席且未撤銷的受邀者。
- **佔用（held）**：出席，加上邀請中與等主辦確認的保留席。
- **候補（waitlisted）**：另列，不算出席也不算佔用。

聚會頁標題下、「我發起的聚會」與 Worker 的 `event-summary` 都顯示出席；名單另外列出佔用與候補。

檢查腳本：`scripts/verify-manual-add-once.sql`（13 項）；`verify-manual-removal-promotion.sql` 增加分池與合池前後對照（共 34 項）；`verify-manual-seat-lifecycle.sql` 不再需要 `session_replication_role`（共 30 項）；`verify-seat-race.sh` 只容許預期的拒絕，並涵蓋同一筆代填同時送四次。

瀏覽器測試：`pnpm build && pnpm e2e`，35 則，資料庫為模擬。

## 2027-01-01 第三輪退修 R7（未套用到雲端）

再新增三支 forward-only migration，不改既有資料：

| 檔案 | 用途 |
| --- | --- |
| `20270101010000_new_gatherings_show_headcount.sql` | `events.roster_show_capacity` 的預設值改為 true，只影響之後新建的聚會 |
| `20270101020000_invitation_attendance_count.sql` | 邀請頁兩支函式的 `attending_count` 改為出席數（已確認席位加出席受邀者）；滿額判斷仍用佔用數 |
| `20270101030000_register_counts_every_occupied_seat.sql` | `register_for_event` 在單一名額池時以總佔用數判斷是否額滿 |

建立與編輯頁有「顯示人數」開關，預設開。不限人數的聚會顯示「已有 N 人」。

既有聚會的 `roster_show_capacity` 不會被這些 migration 改動：原本沒有顯示人數的聚會維持不顯示，主辦可到編輯頁自行打開。

檢查腳本：`scripts/verify-attendance-and-capacity.sql`（15 項）。瀏覽器測試共 39 則。

## 2027-01-02 第四輪退修 R8（未套用到雲端）

| 檔案 | 用途 |
| --- | --- |
| `20270102010000_public_gatherings_show_headcount.sql` | 資料 migration：既有 `visibility = 'public'` 的聚會打開顯示人數（業主 2027-01-01 裁定）。只有一句 update，重跑 0 筆。**必須在新畫面部署前套用** |
| `20270102020000_event_public_summary.sql` | `event_public_summary(slug)`：`/app/api/event-summary` 回傳的四個值，匿名可呼叫 |

`/app/api/event-summary` 不再使用 service role key：Worker 以 publishable key（只放 `apikey`）呼叫上面的函式。不存在、私密或未發布的代號回 404；主辦關閉人數時不回人數；資料庫讀取失敗回 502，聚會頁會顯示「人數沒有讀到」與「重讀人數」。

檢查腳本：`scripts/verify-event-public-summary.sql`（17 項，以匿名身分讀取，並直接執行資料 migration 檔兩次）。
