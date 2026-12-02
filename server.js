const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const { Resend } = require('resend');
const { registerWorkspaceRoutes } = require('./local-workspace-routes');

const app = express();
const PORT = Number(process.env.PORT) || 4173;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const RESET_CODES_FILE = path.join(DATA_DIR, 'reset-codes.json');

const SESSION_COOKIE = 'cadence_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const RESET_CODE_TTL_MS = 15 * 60 * 1000;       // 15 minutes
const RESET_MAX_ATTEMPTS = 5;
const RESET_RATE_WINDOW_MS = 10 * 60 * 1000;    // 10 minutes
const RESET_RATE_LIMIT = 5;

const resetAttempts = new Map();

app.use(express.json({ limit: '16kb' }));

// ===== Local JSON persistence =====
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function readJson(filePath, fallback) {
  ensureDataDir();
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(filePath, data) {
  ensureDataDir();
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

// ===== Crypto & Cookie helpers =====
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  const [salt, keyHex] = String(storedHash || '').split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const stored = Buffer.from(keyHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function setSessionCookie(res, token) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (process.env.NODE_ENV === 'production') {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
}

function createSession(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256(rawToken);
  const now = Date.now();
  const sessions = readJson(SESSIONS_FILE, []).filter((s) => s.expiresAt > now);
  sessions.push({
    tokenHash,
    userId,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  });
  writeJson(SESSIONS_FILE, sessions);
  return rawToken;
}

function getAuthenticatedUser(req) {
  const authHeader = String(req.headers.authorization || '');
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = (bearerMatch && bearerMatch[1].trim()) || cookies[SESSION_COOKIE];
  if (!rawToken) return null;

  const tokenHash = sha256(rawToken);
  const now = Date.now();
  const sessions = readJson(SESSIONS_FILE, []);
  const session = sessions.find((s) => s.tokenHash === tokenHash && s.expiresAt > now);
  if (!session) return null;

  const users = readJson(USERS_FILE, []);
  const user = users.find((u) => u.id === session.userId);
  if (!user) return null;

  return { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt };
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function isRateLimited(key) {
  const now = Date.now();
  const timestamps = (resetAttempts.get(key) || []).filter((ts) => now - ts < RESET_RATE_WINDOW_MS);
  if (timestamps.length >= RESET_RATE_LIMIT) {
    resetAttempts.set(key, timestamps);
    return true;
  }
  timestamps.push(now);
  resetAttempts.set(key, timestamps);
  return false;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function getGasMailConfig() {
  const url = String(process.env.GAS_MAIL_URL || '').trim();
  const secret = String(process.env.GAS_MAIL_SECRET || '').trim();
  const senderName = String(process.env.GAS_SENDER_NAME || 'Cadence').trim() || 'Cadence';
  if (!url || url.includes('your_script_id')) {
    return null;
  }
  return { url, secret, senderName };
}

function getResendClient() {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (!apiKey || apiKey === 're_your_api_key_here') {
    return null;
  }
  return new Resend(apiKey);
}

function resolveMailProvider() {
  const mode = String(process.env.MAIL_PROVIDER || 'auto').trim().toLowerCase();
  const hasGas = Boolean(getGasMailConfig());
  const hasResend = Boolean(getResendClient());

  if (mode === 'gas') return hasGas ? 'gas' : 'none';
  if (mode === 'resend') return hasResend ? 'resend' : 'none';
  if (hasGas) return 'gas';
  if (hasResend) return 'resend';
  return 'none';
}

function buildResetEmailContent(user, code) {
  return {
    subject: `Cadence 重設密碼驗證碼：${code}`,
    text: [
      `嗨 ${user.name}，`,
      '',
      `你正在申請重設 Cadence 帳號（${user.email}）的密碼。`,
      `你的 6 位數驗證碼為：${code}`,
      '',
      '請在 15 分鐘內回到頁面輸入驗證碼並設定新密碼。',
      '如果這不是你本人操作，直接忽略這封信即可。',
    ].join('\n'),
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft JhengHei', sans-serif; max-width: 520px; margin: 0 auto; padding: 28px; background: #F0FDFA; color: #134E4A; border-radius: 14px; border: 1px solid #99F6E4;">
        <h1 style="margin: 0 0 12px; font-size: 22px; color: #0F766E;">重設你的 Cadence 密碼</h1>
        <p style="margin: 0 0 18px; line-height: 1.65; color: #334E4B;">
          嗨 ${escapeHtml(user.name)}，我們收到帳號 <strong>${escapeHtml(user.email)}</strong> 的密碼重設申請。請於 15 分鐘內輸入下方 6 位數驗證碼：
        </p>
        <div style="margin: 0 0 20px; padding: 18px 20px; background: #FFFFFF; border: 2px solid #0D9488; border-radius: 12px; text-align: center;">
          <span style="font-size: 32px; font-weight: 800; letter-spacing: 0.25em; color: #0F766E; font-variant-numeric: tabular-nums;">
            ${escapeHtml(code)}
          </span>
        </div>
        <p style="margin: 0; font-size: 13px; color: #4B6360;">
          驗證碼有效時間為 15 分鐘。如果這不是你本人操作，請忽略這封信，你的密碼不會被變更。
        </p>
      </div>
    `,
  };
}

function removeResetCodeForEmail(email) {
  const remaining = readJson(RESET_CODES_FILE, []).filter((c) => c.email !== email);
  writeJson(RESET_CODES_FILE, remaining);
}

// ===== Safe explicit static page routes (never exposes .env / server.js / data/) =====
app.get(['/', '/index.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/Cadence-landing.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'Cadence-landing.html'));
});

app.get('/app.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'app.html'));
});

app.use('/app', express.static(path.join(__dirname, 'app')));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'cadence-auth-local',
    mailProvider: resolveMailProvider(),
    time: Date.now(),
  });
});

// ===== Auth API =====
app.get('/api/auth/me', (req, res) => {
  const user = getAuthenticatedUser(req);
  res.json({ user });
});

app.post('/api/auth/register', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');

  if (!name || name.length > 80) {
    return res.status(400).json({ error: '請輸入姓名（1 至 80 字）。' });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: '請輸入有效的 Email 格式。' });
  }
  if (password.length < 8 || password.length > 128) {
    return res.status(400).json({ error: '密碼長度需為 8 至 128 個字元。' });
  }

  const users = readJson(USERS_FILE, []);
  if (users.some((u) => u.email === email)) {
    return res.status(409).json({ error: '這個 Email 已經註冊過，請直接登入或使用忘記密碼。' });
  }

  const user = {
    id: crypto.randomUUID(),
    name,
    email,
    passwordHash: hashPassword(password),
    createdAt: new Date().toISOString(),
  };

  users.push(user);
  writeJson(USERS_FILE, users);

  const sessionToken = createSession(user.id);
  setSessionCookie(res, sessionToken);

  return res.status(201).json({
    message: '註冊成功，歡迎加入 Cadence！',
    user: { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt },
  });
});

app.post('/api/auth/login', (req, res) => {
  const email = normalizeEmail(req.body?.email);
  const password = String(req.body?.password || '');

  if (!isValidEmail(email) || !password) {
    return res.status(400).json({ error: '請輸入 Email 與密碼。' });
  }

  const users = readJson(USERS_FILE, []);
  const user = users.find((u) => u.email === email);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Email 或密碼不正確。' });
  }

  const sessionToken = createSession(user.id);
  setSessionCookie(res, sessionToken);

  return res.json({
    message: '登入成功。',
    user: { id: user.id, name: user.name, email: user.email, createdAt: user.createdAt },
  });
});

app.post('/api/auth/logout', (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  const rawToken = cookies[SESSION_COOKIE];
  if (rawToken) {
    const tokenHash = sha256(rawToken);
    const sessions = readJson(SESSIONS_FILE, []).filter((s) => s.tokenHash !== tokenHash);
    writeJson(SESSIONS_FILE, sessions);
  }
  clearSessionCookie(res);
  res.json({ message: '已登出。' });
});

async function handlePasswordResetRequest(req, res) {
  const email = normalizeEmail(req.body?.email);
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: '請輸入有效的 Email 格式。' });
  }

  const rateKey = `${req.ip}:${email}`;
  if (isRateLimited(rateKey)) {
    return res.status(429).json({ error: '請求過於頻繁，請稍候幾分鐘再試。' });
  }

  const provider = resolveMailProvider();
  if (provider === 'none') {
    return res.status(503).json({
      error: '尚未在 .env 設定寄信服務（請填入 GAS_MAIL_URL 與 GAS_MAIL_SECRET，或填入 RESEND_API_KEY）後重新啟動伺服器。',
    });
  }
  if (provider === 'gas') {
    const gas = getGasMailConfig();
    if (!gas || !gas.secret || gas.secret === 'your_shared_secret_here') {
      return res.status(503).json({
        error: '尚未在 .env 設定有效的 GAS_MAIL_SECRET，請填入與 Google Apps Script 相同的密鑰後重新啟動伺服器。',
      });
    }
  }

  const users = readJson(USERS_FILE, []);
  const user = users.find((u) => u.email === email);

  // 避免洩漏帳號是否存在
  const genericSuccess = {
    message: '如果此 Email 已註冊，我們已寄出 6 位數驗證碼至你的信箱，請於 15 分鐘內檢查收件匣（若未看到可檢查垃圾郵件匣）。',
  };

  if (!user) {
    return res.json(genericSuccess);
  }

  const code = String(crypto.randomInt(100000, 1000000));
  const codeHash = sha256(`${user.email}:${code}`);
  const now = Date.now();

  const existingCodes = readJson(RESET_CODES_FILE, []).filter(
    (c) => c.expiresAt > now && c.userId !== user.id
  );
  existingCodes.push({
    email: user.email,
    userId: user.id,
    codeHash,
    attempts: 0,
    createdAt: now,
    expiresAt: now + RESET_CODE_TTL_MS,
  });
  writeJson(RESET_CODES_FILE, existingCodes);

  const content = buildResetEmailContent(user, code);
  const toAddress = user.email;

  if (provider === 'gas') {
    const gas = getGasMailConfig();
    try {
      const response = await fetch(gas.url, {
        method: 'POST',
        redirect: 'follow',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify({
          secret: gas.secret,
          to: toAddress,
          subject: content.subject,
          text: content.text,
          html: content.html,
          senderName: gas.senderName,
        }),
      });

      const rawText = await response.text().catch(() => '');
      let data = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }

      if (!response.ok || !data || typeof data.ok !== 'boolean') {
        removeResetCodeForEmail(user.email);
        console.error('[GAS Mail Invalid Response]', response.status, rawText.slice(0, 300));
        return res.status(502).json({
          error: 'Google Apps Script 寄信服務回應異常（請確認網頁應用程式網址正確，且「誰可以存取」已設為「所有人」）。',
        });
      }

      if (!data.ok) {
        removeResetCodeForEmail(user.email);
        console.error('[GAS Mail Error]', data);
        return res.status(502).json({
          error: `Gmail 寄信失敗：${data.error || '請檢查 GAS_MAIL_SECRET 與 Apps Script 部署設定。'}`,
        });
      }

      console.log(`[GAS Mail] Password reset code sent to ${toAddress} (remaining quota: ${data.remainingDailyQuota ?? 'unknown'})`);
      return res.json(genericSuccess);
    } catch (err) {
      removeResetCodeForEmail(user.email);
      console.error('[GAS Mail Exception]', err);
      return res.status(502).json({ error: '無法連線至 Google Apps Script 寄信服務，請稍後再試。' });
    }
  }

  const resend = getResendClient();
  const fromAddress = (process.env.RESEND_FROM || 'Cadence <onboarding@resend.dev>').trim();

  try {
    const { data, error } = await resend.emails.send({
      from: fromAddress,
      to: [toAddress],
      subject: content.subject,
      text: content.text,
      html: content.html,
    });

    if (error) {
      removeResetCodeForEmail(user.email);
      console.error('[Resend Error]', error);
      const isSandboxRestriction = /only send testing emails to your own email address/i.test(
        error.message || ''
      );
      return res.status(502).json({
        error: isSandboxRestriction
          ? 'Resend 預設寄件者 onboarding@resend.dev 只能寄到你註冊 Resend 的信箱。請設定 Google Apps Script 寄信通道（GAS_MAIL_URL / GAS_MAIL_SECRET），或在 Resend 驗證自有網域並更新 RESEND_FROM。'
          : `Resend 寄信失敗：${error.message || '請檢查 RESEND_API_KEY 與寄件者設定。'}`,
      });
    }

    console.log(`[Resend] Password reset code sent to ${toAddress} (id: ${data?.id})`);
    return res.json(genericSuccess);
  } catch (err) {
    removeResetCodeForEmail(user.email);
    console.error('[Resend Exception]', err);
    return res.status(502).json({ error: '無法連線至 Resend 寄信服務，請稍後再試。' });
  }
}

function handlePasswordResetConfirm(req, res) {
  const email = normalizeEmail(req.body?.email);
  const code = String(req.body?.code || '').trim();
  const newPassword = String(req.body?.newPassword || '');

  if (!isValidEmail(email)) {
    return res.status(400).json({ error: '請輸入有效的 Email 格式。' });
  }
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: '請輸入 6 位數驗證碼。' });
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    return res.status(400).json({ error: '新密碼長度需為 8 至 128 個字元。' });
  }

  const now = Date.now();
  const codes = readJson(RESET_CODES_FILE, []).filter((c) => c.expiresAt > now);
  const idx = codes.findIndex((c) => c.email === email);

  if (idx === -1) {
    writeJson(RESET_CODES_FILE, codes);
    return res.status(400).json({ error: '驗證碼無效或已過期，請重新申請寄送驗證碼。' });
  }

  const record = codes[idx];
  const expectedHash = sha256(`${email}:${code}`);

  if (!safeEqualHex(expectedHash, record.codeHash)) {
    record.attempts = (record.attempts || 0) + 1;
    if (record.attempts >= RESET_MAX_ATTEMPTS) {
      codes.splice(idx, 1);
      writeJson(RESET_CODES_FILE, codes);
      return res.status(400).json({ error: '驗證碼錯誤次數過多，已失效，請重新寄送驗證碼。' });
    }
    codes[idx] = record;
    writeJson(RESET_CODES_FILE, codes);
    return res.status(400).json({ error: '驗證碼不正確，請重新確認信件內容。' });
  }

  const users = readJson(USERS_FILE, []);
  const userIndex = users.findIndex((u) => u.id === record.userId);
  if (userIndex === -1) {
    return res.status(400).json({ error: '找不到對應的使用者帳號。' });
  }

  users[userIndex].passwordHash = hashPassword(newPassword);
  users[userIndex].updatedAt = new Date().toISOString();
  writeJson(USERS_FILE, users);

  // 移除已使用的驗證碼並登出舊的 session
  codes.splice(idx, 1);
  writeJson(RESET_CODES_FILE, codes);
  const sessions = readJson(SESSIONS_FILE, []).filter((s) => s.userId !== record.userId);
  writeJson(SESSIONS_FILE, sessions);

  return res.json({ message: '密碼已重設成功，現在請使用新密碼登入。' });
}

app.post('/api/auth/forgot-password', handlePasswordResetRequest);
app.post('/api/password/reset/request', handlePasswordResetRequest);

app.post('/api/auth/reset-password', handlePasswordResetConfirm);
app.post('/api/password/reset/confirm', handlePasswordResetConfirm);

async function sendMailMessage(toAddress, content) {
  const provider = resolveMailProvider();
  if (provider === 'none') {
    throw new Error('尚未在 .env 設定寄信服務（GAS_MAIL_URL / GAS_MAIL_SECRET 或 RESEND_API_KEY）。');
  }
  if (provider === 'gas') {
    const gas = getGasMailConfig();
    if (!gas || !gas.secret || gas.secret === 'your_shared_secret_here') {
      throw new Error('尚未在 .env 設定有效的 GAS_MAIL_SECRET。');
    }
    const response = await fetch(gas.url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        secret: gas.secret,
        to: toAddress,
        subject: content.subject,
        text: content.text,
        html: content.html,
        senderName: gas.senderName,
      }),
    });
    const rawText = await response.text().catch(() => '');
    let data = null;
    try { data = JSON.parse(rawText); } catch {}
    if (!response.ok || !data || typeof data.ok !== 'boolean') {
      throw new Error('Google Apps Script 寄信服務回應異常。');
    }
    if (!data.ok) {
      throw new Error(data.error || 'Gmail 寄信失敗。');
    }
    return;
  }
  const resend = getResendClient();
  if (!resend) throw new Error('尚未設定有效的 RESEND_API_KEY。');
  const fromAddress = (process.env.RESEND_FROM || 'Cadence <onboarding@resend.dev>').trim();
  const { error } = await resend.emails.send({
    from: fromAddress,
    to: [toAddress],
    subject: content.subject,
    text: content.text,
    html: content.html,
  });
  if (error) {
    throw new Error(error.message || 'Resend 寄信失敗。');
  }
}

registerWorkspaceRoutes(app, {
  DATA_DIR,
  USERS_FILE,
  readJson,
  writeJson,
  getAuthenticatedUser,
  sendMailMessage,
  resolveMailProvider,
});

app.listen(PORT, HOST, () => {
  console.log(`Cadence server running at http://${HOST}:${PORT}`);
  const provider = resolveMailProvider();
  if (provider === 'none') {
    console.log('[Notice] 尚未設定寄信服務；請複製 .env.example 為 .env 並設定 GAS_MAIL_URL / GAS_MAIL_SECRET（或 RESEND_API_KEY）。');
  } else {
    console.log(`[Mail] 使用寄信通道：${provider === 'gas' ? 'Google Apps Script (Gmail)' : 'Resend'}`);
  }
});
