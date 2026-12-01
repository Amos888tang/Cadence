# Cadence

Cadence 團隊協作平台展示頁，支援 **Email 註冊、登入、忘記密碼（透過 [Resend](https://resend.com/emails) 寄送 6 位數驗證碼）與重設密碼** 完整流程。

## 線上版架構（GitHub Pages + Cloudflare Worker & D1）

- **前端網址（GitHub Pages）**：<https://amos888tang.github.io/Cadence/>
- **後端 API（Cloudflare Worker + D1）**：`https://cadence-auth.neil518-tang.workers.dev`
  - 程式碼位於 `cloudflare-worker/`（`worker.js`、`schema.sql`、`wrangler.toml`）
  - 打開線上版頁面時會自動連線至 Cloudflare Worker；本機開啟 `127.0.0.1:4173` 時則自動連線至本機 Express 伺服器。

### 重新部署 Cloudflare Worker

```bash
cd cloudflare-worker
npx wrangler d1 execute cadence-auth --file=./schema.sql --remote
npx wrangler deploy
```

設定或更新雲端環境金鑰：

```bash
cd cloudflare-worker
npx wrangler secret put RESEND_API_KEY
# 若日後驗證自有網域，也可設定自訂寄件者：
# npx wrangler secret put RESEND_FROM
```

---

## 本機開發（Node.js + Express）

### 1. 安裝相依套件

```bash
npm install
```

### 2. 設定環境變數（Resend API Key）

複製 `.env.example` 為 `.env`，並填入你的 Resend API Key（可於 <https://resend.com/api-keys> 建立）：

```bash
copy .env.example .env
```

編輯 `.env`：

```env
PORT=4173
APP_BASE_URL=http://127.0.0.1:4173
RESEND_API_KEY=re_你的API金鑰
RESEND_FROM=Cadence <onboarding@resend.dev>
```

> **Resend 寄信提醒**：
> - 尚未在 Resend 驗證自訂網域時，使用 `onboarding@resend.dev` **只能寄到你註冊 Resend 帳號的信箱**。
> - 開發測試時，請用你的 Resend 註冊信箱在頁面上註冊並點「忘記密碼」即可收信；若要寄給任意外部信箱，請先於 <https://resend.com/domains> 驗證自有網域，再將 `RESEND_FROM`（雲端與本機）改為該網域信箱。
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
