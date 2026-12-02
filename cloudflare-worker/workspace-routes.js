/**
 * Cadence Phase 1 Workspace API — Cloudflare Worker + D1
 *
 * Modules:
 *   - Workspaces, 14-day Trial & Starter Entitlements (5 members / 3 active projects / 90d retention)
 *   - Projects & Project-level RBAC (workspace vs private visibility)
 *   - Tasks (Single Source of Truth for Kanban + Timeline)
 *   - Task Dependencies (Cycle detection + automatic downstream date cascade)
 *   - Audit Logs
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const TRIAL_DAYS = 14;
const RETENTION_DAYS = 90;
const STARTER_MAX_MEMBERS = 5;
const STARTER_MAX_PROJECTS = 3;

const VALID_STATUS_COLS = new Set(['todo', 'in_progress', 'done']);
const VALID_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const VALID_VISIBILITIES = new Set(['workspace', 'private']);
const VALID_PROJECT_STATUS = new Set(['active', 'archived']);
const VALID_PROJECT_ROLES = new Set(['owner', 'editor', 'commenter', 'viewer']);
const VALID_WS_ROLES = new Set(['owner', 'admin', 'member', 'guest']);
const VALID_REGIONS = new Set(['sg', 'jp', 'eu']);

/* ---------- Date Utilities (YYYY-MM-DD, timezone-safe) ---------- */

function todayTaipeiIso() {
  const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function isIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const d = new Date(`${str}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === str;
}

function addDays(isoDate, delta) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function diffDays(startIso, endIso) {
  const s = new Date(`${startIso}T00:00:00Z`).getTime();
  const e = new Date(`${endIso}T00:00:00Z`).getTime();
  return Math.round((e - s) / DAY_MS);
}

function safeParseJsonArray(str) {
  try {
    const val = JSON.parse(str || '[]');
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function sanitizeLabels(input) {
  if (!Array.isArray(input)) return [];
  return input
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((s) => s.slice(0, 24));
}

function slugify(name) {
  const base = String(name || 'team')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = crypto.randomUUID().slice(0, 6);
  return `${base || 'ws'}-${suffix}`;
}

/* ---------- Entitlement & RBAC Helpers ---------- */

function computeEntitlement(ws, memberCount, activeProjectCount) {
  const now = Date.now();
  let status = ws.subscription_status || 'trialing';
  let effectivePlan = ws.plan || 'team';
  let retentionEndsAt = ws.retention_ends_at || null;

  if (status === 'trialing' && now > ws.trial_ends_at) {
    status = 'downgraded_retention';
    effectivePlan = 'starter';
    if (!retentionEndsAt) {
      retentionEndsAt = ws.trial_ends_at + RETENTION_DAYS * DAY_MS;
    }
  } else if (ws.plan === 'starter') {
    effectivePlan = 'starter';
  }

  const isStarter = effectivePlan === 'starter';
  const trialDaysLeft =
    status === 'trialing' ? Math.max(0, Math.ceil((ws.trial_ends_at - now) / DAY_MS)) : 0;

  return {
    plan: ws.plan,
    effectivePlan,
    status,
    trialEndsAt: ws.trial_ends_at,
    trialDaysLeft,
    retentionEndsAt,
    limits: {
      maxMembers: isStarter ? STARTER_MAX_MEMBERS : null,
      maxActiveProjects: isStarter ? STARTER_MAX_PROJECTS : null,
    },
    usage: {
      members: memberCount,
      activeProjects: activeProjectCount,
    },
  };
}

export function canEditProject(role) {
  return role === 'owner' || role === 'editor';
}

export function canManageProject(projectRole, wsRole) {
  return projectRole === 'owner' || wsRole === 'owner' || wsRole === 'admin';
}

function formatTask(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    description: row.description || '',
    statusCol: row.status_col,
    sortOrder: row.sort_order ?? 0,
    priority: row.priority || 'normal',
    assigneeId: row.assignee_id || null,
    assigneeName: row.assignee_name || '',
    labels: safeParseJsonArray(row.labels_json),
    blockerNote: row.blocker_note || '',
    startDate: row.start_date || null,
    dueDate: row.due_date || null,
    accepted: Boolean(row.accepted),
    version: row.version || 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatDependency(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    predecessorId: row.predecessor_id,
    successorId: row.successor_id,
    createdAt: row.created_at,
  };
}

export async function writeAuditLog(db, entry) {
  const id = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO audit_logs
       (id, workspace_id, project_id, actor_id, actor_name, entity_type, entity_id, action, summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      entry.workspaceId,
      entry.projectId || null,
      entry.user.id,
      entry.user.name || entry.user.email,
      entry.entityType,
      entry.entityId,
      entry.action,
      entry.summary,
      Date.now()
    )
    .run();
}

export async function getWorkspaceWithUsage(db, workspaceId) {
  const ws = await db.prepare('SELECT * FROM workspaces WHERE id = ?').bind(workspaceId).first();
  if (!ws) return null;

  const memRow = await db
    .prepare('SELECT COUNT(*) AS cnt FROM workspace_members WHERE workspace_id = ?')
    .bind(workspaceId)
    .first();
  const projRow = await db
    .prepare(
      "SELECT COUNT(*) AS cnt FROM projects WHERE workspace_id = ? AND status = 'active'"
    )
    .bind(workspaceId)
    .first();

  const entitlement = computeEntitlement(ws, Number(memRow?.cnt || 0), Number(projRow?.cnt || 0));
  return { ws, entitlement };
}

export async function resolveProjectAccess(db, userId, projectId) {
  const project = await db.prepare('SELECT * FROM projects WHERE id = ?').bind(projectId).first();
  if (!project) return null;

  const wsMember = await db
    .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .bind(project.workspace_id, userId)
    .first();
  if (!wsMember) return null;

  const projMember = await db
    .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
    .bind(projectId, userId)
    .first();

  if (project.visibility === 'private' && !projMember) {
    return null;
  }

  let effectiveRole = projMember?.role || null;
  if (!effectiveRole) {
    if (wsMember.role === 'owner' || wsMember.role === 'admin') effectiveRole = 'owner';
    else if (wsMember.role === 'guest') effectiveRole = 'viewer';
    else effectiveRole = 'editor';
  }

  return {
    project,
    wsRole: wsMember.role,
    projectRole: effectiveRole,
  };
}

/* ---------- Bootstrap Default Workspace & Demo Project ---------- */

async function bootstrapDefaultWorkspace(db, user) {
  const now = Date.now();
  const wsId = crypto.randomUUID();
  const trialEndsAt = now + TRIAL_DAYS * DAY_MS;
  const wsName = `${user.name || '我的團隊'} 的工作區`;

  await db
    .prepare(
      `INSERT INTO workspaces
       (id, name, slug, region, timezone, plan, subscription_status, trial_ends_at, retention_ends_at, created_by, created_at)
       VALUES (?, ?, ?, 'sg', 'Asia/Taipei', 'team', 'trialing', ?, NULL, ?, ?)`
    )
    .bind(wsId, wsName, slugify(wsName), trialEndsAt, user.id, now)
    .run();

  await db
    .prepare(
      'INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)'
    )
    .bind(wsId, user.id, 'owner', now)
    .run();

  const projId = crypto.randomUUID();
  await db
    .prepare(
      `INSERT INTO projects
       (id, workspace_id, name, description, visibility, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'workspace', 'active', ?, ?, ?)`
    )
    .bind(
      projId,
      wsId,
      '產品改版 · 第 8 週',
      '示範專案：看板與時間軸雙向同步，可拖曳卡片或調整排程體驗自動順延。',
      user.id,
      now,
      now
    )
    .run();

  await db
    .prepare(
      'INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?)'
    )
    .bind(projId, user.id, 'owner', now)
    .run();

  const today = todayTaipeiIso();
  const t1 = crypto.randomUUID();
  const t2 = crypto.randomUUID();
  const t3 = crypto.randomUUID();
  const t4 = crypto.randomUUID();
  const t5 = crypto.randomUUID();

  const seedTasks = [
    {
      id: t1,
      title: '完成首頁資訊架構與元件規格',
      description: '對齊設計系統色票、無障礙聚焦樣式與行動端選單。',
      statusCol: 'done',
      sortOrder: 0,
      priority: 'normal',
      labels: ['設計系統', '規格'],
      blocker: '',
      startDate: addDays(today, -4),
      dueDate: addDays(today, -1),
      accepted: 1,
    },
    {
      id: t2,
      title: '串接帳號認證與忘記密碼寄信流程',
      description: '完成註冊、登入、6 位數驗證碼重設密碼與 Session 保護。',
      statusCol: 'in_progress',
      sortOrder: 0,
      priority: 'high',
      labels: ['後端', '安全'],
      blocker: '',
      startDate: today,
      dueDate: addDays(today, 2),
      accepted: 0,
    },
    {
      id: t3,
      title: '看板與時間軸相依性自動順延測試',
      description: '驗證在時間軸調整前置任務日期後，後續任務同步更新。',
      statusCol: 'todo',
      sortOrder: 0,
      priority: 'high',
      labels: ['看板', '時間軸'],
      blocker: '等待認證流程驗收完成',
      startDate: addDays(today, 3),
      dueDate: addDays(today, 5),
      accepted: 0,
    },
    {
      id: t4,
      title: '撰寫專案權限控管與稽核清單',
      description: '確保私密專案只顯示給受邀成員，欄位異動皆留存紀錄。',
      statusCol: 'todo',
      sortOrder: 1,
      priority: 'normal',
      labels: ['權限', '稽核'],
      blocker: '',
      startDate: addDays(today, 4),
      dueDate: addDays(today, 7),
      accepted: 0,
    },
    {
      id: t5,
      title: '整理第 8 週團隊非同步進度摘要',
      description: '彙整本週完成項目、待拍板決策與下週目標。',
      statusCol: 'in_progress',
      sortOrder: 1,
      priority: 'low',
      labels: ['摘要'],
      blocker: '',
      startDate: addDays(today, 1),
      dueDate: addDays(today, 4),
      accepted: 0,
    },
  ];

  for (const t of seedTasks) {
    await db
      .prepare(
        `INSERT INTO tasks
         (id, project_id, title, description, status_col, sort_order, priority, assignee_id, assignee_name,
          labels_json, blocker_note, start_date, due_date, accepted, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .bind(
        t.id,
        projId,
        t.title,
        t.description,
        t.statusCol,
        t.sortOrder,
        t.priority,
        user.id,
        user.name || user.email,
        JSON.stringify(t.labels),
        t.blocker,
        t.startDate,
        t.dueDate,
        t.accepted,
        user.id,
        now,
        now
      )
      .run();
  }

  await db
    .prepare(
      'INSERT INTO task_dependencies (id, project_id, predecessor_id, successor_id, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .bind(crypto.randomUUID(), projId, t1, t2, now)
    .run();
  await db
    .prepare(
      'INSERT INTO task_dependencies (id, project_id, predecessor_id, successor_id, created_at) VALUES (?, ?, ?, ?, ?)'
    )
    .bind(crypto.randomUUID(), projId, t2, t3, now)
    .run();

  // Phase 2 seed decisions & digest config (best-effort if tables exist)
  try {
    const actorName = user.name || user.email;
    const dec1 = crypto.randomUUID();
    const dec2 = crypto.randomUUID();
    await db
      .prepare(
        `INSERT INTO decisions
         (id, workspace_id, project_id, task_id, title, status, conclusion, rationale, decided_by_id, decided_by_name, decided_at, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'decided', ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .bind(
        dec1,
        wsId,
        projId,
        t2,
        '忘記密碼採用 6 位數一次性驗證碼（15 分鐘失效）',
        '統一改用 6 位數驗證碼並支援 GAS Gmail／Resend 雙通道寄信。',
        '相較長網址連結，6 位數驗證碼在跨裝置與本機測試更直覺，並搭配 5 次錯誤鎖定確保安全。',
        user.id,
        actorName,
        now,
        user.id,
        now,
        now
      )
      .run();
    await db
      .prepare(
        `INSERT INTO decision_revisions
         (id, decision_id, version, status, conclusion, rationale, changed_by_id, changed_by_name, change_note, created_at)
         VALUES (?, ?, 1, 'decided', ?, ?, ?, ?, '建立並拍板初始決策', ?)`
      )
      .bind(
        crypto.randomUUID(),
        dec1,
        '統一改用 6 位數驗證碼並支援 GAS Gmail／Resend 雙通道寄信。',
        '相較長網址連結，6 位數驗證碼在跨裝置與本機測試更直覺，並搭配 5 次錯誤鎖定確保安全。',
        user.id,
        actorName,
        now
      )
      .run();

    await db
      .prepare(
        `INSERT INTO decisions
         (id, workspace_id, project_id, task_id, title, status, conclusion, rationale, decided_by_id, decided_by_name, decided_at, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, NULL, '', NULL, 1, ?, ?, ?)`
      )
      .bind(
        dec2,
        wsId,
        projId,
        t3,
        '是否於第 9 週將每週同步會議全面改為非同步摘要廣播？',
        '建議改為週一至週五 09:00 自動寄出摘要，僅針對卡關項約 15 分鐘短會。',
        '目前團隊每週一早上花 40 分鐘口頭報進度，若改由看板與摘要呈現，預計可減少 30% 以上會議時間。',
        user.id,
        now,
        now
      )
      .run();
    await db
      .prepare(
        `INSERT INTO decision_revisions
         (id, decision_id, version, status, conclusion, rationale, changed_by_id, changed_by_name, change_note, created_at)
         VALUES (?, ?, 1, 'proposed', ?, ?, ?, ?, '提出待拍板決策草案', ?)`
      )
      .bind(
        crypto.randomUUID(),
        dec2,
        '建議改為週一至週五 09:00 自動寄出摘要，僅針對卡關項約 15 分鐘短會。',
        '目前團隊每週一早上花 40 分鐘口頭報進度，若改由看板與摘要呈現，預計可減少 30% 以上會議時間。',
        user.id,
        actorName,
        now
      )
      .run();

    await db
      .prepare(
        `INSERT INTO digest_configs
         (workspace_id, enabled, cadence, weekday, send_hour, timezone, recipient_mode, custom_recipients_json, last_sent_date, updated_by, updated_at)
         VALUES (?, 1, 'daily', 1, 9, 'Asia/Taipei', 'all', '[]', NULL, ?, ?)`
      )
      .bind(wsId, user.id, now)
      .run();
  } catch {
    // ignore if Phase 2 tables not migrated yet
  }

  await writeAuditLog(db, {
    workspaceId: wsId,
    projectId: projId,
    user,
    entityType: 'workspace',
    entityId: wsId,
    action: 'create',
    summary: `建立預設工作區「${wsName}」與示範專案「產品改版 · 第 8 週」（14 天全功能試用）`,
  });

  return wsId;
}

/* ---------- Dependency Graph: Cycle Detection & Cascade ---------- */

function hasCycle(deps, newPred, newSucc) {
  if (newPred === newSucc) return true;
  const adj = new Map();
  for (const d of deps) {
    if (!adj.has(d.predecessor_id)) adj.set(d.predecessor_id, []);
    adj.get(d.predecessor_id).push(d.successor_id);
  }
  if (!adj.has(newPred)) adj.set(newPred, []);
  adj.get(newPred).push(newSucc);

  const visited = new Set();
  const stack = [newSucc];
  while (stack.length > 0) {
    const curr = stack.pop();
    if (curr === newPred) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const next of adj.get(curr) || []) {
      stack.push(next);
    }
  }
  return false;
}

async function cascadeSuccessorDates(db, projectId, originTaskId, originDueDate) {
  if (!isIsoDate(originDueDate)) return [];

  const depsRes = await db
    .prepare('SELECT id, predecessor_id, successor_id FROM task_dependencies WHERE project_id = ?')
    .bind(projectId)
    .all();
  const deps = depsRes.results || [];
  if (deps.length === 0) return [];

  const tasksRes = await db
    .prepare('SELECT * FROM tasks WHERE project_id = ?')
    .bind(projectId)
    .all();
  const taskMap = new Map();
  for (const row of tasksRes.results || []) {
    taskMap.set(row.id, Object.assign({}, row));
  }

  const adj = new Map();
  for (const d of deps) {
    if (!adj.has(d.predecessor_id)) adj.set(d.predecessor_id, []);
    adj.get(d.predecessor_id).push(d.successor_id);
  }

  const queue = [{ id: originTaskId, dueDate: originDueDate }];
  const updatedIds = new Set();
  const now = Date.now();

  while (queue.length > 0) {
    const { id: predId, dueDate: predDue } = queue.shift();
    for (const succId of adj.get(predId) || []) {
      const succ = taskMap.get(succId);
      if (!succ) continue;

      const minStart = addDays(predDue, 1);
      const currStart = isIsoDate(succ.start_date) ? succ.start_date : null;
      const currDue = isIsoDate(succ.due_date) ? succ.due_date : null;

      if (!currStart || currStart < minStart) {
        const duration =
          currStart && currDue ? Math.max(1, diffDays(currStart, currDue)) : 2;
        const nextStart = minStart;
        const nextDue = addDays(nextStart, duration);
        succ.start_date = nextStart;
        succ.due_date = nextDue;
        succ.version = (succ.version || 1) + 1;
        succ.updated_at = now;
        updatedIds.add(succId);
        queue.push({ id: succId, dueDate: nextDue });
      }
    }
  }

  const cascaded = [];
  for (const id of updatedIds) {
    const t = taskMap.get(id);
    await db
      .prepare(
        'UPDATE tasks SET start_date = ?, due_date = ?, version = ?, updated_at = ? WHERE id = ?'
      )
      .bind(t.start_date, t.due_date, t.version, t.updated_at, t.id)
      .run();
    cascaded.push(formatTask(t));
  }
  return cascaded;
}

/* ---------- Main Router ---------- */

export async function handleWorkspaceRoute(request, env, cors, helpers) {
  const { json, readJson, getAuthenticatedUser } = helpers;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  const isPhase1Path =
    path === '/api/workspaces' ||
    path.startsWith('/api/workspaces/') ||
    path.startsWith('/api/projects/');

  if (!isPhase1Path) return null;

  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return json({ error: '請先登入 Cadence 帳號。' }, 401, cors);
  }

  const db = env.DB;

  /* ===== GET /api/workspaces ===== */
  if (path === '/api/workspaces' && method === 'GET') {
    let wsRows = (
      await db
        .prepare(
          `SELECT w.*, wm.role AS my_role
           FROM workspaces w
           JOIN workspace_members wm ON wm.workspace_id = w.id
           WHERE wm.user_id = ?
           ORDER BY w.created_at ASC`
        )
        .bind(user.id)
        .all()
    ).results;

    if (!wsRows || wsRows.length === 0) {
      await bootstrapDefaultWorkspace(db, user);
      wsRows = (
        await db
          .prepare(
            `SELECT w.*, wm.role AS my_role
             FROM workspaces w
             JOIN workspace_members wm ON wm.workspace_id = w.id
             WHERE wm.user_id = ?
             ORDER BY w.created_at ASC`
          )
          .bind(user.id)
          .all()
      ).results;
    }

    const workspaces = [];
    for (const row of wsRows || []) {
      const info = await getWorkspaceWithUsage(db, row.id);
      workspaces.push({
        id: row.id,
        name: row.name,
        slug: row.slug,
        region: row.region,
        timezone: row.timezone,
        myRole: row.my_role,
        entitlement: info.entitlement,
        createdAt: row.created_at,
      });
    }

    return json({ workspaces }, 200, cors);
  }

  /* ===== POST /api/workspaces ===== */
  if (path === '/api/workspaces' && method === 'POST') {
    const body = await readJson(request);
    const name = String(body.name || '').trim();
    const timezone = String(body.timezone || 'Asia/Taipei').trim().slice(0, 64) || 'Asia/Taipei';
    const region = VALID_REGIONS.has(body.region) ? body.region : 'sg';

    if (!name || name.length > 60) {
      return json({ error: '請輸入工作區名稱（1 至 60 字）。' }, 400, cors);
    }

    const now = Date.now();
    const wsId = crypto.randomUUID();
    const trialEndsAt = now + TRIAL_DAYS * DAY_MS;

    await db
      .prepare(
        `INSERT INTO workspaces
         (id, name, slug, region, timezone, plan, subscription_status, trial_ends_at, retention_ends_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'team', 'trialing', ?, NULL, ?, ?)`
      )
      .bind(wsId, name, slugify(name), region, timezone, trialEndsAt, user.id, now)
      .run();

    await db
      .prepare(
        'INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)'
      )
      .bind(wsId, user.id, 'owner', now)
      .run();

    await writeAuditLog(db, {
      workspaceId: wsId,
      user,
      entityType: 'workspace',
      entityId: wsId,
      action: 'create',
      summary: `建立工作區「${name}」（區域：${region.toUpperCase()}）`,
    });

    const info = await getWorkspaceWithUsage(db, wsId);
    return json(
      {
        workspace: {
          id: wsId,
          name,
          slug: info.ws.slug,
          region,
          timezone,
          myRole: 'owner',
          entitlement: info.entitlement,
          createdAt: now,
        },
      },
      201,
      cors
    );
  }

  /* ===== /api/workspaces/:wid/members ===== */
  let m = path.match(/^\/api\/workspaces\/([^/]+)\/members$/);
  if (m) {
    const wid = decodeURIComponent(m[1]);
    const myMembership = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!myMembership) {
      return json({ error: '找不到此工作區或無存取權限。' }, 404, cors);
    }

    if (method === 'GET') {
      const rows = (
        await db
          .prepare(
            `SELECT u.id, u.name, u.email, wm.role, wm.joined_at
             FROM workspace_members wm
             JOIN users u ON u.id = wm.user_id
             WHERE wm.workspace_id = ?
             ORDER BY wm.joined_at ASC`
          )
          .bind(wid)
          .all()
      ).results;

      return json(
        {
          members: (rows || []).map((r) => ({
            id: r.id,
            name: r.name,
            email: r.email,
            role: r.role,
            joinedAt: r.joined_at,
          })),
        },
        200,
        cors
      );
    }

    if (method === 'POST') {
      if (myMembership.role !== 'owner' && myMembership.role !== 'admin') {
        return json({ error: '僅工作區擁有者或管理員可新增成員。' }, 403, cors);
      }

      const body = await readJson(request);
      const email = String(body.email || '').trim().toLowerCase();
      const role = VALID_WS_ROLES.has(body.role) && body.role !== 'owner' ? body.role : 'member';

      const info = await getWorkspaceWithUsage(db, wid);
      if (
        info.entitlement.limits.maxMembers !== null &&
        info.entitlement.usage.members >= info.entitlement.limits.maxMembers
      ) {
        return json(
          {
            error: `Starter 方案最多支援 ${STARTER_MAX_MEMBERS} 位成員，請升級 Team 方案以解鎖不限成員數。`,
          },
          403,
          cors
        );
      }

      const targetUser = await db
        .prepare('SELECT id, name, email FROM users WHERE email = ?')
        .bind(email)
        .first();
      if (!targetUser) {
        return json(
          { error: '找不到這個 Email 的 Cadence 帳號，請先請對方完成註冊。' },
          404,
          cors
        );
      }

      const exists = await db
        .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
        .bind(wid, targetUser.id)
        .first();
      if (exists) {
        return json({ error: '此使用者已經是工作區成員。' }, 409, cors);
      }

      const now = Date.now();
      await db
        .prepare(
          'INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)'
        )
        .bind(wid, targetUser.id, role, now)
        .run();

      await writeAuditLog(db, {
        workspaceId: wid,
        user,
        entityType: 'member',
        entityId: targetUser.id,
        action: 'add',
        summary: `將 ${targetUser.name}（${targetUser.email}）加入工作區，角色為 ${role}`,
      });

      return json(
        {
          member: {
            id: targetUser.id,
            name: targetUser.name,
            email: targetUser.email,
            role,
            joinedAt: now,
          },
        },
        201,
        cors
      );
    }
  }

  /* ===== DELETE /api/workspaces/:wid/members/:uid ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/members\/([^/]+)$/);
  if (m && method === 'DELETE') {
    const wid = decodeURIComponent(m[1]);
    const targetUid = decodeURIComponent(m[2]);

    const myMembership = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!myMembership || (myMembership.role !== 'owner' && myMembership.role !== 'admin')) {
      return json({ error: '僅工作區擁有者或管理員可移除成員。' }, 403, cors);
    }

    const target = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, targetUid)
      .first();
    if (!target) {
      return json({ error: '找不到該成員。' }, 404, cors);
    }
    if (target.role === 'owner') {
      const owners = await db
        .prepare("SELECT COUNT(*) AS cnt FROM workspace_members WHERE workspace_id = ? AND role = 'owner'")
        .bind(wid)
        .first();
      if (Number(owners?.cnt || 0) <= 1) {
        return json({ error: '不可移除最後一位工作區擁有者。' }, 400, cors);
      }
    }

    await db
      .prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, targetUid)
      .run();
    await db
      .prepare(
        `DELETE FROM project_members
         WHERE user_id = ? AND project_id IN (SELECT id FROM projects WHERE workspace_id = ?)`
      )
      .bind(targetUid, wid)
      .run();

    await writeAuditLog(db, {
      workspaceId: wid,
      user,
      entityType: 'member',
      entityId: targetUid,
      action: 'remove',
      summary: `自工作區移除成員 ${targetUid}`,
    });

    return json({ message: '已移除成員。' }, 200, cors);
  }

  /* ===== GET / POST /api/workspaces/:wid/projects ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/projects$/);
  if (m) {
    const wid = decodeURIComponent(m[1]);
    const myMembership = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!myMembership) {
      return json({ error: '找不到此工作區或無存取權限。' }, 404, cors);
    }

    if (method === 'GET') {
      const rows = (
        await db
          .prepare(
            `SELECT p.*, pm.role AS explicit_role,
                    (SELECT COUNT(*) FROM tasks t WHERE t.project_id = p.id) AS task_count
             FROM projects p
             LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
             WHERE p.workspace_id = ?
               AND (p.visibility = 'workspace' OR pm.user_id IS NOT NULL)
             ORDER BY p.created_at ASC`
          )
          .bind(user.id, wid)
          .all()
      ).results;

      const projects = (rows || []).map((p) => {
        const myRole =
          p.explicit_role ||
          (myMembership.role === 'owner' || myMembership.role === 'admin'
            ? 'owner'
            : myMembership.role === 'guest'
              ? 'viewer'
              : 'editor');
        return {
          id: p.id,
          workspaceId: p.workspace_id,
          name: p.name,
          description: p.description || '',
          visibility: p.visibility,
          status: p.status,
          myRole,
          taskCount: Number(p.task_count || 0),
          createdAt: p.created_at,
          updatedAt: p.updated_at,
        };
      });

      return json({ projects }, 200, cors);
    }

    if (method === 'POST') {
      if (myMembership.role === 'guest') {
        return json({ error: '訪客無法建立新專案。' }, 403, cors);
      }

      const body = await readJson(request);
      const name = String(body.name || '').trim();
      const description = String(body.description || '').trim().slice(0, 300);
      const visibility = VALID_VISIBILITIES.has(body.visibility) ? body.visibility : 'workspace';

      if (!name || name.length > 80) {
        return json({ error: '請輸入專案名稱（1 至 80 字）。' }, 400, cors);
      }

      const info = await getWorkspaceWithUsage(db, wid);
      if (
        info.entitlement.limits.maxActiveProjects !== null &&
        info.entitlement.usage.activeProjects >= info.entitlement.limits.maxActiveProjects
      ) {
        return json(
          {
            error: `Starter 方案最多支援 ${STARTER_MAX_PROJECTS} 個進行中專案，請封存舊專案或升級 Team 方案。`,
          },
          403,
          cors
        );
      }

      const now = Date.now();
      const pid = crypto.randomUUID();
      await db
        .prepare(
          `INSERT INTO projects
           (id, workspace_id, name, description, visibility, status, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`
        )
        .bind(pid, wid, name, description, visibility, user.id, now, now)
        .run();

      await db
        .prepare(
          'INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?, ?, ?, ?)'
        )
        .bind(pid, user.id, 'owner', now)
        .run();

      await writeAuditLog(db, {
        workspaceId: wid,
        projectId: pid,
        user,
        entityType: 'project',
        entityId: pid,
        action: 'create',
        summary: `建立${visibility === 'private' ? '私密' : '團隊'}專案「${name}」`,
      });

      return json(
        {
          project: {
            id: pid,
            workspaceId: wid,
            name,
            description,
            visibility,
            status: 'active',
            myRole: 'owner',
            taskCount: 0,
            createdAt: now,
            updatedAt: now,
          },
        },
        201,
        cors
      );
    }
  }

  /* ===== GET /api/workspaces/:wid/audit-logs ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/audit-logs$/);
  if (m && method === 'GET') {
    const wid = decodeURIComponent(m[1]);
    const myMembership = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!myMembership) {
      return json({ error: '找不到此工作區或無存取權限。' }, 404, cors);
    }

    const rows = (
      await db
        .prepare(
          `SELECT a.*
           FROM audit_logs a
           LEFT JOIN projects p ON p.id = a.project_id
           LEFT JOIN project_members pm ON pm.project_id = a.project_id AND pm.user_id = ?
           WHERE a.workspace_id = ?
             AND (a.project_id IS NULL OR p.visibility = 'workspace' OR pm.user_id IS NOT NULL)
           ORDER BY a.created_at DESC
           LIMIT 50`
        )
        .bind(user.id, wid)
        .all()
    ).results;

    return json({ logs: rows || [] }, 200, cors);
  }

  /* ===== PATCH / DELETE /api/projects/:pid ===== */
  m = path.match(/^\/api\/projects\/([^/]+)$/);
  if (m) {
    const pid = decodeURIComponent(m[1]);
    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }
    if (!canManageProject(access.projectRole, access.wsRole)) {
      return json({ error: '僅專案擁有者或工作區管理員可修改專案設定。' }, 403, cors);
    }

    if (method === 'PATCH') {
      const body = await readJson(request);
      const nextName =
        body.name !== undefined ? String(body.name || '').trim() : access.project.name;
      const nextDesc =
        body.description !== undefined
          ? String(body.description || '').trim().slice(0, 300)
          : access.project.description;
      const nextVis = VALID_VISIBILITIES.has(body.visibility)
        ? body.visibility
        : access.project.visibility;
      const nextStatus = VALID_PROJECT_STATUS.has(body.status)
        ? body.status
        : access.project.status;

      if (!nextName || nextName.length > 80) {
        return json({ error: '專案名稱需為 1 至 80 字。' }, 400, cors);
      }

      const now = Date.now();
      await db
        .prepare(
          `UPDATE projects SET name = ?, description = ?, visibility = ?, status = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(nextName, nextDesc, nextVis, nextStatus, now, pid)
        .run();

      // Ensure actor stays in project_members if turning project private
      if (nextVis === 'private') {
        await db
          .prepare(
            `INSERT INTO project_members (project_id, user_id, role, added_at)
             VALUES (?, ?, 'owner', ?)
             ON CONFLICT(project_id, user_id) DO NOTHING`
          )
          .bind(pid, user.id, now)
          .run();
      }

      await writeAuditLog(db, {
        workspaceId: access.project.workspace_id,
        projectId: pid,
        user,
        entityType: 'project',
        entityId: pid,
        action: 'update',
        summary: `更新專案「${nextName}」（可見性：${nextVis === 'private' ? '私密' : '工作區'}，狀態：${nextStatus}）`,
      });

      return json(
        {
          project: {
            id: pid,
            workspaceId: access.project.workspace_id,
            name: nextName,
            description: nextDesc,
            visibility: nextVis,
            status: nextStatus,
            myRole: access.projectRole,
            updatedAt: now,
          },
        },
        200,
        cors
      );
    }

    if (method === 'DELETE') {
      await db.prepare('DELETE FROM task_dependencies WHERE project_id = ?').bind(pid).run();
      await db.prepare('DELETE FROM tasks WHERE project_id = ?').bind(pid).run();
      await db.prepare('DELETE FROM project_members WHERE project_id = ?').bind(pid).run();
      await db.prepare('DELETE FROM projects WHERE id = ?').bind(pid).run();

      await writeAuditLog(db, {
        workspaceId: access.project.workspace_id,
        projectId: null,
        user,
        entityType: 'project',
        entityId: pid,
        action: 'delete',
        summary: `刪除專案「${access.project.name}」`,
      });

      return json({ message: '專案已刪除。' }, 200, cors);
    }
  }

  /* ===== GET / PUT /api/projects/:pid/members ===== */
  m = path.match(/^\/api\/projects\/([^/]+)\/members$/);
  if (m) {
    const pid = decodeURIComponent(m[1]);
    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }

    if (method === 'GET') {
      const rows = (
        await db
          .prepare(
            `SELECT u.id, u.name, u.email, pm.role, pm.added_at
             FROM project_members pm
             JOIN users u ON u.id = pm.user_id
             WHERE pm.project_id = ?
             ORDER BY pm.added_at ASC`
          )
          .bind(pid)
          .all()
      ).results;

      return json({ members: rows || [] }, 200, cors);
    }

    if (method === 'PUT') {
      if (!canManageProject(access.projectRole, access.wsRole)) {
        return json({ error: '僅專案擁有者或工作區管理員可管理專案權限。' }, 403, cors);
      }

      const body = await readJson(request);
      const targetUserId = String(body.userId || '').trim();
      const role = body.role;

      if (!targetUserId) {
        return json({ error: '請指定成員。' }, 400, cors);
      }

      const wsMember = await db
        .prepare('SELECT user_id FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
        .bind(access.project.workspace_id, targetUserId)
        .first();
      if (!wsMember) {
        return json({ error: '此使用者不屬於該工作區。' }, 400, cors);
      }

      if (role === 'remove') {
        const owners = await db
          .prepare("SELECT COUNT(*) AS cnt FROM project_members WHERE project_id = ? AND role = 'owner'")
          .bind(pid)
          .first();
        const targetRow = await db
          .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
          .bind(pid, targetUserId)
          .first();
        if (targetRow?.role === 'owner' && Number(owners?.cnt || 0) <= 1) {
          return json({ error: '專案至少須保留一位擁有者。' }, 400, cors);
        }
        await db
          .prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?')
          .bind(pid, targetUserId)
          .run();
        await writeAuditLog(db, {
          workspaceId: access.project.workspace_id,
          projectId: pid,
          user,
          entityType: 'project_member',
          entityId: targetUserId,
          action: 'remove',
          summary: `自專案「${access.project.name}」移除成員權限`,
        });
        return json({ message: '已移除專案成員。' }, 200, cors);
      }

      if (!VALID_PROJECT_ROLES.has(role)) {
        return json({ error: '角色需為 owner、editor、commenter 或 viewer。' }, 400, cors);
      }

      const now = Date.now();
      await db
        .prepare(
          `INSERT INTO project_members (project_id, user_id, role, added_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(project_id, user_id) DO UPDATE SET role = excluded.role`
        )
        .bind(pid, targetUserId, role, now)
        .run();

      await writeAuditLog(db, {
        workspaceId: access.project.workspace_id,
        projectId: pid,
        user,
        entityType: 'project_member',
        entityId: targetUserId,
        action: 'update',
        summary: `設定專案「${access.project.name}」成員角色為 ${role}`,
      });

      return json({ message: '專案權限已更新。', userId: targetUserId, role }, 200, cors);
    }
  }

  /* ===== GET /api/projects/:pid/board (Single Source of Truth payload) ===== */
  m = path.match(/^\/api\/projects\/([^/]+)\/board$/);
  if (m && method === 'GET') {
    const pid = decodeURIComponent(m[1]);
    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }

    const tasksRes = await db
      .prepare('SELECT * FROM tasks WHERE project_id = ? ORDER BY sort_order ASC, created_at ASC')
      .bind(pid)
      .all();

    const depsRes = await db
      .prepare('SELECT * FROM task_dependencies WHERE project_id = ? ORDER BY created_at ASC')
      .bind(pid)
      .all();

    const wsMembersRes = await db
      .prepare(
        `SELECT u.id, u.name, u.email, wm.role AS ws_role, pm.role AS project_role
         FROM workspace_members wm
         JOIN users u ON u.id = wm.user_id
         LEFT JOIN project_members pm ON pm.project_id = ? AND pm.user_id = u.id
         WHERE wm.workspace_id = ?
         ORDER BY wm.joined_at ASC`
      )
      .bind(pid, access.project.workspace_id)
      .all();

    const logsRes = await db
      .prepare(
        'SELECT * FROM audit_logs WHERE project_id = ? ORDER BY created_at DESC LIMIT 30'
      )
      .bind(pid)
      .all();

    let decisions = [];
    try {
      const decsRes = await db
        .prepare('SELECT * FROM decisions WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC')
        .bind(pid)
        .all();
      const decRows = decsRes.results || [];
      if (decRows.length > 0) {
        const revRes = await db
          .prepare(
            `SELECT r.* FROM decision_revisions r
             JOIN decisions d ON d.id = r.decision_id
             WHERE d.project_id = ?
             ORDER BY r.version DESC`
          )
          .bind(pid)
          .all();
        const revMap = new Map();
        for (const r of revRes.results || []) {
          if (!revMap.has(r.decision_id)) revMap.set(r.decision_id, []);
          revMap.get(r.decision_id).push({
            id: r.id,
            decisionId: r.decision_id,
            version: r.version,
            status: r.status,
            conclusion: r.conclusion || '',
            rationale: r.rationale || '',
            changedById: r.changed_by_id,
            changedByName: r.changed_by_name,
            changeNote: r.change_note || '',
            createdAt: r.created_at,
          });
        }
        decisions = decRows.map((d) => ({
          id: d.id,
          workspaceId: d.workspace_id,
          projectId: d.project_id,
          taskId: d.task_id || null,
          title: d.title,
          status: d.status,
          conclusion: d.conclusion || '',
          rationale: d.rationale || '',
          decidedById: d.decided_by_id || null,
          decidedByName: d.decided_by_name || '',
          decidedAt: d.decided_at || null,
          version: d.version || 1,
          createdBy: d.created_by,
          createdAt: d.created_at,
          updatedAt: d.updated_at,
          revisions: revMap.get(d.id) || [],
        }));
      }
    } catch {
      decisions = [];
    }

    return json(
      {
        project: {
          id: access.project.id,
          workspaceId: access.project.workspace_id,
          name: access.project.name,
          description: access.project.description || '',
          visibility: access.project.visibility,
          status: access.project.status,
          myRole: access.projectRole,
        },
        myRole: access.projectRole,
        canEdit: canEditProject(access.projectRole),
        canManage: canManageProject(access.projectRole, access.wsRole),
        members: (wsMembersRes.results || []).map((r) => ({
          id: r.id,
          name: r.name,
          email: r.email,
          wsRole: r.ws_role,
          projectRole: r.project_role || null,
        })),
        tasks: (tasksRes.results || []).map(formatTask),
        dependencies: (depsRes.results || []).map(formatDependency),
        decisions,
        recentLogs: logsRes.results || [],
      },
      200,
      cors
    );
  }

  /* ===== POST /api/projects/:pid/tasks ===== */
  m = path.match(/^\/api\/projects\/([^/]+)\/tasks$/);
  if (m && method === 'POST') {
    const pid = decodeURIComponent(m[1]);
    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }
    if (!canEditProject(access.projectRole)) {
      return json({ error: '你在此專案的角色無法新增任務。' }, 403, cors);
    }

    const body = await readJson(request);
    const title = String(body.title || '').trim();
    if (!title || title.length > 140) {
      return json({ error: '請輸入任務標題（1 至 140 字）。' }, 400, cors);
    }

    const description = String(body.description || '').trim().slice(0, 2000);
    const statusCol = VALID_STATUS_COLS.has(body.statusCol) ? body.statusCol : 'todo';
    const priority = VALID_PRIORITIES.has(body.priority) ? body.priority : 'normal';
    const labels = sanitizeLabels(body.labels);
    const blockerNote = String(body.blockerNote || '').trim().slice(0, 240);
    const today = todayTaipeiIso();
    let startDate = isIsoDate(body.startDate) ? body.startDate : today;
    let dueDate = isIsoDate(body.dueDate) ? body.dueDate : addDays(startDate, 2);
    if (dueDate < startDate) dueDate = startDate;

    let assigneeId = body.assigneeId ? String(body.assigneeId).trim() : null;
    let assigneeName = '';
    if (assigneeId) {
      const aUser = await db
        .prepare(
          `SELECT u.id, u.name FROM users u
           JOIN workspace_members wm ON wm.user_id = u.id
           WHERE u.id = ? AND wm.workspace_id = ?`
        )
        .bind(assigneeId, access.project.workspace_id)
        .first();
      if (aUser) {
        assigneeName = aUser.name;
      } else {
        assigneeId = null;
      }
    }

    const maxOrderRow = await db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_ord FROM tasks WHERE project_id = ? AND status_col = ?')
      .bind(pid, statusCol)
      .first();
    const sortOrder = Number(maxOrderRow?.max_ord ?? -1) + 1;

    const id = crypto.randomUUID();
    const now = Date.now();
    const accepted = statusCol === 'done' && body.accepted ? 1 : 0;

    await db
      .prepare(
        `INSERT INTO tasks
         (id, project_id, title, description, status_col, sort_order, priority, assignee_id, assignee_name,
          labels_json, blocker_note, start_date, due_date, accepted, version, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
      )
      .bind(
        id,
        pid,
        title,
        description,
        statusCol,
        sortOrder,
        priority,
        assigneeId,
        assigneeName,
        JSON.stringify(labels),
        blockerNote,
        startDate,
        dueDate,
        accepted,
        user.id,
        now,
        now
      )
      .run();

    await writeAuditLog(db, {
      workspaceId: access.project.workspace_id,
      projectId: pid,
      user,
      entityType: 'task',
      entityId: id,
      action: 'create',
      summary: `新增任務「${title}」（排程 ${startDate} ～ ${dueDate}）`,
    });

    const created = await db.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first();
    return json({ task: formatTask(created) }, 201, cors);
  }

  /* ===== PATCH / DELETE /api/projects/:pid/tasks/:tid ===== */
  m = path.match(/^\/api\/projects\/([^/]+)\/tasks\/([^/]+)$/);
  if (m) {
    const pid = decodeURIComponent(m[1]);
    const tid = decodeURIComponent(m[2]);

    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }
    if (!canEditProject(access.projectRole)) {
      return json({ error: '你在此專案的角色無法編輯任務。' }, 403, cors);
    }

    const existing = await db
      .prepare('SELECT * FROM tasks WHERE id = ? AND project_id = ?')
      .bind(tid, pid)
      .first();
    if (!existing) {
      return json({ error: '找不到此任務。' }, 404, cors);
    }

    if (method === 'PATCH') {
      const body = await readJson(request);
      const nextTitle =
        body.title !== undefined ? String(body.title || '').trim() : existing.title;
      if (!nextTitle || nextTitle.length > 140) {
        return json({ error: '任務標題需為 1 至 140 字。' }, 400, cors);
      }

      const nextDesc =
        body.description !== undefined
          ? String(body.description || '').trim().slice(0, 2000)
          : existing.description;
      const nextCol = VALID_STATUS_COLS.has(body.statusCol)
        ? body.statusCol
        : existing.status_col;
      const nextSort =
        typeof body.sortOrder === 'number' && Number.isFinite(body.sortOrder)
          ? Math.max(0, Math.floor(body.sortOrder))
          : existing.sort_order;
      const nextPriority = VALID_PRIORITIES.has(body.priority)
        ? body.priority
        : existing.priority;
      const nextLabels =
        body.labels !== undefined
          ? JSON.stringify(sanitizeLabels(body.labels))
          : existing.labels_json;
      const nextBlocker =
        body.blockerNote !== undefined
          ? String(body.blockerNote || '').trim().slice(0, 240)
          : existing.blocker_note;

      let nextStart =
        body.startDate !== undefined
          ? isIsoDate(body.startDate)
            ? body.startDate
            : existing.start_date
          : existing.start_date;
      let nextDue =
        body.dueDate !== undefined
          ? isIsoDate(body.dueDate)
            ? body.dueDate
            : existing.due_date
          : existing.due_date;

      if (nextStart && nextDue && nextDue < nextStart) {
        nextDue = nextStart;
      }

      let nextAssigneeId = existing.assignee_id;
      let nextAssigneeName = existing.assignee_name || '';
      if (body.assigneeId !== undefined) {
        if (!body.assigneeId) {
          nextAssigneeId = null;
          nextAssigneeName = '';
        } else {
          const aUser = await db
            .prepare(
              `SELECT u.id, u.name FROM users u
               JOIN workspace_members wm ON wm.user_id = u.id
               WHERE u.id = ? AND wm.workspace_id = ?`
            )
            .bind(String(body.assigneeId), access.project.workspace_id)
            .first();
          if (aUser) {
            nextAssigneeId = aUser.id;
            nextAssigneeName = aUser.name;
          }
        }
      }

      const nextAccepted =
        body.accepted !== undefined ? (body.accepted ? 1 : 0) : existing.accepted;
      const nextVersion = (existing.version || 1) + 1;
      const now = Date.now();

      await db
        .prepare(
          `UPDATE tasks
           SET title = ?, description = ?, status_col = ?, sort_order = ?, priority = ?,
               assignee_id = ?, assignee_name = ?, labels_json = ?, blocker_note = ?,
               start_date = ?, due_date = ?, accepted = ?, version = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(
          nextTitle,
          nextDesc,
          nextCol,
          nextSort,
          nextPriority,
          nextAssigneeId,
          nextAssigneeName,
          nextLabels,
          nextBlocker,
          nextStart,
          nextDue,
          nextAccepted,
          nextVersion,
          now,
          tid
        )
        .run();

      const changes = [];
      if (nextCol !== existing.status_col) {
        const colLabel = { todo: '待辦', in_progress: '進行中', done: '完成' };
        changes.push(`狀態 ${colLabel[existing.status_col]} → ${colLabel[nextCol]}`);
      }
      if (nextStart !== existing.start_date || nextDue !== existing.due_date) {
        changes.push(`排程調整為 ${nextStart || '-'} ～ ${nextDue || '-'}`);
      }
      if (nextTitle !== existing.title) {
        changes.push(`標題改為「${nextTitle}」`);
      }
      if (nextAccepted !== existing.accepted) {
        changes.push(nextAccepted ? '標記為已驗收' : '取消驗收標記');
      }

      let cascadedTasks = [];
      if (nextDue && nextDue !== existing.due_date) {
        cascadedTasks = await cascadeSuccessorDates(db, pid, tid, nextDue);
        if (cascadedTasks.length > 0) {
          changes.push(`自動順延 ${cascadedTasks.length} 項後續相依任務`);
        }
      }

      await writeAuditLog(db, {
        workspaceId: access.project.workspace_id,
        projectId: pid,
        user,
        entityType: 'task',
        entityId: tid,
        action: 'update',
        summary: `更新「${nextTitle}」${changes.length ? '：' + changes.join('、') : ''}`,
      });

      const updated = await db.prepare('SELECT * FROM tasks WHERE id = ?').bind(tid).first();
      return json({ task: formatTask(updated), cascadedTasks }, 200, cors);
    }

    if (method === 'DELETE') {
      await db
        .prepare('DELETE FROM task_dependencies WHERE predecessor_id = ? OR successor_id = ?')
        .bind(tid, tid)
        .run();
      await db.prepare('DELETE FROM tasks WHERE id = ?').bind(tid).run();

      await writeAuditLog(db, {
        workspaceId: access.project.workspace_id,
        projectId: pid,
        user,
        entityType: 'task',
        entityId: tid,
        action: 'delete',
        summary: `刪除任務「${existing.title}」`,
      });

      return json({ message: '任務已刪除。' }, 200, cors);
    }
  }

  /* ===== POST /api/projects/:pid/dependencies ===== */
  m = path.match(/^\/api\/projects\/([^/]+)\/dependencies$/);
  if (m && method === 'POST') {
    const pid = decodeURIComponent(m[1]);
    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }
    if (!canEditProject(access.projectRole)) {
      return json({ error: '你在此專案的角色無法設定任務相依性。' }, 403, cors);
    }

    const body = await readJson(request);
    const predecessorId = String(body.predecessorId || '').trim();
    const successorId = String(body.successorId || '').trim();

    if (!predecessorId || !successorId || predecessorId === successorId) {
      return json({ error: '請選擇兩個不同的任務建立前後相依關係。' }, 400, cors);
    }

    const predTask = await db
      .prepare('SELECT id, title, due_date FROM tasks WHERE id = ? AND project_id = ?')
      .bind(predecessorId, pid)
      .first();
    const succTask = await db
      .prepare('SELECT id, title FROM tasks WHERE id = ? AND project_id = ?')
      .bind(successorId, pid)
      .first();
    if (!predTask || !succTask) {
      return json({ error: '指定的任務不存在於此專案中。' }, 404, cors);
    }

    const existingDeps = (
      await db
        .prepare('SELECT id, predecessor_id, successor_id FROM task_dependencies WHERE project_id = ?')
        .bind(pid)
        .all()
    ).results;

    if ((existingDeps || []).some((d) => d.predecessor_id === predecessorId && d.successor_id === successorId)) {
      return json({ error: '這兩項任務已經有相同的相依關係。' }, 409, cors);
    }

    if (hasCycle(existingDeps || [], predecessorId, successorId)) {
      return json({ error: '不可建立循環相依關係（會造成時間軸無窮順延）。' }, 400, cors);
    }

    const depId = crypto.randomUUID();
    const now = Date.now();
    await db
      .prepare(
        'INSERT INTO task_dependencies (id, project_id, predecessor_id, successor_id, created_at) VALUES (?, ?, ?, ?, ?)'
      )
      .bind(depId, pid, predecessorId, successorId, now)
      .run();

    const cascadedTasks = predTask.due_date
      ? await cascadeSuccessorDates(db, pid, predecessorId, predTask.due_date)
      : [];

    await writeAuditLog(db, {
      workspaceId: access.project.workspace_id,
      projectId: pid,
      user,
      entityType: 'dependency',
      entityId: depId,
      action: 'create',
      summary: `建立相依性：「${predTask.title}」→「${succTask.title}」`,
    });

    return json(
      {
        dependency: {
          id: depId,
          projectId: pid,
          predecessorId,
          successorId,
          createdAt: now,
        },
        cascadedTasks,
      },
      201,
      cors
    );
  }

  /* ===== DELETE /api/projects/:pid/dependencies/:depId ===== */
  m = path.match(/^\/api\/projects\/([^/]+)\/dependencies\/([^/]+)$/);
  if (m && method === 'DELETE') {
    const pid = decodeURIComponent(m[1]);
    const depId = decodeURIComponent(m[2]);

    const access = await resolveProjectAccess(db, user.id, pid);
    if (!access) {
      return json({ error: '找不到此專案或無存取權限。' }, 404, cors);
    }
    if (!canEditProject(access.projectRole)) {
      return json({ error: '你在此專案的角色無法移除相依關係。' }, 403, cors);
    }

    await db
      .prepare('DELETE FROM task_dependencies WHERE id = ? AND project_id = ?')
      .bind(depId, pid)
      .run();

    await writeAuditLog(db, {
      workspaceId: access.project.workspace_id,
      projectId: pid,
      user,
      entityType: 'dependency',
      entityId: depId,
      action: 'delete',
      summary: '移除任務相依關係',
    });

    return json({ message: '已移除相依關係。' }, 200, cors);
  }

  return json({ error: '找不到這個路徑。' }, 404, cors);
}
