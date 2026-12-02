/**
 * Cadence Phase 3 API — Migration Import Wizard (30-Day Shadow Sync) & Integration Hub (Slack/Teams/GitHub)
 *
 * Routes:
 *   GET    /api/workspaces/:wid/imports
 *   POST   /api/workspaces/:wid/imports
 *   GET    /api/workspaces/:wid/imports/:jobId/reconcile
 *   POST   /api/workspaces/:wid/imports/:jobId/complete
 *   POST   /api/workspaces/:wid/imports/:jobId/rollback
 *
 *   GET    /api/workspaces/:wid/integrations
 *   POST   /api/workspaces/:wid/integrations
 *   PATCH  /api/workspaces/:wid/integrations/:iid
 *   DELETE /api/workspaces/:wid/integrations/:iid
 *   POST   /api/workspaces/:wid/integrations/:iid/test
 *   POST   /api/workspaces/:wid/integrations/:iid/simulate-github
 *   POST   /api/webhooks/github/:iid       (Public inbound GitHub webhook with optional HMAC-SHA256 verification)
 */

import {
  canEditProject,
  writeAuditLog,
  getWorkspaceWithUsage,
  resolveProjectAccess,
} from './workspace-routes.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SHADOW_SYNC_DAYS = 30;

const VALID_SOURCES = new Set(['jira', 'asana', 'trello', 'csv']);
const VALID_PROVIDERS = new Set(['slack', 'teams', 'github']);
const VALID_NOTIFY_MODES = new Set(['decisions_only', 'decisions_and_blockers', 'all']);
const VALID_STATUS_COLS = new Set(['todo', 'in_progress', 'done']);
const VALID_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);

function safeParseJson(str, fallback) {
  try {
    const v = JSON.parse(str || '');
    return v ?? fallback;
  } catch {
    return fallback;
  }
}

function isIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const d = new Date(`${str}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === str;
}

function normalizeDate(val) {
  const s = String(val || '').trim();
  if (!s) return null;
  const m = s.match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
  if (m) {
    const iso = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    return isIsoDate(iso) ? iso : null;
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    const iso = d.toISOString().slice(0, 10);
    return isIsoDate(iso) ? iso : null;
  }
  return null;
}

function mapStatusCol(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (VALID_STATUS_COLS.has(s)) return s;
  if (/done|complete|closed|resolved|finished|完成|已驗收|結案/.test(s)) return 'done';
  if (/progress|doing|review|working|active|qa|進行|處理|審核|開發/.test(s)) return 'in_progress';
  return 'todo';
}

function mapPriority(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (VALID_PRIORITIES.has(s)) return s;
  if (/urgent|highest|blocker|critical|p0|緊急|最高/.test(s)) return 'urgent';
  if (/high|p1|重要|高/.test(s)) return 'high';
  if (/low|lowest|minor|p3|低/.test(s)) return 'low';
  return 'normal';
}

function maskUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const tail = u.pathname.length > 14 ? `${u.pathname.slice(0, 10)}•••${u.pathname.slice(-4)}` : '•••';
    return `${u.origin}${tail}`;
  } catch {
    return '•••';
  }
}

function isValidWebhookUrl(url) {
  if (!url) return true;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'));
  } catch {
    return false;
  }
}

function todayTaipeiIso() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function addDaysIso(iso, delta) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/* ---------- Outbound Notification Dispatcher (Slack / Teams Filter) ---------- */

function shouldNotifyEvent(notifyMode, eventType) {
  if (notifyMode === 'all') return true;
  if (notifyMode === 'decisions_and_blockers') {
    return (
      eventType === 'decision.proposed' ||
      eventType === 'decision.decided' ||
      eventType === 'task.blocked' ||
      eventType === 'test'
    );
  }
  // default: decisions_only (fulfills FAQ: Slack only pops up "needs your decision")
  return eventType === 'decision.proposed' || eventType === 'test';
}

function buildOutboundPayload(provider, event) {
  const appUrl = 'https://amos888tang.github.io/cadence/app.html';
  const badge =
    event.eventType === 'decision.proposed'
      ? '【需要你決定】'
      : event.eventType === 'decision.decided'
        ? '【決策已拍板】'
        : event.eventType === 'task.blocked'
          ? '【任務卡關】'
          : '【Cadence 通知】';

  if (provider === 'teams') {
    return {
      '@type': 'MessageCard',
      '@context': 'http://schema.org/extensions',
      themeColor: event.eventType === 'decision.proposed' ? 'EA580C' : '0D9488',
      summary: `${badge} ${event.title}`,
      sections: [
        {
          activityTitle: `${badge} ${event.title}`,
          activitySubtitle: `${event.workspaceName || 'Cadence'} · ${event.projectName || ''}`,
          text: event.body || '',
          facts: [
            { name: '操作者', value: event.actorName || 'Cadence' },
            { name: '事件類型', value: event.eventType },
          ],
        },
      ],
      potentialAction: [
        {
          '@type': 'OpenUri',
          name: '前往 Cadence 查看',
          targets: [{ os: 'default', uri: appUrl }],
        },
      ],
    };
  }

  // Slack Block Kit compatible payload
  return {
    text: `${badge} ${event.title} — ${event.body || ''} (${appUrl})`,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `${badge} ${event.title}`.slice(0, 150) },
      },
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: `${event.body || ''}\n*工作區*：${event.workspaceName || 'Cadence'}${event.projectName ? ` · *專案*：${event.projectName}` : ''} · *發起*：${event.actorName || 'Cadence'}`,
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: '在 Cadence 開啟處理' },
            url: appUrl,
            style: 'primary',
          },
        ],
      },
    ],
  };
}

export async function dispatchWorkspaceNotifications(db, workspaceId, event) {
  let rows = [];
  try {
    const res = await db
      .prepare("SELECT * FROM integrations WHERE workspace_id = ? AND enabled = 1 AND provider IN ('slack', 'teams')")
      .bind(workspaceId)
      .all();
    rows = res.results || [];
  } catch {
    return [];
  }

  const results = [];
  const now = Date.now();

  for (const integ of rows) {
    const allowed = shouldNotifyEvent(integ.notify_mode || 'decisions_only', event.eventType);
    if (!allowed) {
      await db
        .prepare(
          `INSERT INTO integration_events
           (id, workspace_id, integration_id, provider, direction, event_type, summary, status, http_status, detail, created_at)
           VALUES (?, ?, ?, ?, 'outbound', ?, ?, 'filtered', NULL, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          workspaceId,
          integ.id,
          integ.provider,
          event.eventType,
          `${event.title}（已依「${integ.notify_mode}」規則過濾，保留於 Cadence）`,
          '未推送至外部聊天室，避免雜訊干擾',
          now
        )
        .run();
      results.push({ integrationId: integ.id, status: 'filtered' });
      continue;
    }

    if (!integ.webhook_url) {
      await db
        .prepare(
          `INSERT INTO integration_events
           (id, workspace_id, integration_id, provider, direction, event_type, summary, status, http_status, detail, created_at)
           VALUES (?, ?, ?, ?, 'outbound', ?, ?, 'filtered', NULL, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          workspaceId,
          integ.id,
          integ.provider,
          event.eventType,
          `${event.title}（符合推送條件，但尚未填寫 Webhook URL）`,
          '模擬驗證模式：已通過通知過濾器',
          now
        )
        .run();
      results.push({ integrationId: integ.id, status: 'simulated' });
      continue;
    }

    let status = 'sent';
    let httpStatus = 200;
    let detail = 'Webhook 推送成功';
    try {
      const payload = buildOutboundPayload(integ.provider, event);
      const r = await fetch(integ.webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
      });
      httpStatus = r.status;
      if (!r.ok) {
        status = 'failed';
        detail = `HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}`;
      }
    } catch (err) {
      status = 'failed';
      httpStatus = 0;
      detail = err?.message || '無法連線至目標 Webhook URL';
    }

    await db
      .prepare(
        `UPDATE integrations SET last_triggered_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`
      )
      .bind(now, status, status === 'failed' ? detail : '', now, integ.id)
      .run();

    await db
      .prepare(
        `INSERT INTO integration_events
         (id, workspace_id, integration_id, provider, direction, event_type, summary, status, http_status, detail, created_at)
         VALUES (?, ?, ?, ?, 'outbound', ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        crypto.randomUUID(),
        workspaceId,
        integ.id,
        integ.provider,
        event.eventType,
        event.title,
        status,
        httpStatus,
        detail,
        now
      )
      .run();

    results.push({ integrationId: integ.id, status, httpStatus, detail });
  }

  return results;
}

/* ---------- GitHub Inbound HMAC Verification & Event Processor ---------- */

async function verifyGithubSignature(secret, rawBody, signatureHeader) {
  if (!secret) return true;
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody));
  const expected =
    'sha256=' +
    Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  if (expected.length !== signatureHeader.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ signatureHeader.charCodeAt(i);
  }
  return diff === 0;
}

async function processGithubInboundEvent(db, integ, ghEventType, payload, actorUser = null) {
  const now = Date.now();
  let targetProjectId = integ.project_id;
  if (!targetProjectId) {
    const firstProj = await db
      .prepare("SELECT id FROM projects WHERE workspace_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 1")
      .bind(integ.workspace_id)
      .first();
    targetProjectId = firstProj?.id || null;
  }

  if (!targetProjectId) {
    return { status: 'failed', summary: '工作區沒有進行中專案可接收 GitHub 事件', taskId: null };
  }

  let title = '';
  let statusCol = 'todo';
  let labels = ['GitHub'];
  let desc = '';
  let accepted = 0;
  let extTag = '';

  if (ghEventType === 'issues' && payload?.issue) {
    const iss = payload.issue;
    extTag = `[GH#${iss.number}]`;
    title = `${extTag} ${String(iss.title || 'GitHub Issue').trim()}`.slice(0, 140);
    const act = String(payload.action || 'opened');
    statusCol = act === 'closed' ? 'done' : act === 'reopened' ? 'in_progress' : 'todo';
    accepted = act === 'closed' ? 1 : 0;
    labels = ['GitHub', 'Issue', ...(Array.isArray(iss.labels) ? iss.labels.map((l) => l.name || l).slice(0, 3) : [])];
    desc = `${iss.body || ''}\n\n來源：${iss.html_url || integ.repo_full_name || 'GitHub'}`.trim().slice(0, 2000);
  } else if (ghEventType === 'pull_request' && payload?.pull_request) {
    const pr = payload.pull_request;
    extTag = `[PR#${pr.number}]`;
    title = `${extTag} ${String(pr.title || 'GitHub Pull Request').trim()}`.slice(0, 140);
    const merged = Boolean(pr.merged);
    const act = String(payload.action || 'opened');
    statusCol = merged || act === 'closed' ? 'done' : 'in_progress';
    accepted = merged ? 1 : 0;
    labels = ['GitHub', merged ? '已合併' : 'PR'];
    desc = `${pr.body || ''}\n\n來源：${pr.html_url || integ.repo_full_name || 'GitHub'}`.trim().slice(0, 2000);
  } else {
    return { status: 'received', summary: `已收到 GitHub ${ghEventType || 'ping'} 事件（無需建立任務）`, taskId: null };
  }

  const existingTask = extTag
    ? await db
        .prepare('SELECT * FROM tasks WHERE project_id = ? AND title LIKE ? LIMIT 1')
        .bind(targetProjectId, `${extTag}%`)
        .first()
    : null;

  let taskId = existingTask?.id || null;
  let summary = '';

  if (existingTask) {
    await db
      .prepare('UPDATE tasks SET title = ?, status_col = ?, accepted = ?, updated_at = ? WHERE id = ?')
      .bind(title, statusCol, accepted, now, existingTask.id)
      .run();
    summary = `GitHub ${ghEventType} 同步更新任務「${title}」（狀態：${statusCol}）`;
  } else {
    taskId = crypto.randomUUID();
    const today = todayTaipeiIso();
    await db
      .prepare(
        `INSERT INTO tasks
         (id, project_id, title, description, status_col, sort_order, priority, assignee_id, assignee_name,
          labels_json, blocker_note, start_date, due_date, accepted, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 'normal', NULL, ?, ?, '', ?, ?, ?, 1, ?, ?, ?)`
      )
      .bind(
        taskId,
        targetProjectId,
        title,
        desc,
        statusCol,
        payload?.sender?.login || 'GitHub Bot',
        JSON.stringify(labels.slice(0, 6)),
        today,
        addDaysIso(today, 3),
        accepted,
        actorUser?.id || integ.created_by,
        now,
        now
      )
      .run();
    summary = `GitHub ${ghEventType} 自動建立任務「${title}」`;
  }

  await db
    .prepare('UPDATE integrations SET last_triggered_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?')
    .bind(now, 'received', '', now, integ.id)
    .run();

  await db
    .prepare(
      `INSERT INTO integration_events
       (id, workspace_id, integration_id, provider, direction, event_type, summary, status, http_status, detail, created_at)
       VALUES (?, ?, ?, 'github', 'inbound', ?, ?, 'received', 200, ?, ?)`
    )
    .bind(
      crypto.randomUUID(),
      integ.workspace_id,
      integ.id,
      `github.${ghEventType}`,
      summary,
      `project=${targetProjectId} task=${taskId}`,
      now
    )
    .run();

  await writeAuditLog(db, {
    workspaceId: integ.workspace_id,
    projectId: targetProjectId,
    user: actorUser || { id: integ.created_by, name: 'GitHub Webhook', email: 'github@webhook' },
    entityType: 'integration',
    entityId: integ.id,
    action: 'github_sync',
    summary,
  });

  return { status: 'received', summary, taskId, projectId: targetProjectId };
}

/* ---------- Formatters ---------- */

function formatIntegration(row) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id || null,
    provider: row.provider,
    name: row.name,
    enabled: Boolean(row.enabled),
    hasWebhookUrl: Boolean(row.webhook_url),
    webhookUrlMasked: maskUrl(row.webhook_url),
    hasSecret: Boolean(row.webhook_secret),
    repoFullName: row.repo_full_name || '',
    channelLabel: row.channel_label || '',
    notifyMode: row.notify_mode || 'decisions_only',
    lastTriggeredAt: row.last_triggered_at || null,
    lastStatus: row.last_status || '',
    lastError: row.last_error || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatImportJob(row) {
  const now = Date.now();
  const daysLeft =
    row.status === 'reconciling'
      ? Math.max(0, Math.ceil((row.reconcile_until - now) / DAY_MS))
      : 0;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    projectName: row.project_name || '',
    sourceType: row.source_type,
    sourceName: row.source_name || '',
    status: row.status,
    totalRows: row.total_rows,
    importedCount: row.imported_count,
    skippedCount: row.skipped_count,
    fieldMapping: safeParseJson(row.field_mapping_json, {}),
    reconcileUntil: row.reconcile_until,
    reconcileDaysLeft: daysLeft,
    verifiedAt: row.verified_at || null,
    createdAt: row.created_at,
  };
}

/* ---------- Main Phase 3 Route Dispatcher ---------- */

export async function handlePhase3Route(request, env, cors, helpers) {
  const { json, readJson, getAuthenticatedUser } = helpers;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;
  const db = env.DB;

  /* ===== Public Inbound GitHub Webhook: POST /api/webhooks/github/:iid ===== */
  let m = path.match(/^\/api\/webhooks\/github\/([^/]+)$/);
  if (m && method === 'POST') {
    const iid = decodeURIComponent(m[1]);
    const integ = await db
      .prepare("SELECT * FROM integrations WHERE id = ? AND provider = 'github' AND enabled = 1")
      .bind(iid)
      .first();
    if (!integ) {
      return json({ error: '找不到啟用中的 GitHub 整合設定。' }, 404, cors);
    }

    const rawBody = await request.text();
    const sig = request.headers.get('X-Hub-Signature-256') || '';
    const valid = await verifyGithubSignature(integ.webhook_secret, rawBody, sig);
    if (!valid) {
      return json({ error: 'GitHub Webhook 簽章驗證失敗。' }, 401, cors);
    }

    let payload = {};
    try {
      payload = JSON.parse(rawBody || '{}');
    } catch {
      return json({ error: '無效的 JSON 內容。' }, 400, cors);
    }

    const ghEvent = request.headers.get('X-GitHub-Event') || 'issues';
    const result = await processGithubInboundEvent(db, integ, ghEvent, payload, null);
    return json(result, 200, cors);
  }

  const isPhase3Path =
    /^\/api\/workspaces\/[^/]+\/imports(\/[^/]+(\/(reconcile|complete|rollback))?)?$/.test(path) ||
    /^\/api\/workspaces\/[^/]+\/integrations(\/[^/]+(\/(test|simulate-github))?)?$/.test(path);

  if (!isPhase3Path) return null;

  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return json({ error: '請先登入 Cadence 帳號。' }, 401, cors);
  }

  /* ===== Import Wizard & 30-Day Reconciliation Routes ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/imports$/);
  if (m) {
    const wid = decodeURIComponent(m[1]);
    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member) {
      return json({ error: '找不到此工作區或無存取權限。' }, 404, cors);
    }

    if (method === 'GET') {
      const jobsRes = await db
        .prepare(
          `SELECT j.*, p.name AS project_name
           FROM import_jobs j
           LEFT JOIN projects p ON p.id = j.project_id
           WHERE j.workspace_id = ?
           ORDER BY j.created_at DESC
           LIMIT 20`
        )
        .bind(wid)
        .all();
      return json(
        {
          jobs: (jobsRes.results || []).map(formatImportJob),
          canImport: member.role !== 'guest',
        },
        200,
        cors
      );
    }

    if (method === 'POST') {
      if (member.role === 'guest') {
        return json({ error: '訪客無法執行資料匯入。' }, 403, cors);
      }
      const body = await readJson(request);
      const sourceType = VALID_SOURCES.has(body.sourceType) ? body.sourceType : 'csv';
      const sourceName = String(body.sourceName || `${sourceType.toUpperCase()} 匯入`).trim().slice(0, 100);
      const items = Array.isArray(body.items) ? body.items.slice(0, 200) : [];
      const fieldMapping = body.fieldMapping && typeof body.fieldMapping === 'object' ? body.fieldMapping : {};

      if (items.length === 0) {
        return json({ error: '匯入清單不可為空，請先貼上或上傳至少 1 筆任務資料。' }, 400, cors);
      }

      let projectId = body.projectId ? String(body.projectId).trim() : '';
      let createdProject = null;

      if (projectId === '__new__' || !projectId) {
        const wsInfo = await getWorkspaceWithUsage(db, wid);
        if (
          wsInfo?.entitlement?.limits?.maxActiveProjects !== null &&
          wsInfo.entitlement.usage.activeProjects >= wsInfo.entitlement.limits.maxActiveProjects
        ) {
          return json(
            {
              error: `Starter 方案最多支援 ${wsInfo.entitlement.limits.maxActiveProjects} 個進行中專案；請改選匯入至現有專案，或升級 Team 方案。`,
            },
            403,
            cors
          );
        }
        const newName = String(body.newProjectName || `${sourceName}（匯入）`).trim().slice(0, 80);
        projectId = crypto.randomUUID();
        const nowTs = Date.now();
        await db
          .prepare(
            `INSERT INTO projects
             (id, workspace_id, name, description, visibility, status, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'workspace', 'active', ?, ?, ?)`
          )
          .bind(
            projectId,
            wid,
            newName,
            `從 ${sourceType.toUpperCase()} 匯入（含 30 天原系統對照期）`,
            user.id,
            nowTs,
            nowTs
          )
          .run();
        await db
          .prepare('INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?)')
          .bind(projectId, user.id, 'owner', nowTs)
          .run();
        createdProject = { id: projectId, name: newName };
      } else {
        const access = await resolveProjectAccess(db, user.id, projectId);
        if (!access || access.project.workspace_id !== wid) {
          return json({ error: '找不到目標專案或無存取權限。' }, 404, cors);
        }
        if (!canEditProject(access.projectRole)) {
          return json({ error: '你在此專案的角色無法匯入任務。' }, 403, cors);
        }
      }

      // Match workspace members by email or name
      const memsRes = await db
        .prepare(
          `SELECT u.id, u.name, u.email FROM workspace_members wm
           JOIN users u ON u.id = wm.user_id
           WHERE wm.workspace_id = ?`
        )
        .bind(wid)
        .all();
      const wsMembers = memsRes.results || [];

      const now = Date.now();
      const jobId = crypto.randomUUID();
      const reconcileUntil = now + SHADOW_SYNC_DAYS * DAY_MS;
      const today = todayTaipeiIso();
      let importedCount = 0;
      let skippedCount = 0;

      for (let i = 0; i < items.length; i++) {
        const raw = items[i] || {};
        const title = String(raw.title || '').trim().slice(0, 140);
        if (!title) {
          skippedCount++;
          continue;
        }

        const statusCol = mapStatusCol(raw.status);
        const priority = mapPriority(raw.priority);
        const dueDate = normalizeDate(raw.dueDate) || addDaysIso(today, 3 + (i % 7));
        const startDate = normalizeDate(raw.startDate) || (dueDate >= today ? today : addDaysIso(dueDate, -2));

        const rawAssignee = String(raw.assignee || '').trim();
        const matchedMem = rawAssignee
          ? wsMembers.find(
              (u) =>
                u.email.toLowerCase() === rawAssignee.toLowerCase() ||
                u.name.toLowerCase() === rawAssignee.toLowerCase()
            )
          : null;
        const assigneeId = matchedMem ? matchedMem.id : null;
        const assigneeName = matchedMem ? matchedMem.name : rawAssignee.slice(0, 60);

        const rawLabels = Array.isArray(raw.labels)
          ? raw.labels
          : String(raw.labels || '')
              .split(/[,，;；|]+/)
              .map((s) => s.trim())
              .filter(Boolean);
        const labels = Array.from(new Set([...rawLabels, sourceType.toUpperCase()])).slice(0, 8);

        const comments = Array.isArray(raw.comments)
          ? raw.comments.map((c) => String(c || '').trim()).filter(Boolean)
          : String(raw.comments || '').trim()
            ? [String(raw.comments).trim()]
            : [];

        const extKey = String(raw.externalKey || `${sourceType.toUpperCase()}-${i + 1}`).trim().slice(0, 40);
        let desc = String(raw.description || '').trim();
        if (comments.length > 0) {
          const commentBlock = comments.map((c) => `• ${c}`).join('\n');
          desc = `${desc ? `${desc}\n\n` : ''}【匯入留言（${sourceType.toUpperCase()} · ${extKey}）】\n${commentBlock}`;
        }
        desc = desc.slice(0, 2000);

        const taskId = crypto.randomUUID();
        await db
          .prepare(
            `INSERT INTO tasks
             (id, project_id, title, description, status_col, sort_order, priority, assignee_id, assignee_name,
              labels_json, blocker_note, start_date, due_date, accepted, version, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
          )
          .bind(
            taskId,
            projectId,
            title,
            desc,
            statusCol,
            i,
            priority,
            assigneeId,
            assigneeName,
            JSON.stringify(labels),
            String(raw.blockerNote || '').trim().slice(0, 240),
            startDate,
            dueDate,
            statusCol === 'done' ? 1 : 0,
            user.id,
            now,
            now
          )
          .run();

        await db
          .prepare(
            `INSERT INTO import_items
             (id, import_job_id, project_id, task_id, external_key, external_title, external_status,
              external_due_date, external_assignee, comments_count, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            crypto.randomUUID(),
            jobId,
            projectId,
            taskId,
            extKey,
            title,
            statusCol,
            dueDate,
            assigneeName,
            comments.length,
            now
          )
          .run();

        importedCount++;
      }

      await db
        .prepare(
          `INSERT INTO import_jobs
           (id, workspace_id, project_id, source_type, source_name, status, total_rows, imported_count, skipped_count,
            field_mapping_json, reconcile_until, verified_at, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, 'reconciling', ?, ?, ?, ?, ?, NULL, ?, ?)`
        )
        .bind(
          jobId,
          wid,
          projectId,
          sourceType,
          sourceName,
          items.length,
          importedCount,
          skippedCount,
          JSON.stringify(fieldMapping),
          reconcileUntil,
          user.id,
          now
        )
        .run();

      await writeAuditLog(db, {
        workspaceId: wid,
        projectId,
        user,
        entityType: 'import',
        entityId: jobId,
        action: 'create',
        summary: `從 ${sourceType.toUpperCase()} 匯入 ${importedCount} 筆任務（啟動 30 天原系統對照期）`,
      });

      const jobRow = await db
        .prepare(
          `SELECT j.*, p.name AS project_name FROM import_jobs j LEFT JOIN projects p ON p.id = j.project_id WHERE j.id = ?`
        )
        .bind(jobId)
        .first();

      return json(
        {
          message: `已成功從 ${sourceType.toUpperCase()} 匯入 ${importedCount} 筆任務，並啟動 30 天原系統對照期！`,
          job: formatImportJob(jobRow),
          createdProject,
        },
        201,
        cors
      );
    }
  }

  /* ===== Import Job Reconcile / Complete / Rollback ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/imports\/([^/]+)\/(reconcile|complete|rollback)$/);
  if (m) {
    const wid = decodeURIComponent(m[1]);
    const jobId = decodeURIComponent(m[2]);
    const action = m[3];

    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member) {
      return json({ error: '找不到此工作區或無存取權限。' }, 404, cors);
    }

    const job = await db
      .prepare(
        `SELECT j.*, p.name AS project_name FROM import_jobs j LEFT JOIN projects p ON p.id = j.project_id WHERE j.id = ? AND j.workspace_id = ?`
      )
      .bind(jobId, wid)
      .first();
    if (!job) {
      return json({ error: '找不到此匯入紀錄。' }, 404, cors);
    }

    if (action === 'reconcile' && method === 'GET') {
      const itemsRes = await db
        .prepare(
          `SELECT ii.*, t.title AS live_title, t.status_col AS live_status, t.due_date AS live_due_date, t.assignee_name AS live_assignee
           FROM import_items ii
           LEFT JOIN tasks t ON t.id = ii.task_id
           WHERE ii.import_job_id = ?
           ORDER BY ii.created_at ASC`
        )
        .bind(jobId)
        .all();

      const items = (itemsRes.results || []).map((r) => {
        let state = 'matched';
        const diffs = [];
        if (!r.live_title) {
          state = 'missing';
          diffs.push('已在 Cadence 刪除');
        } else {
          if (r.live_status !== r.external_status) diffs.push(`狀態：${r.external_status} → ${r.live_status}`);
          if ((r.live_due_date || '') !== (r.external_due_date || '')) {
            diffs.push(`截止日：${r.external_due_date || '-'} → ${r.live_due_date || '-'}`);
          }
          if ((r.live_assignee || '') !== (r.external_assignee || '')) {
            diffs.push(`負責人：${r.external_assignee || '未指派'} → ${r.live_assignee || '未指派'}`);
          }
          if (diffs.length > 0) state = 'drifted';
        }
        return {
          id: r.id,
          taskId: r.task_id,
          externalKey: r.external_key,
          externalTitle: r.external_title,
          externalStatus: r.external_status,
          externalDueDate: r.external_due_date,
          externalAssignee: r.external_assignee,
          commentsCount: r.comments_count,
          liveTitle: r.live_title || null,
          liveStatus: r.live_status || null,
          liveDueDate: r.live_due_date || null,
          state,
          diffs,
        };
      });

      const stats = {
        total: items.length,
        matched: items.filter((i) => i.state === 'matched').length,
        drifted: items.filter((i) => i.state === 'drifted').length,
        missing: items.filter((i) => i.state === 'missing').length,
      };

      return json({ job: formatImportJob(job), stats, items }, 200, cors);
    }

    if (action === 'complete' && method === 'POST') {
      if (member.role === 'guest') {
        return json({ error: '訪客無法完成對照切換。' }, 403, cors);
      }
      const now = Date.now();
      await db
        .prepare("UPDATE import_jobs SET status = 'completed', verified_at = ? WHERE id = ?")
        .bind(now, jobId)
        .run();

      await writeAuditLog(db, {
        workspaceId: wid,
        projectId: job.project_id,
        user,
        entityType: 'import',
        entityId: jobId,
        action: 'complete',
        summary: `確認 ${job.source_name} 對照無漏資料，正式切換至 Cadence`,
      });

      return json({ message: '已確認無漏資料，正式完成系統切換！' }, 200, cors);
    }

    if (action === 'rollback' && method === 'POST') {
      if (member.role !== 'owner' && member.role !== 'admin') {
        return json({ error: '只有工作區擁有者或管理員可還原匯入批次。' }, 403, cors);
      }
      const itemsRes = await db
        .prepare('SELECT task_id FROM import_items WHERE import_job_id = ?')
        .bind(jobId)
        .all();
      const taskIds = (itemsRes.results || []).map((r) => r.task_id);
      for (const tid of taskIds) {
        await db.prepare('DELETE FROM task_dependencies WHERE predecessor_id = ? OR successor_id = ?').bind(tid, tid).run();
        await db.prepare('DELETE FROM tasks WHERE id = ?').bind(tid).run();
      }
      await db.prepare("UPDATE import_jobs SET status = 'rolled_back', verified_at = ? WHERE id = ?").bind(Date.now(), jobId).run();

      await writeAuditLog(db, {
        workspaceId: wid,
        projectId: job.project_id,
        user,
        entityType: 'import',
        entityId: jobId,
        action: 'rollback',
        summary: `還原匯入批次「${job.source_name}」（移除 ${taskIds.length} 筆匯入任務）`,
      });

      return json({ message: `已還原此次匯入，移除了 ${taskIds.length} 筆任務。` }, 200, cors);
    }
  }

  /* ===== Integrations CRUD + Test + GitHub Simulation ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/integrations$/);
  if (m) {
    const wid = decodeURIComponent(m[1]);
    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member) {
      return json({ error: '找不到此工作區或無存取權限。' }, 404, cors);
    }

    if (method === 'GET') {
      const wsInfo = await getWorkspaceWithUsage(db, wid);
      const listRes = await db
        .prepare('SELECT * FROM integrations WHERE workspace_id = ? ORDER BY created_at DESC')
        .bind(wid)
        .all();
      const eventsRes = await db
        .prepare('SELECT * FROM integration_events WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 20')
        .bind(wid)
        .all();

      return json(
        {
          integrations: (listRes.results || []).map(formatIntegration),
          events: (eventsRes.results || []).map((e) => ({
            id: e.id,
            integrationId: e.integration_id,
            provider: e.provider,
            direction: e.direction,
            eventType: e.event_type,
            summary: e.summary,
            status: e.status,
            httpStatus: e.http_status,
            detail: e.detail || '',
            createdAt: e.created_at,
          })),
          canManage: member.role === 'owner' || member.role === 'admin',
          entitlement: wsInfo?.entitlement || null,
        },
        200,
        cors
      );
    }

    if (method === 'POST') {
      if (member.role !== 'owner' && member.role !== 'admin') {
        return json({ error: '只有工作區擁有者或管理員可新增外部整合。' }, 403, cors);
      }

      const body = await readJson(request);
      const provider = VALID_PROVIDERS.has(body.provider) ? body.provider : '';
      if (!provider) {
        return json({ error: '整合類型需為 slack、teams 或 github。' }, 400, cors);
      }
      const name = String(body.name || `${provider.toUpperCase()} 整合`).trim().slice(0, 80);
      const webhookUrl = String(body.webhookUrl || '').trim();
      if (!isValidWebhookUrl(webhookUrl)) {
        return json({ error: 'Webhook URL 格式不正確，須為 https:// 開頭。' }, 400, cors);
      }
      const webhookSecret = String(body.webhookSecret || '').trim().slice(0, 128);
      const repoFullName = String(body.repoFullName || '').trim().slice(0, 120);
      const channelLabel = String(body.channelLabel || '').trim().slice(0, 80);
      const notifyMode = VALID_NOTIFY_MODES.has(body.notifyMode) ? body.notifyMode : 'decisions_only';
      const projectId = body.projectId ? String(body.projectId).trim() : null;

      const id = crypto.randomUUID();
      const now = Date.now();
      await db
        .prepare(
          `INSERT INTO integrations
           (id, workspace_id, project_id, provider, name, enabled, webhook_url, webhook_secret,
            repo_full_name, channel_label, notify_mode, last_triggered_at, last_status, last_error,
            created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, NULL, '', '', ?, ?, ?)`
        )
        .bind(
          id,
          wid,
          projectId,
          provider,
          name,
          webhookUrl,
          webhookSecret,
          repoFullName,
          channelLabel,
          notifyMode,
          user.id,
          now,
          now
        )
        .run();

      await writeAuditLog(db, {
        workspaceId: wid,
        projectId,
        user,
        entityType: 'integration',
        entityId: id,
        action: 'create',
        summary: `新增 ${provider.toUpperCase()} 整合「${name}」（過濾模式：${notifyMode}）`,
      });

      const created = await db.prepare('SELECT * FROM integrations WHERE id = ?').bind(id).first();
      return json({ integration: formatIntegration(created), message: `已建立 ${provider.toUpperCase()} 整合。` }, 201, cors);
    }
  }

  /* ===== PATCH / DELETE /api/workspaces/:wid/integrations/:iid ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/integrations\/([^/]+)$/);
  if (m) {
    const wid = decodeURIComponent(m[1]);
    const iid = decodeURIComponent(m[2]);

    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
      return json({ error: '只有工作區擁有者或管理員可管理外部整合。' }, 403, cors);
    }

    const existing = await db
      .prepare('SELECT * FROM integrations WHERE id = ? AND workspace_id = ?')
      .bind(iid, wid)
      .first();
    if (!existing) {
      return json({ error: '找不到此整合設定。' }, 404, cors);
    }

    if (method === 'PATCH') {
      const body = await readJson(request);
      const name = body.name !== undefined ? String(body.name).trim().slice(0, 80) || existing.name : existing.name;
      const enabled = body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled;
      const notifyMode =
        body.notifyMode !== undefined && VALID_NOTIFY_MODES.has(body.notifyMode)
          ? body.notifyMode
          : existing.notify_mode;
      const channelLabel =
        body.channelLabel !== undefined ? String(body.channelLabel).trim().slice(0, 80) : existing.channel_label;
      const repoFullName =
        body.repoFullName !== undefined ? String(body.repoFullName).trim().slice(0, 120) : existing.repo_full_name;

      let webhookUrl = existing.webhook_url;
      if (body.webhookUrl !== undefined && String(body.webhookUrl).trim() !== '') {
        const candidate = String(body.webhookUrl).trim();
        if (!isValidWebhookUrl(candidate)) {
          return json({ error: 'Webhook URL 格式不正確。' }, 400, cors);
        }
        webhookUrl = candidate;
      }

      const now = Date.now();
      await db
        .prepare(
          `UPDATE integrations
           SET name = ?, enabled = ?, webhook_url = ?, repo_full_name = ?, channel_label = ?, notify_mode = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(name, enabled, webhookUrl, repoFullName, channelLabel, notifyMode, now, iid)
        .run();

      const updated = await db.prepare('SELECT * FROM integrations WHERE id = ?').bind(iid).first();
      return json({ integration: formatIntegration(updated), message: '整合設定已更新。' }, 200, cors);
    }

    if (method === 'DELETE') {
      await db.prepare('DELETE FROM integration_events WHERE integration_id = ?').bind(iid).run();
      await db.prepare('DELETE FROM integrations WHERE id = ?').bind(iid).run();
      await writeAuditLog(db, {
        workspaceId: wid,
        projectId: existing.project_id,
        user,
        entityType: 'integration',
        entityId: iid,
        action: 'delete',
        summary: `移除 ${existing.provider.toUpperCase()} 整合「${existing.name}」`,
      });
      return json({ message: '已移除外部整合。' }, 200, cors);
    }
  }

  /* ===== POST /api/workspaces/:wid/integrations/:iid/test ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/integrations\/([^/]+)\/test$/);
  if (m && method === 'POST') {
    const wid = decodeURIComponent(m[1]);
    const iid = decodeURIComponent(m[2]);

    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
      return json({ error: '只有工作區擁有者或管理員可測試整合連線。' }, 403, cors);
    }

    const integ = await db
      .prepare('SELECT * FROM integrations WHERE id = ? AND workspace_id = ?')
      .bind(iid, wid)
      .first();
    if (!integ) {
      return json({ error: '找不到此整合設定。' }, 404, cors);
    }

    const wsInfo = await getWorkspaceWithUsage(db, wid);
    const now = Date.now();

    if (integ.provider === 'github') {
      return json(
        {
          message: 'GitHub 屬於接收端 Webhook，請使用「模擬接收 GitHub 事件」或於 GitHub Repo 設定 Webhook URL 測試。',
        },
        200,
        cors
      );
    }

    const event = {
      eventType: 'test',
      title: 'Cadence 整合測試通知（需要你決定）',
      body: `這是一封來自「${wsInfo?.ws?.name || 'Cadence'}」的測試通知。目前過濾模式為「${integ.notify_mode}」，正式運作時只會推送符合條件的項目，其餘留在 Cadence。`,
      workspaceName: wsInfo?.ws?.name || 'Cadence',
      actorName: user.name || user.email,
    };

    if (!integ.webhook_url) {
      await db
        .prepare(
          `INSERT INTO integration_events
           (id, workspace_id, integration_id, provider, direction, event_type, summary, status, http_status, detail, created_at)
           VALUES (?, ?, ?, ?, 'outbound', 'test', ?, 'sent', 200, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          wid,
          integ.id,
          integ.provider,
          `${event.title}（未填寫 Webhook URL，已完成模擬格式驗證）`,
          '填入實際 Slack / Teams Incoming Webhook URL 後即會真實推送至頻道',
          now
        )
        .run();

      await db
        .prepare("UPDATE integrations SET last_triggered_at = ?, last_status = 'simulated', last_error = '', updated_at = ? WHERE id = ?")
        .bind(now, now, integ.id)
        .run();

      return json(
        {
          message: `已完成 ${integ.provider.toUpperCase()} 通知格式與過濾器模擬驗證（填入實際 Incoming Webhook URL 後即可真實推送至頻道）。`,
        },
        200,
        cors
      );
    }

    const payload = buildOutboundPayload(integ.provider, event);
    try {
      const r = await fetch(integ.webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload),
      });
      const ok = r.ok;
      const errDetail = ok ? 'Webhook 測試推送成功' : `HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}`;

      await db
        .prepare('UPDATE integrations SET last_triggered_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?')
        .bind(now, ok ? 'sent' : 'failed', ok ? '' : errDetail, now, integ.id)
        .run();

      await db
        .prepare(
          `INSERT INTO integration_events
           (id, workspace_id, integration_id, provider, direction, event_type, summary, status, http_status, detail, created_at)
           VALUES (?, ?, ?, ?, 'outbound', 'test', ?, ?, ?, ?, ?)`
        )
        .bind(crypto.randomUUID(), wid, integ.id, integ.provider, event.title, ok ? 'sent' : 'failed', r.status, errDetail, now)
        .run();

      if (!ok) {
        return json({ error: `Webhook 推送失敗（${errDetail}）` }, 502, cors);
      }
      return json({ message: `已成功推送測試通知至 ${integ.name}！` }, 200, cors);
    } catch (err) {
      return json({ error: `無法連線至目標 Webhook：${err.message || '連線失敗'}` }, 502, cors);
    }
  }

  /* ===== POST /api/workspaces/:wid/integrations/:iid/simulate-github ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/integrations\/([^/]+)\/simulate-github$/);
  if (m && method === 'POST') {
    const wid = decodeURIComponent(m[1]);
    const iid = decodeURIComponent(m[2]);

    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
      return json({ error: '只有工作區擁有者或管理員可執行 GitHub 模擬同步。' }, 403, cors);
    }

    const integ = await db
      .prepare("SELECT * FROM integrations WHERE id = ? AND workspace_id = ? AND provider = 'github'")
      .bind(iid, wid)
      .first();
    if (!integ) {
      return json({ error: '找不到此 GitHub 整合設定。' }, 404, cors);
    }

    const body = await readJson(request).catch(() => ({}));
    const kind = body?.kind === 'issue' ? 'issues' : 'pull_request';
    const num = Math.floor(100 + Math.random() * 900);
    const repo = integ.repoFullName || integ.repo_full_name || 'Amos888tang/cadence';

    const mockPayload =
      kind === 'issues'
        ? {
            action: 'opened',
            sender: { login: user.name || 'github-user' },
            issue: {
              number: num,
              title: body?.title || '修正行動端時間軸捲動對齊問題',
              body: `來自 ${repo} 的 GitHub Issue 同步測試。`,
              html_url: `https://github.com/${repo}/issues/${num}`,
              labels: [{ name: 'bug' }],
            },
          }
        : {
            action: 'opened',
            sender: { login: user.name || 'github-user' },
            pull_request: {
              number: num,
              title: body?.title || 'feat: 支援 Slack 僅推送待拍板決策通知',
              body: `來自 ${repo} 的 Pull Request 同步測試。`,
              merged: false,
              html_url: `https://github.com/${repo}/pull/${num}`,
            },
          };

    const result = await processGithubInboundEvent(db, integ, kind, mockPayload, user);
    return json({ message: result.summary, result }, 200, cors);
  }

  return null;
}
