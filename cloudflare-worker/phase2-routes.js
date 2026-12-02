/**
 * Cadence Phase 2 API — Decision Ledger & Async Progress Digests (Cloudflare Worker + D1)
 *
 * Routes:
 *   GET    /api/projects/:pid/decisions
 *   POST   /api/projects/:pid/decisions
 *   PATCH  /api/projects/:pid/decisions/:did
 *   DELETE /api/projects/:pid/decisions/:did
 *
 *   GET    /api/workspaces/:wid/digest-config
 *   PUT    /api/workspaces/:wid/digest-config
 *   GET    /api/workspaces/:wid/digest-preview
 *   POST   /api/workspaces/:wid/digest-send
 *
 * Also exports `runScheduledDigests(env, sendMailMessage, resolveMailProvider)` for Cloudflare Cron Triggers.
 */

import {
  canEditProject,
  writeAuditLog,
  getWorkspaceWithUsage,
  resolveProjectAccess,
} from './workspace-routes.js';
import { dispatchWorkspaceNotifications } from './phase3-routes.js';

const VALID_DECISION_STATUS = new Set(['proposed', 'decided', 'superseded']);
const VALID_CADENCES = new Set(['daily', 'weekly']);
const VALID_RECIPIENT_MODES = new Set(['all', 'custom']);
const VALID_TIMEZONES = new Set([
  'Asia/Taipei',
  'Asia/Tokyo',
  'Asia/Singapore',
  'UTC',
  'America/Los_Angeles',
  'Europe/London',
]);

const DECISION_STATUS_LABELS = {
  proposed: '待拍板',
  decided: '已拍板',
  superseded: '已更新取代',
};

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeParseArray(str) {
  try {
    const val = JSON.parse(str || '[]');
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function safeParseObject(str) {
  try {
    const val = JSON.parse(str || '{}');
    return val && typeof val === 'object' ? val : {};
  } catch {
    return {};
  }
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function formatDecision(row, revisions = []) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    taskId: row.task_id || null,
    title: row.title,
    status: row.status,
    conclusion: row.conclusion || '',
    rationale: row.rationale || '',
    decidedById: row.decided_by_id || null,
    decidedByName: row.decided_by_name || '',
    decidedAt: row.decided_at || null,
    version: row.version || 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revisions,
  };
}

function formatRevision(row) {
  return {
    id: row.id,
    decisionId: row.decision_id,
    version: row.version,
    status: row.status,
    conclusion: row.conclusion || '',
    rationale: row.rationale || '',
    changedById: row.changed_by_id,
    changedByName: row.changed_by_name,
    changeNote: row.change_note || '',
    createdAt: row.created_at,
  };
}

async function listProjectDecisions(db, projectId) {
  const decsRes = await db
    .prepare('SELECT * FROM decisions WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC')
    .bind(projectId)
    .all();
  const rows = decsRes.results || [];
  if (rows.length === 0) return [];

  const revRes = await db
    .prepare(
      `SELECT r.* FROM decision_revisions r
       JOIN decisions d ON d.id = r.decision_id
       WHERE d.project_id = ?
       ORDER BY r.version DESC`
    )
    .bind(projectId)
    .all();

  const revByDec = new Map();
  for (const r of revRes.results || []) {
    if (!revByDec.has(r.decision_id)) revByDec.set(r.decision_id, []);
    revByDec.get(r.decision_id).push(formatRevision(r));
  }

  return rows.map((row) => formatDecision(row, revByDec.get(row.id) || []));
}

/* ---------- Digest Config, Aggregation & Email Builder ---------- */

function formatDigestConfig(row, ws, entitlement) {
  const isStarter = entitlement?.effectivePlan === 'starter';
  const rawCadence = row?.cadence || (isStarter ? 'weekly' : 'daily');
  return {
    workspaceId: ws.id,
    enabled: row ? Boolean(row.enabled) : true,
    cadence: isStarter ? 'weekly' : VALID_CADENCES.has(rawCadence) ? rawCadence : 'daily',
    weekday: Number(row?.weekday) >= 1 && Number(row?.weekday) <= 7 ? Number(row.weekday) : 1,
    sendHour: Number.isInteger(row?.send_hour) && row.send_hour >= 0 && row.send_hour <= 23 ? row.send_hour : 9,
    timezone: row?.timezone || ws.timezone || 'Asia/Taipei',
    recipientMode: VALID_RECIPIENT_MODES.has(row?.recipient_mode) ? row.recipient_mode : 'all',
    customRecipients: safeParseArray(row?.custom_recipients_json),
    lastSentDate: row?.last_sent_date || null,
    updatedAt: row?.updated_at || ws.created_at,
  };
}

function getLocalClock(timezone, dateObj = new Date()) {
  const tz = VALID_TIMEZONES.has(timezone) ? timezone : 'Asia/Taipei';
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const parts = {};
  for (const p of fmt.formatToParts(dateObj)) {
    parts[p.type] = p.value;
  }
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  return {
    dateIso: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour) % 24,
    weekday: weekdayMap[parts.weekday] || 1,
    timezone: tz,
  };
}

function addDaysIso(iso, delta) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

export async function buildWorkspaceDigest(db, ws, config) {
  const clock = getLocalClock(config.timezone || ws.timezone || 'Asia/Taipei');
  const todayIso = clock.dateIso;
  const soonIso = addDaysIso(todayIso, 3);
  const lookbackDays = config.cadence === 'weekly' ? 7 : 2;
  const sinceMs = Date.now() - lookbackDays * 24 * 60 * 60 * 1000;

  const projectsRes = await db
    .prepare("SELECT id, name, visibility FROM projects WHERE workspace_id = ? AND status = 'active' ORDER BY created_at ASC")
    .bind(ws.id)
    .all();
  const projects = (projectsRes.results || []).filter((p) => p.visibility !== 'private');
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const projectIds = projects.map((p) => p.id);

  let tasks = [];
  let decisions = [];

  if (projectIds.length > 0) {
    const placeholders = projectIds.map(() => '?').join(',');
    const tasksRes = await db
      .prepare(`SELECT * FROM tasks WHERE project_id IN (${placeholders}) ORDER BY updated_at DESC`)
      .bind(...projectIds)
      .all();
    tasks = tasksRes.results || [];

    try {
      const decsRes = await db
        .prepare(`SELECT * FROM decisions WHERE project_id IN (${placeholders}) ORDER BY updated_at DESC`)
        .bind(...projectIds)
        .all();
      decisions = decsRes.results || [];
    } catch {
      decisions = [];
    }
  }

  const completedTasks = tasks
    .filter((t) => t.status_col === 'done' && (t.updated_at >= sinceMs || t.accepted))
    .slice(0, 10)
    .map((t) => ({
      id: t.id,
      projectName: projectMap.get(t.project_id)?.name || '',
      title: t.title,
      assigneeName: t.assignee_name || '未指派',
      accepted: Boolean(t.accepted),
      dueDate: t.due_date || '',
    }));

  const blockedTasks = tasks
    .filter((t) => t.status_col !== 'done' && String(t.blocker_note || '').trim().length > 0)
    .slice(0, 10)
    .map((t) => ({
      id: t.id,
      projectName: projectMap.get(t.project_id)?.name || '',
      title: t.title,
      assigneeName: t.assignee_name || '未指派',
      blockerNote: t.blocker_note,
      dueDate: t.due_date || '',
    }));

  const pendingDecisions = decisions
    .filter((d) => d.status === 'proposed')
    .slice(0, 10)
    .map((d) => ({
      id: d.id,
      projectName: projectMap.get(d.project_id)?.name || '',
      title: d.title,
      conclusion: d.conclusion || '',
      rationale: d.rationale || '',
    }));

  const recentDecisions = decisions
    .filter((d) => d.status === 'decided' && d.updated_at >= sinceMs)
    .slice(0, 6)
    .map((d) => ({
      id: d.id,
      projectName: projectMap.get(d.project_id)?.name || '',
      title: d.title,
      decidedByName: d.decided_by_name || '',
      conclusion: d.conclusion || '',
    }));

  const dueSoonTasks = tasks
    .filter((t) => t.status_col !== 'done' && t.due_date && t.due_date <= soonIso)
    .sort((a, b) => String(a.due_date).localeCompare(String(b.due_date)))
    .slice(0, 10)
    .map((t) => ({
      id: t.id,
      projectName: projectMap.get(t.project_id)?.name || '',
      title: t.title,
      assigneeName: t.assignee_name || '未指派',
      dueDate: t.due_date,
      overdue: t.due_date < todayIso,
    }));

  const inProgressTasks = tasks
    .filter((t) => t.status_col === 'in_progress')
    .slice(0, 10)
    .map((t) => ({
      id: t.id,
      projectName: projectMap.get(t.project_id)?.name || '',
      title: t.title,
      assigneeName: t.assignee_name || '未指派',
      dueDate: t.due_date || '',
    }));

  const cadenceLabel = config.cadence === 'weekly' ? '每週非同步進度摘要' : '每日非同步進度摘要';
  const subject = `[Cadence] ${ws.name} · ${cadenceLabel}（${todayIso}）`;

  const counts = {
    projects: projects.length,
    completed: completedTasks.length,
    blocked: blockedTasks.length,
    pendingDecisions: pendingDecisions.length,
    dueSoon: dueSoonTasks.length,
    inProgress: inProgressTasks.length,
  };

  const textLines = [
    `${ws.name} — ${cadenceLabel}（${todayIso} · ${clock.timezone}）`,
    `總覽：完成 ${counts.completed} 項｜卡關 ${counts.blocked} 項｜待拍板決策 ${counts.pendingDecisions} 項｜近期到期 ${counts.dueSoon} 項`,
    '',
    '【1. 近期完成】',
    ...(completedTasks.length
      ? completedTasks.map((t) => `- [${t.projectName}] ${t.title}（${t.assigneeName}${t.accepted ? ' · 已驗收' : ''}）`)
      : ['- 目前尚無新增完成項目']),
    '',
    '【2. 卡關中（需優先排除）】',
    ...(blockedTasks.length
      ? blockedTasks.map((t) => `- [${t.projectName}] ${t.title}（${t.assigneeName}）→ 卡關：${t.blockerNote}`)
      : ['- 目前沒有卡關項目']),
    '',
    '【3. 待拍板決策（需要回覆）】',
    ...(pendingDecisions.length
      ? pendingDecisions.map((d) => `- [${d.projectName}] ${d.title}${d.conclusion ? `｜草案：${d.conclusion}` : ''}`)
      : ['- 目前沒有待拍板決策']),
    '',
    '【4. 近期到期／逾期任務】',
    ...(dueSoonTasks.length
      ? dueSoonTasks.map((t) => `- [${t.projectName}] ${t.title}（${t.assigneeName}，截止 ${t.dueDate}${t.overdue ? ' · 已逾期' : ''}）`)
      : ['- 未來 3 天內沒有即將到期的任務']),
    '',
    '—',
    '前往 Cadence 工作台查看完整看板、時間軸與決策留痕：https://amos888tang.github.io/cadence/app.html',
  ];

  const renderSection = (title, color, itemsHtml, emptyText) => `
    <div style="margin: 0 0 18px; padding: 14px 16px; background: #FFFFFF; border: 1px solid #99F6E4; border-left: 4px solid ${color}; border-radius: 10px;">
      <h2 style="margin: 0 0 8px; font-size: 15px; color: #134E4A;">${title}</h2>
      ${itemsHtml ? `<ul style="margin: 0; padding-left: 18px; line-height: 1.65; color: #334E4B; font-size: 14px;">${itemsHtml}</ul>` : `<p style="margin: 0; font-size: 13px; color: #4B6360;">${emptyText}</p>`}
    </div>
  `;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Microsoft JhengHei', sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background: #F0FDFA; color: #134E4A; border-radius: 14px; border: 1px solid #99F6E4;">
      <p style="margin: 0 0 4px; font-size: 12px; font-weight: 700; color: #0F766E; letter-spacing: 0.06em;">CADENCE 非同步進度廣播</p>
      <h1 style="margin: 0 0 8px; font-size: 21px; color: #134E4A;">${escapeHtml(ws.name)} · ${escapeHtml(cadenceLabel)}</h1>
      <p style="margin: 0 0 18px; font-size: 13px; color: #4B6360;">
        日期：${escapeHtml(todayIso)}（${escapeHtml(clock.timezone)}）｜完成 ${counts.completed} · 卡關 ${counts.blocked} · 待拍板 ${counts.pendingDecisions} · 近期到期 ${counts.dueSoon}
      </p>

      ${renderSection(
        '卡關項目（需協助排除）',
        '#EA580C',
        blockedTasks
          .map(
            (t) =>
              `<li><strong>${escapeHtml(t.title)}</strong>（${escapeHtml(t.projectName)} · ${escapeHtml(t.assigneeName)}）<br><span style="color:#9A3412">卡關：${escapeHtml(t.blockerNote)}</span></li>`
          )
          .join(''),
        '目前沒有卡關項目。'
      )}

      ${renderSection(
        '待拍板決策（需要你回覆）',
        '#0D9488',
        pendingDecisions
          .map(
            (d) =>
              `<li><strong>${escapeHtml(d.title)}</strong>（${escapeHtml(d.projectName)}）${d.conclusion ? `<br><span style="color:#4B6360">草案：${escapeHtml(d.conclusion)}</span>` : ''}</li>`
          )
          .join(''),
        '目前沒有待拍板決策。'
      )}

      ${renderSection(
        '近期完成項目',
        '#059669',
        completedTasks
          .map(
            (t) =>
              `<li><strong>${escapeHtml(t.title)}</strong>（${escapeHtml(t.projectName)} · ${escapeHtml(t.assigneeName)}${t.accepted ? ' · 已驗收' : ''}）</li>`
          )
          .join(''),
        '近期尚無完成項目。'
      )}

      ${renderSection(
        '未來 3 天到期／逾期任務',
        '#0F766E',
        dueSoonTasks
          .map(
            (t) =>
              `<li><strong>${escapeHtml(t.title)}</strong>（${escapeHtml(t.projectName)} · ${escapeHtml(t.assigneeName)} · 截止 ${escapeHtml(t.dueDate)}${t.overdue ? ' <strong style="color:#C2410C">已逾期</strong>' : ''}）</li>`
          )
          .join(''),
        '未來 3 天內沒有即將到期任務。'
      )}

      <p style="margin: 20px 0 0;">
        <a href="https://amos888tang.github.io/cadence/app.html" style="display: inline-block; background: #EA580C; color: #1A0F08; text-decoration: none; font-weight: 700; padding: 11px 20px; border-radius: 10px; font-size: 14px;">
          開啟 Cadence 工作台
        </a>
      </p>
      <p style="margin: 14px 0 0; font-size: 12px; color: #4B6360;">
        ※ 私密專案（private）內容不會納入全工作區進度廣播，保障專案權限隔離。
      </p>
    </div>
  `;

  return {
    generatedAt: Date.now(),
    dateIso: todayIso,
    timezone: clock.timezone,
    cadence: config.cadence,
    subject,
    counts,
    sections: {
      completedTasks,
      blockedTasks,
      pendingDecisions,
      recentDecisions,
      dueSoonTasks,
      inProgressTasks,
    },
    text: textLines.join('\n'),
    html,
  };
}

async function resolveDigestRecipients(db, wsId, config, overrideEmail = null) {
  if (overrideEmail) {
    return [overrideEmail];
  }
  if (config.recipientMode === 'custom' && config.customRecipients.length > 0) {
    return config.customRecipients.filter(isValidEmail);
  }
  const res = await db
    .prepare(
      `SELECT u.email FROM workspace_members wm
       JOIN users u ON u.id = wm.user_id
       WHERE wm.workspace_id = ?
       ORDER BY wm.joined_at ASC`
    )
    .bind(wsId)
    .all();
  return (res.results || []).map((r) => r.email).filter(isValidEmail);
}

/* ---------- Scheduled Cron Trigger Runner ---------- */

export async function runScheduledDigests(env, sendMailMessage, resolveMailProvider) {
  if (resolveMailProvider(env) === 'none') return { checked: 0, sent: 0 };

  let rows = [];
  try {
    const res = await env.DB.prepare('SELECT * FROM digest_configs WHERE enabled = 1').all();
    rows = res.results || [];
  } catch {
    return { checked: 0, sent: 0 };
  }

  let sent = 0;
  for (const cfgRow of rows) {
    const wsInfo = await getWorkspaceWithUsage(env.DB, cfgRow.workspace_id);
    if (!wsInfo) continue;

    const config = formatDigestConfig(cfgRow, wsInfo.ws, wsInfo.entitlement);
    const clock = getLocalClock(config.timezone);
    if (clock.hour !== config.sendHour) continue;
    if (config.cadence === 'weekly' && clock.weekday !== config.weekday) continue;
    if (config.lastSentDate === clock.dateIso) continue;

    const recipients = await resolveDigestRecipients(env.DB, wsInfo.ws.id, config);
    if (recipients.length === 0) continue;

    const digest = await buildWorkspaceDigest(env.DB, wsInfo.ws, config);
    const failed = [];
    let okCount = 0;
    for (const email of recipients) {
      try {
        await sendMailMessage(env, email, {
          subject: digest.subject,
          text: digest.text,
          html: digest.html,
        });
        okCount++;
      } catch (err) {
        failed.push(`${email}: ${err.message || '寄信失敗'}`);
      }
    }

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO digest_runs
       (id, workspace_id, trigger_type, cadence, recipient_count, recipients_json, subject, summary_json, status, error_message, created_by, created_at)
       VALUES (?, ?, 'cron', ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    )
      .bind(
        crypto.randomUUID(),
        wsInfo.ws.id,
        config.cadence,
        okCount,
        JSON.stringify(recipients),
        digest.subject,
        JSON.stringify(digest.counts),
        failed.length === 0 ? 'sent' : okCount > 0 ? 'partial' : 'failed',
        failed.join('; ').slice(0, 400),
        now
      )
      .run();

    if (okCount > 0) {
      await env.DB.prepare(
        'UPDATE digest_configs SET last_sent_date = ?, updated_at = ? WHERE workspace_id = ?'
      )
        .bind(clock.dateIso, now, wsInfo.ws.id)
        .run();
      sent++;
    }
  }

  return { checked: rows.length, sent };
}

/* ---------- Main Phase 2 Route Dispatcher ---------- */

export async function handlePhase2Route(request, env, cors, helpers) {
  const { json, readJson, getAuthenticatedUser, sendMailMessage, resolveMailProvider } = helpers;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  const isPhase2Path =
    /^\/api\/projects\/[^/]+\/decisions(\/[^/]+)?$/.test(path) ||
    /^\/api\/workspaces\/[^/]+\/digest-(config|preview|send)$/.test(path);

  if (!isPhase2Path) return null;

  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return json({ error: '請先登入 Cadence 帳號。' }, 401, cors);
  }

  const db = env.DB;

  /* ===== GET / POST /api/projects/:pid/decisions ===== */
  let m = path.match(/^\/api\/projects\/([^/]+)\/decisions$/);
  if (m) {
    const pid = decodeURIComponent(m[1]);
    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }

    if (method === 'GET') {
      const decisions = await listProjectDecisions(db, pid);
      const wsInfo = await getWorkspaceWithUsage(db, access.project.workspace_id);
      return json(
        {
          decisions,
          canEdit: canEditProject(access.projectRole),
          effectivePlan: wsInfo?.entitlement?.effectivePlan || 'team',
        },
        200,
        cors
      );
    }

    if (method === 'POST') {
      if (!canEditProject(access.projectRole)) {
        return json({ error: '你在此專案的角色無法建立決策紀錄。' }, 403, cors);
      }

      const body = await readJson(request);
      const title = String(body.title || '').trim();
      const status = VALID_DECISION_STATUS.has(body.status) ? body.status : 'proposed';
      const conclusion = String(body.conclusion || '').trim().slice(0, 1200);
      const rationale = String(body.rationale || '').trim().slice(0, 2000);
      const taskId = body.taskId ? String(body.taskId).trim() : null;

      if (!title || title.length > 160) {
        return json({ error: '請輸入決策標題（1 至 160 字）。' }, 400, cors);
      }

      if (taskId) {
        const task = await db
          .prepare('SELECT id FROM tasks WHERE id = ? AND project_id = ?')
          .bind(taskId, pid)
          .first();
        if (!task) {
          return json({ error: '指定關聯的任務不屬於此專案。' }, 400, cors);
        }
      }

      const now = Date.now();
      const actorName = user.name || user.email;
      let decidedById = null;
      let decidedByName = '';
      let decidedAt = null;

      if (status === 'decided') {
        decidedById = body.decidedById ? String(body.decidedById).trim() : user.id;
        const decider = await db
          .prepare('SELECT id, name, email FROM users WHERE id = ?')
          .bind(decidedById)
          .first();
        decidedById = decider ? decider.id : user.id;
        decidedByName = decider ? decider.name || decider.email : actorName;
        decidedAt = now;
      }

      const id = crypto.randomUUID();
      await db
        .prepare(
          `INSERT INTO decisions
           (id, workspace_id, project_id, task_id, title, status, conclusion, rationale,
            decided_by_id, decided_by_name, decided_at, version, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
        )
        .bind(
          id,
          access.project.workspace_id,
          pid,
          taskId,
          title,
          status,
          conclusion,
          rationale,
          decidedById,
          decidedByName,
          decidedAt,
          user.id,
          now,
          now
        )
        .run();

      const revId = crypto.randomUUID();
      const changeNote =
        String(body.changeNote || '').trim().slice(0, 200) ||
        (status === 'decided' ? '建立並拍板決策' : '提出待拍板決策');

      await db
        .prepare(
          `INSERT INTO decision_revisions
           (id, decision_id, version, status, conclusion, rationale, changed_by_id, changed_by_name, change_note, created_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(revId, id, status, conclusion, rationale, user.id, actorName, changeNote, now)
        .run();

      await writeAuditLog(db, {
        workspaceId: access.project.workspace_id,
        projectId: pid,
        user,
        entityType: 'decision',
        entityId: id,
        action: 'create',
        summary: `新增決策「${title}」（${DECISION_STATUS_LABELS[status]}）`,
      });

      // Phase 3 Integration Hub notification hook (Slack/Teams filter)
      try {
        const wsInfo = await getWorkspaceWithUsage(db, access.project.workspace_id);
        await dispatchWorkspaceNotifications(db, access.project.workspace_id, {
          eventType: status === 'proposed' ? 'decision.proposed' : 'decision.decided',
          title,
          body: conclusion || rationale || `決策狀態：${DECISION_STATUS_LABELS[status]}`,
          workspaceName: wsInfo?.ws?.name || 'Cadence',
          projectName: access.project.name,
          actorName,
        });
      } catch {
        // non-blocking notification dispatch
      }

      const createdRow = await db.prepare('SELECT * FROM decisions WHERE id = ?').bind(id).first();
      const revRow = await db.prepare('SELECT * FROM decision_revisions WHERE id = ?').bind(revId).first();
      return json(
        { decision: formatDecision(createdRow, [formatRevision(revRow)]) },
        201,
        cors
      );
    }
  }

  /* ===== PATCH / DELETE /api/projects/:pid/decisions/:did ===== */
  m = path.match(/^\/api\/projects\/([^/]+)\/decisions\/([^/]+)$/);
  if (m) {
    const pid = decodeURIComponent(m[1]);
    const did = decodeURIComponent(m[2]);

    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }
    if (!canEditProject(access.projectRole)) {
      return json({ error: '你在此專案的角色無法修改決策紀錄。' }, 403, cors);
    }

    const existing = await db
      .prepare('SELECT * FROM decisions WHERE id = ? AND project_id = ?')
      .bind(did, pid)
      .first();
    if (!existing) {
      return json({ error: '找不到此決策紀錄。' }, 404, cors);
    }

    if (method === 'PATCH') {
      const body = await readJson(request);
      const title =
        body.title !== undefined ? String(body.title).trim().slice(0, 160) : existing.title;
      if (!title) {
        return json({ error: '決策標題不可空白。' }, 400, cors);
      }

      const status =
        body.status !== undefined && VALID_DECISION_STATUS.has(body.status)
          ? body.status
          : existing.status;
      const conclusion =
        body.conclusion !== undefined
          ? String(body.conclusion).trim().slice(0, 1200)
          : existing.conclusion;
      const rationale =
        body.rationale !== undefined
          ? String(body.rationale).trim().slice(0, 2000)
          : existing.rationale;

      let taskId = existing.task_id;
      if (body.taskId !== undefined) {
        taskId = body.taskId ? String(body.taskId).trim() : null;
        if (taskId) {
          const task = await db
            .prepare('SELECT id FROM tasks WHERE id = ? AND project_id = ?')
            .bind(taskId, pid)
            .first();
          if (!task) {
            return json({ error: '指定關聯的任務不屬於此專案。' }, 400, cors);
          }
        }
      }

      const now = Date.now();
      const actorName = user.name || user.email;
      let decidedById = existing.decided_by_id;
      let decidedByName = existing.decided_by_name;
      let decidedAt = existing.decided_at;

      if (status === 'decided' && (existing.status !== 'decided' || body.decidedById)) {
        const targetDeciderId = body.decidedById ? String(body.decidedById).trim() : user.id;
        const decider = await db
          .prepare('SELECT id, name, email FROM users WHERE id = ?')
          .bind(targetDeciderId)
          .first();
        decidedById = decider ? decider.id : user.id;
        decidedByName = decider ? decider.name || decider.email : actorName;
        decidedAt = now;
      }

      const nextVersion = (existing.version || 1) + 1;
      await db
        .prepare(
          `UPDATE decisions
           SET task_id = ?, title = ?, status = ?, conclusion = ?, rationale = ?,
               decided_by_id = ?, decided_by_name = ?, decided_at = ?, version = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(
          taskId,
          title,
          status,
          conclusion,
          rationale,
          decidedById,
          decidedByName,
          decidedAt,
          nextVersion,
          now,
          did
        )
        .run();

      const defaultNote =
        status !== existing.status
          ? `狀態變更：${DECISION_STATUS_LABELS[existing.status]} → ${DECISION_STATUS_LABELS[status]}`
          : '更新決策結論與原因';
      const changeNote = String(body.changeNote || '').trim().slice(0, 200) || defaultNote;

      await db
        .prepare(
          `INSERT INTO decision_revisions
           (id, decision_id, version, status, conclusion, rationale, changed_by_id, changed_by_name, change_note, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          crypto.randomUUID(),
          did,
          nextVersion,
          status,
          conclusion,
          rationale,
          user.id,
          actorName,
          changeNote,
          now
        )
        .run();

      await writeAuditLog(db, {
        workspaceId: access.project.workspace_id,
        projectId: pid,
        user,
        entityType: 'decision',
        entityId: did,
        action: 'update',
        summary: `修訂決策「${title}」（v${nextVersion} · ${changeNote}）`,
      });

      const updatedRow = await db.prepare('SELECT * FROM decisions WHERE id = ?').bind(did).first();
      const revsRes = await db
        .prepare('SELECT * FROM decision_revisions WHERE decision_id = ? ORDER BY version DESC')
        .bind(did)
        .all();

      return json(
        { decision: formatDecision(updatedRow, (revsRes.results || []).map(formatRevision)) },
        200,
        cors
      );
    }

    if (method === 'DELETE') {
      await db.prepare('DELETE FROM decision_revisions WHERE decision_id = ?').bind(did).run();
      await db.prepare('DELETE FROM decisions WHERE id = ?').bind(did).run();

      await writeAuditLog(db, {
        workspaceId: access.project.workspace_id,
        projectId: pid,
        user,
        entityType: 'decision',
        entityId: did,
        action: 'delete',
        summary: `刪除決策「${existing.title}」`,
      });

      return json({ message: '決策紀錄已刪除。' }, 200, cors);
    }
  }

  /* ===== Workspace Async Digest Routes ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/digest-(config|preview|send)$/);
  if (m) {
    const wid = decodeURIComponent(m[1]);
    const action = m[2];

    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member) {
      return json({ error: '找不到此工作區或無存取權限。' }, 404, cors);
    }

    const wsInfo = await getWorkspaceWithUsage(db, wid);
    if (!wsInfo) {
      return json({ error: '找不到此工作區。' }, 404, cors);
    }

    const cfgRow = await db
      .prepare('SELECT * FROM digest_configs WHERE workspace_id = ?')
      .bind(wid)
      .first();
    const config = formatDigestConfig(cfgRow, wsInfo.ws, wsInfo.entitlement);

    if (action === 'config' && method === 'GET') {
      const membersRes = await db
        .prepare(
          `SELECT u.id, u.name, u.email, wm.role FROM workspace_members wm
           JOIN users u ON u.id = wm.user_id
           WHERE wm.workspace_id = ? ORDER BY wm.joined_at ASC`
        )
        .bind(wid)
        .all();
      const runsRes = await db
        .prepare('SELECT * FROM digest_runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 12')
        .bind(wid)
        .all();

      return json(
        {
          config,
          entitlement: wsInfo.entitlement,
          canManage: member.role === 'owner' || member.role === 'admin',
          mailProvider: resolveMailProvider(env),
          members: membersRes.results || [],
          runs: (runsRes.results || []).map((r) => ({
            id: r.id,
            triggerType: r.trigger_type,
            cadence: r.cadence,
            recipientCount: r.recipient_count,
            recipients: safeParseArray(r.recipients_json),
            subject: r.subject,
            summary: safeParseObject(r.summary_json),
            status: r.status,
            errorMessage: r.error_message || '',
            createdAt: r.created_at,
          })),
        },
        200,
        cors
      );
    }

    if (action === 'config' && method === 'PUT') {
      if (member.role !== 'owner' && member.role !== 'admin') {
        return json({ error: '只有工作區擁有者或管理員可以修改摘要廣播排程。' }, 403, cors);
      }

      const body = await readJson(request);
      const isStarter = wsInfo.entitlement.effectivePlan === 'starter';
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : config.enabled;
      const requestedCadence = VALID_CADENCES.has(body.cadence) ? body.cadence : config.cadence;
      if (isStarter && requestedCadence === 'daily') {
        return json(
          { error: 'Starter 方案提供每週摘要；升級至 Team 或 14 天試用期間即可啟用每日自訂摘要。' },
          403,
          cors
        );
      }
      const cadence = isStarter ? 'weekly' : requestedCadence;
      const weekday =
        Number(body.weekday) >= 1 && Number(body.weekday) <= 7
          ? Math.floor(Number(body.weekday))
          : config.weekday;
      const sendHour =
        Number(body.sendHour) >= 0 && Number(body.sendHour) <= 23
          ? Math.floor(Number(body.sendHour))
          : config.sendHour;
      const timezone = VALID_TIMEZONES.has(body.timezone) ? body.timezone : config.timezone;
      const recipientMode = VALID_RECIPIENT_MODES.has(body.recipientMode)
        ? body.recipientMode
        : config.recipientMode;
      const customRecipients = Array.isArray(body.customRecipients)
        ? body.customRecipients
            .map((e) => String(e || '').trim().toLowerCase())
            .filter(isValidEmail)
            .slice(0, 30)
        : config.customRecipients;

      const now = Date.now();
      await db
        .prepare(
          `INSERT INTO digest_configs
           (workspace_id, enabled, cadence, weekday, send_hour, timezone, recipient_mode, custom_recipients_json, last_sent_date, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET
             enabled = excluded.enabled,
             cadence = excluded.cadence,
             weekday = excluded.weekday,
             send_hour = excluded.send_hour,
             timezone = excluded.timezone,
             recipient_mode = excluded.recipient_mode,
             custom_recipients_json = excluded.custom_recipients_json,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        )
        .bind(
          wid,
          enabled ? 1 : 0,
          cadence,
          weekday,
          sendHour,
          timezone,
          recipientMode,
          JSON.stringify(customRecipients),
          config.lastSentDate,
          user.id,
          now
        )
        .run();

      await writeAuditLog(db, {
        workspaceId: wid,
        projectId: null,
        user,
        entityType: 'digest_config',
        entityId: wid,
        action: 'update',
        summary: `更新非同步進度廣播設定（${enabled ? '啟用' : '停用'} · ${cadence === 'daily' ? '每日' : '每週'} ${String(sendHour).padStart(2, '0')}:00 · ${timezone}）`,
      });

      const savedRow = await db
        .prepare('SELECT * FROM digest_configs WHERE workspace_id = ?')
        .bind(wid)
        .first();
      return json(
        {
          message: '非同步進度廣播設定已儲存。',
          config: formatDigestConfig(savedRow, wsInfo.ws, wsInfo.entitlement),
        },
        200,
        cors
      );
    }

    if (action === 'preview' && method === 'GET') {
      const digest = await buildWorkspaceDigest(db, wsInfo.ws, config);
      return json({ digest }, 200, cors);
    }

    if (action === 'send' && method === 'POST') {
      const body = await readJson(request).catch(() => ({}));
      const onlyMe = Boolean(body?.onlyMe);

      if (!onlyMe && member.role !== 'owner' && member.role !== 'admin') {
        return json({ error: '只有工作區擁有者或管理員可以廣播給全體成員；你可以先使用「僅寄給自己測試」。' }, 403, cors);
      }

      if (resolveMailProvider(env) === 'none') {
        return json(
          { error: '雲端後端尚未設定寄信服務（GAS Gmail 或 Resend），無法寄出摘要信。' },
          503,
          cors
        );
      }

      const recipients = await resolveDigestRecipients(
        db,
        wid,
        config,
        onlyMe ? user.email : null
      );
      if (recipients.length === 0) {
        return json({ error: '沒有有效的收件人 Email，請檢查工作區成員或自訂收件清單。' }, 400, cors);
      }

      const digest = await buildWorkspaceDigest(db, wsInfo.ws, config);
      const sentTo = [];
      const failed = [];

      for (const email of recipients) {
        try {
          await sendMailMessage(env, email, {
            subject: digest.subject,
            text: digest.text,
            html: digest.html,
          });
          sentTo.push(email);
        } catch (err) {
          failed.push(`${email}: ${err.message || '寄信失敗'}`);
        }
      }

      const now = Date.now();
      const runId = crypto.randomUUID();
      const status = failed.length === 0 ? 'sent' : sentTo.length > 0 ? 'partial' : 'failed';

      await db
        .prepare(
          `INSERT INTO digest_runs
           (id, workspace_id, trigger_type, cadence, recipient_count, recipients_json, subject, summary_json, status, error_message, created_by, created_at)
           VALUES (?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          runId,
          wid,
          config.cadence,
          sentTo.length,
          JSON.stringify(recipients),
          digest.subject,
          JSON.stringify(digest.counts),
          status,
          failed.join('; ').slice(0, 400),
          user.id,
          now
        )
        .run();

      await writeAuditLog(db, {
        workspaceId: wid,
        projectId: null,
        user,
        entityType: 'digest',
        entityId: runId,
        action: 'send',
        summary: `手動寄出非同步進度摘要給 ${sentTo.length} 位收件人（${status}）`,
      });

      if (sentTo.length === 0) {
        return json({ error: `摘要寄送失敗：${failed[0] || '請檢查寄信設定。'}` }, 502, cors);
      }

      return json(
        {
          message:
            failed.length > 0
              ? `已成功寄出給 ${sentTo.length} 位收件人，另有 ${failed.length} 位失敗。`
              : `已成功將非同步進度摘要寄送至 ${sentTo.join('、')}！`,
          sentTo,
          failed,
          runId,
        },
        200,
        cors
      );
    }
  }

  return null;
}
