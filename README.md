# Cadence

Cadence 團隊協作平台展示頁，支援 **Email 註冊、登入、忘記密碼（寄送 6 位數驗證碼）與重設密碼** 完整流程。寄信支援 **Google Apps Script（Gmail 免費寄給任意外部信箱，免自有網域）** 與 **[Resend](https://resend.com/emails)** 雙通道。

## 線上版架構（GitHub Pages + Cloudflare Worker & D1）

- **前端網址（GitHub Pages）**：<https://amos888tang.github.io/cadence/>
- **後端 API（Cloudflare Worker + D1）**：`https://cadence-auth.neil518-tang.workers.dev`
  - 程式碼位於 `cloudflare-worker/`（`worker.js`、`schema.sql`、`wrangler.toml`）
  - 打開線上版頁面時會自動連線至 Cloudflare Worker；本機開啟 `127.0.0.1:4173` 時則自動連線至本機 Express 伺服器。

### 設定免費寄信通道（Google Apps Script / Gmail，免自有網域）

若尚未購買或驗證自有網域，Resend 預設寄件者 `onboarding@resend.dev` 僅能寄到你註冊 Resend 帳號的信箱。可使用專案內附的 `google-apps-script/mail-relay.gs`，透過你的 Gmail 免費寄信給任意外部 Email（每日 100 封免費額度）：

1. 前往 <https://script.google.com/> 建立「新專案」，將 `google-apps-script/mail-relay.gs` 內容完整貼入 `Code.gs` 並儲存。
2. 到左側「專案設定」→「指令碼屬性」新增：
   - 屬性名稱：`MAIL_SECRET`
   - 值：自訂高強度隨機字串（例如 32 字元英數亂碼）
3. 回到編輯器執行一次 `authorizeMailScope` 函式，完成 Gmail 寄信授權。
4. 點選右上角「部署」→「新增部署作業」→ 類型選「網頁應用程式」：
   - **執行身分**：我
   - **誰可以存取**：所有人
   - 複製部署完成後的網址（`https://script.google.com/macros/s/.../exec`）。
5. 將網址與密鑰寫入 Cloudflare Worker Secret 並部署：

```bash
cd cloudflare-worker
npx wrangler secret put GAS_MAIL_URL
npx wrangler secret put GAS_MAIL_SECRET
npx wrangler deploy
```

> 當 `GAS_MAIL_URL` 與 `GAS_MAIL_SECRET` 皆已設定時，系統會自動優先使用 Google Apps Script（Gmail）寄信；可開啟 `https://cadence-auth.neil518-tang.workers.dev/api/health` 確認回傳 `"mailProvider": "gas"`。

### 重新部署 Cloudflare Worker

```bash
cd cloudflare-worker
npx wrangler d1 execute cadence-auth --file=./schema.sql --remote
npx wrangler deploy
```

若改用 Resend（搭配自有網域），可設定或更新雲端環境金鑰：

```bash
cd cloudflare-worker
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put RESEND_FROM
# 若同時留有 GAS_MAIL_URL 但想強制改走 Resend，可設 MAIL_PROVIDER=resend
```

---

## 本機開發（Node.js + Express）

### 1. 安裝相依套件

```bash
npm install
```

### 2. 設定環境變數（Google Apps Script 或 Resend）

複製 `.env.example` 為 `.env`，依需求填入 Google Apps Script 寄信通道或 Resend API Key：

```bash
copy .env.example .env
```

編輯 `.env`：

```env
PORT=4173
APP_BASE_URL=http://127.0.0.1:4173
MAIL_PROVIDER=auto

# 方案 A（免自有網域，可寄任意信箱）
GAS_MAIL_URL=https://script.google.com/macros/s/你的ID/exec
GAS_MAIL_SECRET=你的高強度隨機密鑰
GAS_SENDER_NAME=Cadence

# 方案 B（選用，若改用 Resend）
# RESEND_API_KEY=re_你的API金鑰
# RESEND_FROM=Cadence <onboarding@resend.dev>
```

> **寄信通道提醒**：
> - 設定 `GAS_MAIL_URL` + `GAS_MAIL_SECRET` 後，可直接透過你的 Gmail 寄給任意外部 Email。
> - 若改用 Resend 且尚未驗證自訂網域，`onboarding@resend.dev` **只能寄到你註冊 Resend 帳號的信箱**；驗證自有網域後再更新 `RESEND_FROM` 即可。
> - `.env`、`.wrangler/` 與本機使用者資料夾 `data/` 皆已加入 `.gitignore`，不會被推送至 GitHub。

### 3. 啟動本機伺服器

```bash
npm start
```

啟動後於瀏覽器開啟：`http://127.0.0.1:4173`

## API 端點

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| `GET` | `/api/health` | 健康檢查（Cloudflare Worker） |
| `POST` | `/api/auth/register` | Email 註冊帳號 |
| `POST` | `/api/auth/login` | Email 登入並核發 Session Token |
| `GET` | `/api/auth/me` | 取得目前登入的使用者資訊 |
| `POST` | `/api/auth/logout` | 登出並清除 Session |
| `POST` | `/api/auth/forgot-password`（相容 `/api/password/reset/request`） | 產生 15 分鐘有效 6 位數驗證碼並透過 Resend 寄信 |
| `POST` | `/api/auth/reset-password`（相容 `/api/password/reset/confirm`） | 驗證 6 位數驗證碼（最多 5 次錯誤鎖定）並更新密碼 |
