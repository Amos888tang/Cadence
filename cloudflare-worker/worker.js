/**
 * Cadence Auth Backend — Cloudflare Worker + D1 + Gmail (Apps Script) / Resend
 *
 * Routes:
 *   GET  /api/health
 *   GET  /api/auth/me                     (Authorization: Bearer <token>)
 *   POST /api/auth/register               { name, email, password }
 *   POST /api/auth/login                  { email, password }
 *   POST /api/auth/logout                 (Authorization: Bearer <token>)
 *   POST /api/auth/forgot-password        { email }   (alias: /api/password/reset/request)
 *   POST /api/auth/reset-password         { email, code, newPassword } (alias: /api/password/reset/confirm)
 */

import { handleWorkspaceRoute } from './workspace-routes.js';
import { handlePhase2Route, runScheduledDigests } from './phase2-routes.js';
import { handlePhase3Route } from './phase3-routes.js';
import { handlePhase4Route } from './phase4-routes.js';

const SESSION_DAYS = 7;
const RESET_CODE_MINUTES = 15;
const RESET_MAX_ATTEMPTS = 5;
const PBKDF2_ITERATIONS = 100000;

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if ((path === '/' || path === '/api/health') && request.method === 'GET') {
        return json(
          {
            ok: true,
            service: 'cadence-auth',
            mailProvider: resolveMailProvider(env),
            time: Date.now(),
          },
          200,
          cors
        );
      }
      if (path === '/api/auth/me' && request.method === 'GET') {
        return await handleMe(request, env, cors);
      }
      if (path === '/api/auth/register' && request.method === 'POST') {
        return await handleRegister(request, env, cors);
      }
      if (path === '/api/auth/login' && request.method === 'POST') {
        return await handleLogin(request, env, cors);
      }
      if (path === '/api/auth/logout' && request.method === 'POST') {
        return await handleLogout(request, env, cors);
      }
      if (
        (path === '/api/auth/forgot-password' || path === '/api/password/reset/request') &&
        request.method === 'POST'
      ) {
        return await handleForgotPassword(request, env, cors);
      }
      if (
        (path === '/api/auth/reset-password' || path === '/api/password/reset/confirm') &&
        request.method === 'POST'
      ) {
        return await handleResetPassword(request, env, cors);
      }
      const phase4Response = await handlePhase4Route(request, env, cors, {
        json,
        readJson,
        getAuthenticatedUser,
      });
      if (phase4Response) {
        return phase4Response;
      }
      const phase3Response = await handlePhase3Route(request, env, cors, {
        json,
        readJson,
        getAuthenticatedUser,
      });
      if (phase3Response) {
        return phase3Response;
      }
      const phase2Response = await handlePhase2Route(request, env, cors, {
        json,
        readJson,
        getAuthenticatedUser,
        sendMailMessage,
        resolveMailProvider,
      });
      if (phase2Response) {
        return phase2Response;
      }
      const wsResponse = await handleWorkspaceRoute(request, env, cors, {
        json,
        readJson,
        getAuthenticatedUser,
      });
      if (wsResponse) {
        return wsResponse;
      }
      return json({ error: '找不到這個路徑。' }, 404, cors);
    } catch (err) {
      const status = (err && err.status) || 500;
      return json({ error: (err && err.message) || '伺服器發生未預期的錯誤。' }, status, cors);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledDigests(env, sendMailMessage, resolveMailProvider));
  },
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ---------- CORS & HTTP Helpers ---------- */

function corsHeaders(request, env) {
  const allow = String(env.ALLOW_ORIGIN || 'https://amos888tang.github.io')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  const okOrigin = allow.includes('*')
    ? '*'
    : allow.includes(origin)
      ? origin
      : allow[0] || 'https://amos888tang.github.io';

  return {
    'Access-Control-Allow-Origin': okOrigin,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization,Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors),
  });
}

async function readJson(request) {
  const type = request.headers.get('Content-Type') || '';
  if (!type.toLowerCase().includes('application/json')) {
    throw new HttpError(400, 'Content-Type 需為 application/json。');
  }
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, 'JSON 格式不正確。');
  }
}

/* ---------- Crypto & Validation ---------- */

function bufToHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex) {
  const arr = new Uint8Array(hex.length / 2);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return arr;
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bufToHex(bytes);
}

function randomSixDigitCode() {
  // Unbiased 6-digit code in [100000, 999999]
  const limit = 900000;
  const maxValid = Math.floor(0xffffffff / limit) * limit;
  const buf = new Uint32Array(1);
  let val = 0;
  do {
    crypto.getRandomValues(buf);
    val = buf[0];
  } while (val >= maxValid);
  return String(100000 + (val % limit));
}

async function sha256Hex(str) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return bufToHex(hash);
}

async function pbkdf2Hex(password, saltHex) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: hexToBytes(saltHex),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    key,
    256
  );
  return bufToHex(bits);
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/* ---------- Sessions ---------- */

async function createSession(env, userId) {
  const rawToken = randomHex(32);
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * 24 * 60 * 60 * 1000;
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'
  )
    .bind(tokenHash, userId, now, expiresAt)
    .run();
  return rawToken;
}

async function getBearerToken(request) {
  const auth = request.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

async function getAuthenticatedUser(request, env) {
  const rawToken = await getBearerToken(request);
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const session = await env.DB.prepare(
    'SELECT user_id, expires_at FROM sessions WHERE token_hash = ?'
  )
    .bind(tokenHash)
    .first();

  if (!session) return null;
  if (session.expires_at <= Date.now()) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }

  const user = await env.DB.prepare(
    'SELECT id, name, email, created_at FROM users WHERE id = ?'
  )
    .bind(session.user_id)
    .first();

  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: new Date(user.created_at).toISOString(),
  };
}

/* ---------- Auth Handlers ---------- */

async function handleMe(request, env, cors) {
  const user = await getAuthenticatedUser(request, env);
  return json({ user }, 200, cors);
}

async function handleRegister(request, env, cors) {
  const body = await readJson(request);
  const name = String(body.name || '').trim();
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');

  if (!name || name.length > 80) {
    return json({ error: '請輸入姓名（1 至 80 字）。' }, 400, cors);
  }
  if (!isValidEmail(email)) {
    return json({ error: '請輸入有效的 Email 格式。' }, 400, cors);
  }
  if (password.length < 8 || password.length > 128) {
    return json({ error: '密碼長度需為 8 至 128 個字元。' }, 400, cors);
  }

  const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) {
    return json({ error: '這個 Email 已經註冊過，請直接登入或使用忘記密碼。' }, 409, cors);
  }

  const id = crypto.randomUUID();
  const salt = randomHex(16);
  const pwHash = await pbkdf2Hex(password, salt);
  const now = Date.now();

  await env.DB.prepare(
    'INSERT INTO users (id, name, email, pw_hash, salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, name, email, pwHash, salt, now, now)
    .run();

  const token = await createSession(env, id);
  return json(
    {
      message: '註冊成功，歡迎加入 Cadence！',
      token,
      user: { id, name, email, createdAt: new Date(now).toISOString() },
    },
    201,
    cors
  );
}

async function handleLogin(request, env, cors) {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const password = String(body.password || '');

  if (!isValidEmail(email) || !password) {
    return json({ error: '請輸入 Email 與密碼。' }, 400, cors);
  }

  const user = await env.DB.prepare(
    'SELECT id, name, email, pw_hash, salt, created_at FROM users WHERE email = ?'
  )
    .bind(email)
    .first();

  if (!user) {
    return json({ error: 'Email 或密碼不正確。' }, 401, cors);
  }

  const computed = await pbkdf2Hex(password, user.salt);
  if (!constantTimeEqual(computed, user.pw_hash)) {
    return json({ error: 'Email 或密碼不正確。' }, 401, cors);
  }

  const token = await createSession(env, user.id);
  return json(
    {
      message: '登入成功。',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        createdAt: new Date(user.created_at).toISOString(),
      },
    },
    200,
    cors
  );
}

async function handleLogout(request, env, cors) {
  const rawToken = await getBearerToken(request);
  if (rawToken) {
    const tokenHash = await sha256Hex(rawToken);
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
  }
  return json({ message: '已登出。' }, 200, cors);
}

/* ---------- Forgot / Reset Password (Gmail Apps Script / Resend 6-digit code) ---------- */

function resolveMailProvider(env) {
  const mode = String(env.MAIL_PROVIDER || 'auto').trim().toLowerCase();
  const hasGas = Boolean(String(env.GAS_MAIL_URL || '').trim());
  const hasResend = Boolean(String(env.RESEND_API_KEY || '').trim());

  if (mode === 'gas') return hasGas ? 'gas' : 'none';
  if (mode === 'resend') return hasResend ? 'resend' : 'none';
  if (hasGas) return 'gas';
  if (hasResend) return 'resend';
  return 'none';
}

function ensureMailConfigured(env) {
  const provider = resolveMailProvider(env);
  if (provider === 'gas') {
    if (!String(env.GAS_MAIL_SECRET || '').trim()) {
      throw new HttpError(
        503,
        '雲端後端尚未設定 GAS_MAIL_SECRET（請執行 npx wrangler secret put GAS_MAIL_SECRET）。'
      );
    }
    return 'gas';
  }
  if (provider === 'resend') {
    return 'resend';
  }
  throw new HttpError(
    503,
    '雲端後端尚未設定寄信服務（請設定 GAS_MAIL_URL 與 GAS_MAIL_SECRET，或設定 RESEND_API_KEY）。'
  );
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
      `請在 ${RESET_CODE_MINUTES} 分鐘內回到頁面輸入驗證碼並設定新密碼。`,
      '如果這不是你本人操作，直接忽略這封信即可。',
    ].join('\n'),
    html: `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft JhengHei', sans-serif; max-width: 520px; margin: 0 auto; padding: 28px; background: #F0FDFA; color: #134E4A; border-radius: 14px; border: 1px solid #99F6E4;">
        <h1 style="margin: 0 0 12px; font-size: 22px; color: #0F766E;">重設你的 Cadence 密碼</h1>
        <p style="margin: 0 0 18px; line-height: 1.65; color: #334E4B;">
          嗨 ${escapeHtml(user.name)}，我們收到帳號 <strong>${escapeHtml(user.email)}</strong> 的密碼重設申請。請於 ${RESET_CODE_MINUTES} 分鐘內輸入下方 6 位數驗證碼：
        </p>
        <div style="margin: 0 0 20px; padding: 18px 20px; background: #FFFFFF; border: 2px solid #0D9488; border-radius: 12px; text-align: center;">
          <span style="font-size: 32px; font-weight: 800; letter-spacing: 0.25em; color: #0F766E; font-variant-numeric: tabular-nums;">
            ${escapeHtml(code)}
          </span>
        </div>
        <p style="margin: 0; font-size: 13px; color: #4B6360;">
          驗證碼有效時間為 ${RESET_CODE_MINUTES} 分鐘。如果這不是你本人操作，請忽略這封信，你的密碼不會被變更。
        </p>
      </div>
    `,
  };
}

async function sendViaGoogleAppsScript(env, user, content) {
  const gasUrl = String(env.GAS_MAIL_URL || '').trim();
  const gasSecret = String(env.GAS_MAIL_SECRET || '').trim();
  const senderName = String(env.GAS_SENDER_NAME || 'Cadence').trim() || 'Cadence';

  if (!gasUrl || !gasSecret) {
    throw new HttpError(
      503,
      '雲端後端尚未完整設定 GAS_MAIL_URL 與 GAS_MAIL_SECRET。'
    );
  }

  let res;
  try {
    res = await fetch(gasUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        secret: gasSecret,
        to: user.email,
        subject: content.subject,
        text: content.text,
        html: content.html,
        senderName,
      }),
    });
  } catch {
    throw new HttpError(502, '無法連線至 Google Apps Script 寄信服務，請稍後再試。');
  }

  const rawText = await res.text().catch(() => '');
  let data = null;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = null;
  }

  if (!res.ok || !data || typeof data.ok !== 'boolean') {
    throw new HttpError(
      502,
      'Google Apps Script 寄信服務回應異常（請確認網頁應用程式網址正確，且「誰可以存取」已設為「所有人」）。'
    );
  }

  if (!data.ok) {
    throw new HttpError(
      502,
      `Gmail 寄信失敗：${data.error || '請檢查 GAS_MAIL_SECRET 與 Apps Script 部署設定。'}`
    );
  }
}

async function sendViaResend(env, user, content) {
  const apiKey = String(env.RESEND_API_KEY || '').trim();
  if (!apiKey) {
    throw new HttpError(
      503,
      '雲端後端尚未設定 RESEND_API_KEY（請執行 npx wrangler secret put RESEND_API_KEY）。'
    );
  }

  const fromAddress = (env.RESEND_FROM || 'Cadence <onboarding@resend.dev>').trim();

  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddress,
        to: [user.email],
        subject: content.subject,
        text: content.text,
        html: content.html,
      }),
    });
  } catch {
    throw new HttpError(502, '無法連線至 Resend 寄信服務，請稍後再試。');
  }

  if (!res.ok) {
    let errMsg = '';
    try {
      const errBody = await res.json();
      errMsg = errBody?.message || '';
    } catch {
      errMsg = await res.text().catch(() => '');
    }
    const isSandboxRestriction = /only send testing emails to your own email address/i.test(errMsg);
    throw new HttpError(
      502,
      isSandboxRestriction
        ? 'Resend 預設寄件者 onboarding@resend.dev 只能寄到你註冊 Resend 的信箱。請設定 Google Apps Script 寄信通道（GAS_MAIL_URL / GAS_MAIL_SECRET），或在 Resend 驗證自有網域並更新 RESEND_FROM。'
        : `Resend 寄信失敗：${errMsg || '請檢查 RESEND_API_KEY 與寄件者設定。'}`
    );
  }
}

async function sendMailMessage(env, recipientEmail, content) {
  const provider = ensureMailConfigured(env);
  const recipient = { email: recipientEmail };
  if (provider === 'gas') {
    return await sendViaGoogleAppsScript(env, recipient, content);
  }
  return await sendViaResend(env, recipient, content);
}

async function sendResetEmail(env, user, code) {
  const content = buildResetEmailContent(user, code);
  return await sendMailMessage(env, user.email, content);
}

async function handleForgotPassword(request, env, cors) {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);

  if (!isValidEmail(email)) {
    return json({ error: '請輸入有效的 Email 格式。' }, 400, cors);
  }

  ensureMailConfigured(env);

  const user = await env.DB.prepare('SELECT id, name, email FROM users WHERE email = ?')
    .bind(email)
    .first();

  const genericSuccess = {
    message: `如果此 Email 已註冊，我們已寄出 6 位數驗證碼至你的信箱，請於 ${RESET_CODE_MINUTES} 分鐘內檢查收件匣（若未看到可檢查垃圾郵件匣）。`,
  };

  if (!user) {
    return json(genericSuccess, 200, cors);
  }

  const code = randomSixDigitCode();
  const codeHash = await sha256Hex(`${user.email}:${code}`);
  const now = Date.now();
  const expiresAt = now + RESET_CODE_MINUTES * 60 * 1000;

  await env.DB.prepare(
    `INSERT INTO reset_codes (email, user_id, code_hash, attempts, created_at, expires_at)
     VALUES (?, ?, ?, 0, ?, ?)
     ON CONFLICT(email) DO UPDATE SET
       user_id = excluded.user_id,
       code_hash = excluded.code_hash,
       attempts = 0,
       created_at = excluded.created_at,
       expires_at = excluded.expires_at`
  )
    .bind(user.email, user.id, codeHash, now, expiresAt)
    .run();

  try {
    await sendResetEmail(env, user, code);
  } catch (err) {
    await env.DB.prepare('DELETE FROM reset_codes WHERE email = ?')
      .bind(user.email)
      .run()
      .catch(() => {});
    throw err;
  }

  return json(genericSuccess, 200, cors);
}

async function handleResetPassword(request, env, cors) {
  const body = await readJson(request);
  const email = normalizeEmail(body.email);
  const code = String(body.code || '').trim();
  const newPassword = String(body.newPassword || '');

  if (!isValidEmail(email)) {
    return json({ error: '請輸入有效的 Email 格式。' }, 400, cors);
  }
  if (!/^\d{6}$/.test(code)) {
    return json({ error: '請輸入 6 位數驗證碼。' }, 400, cors);
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    return json({ error: '新密碼長度需為 8 至 128 個字元。' }, 400, cors);
  }

  const record = await env.DB.prepare(
    'SELECT email, user_id, code_hash, attempts, expires_at FROM reset_codes WHERE email = ?'
  )
    .bind(email)
    .first();

  if (!record || record.expires_at <= Date.now()) {
    if (record) {
      await env.DB.prepare('DELETE FROM reset_codes WHERE email = ?').bind(email).run();
    }
    return json({ error: '驗證碼無效或已過期，請重新申請寄送驗證碼。' }, 400, cors);
  }

  const expectedHash = await sha256Hex(`${email}:${code}`);
  if (!constantTimeEqual(expectedHash, record.code_hash)) {
    const nextAttempts = (record.attempts || 0) + 1;
    if (nextAttempts >= RESET_MAX_ATTEMPTS) {
      await env.DB.prepare('DELETE FROM reset_codes WHERE email = ?').bind(email).run();
      return json({ error: '驗證碼錯誤次數過多，已失效，請重新寄送驗證碼。' }, 400, cors);
    }
    await env.DB.prepare('UPDATE reset_codes SET attempts = ? WHERE email = ?')
      .bind(nextAttempts, email)
      .run();
    return json({ error: '驗證碼不正確，請重新確認信件內容。' }, 400, cors);
  }

  const salt = randomHex(16);
  const pwHash = await pbkdf2Hex(newPassword, salt);
  const now = Date.now();

  await env.DB.prepare('UPDATE users SET pw_hash = ?, salt = ?, updated_at = ? WHERE id = ?')
    .bind(pwHash, salt, now, record.user_id)
    .run();

  await env.DB.prepare('DELETE FROM reset_codes WHERE email = ?').bind(email).run();
  await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(record.user_id).run();

  return json({ message: '密碼已重設成功，現在請使用新密碼登入。' }, 200, cors);
}
