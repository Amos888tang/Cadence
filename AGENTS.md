# Cadence — Project Context & Agent Guidelines

這份檔案供 AI 助手在公司或家裡開啟新對話時快速銜接專案狀態（**請勿在此檔寫入任何 API Key 或私人機密資訊**）。

## 專案概況

- **產品定位**：Cadence 團隊協作平台展示頁（繁體中文／台灣），內含 Email 註冊、登入、登出，以及透過 Resend 寄送 6 位數驗證碼的忘記密碼／重設密碼完整流程。
- **GitHub 倉庫**：`https://github.com/Amos888tang/cadence`（Public，主分支 `main`）
- **線上前端（GitHub Pages）**：`https://amos888tang.github.io/cadence/`
- **線上後端（Cloudflare Worker + D1）**：`https://cadence-auth.neil518-tang.workers.dev`
  - Worker 設定與程式碼位於 `cloudflare-worker/`（`worker.js`、`schema.sql`、`wrangler.toml`）
  - D1 資料庫名稱：`cadence-auth`（APAC 區，資料表：`users`、`sessions`、`reset_codes`）

## 檔案結構

- `index.html`：主頁面（GitHub Pages 入口），含原生 `<dialog>` 認證彈窗與跨網域 Bearer Token 邏輯；本機開啟 `127.0.0.1:4173` 時自動連本機 Express，線上開啟時自動連 Cloudflare Worker。
- `Cadence-landing.html`：與 `index.html` 保持同步的備份檔名；**修改 `index.html` 後請同步複製至 `Cadence-landing.html`**。
- `app.html`、`app/`：Phase 1–4 完整團隊協作工作台（零建置 ES Modules），支援工作區、14 天試用與 Starter 配額、專案層級權限（RBAC）、看板 ↔ 時間軸雙向同步、相依性自動順延、決策留痕與修訂歷史、非同步進度廣播排程與即時寄送、Jira／Asana／Trello／CSV 匯入精靈（含 30 天原系統對照與還原）、Slack／Teams 降噪通知過濾與 GitHub Webhook 同步，以及 **Enterprise 稽核 CSV 匯出、SSO（SAML／OIDC）、SCIM v2 自動佈建與多區資料落地（SG／JP／EU）**。
- `cloudflare-worker/`：線上正式版後端（`worker.js`、`workspace-routes.js`、`phase2-routes.js`、`phase3-routes.js`、`phase4-routes.js`、`schema.sql`、`wrangler.toml`，搭配 D1、每小時 Cron Trigger、SCIM v2 端點與 Google Apps Script Gmail / Resend 雙通道寄信）。
- `google-apps-script/mail-relay.gs`：免費免網域 Gmail 寄信中繼腳本（Google Apps Script Web App，搭配 `GAS_MAIL_URL` 與 `GAS_MAIL_SECRET`）。
- `docs/ARCHITECTURE.md`：完整系統與程式架構設計文件。
- `server.js`、`local-workspace-routes.js`、`package.json`、`.env.example`：選用的本機 Node.js／Express 開發伺服器。
- `README.md`：部署與本機啟動說明。

## 設計與開發規範

1. **視覺風格**：Flat Design，主色青綠（`#0D9488` / `#0F766E`）、淺薄荷底（`#F0FDFA`）、行動橘色 CTA（`#EA580C`），字體為 `Plus Jakarta Sans` 搭配繁體中文系統字體；圖示皆為 inline SVG。
2. **無障礙與現代標準**：彈窗使用原生 `<dialog closedby="any">` 搭配 `showModal()`，表單具備正確的 `<label>`、`autocomplete`（`username`、`current-password`、`new-password`、`one-time-code`）、顯示密碼切換與 `aria-live` 狀態提示。
3. **寄信規則（Google Apps Script Gmail / Resend 雙通道）**：
   - 一律直接寄給使用者註冊的 Email（`to: user.email`），不加轉寄覆寫。
   - 忘記密碼採兩段式 6 位數驗證碼（15 分鐘有效、錯誤 5 次鎖定失效），寄信失敗時自動清除未寄出的驗證碼，密碼重設成功後自動使舊 Session 全部失效。
   - 預設模式 `MAIL_PROVIDER=auto`：若有設定 `GAS_MAIL_URL` 與 `GAS_MAIL_SECRET`，優先透過 Google Apps Script（Gmail）寄給任意外部信箱；否則退回使用 `RESEND_API_KEY`（Resend 預設 `onboarding@resend.dev` 僅限寄給註冊 Resend 的信箱，驗證自有網域後設定 `RESEND_FROM` 即可寄任意外部信箱）。
4. **安全規則**：絕不提交 `.env`、`data/`、`.wrangler/` 或 `node_modules/` 至 GitHub（均列於 `.gitignore`）。

## 常用工作流程

### 跨電腦同步與更新前端（GitHub Pages）

```bash
git pull
# 修改 index.html 並同步至 Cadence-landing.html
git add .
git commit -m "update: ..."
git push
```

推送至 `main` 後，GitHub Actions 會在約 30–60 秒內自動更新 `https://amos888tang.github.io/cadence/`。

### 更新 Cloudflare Worker 後端

```bash
cd cloudflare-worker
# 若有異動 schema.sql，先執行：
# npx wrangler d1 execute cadence-auth --file=./schema.sql --remote
npx wrangler deploy
```

更新雲端環境金鑰（金鑰儲存在 Cloudflare 雲端，跨電腦無需重設）：

```bash
cd cloudflare-worker
# 方案 A（免費免網域 Gmail 通道）
npx wrangler secret put GAS_MAIL_URL
npx wrangler secret put GAS_MAIL_SECRET

# 方案 B（Resend）
# npx wrangler secret put RESEND_API_KEY
# npx wrangler secret put RESEND_FROM
```
