const crypto = require('crypto');
const path = require('path');
const { registerLocalPhase3Routes } = require('./local-phase3-routes');
const { registerLocalPhase4Routes } = require('./local-phase4-routes');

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
  return `${base || 'ws'}-${crypto.randomUUID().slice(0, 6)}`;
}

function computeEntitlement(ws, memberCount, activeProjectCount) {
  const now = Date.now();
  let status = ws.subscriptionStatus || 'trialing';
  let effectivePlan = ws.plan || 'team';
  let retentionEndsAt = ws.retentionEndsAt || null;

  if (status === 'trialing' && now > ws.trialEndsAt) {
    status = 'downgraded_retention';
    effectivePlan = 'starter';
    if (!retentionEndsAt) retentionEndsAt = ws.trialEndsAt + RETENTION_DAYS * DAY_MS;
  } else if (ws.plan === 'starter') {
    effectivePlan = 'starter';
  }

  const isStarter = effectivePlan === 'starter';
  const trialDaysLeft =
    status === 'trialing' ? Math.max(0, Math.ceil((ws.trialEndsAt - now) / DAY_MS)) : 0;

  return {
    plan: ws.plan,
    effectivePlan,
    status,
    trialEndsAt: ws.trialEndsAt,
    trialDaysLeft,
    retentionEndsAt,
    limits: {
      maxMembers: isStarter ? STARTER_MAX_MEMBERS : null,
      maxActiveProjects: isStarter ? STARTER_MAX_PROJECTS : null,
    },
    usage: { members: memberCount, activeProjects: activeProjectCount },
  };
}

function canEditProject(role) {
  return role === 'owner' || role === 'editor';
}

function canManageProject(projectRole, wsRole) {
  return projectRole === 'owner' || wsRole === 'owner' || wsRole === 'admin';
}

function hasCycle(deps, newPred, newSucc) {
  if (newPred === newSucc) return true;
  const adj = new Map();
  for (const d of deps) {
    if (!adj.has(d.predecessorId)) adj.set(d.predecessorId, []);
    adj.get(d.predecessorId).push(d.successorId);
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
    for (const next of adj.get(curr) || []) stack.push(next);
  }
  return false;
}

function registerWorkspaceRoutes(
  app,
  { DATA_DIR, USERS_FILE, readJson, writeJson, getAuthenticatedUser, sendMailMessage, resolveMailProvider }
) {
  const STORE_FILE = path.join(DATA_DIR, 'workspace-state.json');

  function loadState() {
    const s = readJson(STORE_FILE, {
      workspaces: [],
      workspaceMembers: [],
      projects: [],
      projectMembers: [],
      tasks: [],
      dependencies: [],
      decisions: [],
      digestConfigs: [],
      digestRuns: [],
      auditLogs: [],
    });
    if (!Array.isArray(s.decisions)) s.decisions = [];
    if (!Array.isArray(s.digestConfigs)) s.digestConfigs = [];
    if (!Array.isArray(s.digestRuns)) s.digestRuns = [];
    return s;
  }

  function saveState(state) {
    writeJson(STORE_FILE, state);
  }

  function addLog(state, entry) {
    state.auditLogs.unshift({
      id: crypto.randomUUID(),
      workspace_id: entry.workspaceId,
      project_id: entry.projectId || null,
      actor_id: entry.user.id,
      actor_name: entry.user.name || entry.user.email,
      entity_type: entry.entityType,
      entity_id: entry.entityId,
      action: entry.action,
      summary: entry.summary,
      created_at: Date.now(),
    });
    if (state.auditLogs.length > 500) state.auditLogs.length = 500;
  }

  function getEntitlement(state, ws) {
    const memberCount = state.workspaceMembers.filter((m) => m.workspaceId === ws.id).length;
    const activeProjectCount = state.projects.filter(
      (p) => p.workspaceId === ws.id && p.status === 'active'
    ).length;
    return computeEntitlement(ws, memberCount, activeProjectCount);
  }

  function resolveAccess(state, userId, projectId) {
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) return null;
    const wsMember = state.workspaceMembers.find(
      (m) => m.workspaceId === project.workspaceId && m.userId === userId
    );
    if (!wsMember) return null;
    const projMember = state.projectMembers.find(
      (m) => m.projectId === projectId && m.userId === userId
    );
    if (project.visibility === 'private' && !projMember) return null;

    let projectRole = projMember?.role || null;
    if (!projectRole) {
      if (wsMember.role === 'owner' || wsMember.role === 'admin') projectRole = 'owner';
      else if (wsMember.role === 'guest') projectRole = 'viewer';
      else projectRole = 'editor';
    }
    return { project, wsRole: wsMember.role, projectRole };
  }

  function bootstrapDefault(state, user) {
    const now = Date.now();
    const wsId = crypto.randomUUID();
    const wsName = `${user.name || '我的團隊'} 的工作區`;
    state.workspaces.push({
      id: wsId,
      name: wsName,
      slug: slugify(wsName),
      region: 'sg',
      timezone: 'Asia/Taipei',
      plan: 'team',
      subscriptionStatus: 'trialing',
      trialEndsAt: now + TRIAL_DAYS * DAY_MS,
      retentionEndsAt: null,
      createdBy: user.id,
      createdAt: now,
    });
    state.workspaceMembers.push({
      workspaceId: wsId,
      userId: user.id,
      role: 'owner',
      joinedAt: now,
    });

    const projId = crypto.randomUUID();
    state.projects.push({
      id: projId,
      workspaceId: wsId,
      name: '產品改版 · 第 8 週',
      description: '示範專案：看板與時間軸雙向同步，可拖曳卡片或調整排程體驗自動順延。',
      visibility: 'workspace',
      status: 'active',
      createdBy: user.id,
      createdAt: now,
      updatedAt: now,
    });
    state.projectMembers.push({
      projectId: projId,
      userId: user.id,
      role: 'owner',
      addedAt: now,
    });

    const today = todayTaipeiIso();
    const t1 = crypto.randomUUID();
    const t2 = crypto.randomUUID();
    const t3 = crypto.randomUUID();
    const t4 = crypto.randomUUID();
    const t5 = crypto.randomUUID();

    const seeds = [
      {
        id: t1,
        title: '完成首頁資訊架構與元件規格',
        description: '對齊設計系統色票、無障礙聚焦樣式與行動端選單。',
        statusCol: 'done',
        sortOrder: 0,
        priority: 'normal',
        labels: ['設計系統', '規格'],
        blockerNote: '',
        startDate: addDays(today, -4),
        dueDate: addDays(today, -1),
        accepted: true,
      },
      {
        id: t2,
        title: '串接帳號認證與忘記密碼寄信流程',
        description: '完成註冊、登入、6 位數驗證碼重設密碼與 Session 保護。',
        statusCol: 'in_progress',
        sortOrder: 0,
        priority: 'high',
        labels: ['後端', '安全'],
        blockerNote: '',
        startDate: today,
        dueDate: addDays(today, 2),
        accepted: false,
      },
      {
        id: t3,
        title: '看板與時間軸相依性自動順延測試',
        description: '驗證在時間軸調整前置任務日期後，後續任務同步更新。',
        statusCol: 'todo',
        sortOrder: 0,
        priority: 'high',
        labels: ['看板', '時間軸'],
        blockerNote: '等待認證流程驗收完成',
        startDate: addDays(today, 3),
        dueDate: addDays(today, 5),
        accepted: false,
      },
      {
        id: t4,
        title: '撰寫專案權限控管與稽核清單',
        description: '確保私密專案只顯示給受邀成員，欄位異動皆留存紀錄。',
        statusCol: 'todo',
        sortOrder: 1,
        priority: 'normal',
        labels: ['權限', '稽核'],
        blockerNote: '',
        startDate: addDays(today, 4),
        dueDate: addDays(today, 7),
        accepted: false,
      },
      {
        id: t5,
        title: '整理第 8 週團隊非同步進度摘要',
        description: '彙整本週完成項目、待拍板決策與下週目標。',
        statusCol: 'in_progress',
        sortOrder: 1,
        priority: 'low',
        labels: ['摘要'],
        blockerNote: '',
        startDate: addDays(today, 1),
        dueDate: addDays(today, 4),
        accepted: false,
      },
    ];

    for (const s of seeds) {
      state.tasks.push(
        Object.assign({}, s, {
          projectId: projId,
          assigneeId: user.id,
          assigneeName: user.name || user.email,
          version: 1,
          createdBy: user.id,
          createdAt: now,
          updatedAt: now,
        })
      );
    }

    state.dependencies.push(
      { id: crypto.randomUUID(), projectId: projId, predecessorId: t1, successorId: t2, createdAt: now },
      { id: crypto.randomUUID(), projectId: projId, predecessorId: t2, successorId: t3, createdAt: now }
    );

    addLog(state, {
      workspaceId: wsId,
      projectId: projId,
      user,
      entityType: 'workspace',
      entityId: wsId,
      action: 'create',
      summary: `建立預設工作區「${wsName}」與示範專案「產品改版 · 第 8 週」（14 天全功能試用）`,
    });
    saveState(state);
  }

  function cascadeDates(state, projectId, originTaskId, originDueDate) {
    if (!isIsoDate(originDueDate)) return [];
    const deps = state.dependencies.filter((d) => d.projectId === projectId);
    if (!deps.length) return [];

    const taskMap = new Map();
    for (const t of state.tasks) {
      if (t.projectId === projectId) taskMap.set(t.id, t);
    }
    const adj = new Map();
    for (const d of deps) {
      if (!adj.has(d.predecessorId)) adj.set(d.predecessorId, []);
      adj.get(d.predecessorId).push(d.successorId);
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
        const currStart = isIsoDate(succ.startDate) ? succ.startDate : null;
        const currDue = isIsoDate(succ.dueDate) ? succ.dueDate : null;
        if (!currStart || currStart < minStart) {
          const duration = currStart && currDue ? Math.max(1, diffDays(currStart, currDue)) : 2;
          succ.startDate = minStart;
          succ.dueDate = addDays(minStart, duration);
          succ.version = (succ.version || 1) + 1;
          succ.updatedAt = now;
          updatedIds.add(succId);
          queue.push({ id: succId, dueDate: succ.dueDate });
        }
      }
    }

    return Array.from(updatedIds).map((id) => taskMap.get(id));
  }

  function requireAuth(req, res, next) {
    const user = getAuthenticatedUser(req);
    if (!user) return res.status(401).json({ error: '請先登入 Cadence 帳號。' });
    req.user = user;
    return next();
  }

  app.get('/api/workspaces', requireAuth, (req, res) => {
    const state = loadState();
    let memberships = state.workspaceMembers.filter((m) => m.userId === req.user.id);
    if (memberships.length === 0) {
      bootstrapDefault(state, req.user);
      memberships = state.workspaceMembers.filter((m) => m.userId === req.user.id);
    }
    const workspaces = memberships
      .map((m) => {
        const ws = state.workspaces.find((w) => w.id === m.workspaceId);
        if (!ws) return null;
        return {
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          region: ws.region,
          timezone: ws.timezone,
          myRole: m.role,
          entitlement: getEntitlement(state, ws),
          createdAt: ws.createdAt,
        };
      })
      .filter(Boolean);
    res.json({ workspaces });
  });

  app.post('/api/workspaces', requireAuth, (req, res) => {
    const name = String(req.body?.name || '').trim();
    const timezone = String(req.body?.timezone || 'Asia/Taipei').trim().slice(0, 64) || 'Asia/Taipei';
    const region = VALID_REGIONS.has(req.body?.region) ? req.body.region : 'sg';
    if (!name || name.length > 60) {
      return res.status(400).json({ error: '請輸入工作區名稱（1 至 60 字）。' });
    }
    const state = loadState();
    const now = Date.now();
    const ws = {
      id: crypto.randomUUID(),
      name,
      slug: slugify(name),
      region,
      timezone,
      plan: 'team',
      subscriptionStatus: 'trialing',
      trialEndsAt: now + TRIAL_DAYS * DAY_MS,
      retentionEndsAt: null,
      createdBy: req.user.id,
      createdAt: now,
    };
    state.workspaces.push(ws);
    state.workspaceMembers.push({
      workspaceId: ws.id,
      userId: req.user.id,
      role: 'owner',
      joinedAt: now,
    });
    addLog(state, {
      workspaceId: ws.id,
      user: req.user,
      entityType: 'workspace',
      entityId: ws.id,
      action: 'create',
      summary: `建立工作區「${name}」（區域：${region.toUpperCase()}）`,
    });
    saveState(state);
    res.status(201).json({
      workspace: {
        id: ws.id,
        name: ws.name,
        slug: ws.slug,
        region: ws.region,
        timezone: ws.timezone,
        myRole: 'owner',
        entitlement: getEntitlement(state, ws),
        createdAt: now,
      },
    });
  });

  app.get('/api/workspaces/:wid/members', requireAuth, (req, res) => {
    const state = loadState();
    const myMem = state.workspaceMembers.find(
      (m) => m.workspaceId === req.params.wid && m.userId === req.user.id
    );
    if (!myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    const users = readJson(USERS_FILE, []);
    const members = state.workspaceMembers
      .filter((m) => m.workspaceId === req.params.wid)
      .map((m) => {
        const u = users.find((x) => x.id === m.userId);
        return u
          ? { id: u.id, name: u.name, email: u.email, role: m.role, joinedAt: m.joinedAt }
          : null;
      })
      .filter(Boolean);
    res.json({ members });
  });

  app.post('/api/workspaces/:wid/members', requireAuth, (req, res) => {
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find(
      (m) => m.workspaceId === req.params.wid && m.userId === req.user.id
    );
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    if (myMem.role !== 'owner' && myMem.role !== 'admin') {
      return res.status(403).json({ error: '僅工作區擁有者或管理員可新增成員。' });
    }
    const ent = getEntitlement(state, ws);
    if (ent.limits.maxMembers !== null && ent.usage.members >= ent.limits.maxMembers) {
      return res.status(403).json({
        error: `Starter 方案最多支援 ${STARTER_MAX_MEMBERS} 位成員，請升級 Team 方案以解鎖不限成員數。`,
      });
    }
    const email = String(req.body?.email || '').trim().toLowerCase();
    const role = VALID_WS_ROLES.has(req.body?.role) && req.body.role !== 'owner' ? req.body.role : 'member';
    const users = readJson(USERS_FILE, []);
    const target = users.find((u) => u.email === email);
    if (!target) {
      return res.status(404).json({ error: '找不到這個 Email 的 Cadence 帳號，請先請對方完成註冊。' });
    }
    if (state.workspaceMembers.some((m) => m.workspaceId === ws.id && m.userId === target.id)) {
      return res.status(409).json({ error: '此使用者已經是工作區成員。' });
    }
    const now = Date.now();
    state.workspaceMembers.push({ workspaceId: ws.id, userId: target.id, role, joinedAt: now });
    addLog(state, {
      workspaceId: ws.id,
      user: req.user,
      entityType: 'member',
      entityId: target.id,
      action: 'add',
      summary: `將 ${target.name}（${target.email}）加入工作區，角色為 ${role}`,
    });
    saveState(state);
    res.status(201).json({
      member: { id: target.id, name: target.name, email: target.email, role, joinedAt: now },
    });
  });

  app.delete('/api/workspaces/:wid/members/:uid', requireAuth, (req, res) => {
    const state = loadState();
    const myMem = state.workspaceMembers.find(
      (m) => m.workspaceId === req.params.wid && m.userId === req.user.id
    );
    if (!myMem || (myMem.role !== 'owner' && myMem.role !== 'admin')) {
      return res.status(403).json({ error: '僅工作區擁有者或管理員可移除成員。' });
    }
    const target = state.workspaceMembers.find(
      (m) => m.workspaceId === req.params.wid && m.userId === req.params.uid
    );
    if (!target) return res.status(404).json({ error: '找不到該成員。' });
    if (target.role === 'owner') {
      const owners = state.workspaceMembers.filter(
        (m) => m.workspaceId === req.params.wid && m.role === 'owner'
      );
      if (owners.length <= 1) return res.status(400).json({ error: '不可移除最後一位工作區擁有者。' });
    }
    state.workspaceMembers = state.workspaceMembers.filter(
      (m) => !(m.workspaceId === req.params.wid && m.userId === req.params.uid)
    );
    const wsProjectIds = new Set(
      state.projects.filter((p) => p.workspaceId === req.params.wid).map((p) => p.id)
    );
    state.projectMembers = state.projectMembers.filter(
      (pm) => !(pm.userId === req.params.uid && wsProjectIds.has(pm.projectId))
    );
    addLog(state, {
      workspaceId: req.params.wid,
      user: req.user,
      entityType: 'member',
      entityId: req.params.uid,
      action: 'remove',
      summary: `自工作區移除成員 ${req.params.uid}`,
    });
    saveState(state);
    res.json({ message: '已移除成員。' });
  });

  app.get('/api/workspaces/:wid/projects', requireAuth, (req, res) => {
    const state = loadState();
    const myMem = state.workspaceMembers.find(
      (m) => m.workspaceId === req.params.wid && m.userId === req.user.id
    );
    if (!myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });

    const projects = state.projects
      .filter((p) => {
        if (p.workspaceId !== req.params.wid) return false;
        if (p.visibility === 'workspace') return true;
        return state.projectMembers.some((pm) => pm.projectId === p.id && pm.userId === req.user.id);
      })
      .map((p) => {
        const pm = state.projectMembers.find((x) => x.projectId === p.id && x.userId === req.user.id);
        const myRole =
          pm?.role ||
          (myMem.role === 'owner' || myMem.role === 'admin'
            ? 'owner'
            : myMem.role === 'guest'
              ? 'viewer'
              : 'editor');
        return Object.assign({}, p, {
          myRole,
          taskCount: state.tasks.filter((t) => t.projectId === p.id).length,
        });
      });
    res.json({ projects });
  });

  app.post('/api/workspaces/:wid/projects', requireAuth, (req, res) => {
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find(
      (m) => m.workspaceId === req.params.wid && m.userId === req.user.id
    );
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    if (myMem.role === 'guest') return res.status(403).json({ error: '訪客無法建立新專案。' });

    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim().slice(0, 300);
    const visibility = VALID_VISIBILITIES.has(req.body?.visibility) ? req.body.visibility : 'workspace';
    if (!name || name.length > 80) {
      return res.status(400).json({ error: '請輸入專案名稱（1 至 80 字）。' });
    }
    const ent = getEntitlement(state, ws);
    if (ent.limits.maxActiveProjects !== null && ent.usage.activeProjects >= ent.limits.maxActiveProjects) {
      return res.status(403).json({
        error: `Starter 方案最多支援 ${STARTER_MAX_PROJECTS} 個進行中專案，請封存舊專案或升級 Team 方案。`,
      });
    }

    const now = Date.now();
    const project = {
      id: crypto.randomUUID(),
      workspaceId: ws.id,
      name,
      description,
      visibility,
      status: 'active',
      createdBy: req.user.id,
      createdAt: now,
      updatedAt: now,
    };
    state.projects.push(project);
    state.projectMembers.push({ projectId: project.id, userId: req.user.id, role: 'owner', addedAt: now });
    addLog(state, {
      workspaceId: ws.id,
      projectId: project.id,
      user: req.user,
      entityType: 'project',
      entityId: project.id,
      action: 'create',
      summary: `建立${visibility === 'private' ? '私密' : '團隊'}專案「${name}」`,
    });
    saveState(state);
    res.status(201).json({ project: Object.assign({}, project, { myRole: 'owner', taskCount: 0 }) });
  });

  app.get('/api/workspaces/:wid/audit-logs', requireAuth, (req, res) => {
    const state = loadState();
    const myMem = state.workspaceMembers.find(
      (m) => m.workspaceId === req.params.wid && m.userId === req.user.id
    );
    if (!myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    const logs = state.auditLogs
      .filter((a) => {
        if (a.workspace_id !== req.params.wid) return false;
        if (!a.project_id) return true;
        return Boolean(resolveAccess(state, req.user.id, a.project_id));
      })
      .slice(0, 50);
    res.json({ logs });
  });

  app.patch('/api/projects/:pid', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canManageProject(access.projectRole, access.wsRole)) {
      return res.status(403).json({ error: '僅專案擁有者或工作區管理員可修改專案設定。' });
    }
    const p = access.project;
    if (req.body?.name !== undefined) {
      const n = String(req.body.name || '').trim();
      if (!n || n.length > 80) return res.status(400).json({ error: '專案名稱需為 1 至 80 字。' });
      p.name = n;
    }
    if (req.body?.description !== undefined) p.description = String(req.body.description || '').trim().slice(0, 300);
    if (VALID_VISIBILITIES.has(req.body?.visibility)) p.visibility = req.body.visibility;
    if (VALID_PROJECT_STATUS.has(req.body?.status)) p.status = req.body.status;
    p.updatedAt = Date.now();

    if (
      p.visibility === 'private' &&
      !state.projectMembers.some((pm) => pm.projectId === p.id && pm.userId === req.user.id)
    ) {
      state.projectMembers.push({ projectId: p.id, userId: req.user.id, role: 'owner', addedAt: p.updatedAt });
    }
    addLog(state, {
      workspaceId: p.workspaceId,
      projectId: p.id,
      user: req.user,
      entityType: 'project',
      entityId: p.id,
      action: 'update',
      summary: `更新專案「${p.name}」（可見性：${p.visibility === 'private' ? '私密' : '工作區'}，狀態：${p.status}）`,
    });
    saveState(state);
    res.json({ project: Object.assign({}, p, { myRole: access.projectRole }) });
  });

  app.delete('/api/projects/:pid', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canManageProject(access.projectRole, access.wsRole)) {
      return res.status(403).json({ error: '僅專案擁有者或工作區管理員可刪除專案。' });
    }
    const pid = req.params.pid;
    state.dependencies = state.dependencies.filter((d) => d.projectId !== pid);
    state.tasks = state.tasks.filter((t) => t.projectId !== pid);
    state.projectMembers = state.projectMembers.filter((pm) => pm.projectId !== pid);
    state.projects = state.projects.filter((p) => p.id !== pid);
    addLog(state, {
      workspaceId: access.project.workspaceId,
      user: req.user,
      entityType: 'project',
      entityId: pid,
      action: 'delete',
      summary: `刪除專案「${access.project.name}」`,
    });
    saveState(state);
    res.json({ message: '專案已刪除。' });
  });

  app.put('/api/projects/:pid/members', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canManageProject(access.projectRole, access.wsRole)) {
      return res.status(403).json({ error: '僅專案擁有者或工作區管理員可管理專案權限。' });
    }
    const targetUserId = String(req.body?.userId || '').trim();
    const role = req.body?.role;
    if (
      !state.workspaceMembers.some(
        (m) => m.workspaceId === access.project.workspaceId && m.userId === targetUserId
      )
    ) {
      return res.status(400).json({ error: '此使用者不屬於該工作區。' });
    }
    if (role === 'remove') {
      const owners = state.projectMembers.filter(
        (pm) => pm.projectId === req.params.pid && pm.role === 'owner'
      );
      const target = state.projectMembers.find(
        (pm) => pm.projectId === req.params.pid && pm.userId === targetUserId
      );
      if (target?.role === 'owner' && owners.length <= 1) {
        return res.status(400).json({ error: '專案至少須保留一位擁有者。' });
      }
      state.projectMembers = state.projectMembers.filter(
        (pm) => !(pm.projectId === req.params.pid && pm.userId === targetUserId)
      );
      saveState(state);
      return res.json({ message: '已移除專案成員。' });
    }
    if (!VALID_PROJECT_ROLES.has(role)) {
      return res.status(400).json({ error: '角色需為 owner、editor、commenter 或 viewer。' });
    }
    const existing = state.projectMembers.find(
      (pm) => pm.projectId === req.params.pid && pm.userId === targetUserId
    );
    if (existing) existing.role = role;
    else state.projectMembers.push({ projectId: req.params.pid, userId: targetUserId, role, addedAt: Date.now() });
    addLog(state, {
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      user: req.user,
      entityType: 'project_member',
      entityId: targetUserId,
      action: 'update',
      summary: `設定專案「${access.project.name}」成員角色為 ${role}`,
    });
    saveState(state);
    res.json({ message: '專案權限已更新。', userId: targetUserId, role });
  });

  app.get('/api/projects/:pid/board', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });

    const users = readJson(USERS_FILE, []);
    const members = state.workspaceMembers
      .filter((wm) => wm.workspaceId === access.project.workspaceId)
      .map((wm) => {
        const u = users.find((x) => x.id === wm.userId);
        if (!u) return null;
        const pm = state.projectMembers.find(
          (x) => x.projectId === req.params.pid && x.userId === u.id
        );
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          wsRole: wm.role,
          projectRole: pm?.role || null,
        };
      })
      .filter(Boolean);

    const tasks = state.tasks
      .filter((t) => t.projectId === req.params.pid)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.createdAt - b.createdAt);
    const dependencies = state.dependencies.filter((d) => d.projectId === req.params.pid);
    const decisions = state.decisions
      .filter((d) => d.projectId === req.params.pid)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const recentLogs = state.auditLogs
      .filter((a) => a.project_id === req.params.pid)
      .slice(0, 30);

    res.json({
      project: Object.assign({}, access.project, { myRole: access.projectRole }),
      myRole: access.projectRole,
      canEdit: canEditProject(access.projectRole),
      canManage: canManageProject(access.projectRole, access.wsRole),
      members,
      tasks,
      dependencies,
      decisions,
      recentLogs,
    });
  });

  app.post('/api/projects/:pid/tasks', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canEditProject(access.projectRole)) {
      return res.status(403).json({ error: '你在此專案的角色無法新增任務。' });
    }
    const title = String(req.body?.title || '').trim();
    if (!title || title.length > 140) {
      return res.status(400).json({ error: '請輸入任務標題（1 至 140 字）。' });
    }
    const statusCol = VALID_STATUS_COLS.has(req.body?.statusCol) ? req.body.statusCol : 'todo';
    const priority = VALID_PRIORITIES.has(req.body?.priority) ? req.body.priority : 'normal';
    const today = todayTaipeiIso();
    const startDate = isIsoDate(req.body?.startDate) ? req.body.startDate : today;
    let dueDate = isIsoDate(req.body?.dueDate) ? req.body.dueDate : addDays(startDate, 2);
    if (dueDate < startDate) dueDate = startDate;

    const users = readJson(USERS_FILE, []);
    let assigneeId = req.body?.assigneeId ? String(req.body.assigneeId) : null;
    let assigneeName = '';
    if (assigneeId) {
      const u = users.find((x) => x.id === assigneeId);
      if (u) assigneeName = u.name;
      else assigneeId = null;
    }

    const colTasks = state.tasks.filter(
      (t) => t.projectId === req.params.pid && t.statusCol === statusCol
    );
    const now = Date.now();
    const task = {
      id: crypto.randomUUID(),
      projectId: req.params.pid,
      title,
      description: String(req.body?.description || '').trim().slice(0, 2000),
      statusCol,
      sortOrder: colTasks.length,
      priority,
      assigneeId,
      assigneeName,
      labels: sanitizeLabels(req.body?.labels),
      blockerNote: String(req.body?.blockerNote || '').trim().slice(0, 240),
      startDate,
      dueDate,
      accepted: statusCol === 'done' && Boolean(req.body?.accepted),
      version: 1,
      createdBy: req.user.id,
      createdAt: now,
      updatedAt: now,
    };
    state.tasks.push(task);
    addLog(state, {
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      user: req.user,
      entityType: 'task',
      entityId: task.id,
      action: 'create',
      summary: `新增任務「${title}」（排程 ${startDate} ～ ${dueDate}）`,
    });
    saveState(state);
    res.status(201).json({ task });
  });

  app.patch('/api/projects/:pid/tasks/:tid', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canEditProject(access.projectRole)) {
      return res.status(403).json({ error: '你在此專案的角色無法編輯任務。' });
    }
    const task = state.tasks.find(
      (t) => t.id === req.params.tid && t.projectId === req.params.pid
    );
    if (!task) return res.status(404).json({ error: '找不到此任務。' });

    const prevCol = task.statusCol;
    const prevStart = task.startDate;
    const prevDue = task.dueDate;
    const prevTitle = task.title;
    const prevAccepted = task.accepted;

    if (req.body?.title !== undefined) {
      const t = String(req.body.title || '').trim();
      if (!t || t.length > 140) return res.status(400).json({ error: '任務標題需為 1 至 140 字。' });
      task.title = t;
    }
    if (req.body?.description !== undefined) task.description = String(req.body.description || '').trim().slice(0, 2000);
    if (VALID_STATUS_COLS.has(req.body?.statusCol)) task.statusCol = req.body.statusCol;
    if (typeof req.body?.sortOrder === 'number') task.sortOrder = Math.max(0, Math.floor(req.body.sortOrder));
    if (VALID_PRIORITIES.has(req.body?.priority)) task.priority = req.body.priority;
    if (req.body?.labels !== undefined) task.labels = sanitizeLabels(req.body.labels);
    if (req.body?.blockerNote !== undefined) task.blockerNote = String(req.body.blockerNote || '').trim().slice(0, 240);
    if (req.body?.startDate !== undefined && isIsoDate(req.body.startDate)) task.startDate = req.body.startDate;
    if (req.body?.dueDate !== undefined && isIsoDate(req.body.dueDate)) task.dueDate = req.body.dueDate;
    if (task.startDate && task.dueDate && task.dueDate < task.startDate) task.dueDate = task.startDate;
    if (req.body?.accepted !== undefined) task.accepted = Boolean(req.body.accepted);
    if (req.body?.assigneeId !== undefined) {
      if (!req.body.assigneeId) {
        task.assigneeId = null;
        task.assigneeName = '';
      } else {
        const u = readJson(USERS_FILE, []).find((x) => x.id === String(req.body.assigneeId));
        if (u) {
          task.assigneeId = u.id;
          task.assigneeName = u.name;
        }
      }
    }

    task.version = (task.version || 1) + 1;
    task.updatedAt = Date.now();

    const cascadedTasks =
      task.dueDate && task.dueDate !== prevDue
        ? cascadeDates(state, req.params.pid, task.id, task.dueDate)
        : [];

    const changes = [];
    const colLabel = { todo: '待辦', in_progress: '進行中', done: '完成' };
    if (task.statusCol !== prevCol) changes.push(`狀態 ${colLabel[prevCol]} → ${colLabel[task.statusCol]}`);
    if (task.startDate !== prevStart || task.dueDate !== prevDue) changes.push(`排程調整為 ${task.startDate} ～ ${task.dueDate}`);
    if (task.title !== prevTitle) changes.push(`標題改為「${task.title}」`);
    if (task.accepted !== prevAccepted) changes.push(task.accepted ? '標記為已驗收' : '取消驗收標記');
    if (cascadedTasks.length) changes.push(`自動順延 ${cascadedTasks.length} 項後續相依任務`);

    addLog(state, {
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      user: req.user,
      entityType: 'task',
      entityId: task.id,
      action: 'update',
      summary: `更新「${task.title}」${changes.length ? '：' + changes.join('、') : ''}`,
    });
    saveState(state);
    res.json({ task, cascadedTasks });
  });

  app.delete('/api/projects/:pid/tasks/:tid', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canEditProject(access.projectRole)) {
      return res.status(403).json({ error: '你在此專案的角色無法刪除任務。' });
    }
    const existing = state.tasks.find(
      (t) => t.id === req.params.tid && t.projectId === req.params.pid
    );
    if (!existing) return res.status(404).json({ error: '找不到此任務。' });
    state.dependencies = state.dependencies.filter(
      (d) => d.predecessorId !== req.params.tid && d.successorId !== req.params.tid
    );
    state.tasks = state.tasks.filter((t) => t.id !== req.params.tid);
    addLog(state, {
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      user: req.user,
      entityType: 'task',
      entityId: req.params.tid,
      action: 'delete',
      summary: `刪除任務「${existing.title}」`,
    });
    saveState(state);
    res.json({ message: '任務已刪除。' });
  });

  app.post('/api/projects/:pid/dependencies', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canEditProject(access.projectRole)) {
      return res.status(403).json({ error: '你在此專案的角色無法設定任務相依性。' });
    }
    const predecessorId = String(req.body?.predecessorId || '').trim();
    const successorId = String(req.body?.successorId || '').trim();
    if (!predecessorId || !successorId || predecessorId === successorId) {
      return res.status(400).json({ error: '請選擇兩個不同的任務建立前後相依關係。' });
    }
    const pred = state.tasks.find((t) => t.id === predecessorId && t.projectId === req.params.pid);
    const succ = state.tasks.find((t) => t.id === successorId && t.projectId === req.params.pid);
    if (!pred || !succ) return res.status(404).json({ error: '指定的任務不存在於此專案中。' });

    const projDeps = state.dependencies.filter((d) => d.projectId === req.params.pid);
    if (projDeps.some((d) => d.predecessorId === predecessorId && d.successorId === successorId)) {
      return res.status(409).json({ error: '這兩項任務已經有相同的相依關係。' });
    }
    if (hasCycle(projDeps, predecessorId, successorId)) {
      return res.status(400).json({ error: '不可建立循環相依關係（會造成時間軸無窮順延）。' });
    }
    const dep = {
      id: crypto.randomUUID(),
      projectId: req.params.pid,
      predecessorId,
      successorId,
      createdAt: Date.now(),
    };
    state.dependencies.push(dep);
    const cascadedTasks = pred.dueDate
      ? cascadeDates(state, req.params.pid, predecessorId, pred.dueDate)
      : [];
    addLog(state, {
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      user: req.user,
      entityType: 'dependency',
      entityId: dep.id,
      action: 'create',
      summary: `建立相依性：「${pred.title}」→「${succ.title}」`,
    });
    saveState(state);
    res.status(201).json({ dependency: dep, cascadedTasks });
  });

  app.delete('/api/projects/:pid/dependencies/:depId', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canEditProject(access.projectRole)) {
      return res.status(403).json({ error: '你在此專案的角色無法移除相依關係。' });
    }
    state.dependencies = state.dependencies.filter(
      (d) => !(d.id === req.params.depId && d.projectId === req.params.pid)
    );
    saveState(state);
    res.json({ message: '已移除相依關係。' });
  });

  /* ===== Phase 2: Local Decisions & Async Digests ===== */
  const VALID_DEC_STATUS = new Set(['proposed', 'decided', 'superseded']);
  const DEC_LABELS = { proposed: '待拍板', decided: '已拍板', superseded: '已更新取代' };

  app.get('/api/projects/:pid/decisions', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    const ws = state.workspaces.find((w) => w.id === access.project.workspaceId);
    const ent = ws ? getEntitlement(state, ws) : null;
    const decisions = state.decisions
      .filter((d) => d.projectId === req.params.pid)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    res.json({
      decisions,
      canEdit: canEditProject(access.projectRole),
      effectivePlan: ent?.effectivePlan || 'team',
    });
  });

  app.post('/api/projects/:pid/decisions', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canEditProject(access.projectRole)) {
      return res.status(403).json({ error: '你在此專案的角色無法建立決策紀錄。' });
    }
    const title = String(req.body?.title || '').trim();
    if (!title || title.length > 160) {
      return res.status(400).json({ error: '請輸入決策標題（1 至 160 字）。' });
    }
    const status = VALID_DEC_STATUS.has(req.body?.status) ? req.body.status : 'proposed';
    const conclusion = String(req.body?.conclusion || '').trim().slice(0, 1200);
    const rationale = String(req.body?.rationale || '').trim().slice(0, 2000);
    const taskId = req.body?.taskId ? String(req.body.taskId).trim() : null;
    const now = Date.now();
    const actorName = req.user.name || req.user.email;
    const dec = {
      id: crypto.randomUUID(),
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      taskId,
      title,
      status,
      conclusion,
      rationale,
      decidedById: status === 'decided' ? req.user.id : null,
      decidedByName: status === 'decided' ? actorName : '',
      decidedAt: status === 'decided' ? now : null,
      version: 1,
      createdBy: req.user.id,
      createdAt: now,
      updatedAt: now,
      revisions: [
        {
          id: crypto.randomUUID(),
          version: 1,
          status,
          conclusion,
          rationale,
          changedById: req.user.id,
          changedByName: actorName,
          changeNote: String(req.body?.changeNote || '').trim() || (status === 'decided' ? '建立並拍板決策' : '提出待拍板決策'),
          createdAt: now,
        },
      ],
    };
    state.decisions.push(dec);
    addLog(state, {
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      user: req.user,
      entityType: 'decision',
      entityId: dec.id,
      action: 'create',
      summary: `新增決策「${title}」（${DEC_LABELS[status]}）`,
    });
    saveState(state);
    res.status(201).json({ decision: dec });
  });

  app.patch('/api/projects/:pid/decisions/:did', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canEditProject(access.projectRole)) {
      return res.status(403).json({ error: '你在此專案的角色無法修改決策紀錄。' });
    }
    const dec = state.decisions.find((d) => d.id === req.params.did && d.projectId === req.params.pid);
    if (!dec) return res.status(404).json({ error: '找不到此決策紀錄。' });

    const prevStatus = dec.status;
    if (req.body?.title !== undefined) dec.title = String(req.body.title).trim().slice(0, 160) || dec.title;
    if (req.body?.status !== undefined && VALID_DEC_STATUS.has(req.body.status)) dec.status = req.body.status;
    if (req.body?.conclusion !== undefined) dec.conclusion = String(req.body.conclusion).trim().slice(0, 1200);
    if (req.body?.rationale !== undefined) dec.rationale = String(req.body.rationale).trim().slice(0, 2000);
    if (req.body?.taskId !== undefined) dec.taskId = req.body.taskId ? String(req.body.taskId).trim() : null;

    const now = Date.now();
    const actorName = req.user.name || req.user.email;
    if (dec.status === 'decided' && prevStatus !== 'decided') {
      dec.decidedById = req.user.id;
      dec.decidedByName = actorName;
      dec.decidedAt = now;
    }
    dec.version = (dec.version || 1) + 1;
    dec.updatedAt = now;
    const changeNote =
      String(req.body?.changeNote || '').trim() ||
      (dec.status !== prevStatus ? `狀態變更：${DEC_LABELS[prevStatus]} → ${DEC_LABELS[dec.status]}` : '更新決策結論與原因');
    dec.revisions = [
      {
        id: crypto.randomUUID(),
        version: dec.version,
        status: dec.status,
        conclusion: dec.conclusion,
        rationale: dec.rationale,
        changedById: req.user.id,
        changedByName: actorName,
        changeNote,
        createdAt: now,
      },
      ...(dec.revisions || []),
    ];
    addLog(state, {
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      user: req.user,
      entityType: 'decision',
      entityId: dec.id,
      action: 'update',
      summary: `修訂決策「${dec.title}」（v${dec.version} · ${changeNote}）`,
    });
    saveState(state);
    res.json({ decision: dec });
  });

  app.delete('/api/projects/:pid/decisions/:did', requireAuth, (req, res) => {
    const state = loadState();
    const access = resolveAccess(state, req.user.id, req.params.pid);
    if (!access) return res.status(404).json({ error: '找不到此專案或無存取權限。' });
    if (!canEditProject(access.projectRole)) {
      return res.status(403).json({ error: '你在此專案的角色無法刪除決策紀錄。' });
    }
    const existing = state.decisions.find((d) => d.id === req.params.did && d.projectId === req.params.pid);
    if (!existing) return res.status(404).json({ error: '找不到此決策紀錄。' });
    state.decisions = state.decisions.filter((d) => d.id !== req.params.did);
    addLog(state, {
      workspaceId: access.project.workspaceId,
      projectId: req.params.pid,
      user: req.user,
      entityType: 'decision',
      entityId: req.params.did,
      action: 'delete',
      summary: `刪除決策「${existing.title}」`,
    });
    saveState(state);
    res.json({ message: '決策紀錄已刪除。' });
  });

  function getLocalDigestConfig(state, ws, ent) {
    const existing = state.digestConfigs.find((c) => c.workspaceId === ws.id);
    const isStarter = ent.effectivePlan === 'starter';
    return {
      workspaceId: ws.id,
      enabled: existing ? Boolean(existing.enabled) : true,
      cadence: isStarter ? 'weekly' : existing?.cadence || 'daily',
      weekday: existing?.weekday || 1,
      sendHour: Number.isInteger(existing?.sendHour) ? existing.sendHour : 9,
      timezone: existing?.timezone || ws.timezone || 'Asia/Taipei',
      recipientMode: existing?.recipientMode || 'all',
      customRecipients: existing?.customRecipients || [],
      lastSentDate: existing?.lastSentDate || null,
      updatedAt: existing?.updatedAt || ws.createdAt,
    };
  }

  function buildLocalDigest(state, ws, config) {
    const today = todayTaipeiIso();
    const soon = addDays(today, 3);
    const projects = state.projects.filter(
      (p) => p.workspaceId === ws.id && p.status === 'active' && p.visibility !== 'private'
    );
    const pMap = new Map(projects.map((p) => [p.id, p]));
    const pIds = new Set(projects.map((p) => p.id));
    const tasks = state.tasks.filter((t) => pIds.has(t.projectId));
    const decisions = state.decisions.filter((d) => pIds.has(d.projectId));

    const completedTasks = tasks
      .filter((t) => t.statusCol === 'done')
      .slice(0, 10)
      .map((t) => ({ id: t.id, projectName: pMap.get(t.projectId)?.name || '', title: t.title, assigneeName: t.assigneeName || '未指派', accepted: Boolean(t.accepted), dueDate: t.dueDate || '' }));
    const blockedTasks = tasks
      .filter((t) => t.statusCol !== 'done' && String(t.blockerNote || '').trim())
      .slice(0, 10)
      .map((t) => ({ id: t.id, projectName: pMap.get(t.projectId)?.name || '', title: t.title, assigneeName: t.assigneeName || '未指派', blockerNote: t.blockerNote, dueDate: t.dueDate || '' }));
    const pendingDecisions = decisions
      .filter((d) => d.status === 'proposed')
      .slice(0, 10)
      .map((d) => ({ id: d.id, projectName: pMap.get(d.projectId)?.name || '', title: d.title, conclusion: d.conclusion || '', rationale: d.rationale || '' }));
    const recentDecisions = decisions
      .filter((d) => d.status === 'decided')
      .slice(0, 6)
      .map((d) => ({ id: d.id, projectName: pMap.get(d.projectId)?.name || '', title: d.title, decidedByName: d.decidedByName || '', conclusion: d.conclusion || '' }));
    const dueSoonTasks = tasks
      .filter((t) => t.statusCol !== 'done' && t.dueDate && t.dueDate <= soon)
      .sort((a, b) => String(a.dueDate).localeCompare(String(b.dueDate)))
      .slice(0, 10)
      .map((t) => ({ id: t.id, projectName: pMap.get(t.projectId)?.name || '', title: t.title, assigneeName: t.assigneeName || '未指派', dueDate: t.dueDate, overdue: t.dueDate < today }));
    const inProgressTasks = tasks
      .filter((t) => t.statusCol === 'in_progress')
      .slice(0, 10)
      .map((t) => ({ id: t.id, projectName: pMap.get(t.projectId)?.name || '', title: t.title, assigneeName: t.assigneeName || '未指派', dueDate: t.dueDate || '' }));

    const cadenceLabel = config.cadence === 'weekly' ? '每週非同步進度摘要' : '每日非同步進度摘要';
    const subject = `[Cadence] ${ws.name} · ${cadenceLabel}（${today}）`;
    const counts = {
      projects: projects.length,
      completed: completedTasks.length,
      blocked: blockedTasks.length,
      pendingDecisions: pendingDecisions.length,
      dueSoon: dueSoonTasks.length,
      inProgress: inProgressTasks.length,
    };
    const text = `${ws.name} — ${cadenceLabel}（${today}）\n完成 ${counts.completed}｜卡關 ${counts.blocked}｜待拍板 ${counts.pendingDecisions}｜近期到期 ${counts.dueSoon}`;
    return {
      generatedAt: Date.now(),
      dateIso: today,
      timezone: config.timezone,
      cadence: config.cadence,
      subject,
      counts,
      sections: { completedTasks, blockedTasks, pendingDecisions, recentDecisions, dueSoonTasks, inProgressTasks },
      text,
      html: `<p>${text.replace(/\n/g, '<br>')}</p>`,
    };
  }

  app.get('/api/workspaces/:wid/digest-config', requireAuth, (req, res) => {
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    const ent = getEntitlement(state, ws);
    const users = readJson(USERS_FILE, []);
    const members = state.workspaceMembers
      .filter((m) => m.workspaceId === ws.id)
      .map((m) => {
        const u = users.find((x) => x.id === m.userId);
        return u ? { id: u.id, name: u.name, email: u.email, role: m.role } : null;
      })
      .filter(Boolean);
    res.json({
      config: getLocalDigestConfig(state, ws, ent),
      entitlement: ent,
      canManage: myMem.role === 'owner' || myMem.role === 'admin',
      mailProvider: resolveMailProvider ? resolveMailProvider() : 'none',
      members,
      runs: state.digestRuns.filter((r) => r.workspaceId === ws.id).slice(0, 12),
    });
  });

  app.put('/api/workspaces/:wid/digest-config', requireAuth, (req, res) => {
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    if (myMem.role !== 'owner' && myMem.role !== 'admin') {
      return res.status(403).json({ error: '只有工作區擁有者或管理員可以修改摘要廣播排程。' });
    }
    const ent = getEntitlement(state, ws);
    const curr = getLocalDigestConfig(state, ws, ent);
    const next = Object.assign({}, curr, {
      enabled: req.body?.enabled !== undefined ? Boolean(req.body.enabled) : curr.enabled,
      cadence: ent.effectivePlan === 'starter' ? 'weekly' : req.body?.cadence || curr.cadence,
      weekday: Number(req.body?.weekday) || curr.weekday,
      sendHour: Number.isInteger(Number(req.body?.sendHour)) ? Number(req.body.sendHour) : curr.sendHour,
      timezone: req.body?.timezone || curr.timezone,
      recipientMode: req.body?.recipientMode || curr.recipientMode,
      customRecipients: Array.isArray(req.body?.customRecipients) ? req.body.customRecipients : curr.customRecipients,
      updatedAt: Date.now(),
    });
    state.digestConfigs = state.digestConfigs.filter((c) => c.workspaceId !== ws.id);
    state.digestConfigs.push(next);
    saveState(state);
    res.json({ message: '非同步進度廣播設定已儲存。', config: next });
  });

  app.get('/api/workspaces/:wid/digest-preview', requireAuth, (req, res) => {
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    const ent = getEntitlement(state, ws);
    const config = getLocalDigestConfig(state, ws, ent);
    res.json({ digest: buildLocalDigest(state, ws, config) });
  });

  app.post('/api/workspaces/:wid/digest-send', requireAuth, async (req, res) => {
    const state = loadState();
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    const ent = getEntitlement(state, ws);
    const config = getLocalDigestConfig(state, ws, ent);
    const digest = buildLocalDigest(state, ws, config);
    const users = readJson(USERS_FILE, []);
    const recipients = req.body?.onlyMe
      ? [req.user.email]
      : config.recipientMode === 'custom' && config.customRecipients.length
        ? config.customRecipients
        : state.workspaceMembers
            .filter((m) => m.workspaceId === ws.id)
            .map((m) => users.find((u) => u.id === m.userId)?.email)
            .filter(Boolean);

    const sentTo = [];
    const failed = [];
    for (const email of recipients) {
      try {
        await sendMailMessage(email, { subject: digest.subject, text: digest.text, html: digest.html });
        sentTo.push(email);
      } catch (err) {
        failed.push(`${email}: ${err.message}`);
      }
    }
    const run = {
      id: crypto.randomUUID(),
      workspaceId: ws.id,
      triggerType: 'manual',
      cadence: config.cadence,
      recipientCount: sentTo.length,
      recipients,
      subject: digest.subject,
      summary: digest.counts,
      status: failed.length === 0 ? 'sent' : sentTo.length > 0 ? 'partial' : 'failed',
      errorMessage: failed.join('; '),
      createdAt: Date.now(),
    };
    state.digestRuns.unshift(run);
    saveState(state);
    if (sentTo.length === 0) return res.status(502).json({ error: failed[0] || '寄信失敗。' });
    res.json({ message: `已成功將非同步進度摘要寄送至 ${sentTo.join('、')}！`, sentTo, failed, runId: run.id });
  });

  registerLocalPhase3Routes(app, {
    requireAuth,
    loadState,
    saveState,
    addLog,
    getEntitlement,
    resolveAccess,
    canEditProject,
    readJson,
    USERS_FILE,
    todayTaipeiIso,
    addDays,
  });

  registerLocalPhase4Routes(app, {
    requireAuth,
    loadState,
    saveState,
    addLog,
    getEntitlement,
    readJson,
    writeJson,
    USERS_FILE,
  });
}

module.exports = { registerWorkspaceRoutes };
