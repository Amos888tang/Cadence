# Cadence 團隊協作平台 — 完整程式與系統架構設計

這份架構文件依據 [index.html](../index.html) 落地頁所承諾的**全部產品功能**設計，並直接銜接目前已經上線的 **Cloudflare Worker + D1 + Email 認證後端**（[cloudflare-worker/worker.js](../cloudflare-worker/worker.js)），採「可漸進演進、低維運成本、原生支援跨時區與多區資料落地」的邊緣雲端架構。

---

## 1. 落地頁功能盤點與系統模組對應

| 落地頁區塊／文案 | 對應系統模組 | 方案層級 |
| --- | --- | --- |
| Email 註冊／登入／6 位數驗證碼重設密碼 | **Auth & Identity**（已實作） | 全方案 |
| 14 天全功能試用、無需信用卡、到期自動降級 Starter、資料保留 90 天 | **Billing & Entitlement Engine** | 全方案 |
| 看板與時間軸同步（同份工作、拖曳自動連動依賴） | **Work Graph Engine**（Tasks + Dependencies + Realtime） | Starter 以上 |
| 決策留痕（掛載在工作上：誰拍板、原因、修改紀錄） | **Decision Ledger** | Team 以上 |
| 非同步進度廣播（依團隊時區每日／每週自動摘要） | **Async Digest Scheduler** | Starter（每週）／Team（自訂） |
| 專案層級權限、完整欄位變更紀錄、CSV 稽核匯出 | **RBAC & Immutable Audit Log** | Team（紀錄）／Enterprise（匯出） |
| 匯入工具（Jira／Asana／Trello／CSV，含 30 天原系統對照期） | **Migration & Shadow-Sync Engine** | 全方案 |
| Slack、Microsoft Teams、GitHub 整合（僅推送需決定項目） | **Integration Hub & Notification Filter** | Team 以上 |
| SSO（SAML/OIDC）、SCIM 帳號同步、多區資料落地（新加坡／日本／歐洲） | **Enterprise Identity & Regional Data Plane** | Enterprise |

---

## 2. 系統總覽架構圖

```mermaid
flowchart TD
    subgraph Client["前端應用層 (Web App)"]
        LP["落地頁 (index.html / GitHub Pages)"]
        APP["Cadence 工作台 (app.html + Modular ES)"]
        KB["看板檢視 (Kanban)"]
        TL["時間軸檢視 (Timeline / Gantt)"]
        DL["決策留痕與活動流"]
        WIZ["匯入精靈 (Jira/Asana/Trello/CSV)"]
        APP --> KB
        APP --> TL
        APP --> DL
        APP --> WIZ
    end

    subgraph Edge["邊緣 API 與即時層 (Cloudflare Workers)"]
        GW["API Gateway & RBAC Guard"]
        AUTH["Auth / SSO / SCIM Service"]
        WORK["Projects / Tasks / Decisions API"]
        BILL["Trial / Plan Entitlement Service"]
        AUDIT["Audit Log & CSV Exporter"]
        DO["Durable Objects (專案房間 WebSocket 即時同步)"]
        GW --> AUTH
        GW --> WORK
        GW --> BILL
        GW --> AUDIT
        WORK --> DO
    end

    subgraph Async["非同步排程與佇列層"]
        CRON["Cloudflare Cron Triggers (每 15 分鐘掃描時區)"]
        Q_DIG["Queue: Digest Generator"]
        Q_IMP["Queue: Import & 30d Reconciler"]
        Q_INT["Queue: Webhook / Notification Dispatcher"]
        CRON --> Q_DIG
        WORK --> Q_INT
    end

    subgraph Data["多區資料平面 (依 Workspace Region 路由)"]
        D1_SG["D1 / Postgres (新加坡 SG - 預設)"]
        D1_JP["D1 / Postgres (日本 JP - Enterprise)"]
        D1_EU["D1 / Postgres (歐洲 EU - Enterprise)"]
        R2["R2 物件儲存 (CSV 匯入檔 / 稽核匯出檔 / 附件)"]
    end

    subgraph External["外部整合服務"]
        MAIL["寄信通道 (GAS Gmail / Resend)"]
        CHAT["Slack / Microsoft Teams"]
        GH["GitHub Webhooks & API"]
        IMP_SRC["Jira / Asana / Trello API"]
        IDP["企業 IdP (Okta / Entra ID / Google Workspace)"]
    end

    LP --> GW
    APP -- "HTTPS REST" --> GW
    APP -- "WebSocket" --> DO

    AUTH --> MAIL
    AUTH --> IDP
    GW --> D1_SG
    GW --> D1_JP
    GW --> D1_EU
    AUDIT --> R2
    Q_IMP --> R2
    Q_IMP --> IMP_SRC
    Q_DIG --> MAIL
    Q_DIG --> CHAT
    Q_INT --> CHAT
    Q_INT --> GH
    GH -- "Webhook" --> GW
```

---

## 3. 專案目錄結構（漸進演進）

```text
cadence/
├── index.html                      # 落地頁入口（同步備份於 Cadence-landing.html）
├── app.html                        # 登入後工作台入口（GitHub Pages & 本機 Express 共用）
├── app/                            # 工作台前端模組（零建置 ES Modules）
│   ├── app.css                     # Flat Design 工作台樣式（延用青綠／薄荷／橘色 CTA）
│   ├── api.js                      # 統一 API Client（自動切換本機／Cloudflare Worker）
│   ├── store.js                    # 看板與時間軸共用 Single Source of Truth Store
│   ├── main.js                     # 啟動流程、認證守門、工作區／專案切換
│   └── views/
│       ├── kanban.js               # 看板拖曳、欄位統計、卡片操作
│       ├── timeline.js             # 時間軸甘特圖、SVG 依賴連線、日期調整與自動順延
│       └── dialogs.js              # 任務／專案／權限管理原生 <dialog>
├── cloudflare-worker/              # 線上正式版後端（Cloudflare Worker + D1）
│   ├── worker.js                   # Auth + Workspaces + Projects RBAC + Tasks + Dependencies + Audit
│   ├── schema.sql                  # D1 資料庫結構
│   └── wrangler.toml               # Worker 與 D1 綁定設定
├── google-apps-script/
│   └── mail-relay.gs               # 免費免網域 Gmail 寄信通道
├── docs/
│   └── ARCHITECTURE.md             # 本架構文件
├── server.js                       # 本機開發伺服器（Express + 本地 JSON 持久化）
└── local-workspace-routes.js       # 本機開發用的 Phase 1 工作區／專案／任務 API
```

---

## 4. 核心資料庫設計（ER Model）

```mermaid
erDiagram
    users ||--o{ sessions : has
    users ||--o{ workspace_members : joins
    workspaces ||--o{ workspace_members : contains
    workspaces ||--o{ projects : owns
    workspaces ||--o{ audit_logs : records
    projects ||--o{ project_members : restricts
    projects ||--o{ tasks : contains
    tasks ||--o{ task_dependencies : precedes
    tasks ||--o{ decisions : anchors
    decisions ||--o{ decision_revisions : tracks
```

### Phase 1 核心資料表
- `workspaces`：工作區名稱、slug、區域（`sg`/`jp`/`eu`）、時區、`plan`、`subscription_status`、`trial_ends_at`（14 天）、`retention_ends_at`（90 天）。
- `workspace_members`：工作區成員與角色（`owner`/`admin`/`member`/`guest`）。
- `projects`：專案名稱、描述、可見性（`workspace`/`private`）、狀態（`active`/`archived`）。
- `project_members`：專案層級權限（`owner`/`editor`/`commenter`/`viewer`），保障私密專案不外洩。
- `tasks`：看板欄位（`todo`/`in_progress`/`done`）、排序、負責人、標籤、卡關備註（`blocker_note`）、起訖日（`start_date`/`due_date`）、已驗收標記（`accepted`）、版本號（`version`）。
- `task_dependencies`：任務前置／後續依賴關係（建立時檢查循環依賴；修改前置截止日時自動順延後續任務）。
- `audit_logs`：操作者、時間戳、異動對象與摘要紀錄。

---

## 5. 核心流程設計

### 5.1 看板與時間軸單一資料源雙向同步
- 前端由 `app/store.js` 統一持有 `tasks` 與 `dependencies`，看板與時間軸皆為同一份資料的投影視圖。
- 拖曳看板改變任務狀態，或於時間軸調整任務日期時，立即呼叫 `PATCH /api/projects/:pid/tasks/:tid`；若前置任務截止日延後，後端自動依拓撲順序順延相依後續任務，並回傳所有異動卡片一次更新兩個檢視。

### 5.2 專案層級權限控管（RBAC）
- `private` 專案僅對名列 `project_members` 的成員可見。
- 任務新增／編輯／刪除與依賴異動需要專案 `owner` 或 `editor` 角色；`viewer`／`commenter` 僅具檢視權限。

### 5.3 14 天試用與 Starter 配額機制
- 新建工作區預設進入 14 天 `trialing`（享有 Team 全功能，免信用卡）。
- 試用期滿未升級時自動降回 `starter`（不自動扣款），並保留既有資料 90 天（超額專案／成員轉唯讀保護，不刪除資料）；Starter 配額上限為 **5 位成員**、**3 個進行中專案**。

---

## 6. 核心 API 端點（Phase 1 + 後續擴充）

| 模組 | 方法與路徑 | 狀態 |
| --- | --- | --- |
| Auth | `POST /api/auth/{register,login,logout,forgot-password,reset-password}`、`GET /api/auth/me` | Phase 0 完成 |
| Workspaces | `GET/POST /api/workspaces`、`GET/POST/DELETE /api/workspaces/:wid/members` | Phase 1 實作 |
| Projects & RBAC | `GET/POST /api/workspaces/:wid/projects`、`PATCH/DELETE /api/projects/:pid`、`GET/PUT /api/projects/:pid/members` | Phase 1 實作 |
| Tasks & Timeline | `GET /api/projects/:pid/board`、`POST /api/projects/:pid/tasks`、`PATCH/DELETE /api/projects/:pid/tasks/:tid`、`POST/DELETE /api/projects/:pid/dependencies` | Phase 1 實作 |
| Decisions & Digests | `GET/POST/PATCH/DELETE /api/projects/:pid/decisions`、`GET/PUT /api/workspaces/:wid/digest-config`、`GET /digest-preview`、`POST /digest-send` ＋ Cloudflare Cron 每小時排程 | Phase 2 實作 |
| Imports & Integrations | `GET/POST /api/workspaces/:wid/imports`、`/{reconcile,complete,rollback}`、`GET/POST/PATCH/DELETE /integrations`、`POST /test`、`POST /simulate-github`、`POST /api/webhooks/github/:iid` | Phase 3 實作 |
| Enterprise | `GET /api/workspaces/:wid/audit-logs(/export)`、`GET /enterprise`、`PUT /enterprise/{sso,region,plan}`、`/enterprise/scim-tokens`、標準 SCIM 2.0 `GET/POST/PATCH/DELETE /scim/v2/Users` | Phase 4 實作 |
