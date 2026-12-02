const crypto = require('crypto');

const DAY_MS = 24 * 60 * 60 * 1000;
const SHADOW_SYNC_DAYS = 30;
const VALID_SOURCES = new Set(['jira', 'asana', 'trello', 'csv']);
const VALID_PROVIDERS = new Set(['slack', 'teams', 'github']);
const VALID_NOTIFY_MODES = new Set(['decisions_only', 'decisions_and_blockers', 'all']);

function mapStatusCol(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'todo' || s === 'in_progress' || s === 'done') return s;
  if (/done|complete|closed|resolved|finished|完成|已驗收|結案/.test(s)) return 'done';
  if (/progress|doing|review|working|active|qa|進行|處理|審核|開發/.test(s)) return 'in_progress';
  return 'todo';
}

function mapPriority(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'low' || s === 'normal' || s === 'high' || s === 'urgent') return s;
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
    return `${u.origin}${u.pathname.slice(0, 10)}•••`;
  } catch {
    return '•••';
  }
}

function registerLocalPhase3Routes(app, ctx) {
  const { requireAuth, loadState, saveState, addLog, getEntitlement, resolveAccess, canEditProject, readJson, USERS_FILE, todayTaipeiIso, addDays } = ctx;

  function ensurePhase3Arrays(state) {
    if (!Array.isArray(state.importJobs)) state.importJobs = [];
    if (!Array.isArray(state.importItems)) state.importItems = [];
    if (!Array.isArray(state.integrations)) state.integrations = [];
    if (!Array.isArray(state.integrationEvents)) state.integrationEvents = [];
    return state;
  }

  function formatJob(state, j) {
    const p = state.projects.find((x) => x.id === j.projectId);
    return Object.assign({}, j, {
      projectName: p?.name || '',
      reconcileDaysLeft:
        j.status === 'reconciling' ? Math.max(0, Math.ceil((j.reconcileUntil - Date.now()) / DAY_MS)) : 0,
    });
  }

  function formatInteg(i) {
    return {
      id: i.id,
      workspaceId: i.workspaceId,
      projectId: i.projectId || null,
      provider: i.provider,
      name: i.name,
      enabled: Boolean(i.enabled),
      hasWebhookUrl: Boolean(i.webhookUrl),
      webhookUrlMasked: maskUrl(i.webhookUrl),
      hasSecret: Boolean(i.webhookSecret),
      repoFullName: i.repoFullName || '',
      channelLabel: i.channelLabel || '',
      notifyMode: i.notifyMode || 'decisions_only',
      lastTriggeredAt: i.lastTriggeredAt || null,
      lastStatus: i.lastStatus || '',
      lastError: i.lastError || '',
      createdAt: i.createdAt,
      updatedAt: i.updatedAt,
    };
  }

  app.get('/api/workspaces/:wid/imports', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    const jobs = state.importJobs
      .filter((j) => j.workspaceId === req.params.wid)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 20)
      .map((j) => formatJob(state, j));
    res.json({ jobs, canImport: myMem.role !== 'guest' });
  });

  app.post('/api/workspaces/:wid/imports', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區或無存取權限。' });
    if (myMem.role === 'guest') return res.status(403).json({ error: '訪客無法執行資料匯入。' });

    const sourceType = VALID_SOURCES.has(req.body?.sourceType) ? req.body.sourceType : 'csv';
    const sourceName = String(req.body?.sourceName || `${sourceType.toUpperCase()} 匯入`).trim().slice(0, 100);
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 200) : [];
    if (items.length === 0) return res.status(400).json({ error: '匯入清單不可為空。' });

    let projectId = String(req.body?.projectId || '').trim();
    let createdProject = null;
    if (!projectId || projectId === '__new__') {
      const ent = getEntitlement(state, ws);
      if (ent.limits.maxActiveProjects !== null && ent.usage.activeProjects >= ent.limits.maxActiveProjects) {
        return res.status(403).json({ error: 'Starter 方案專案數已達上限。' });
      }
      projectId = crypto.randomUUID();
      const newName = String(req.body?.newProjectName || `${sourceName}（匯入）`).trim().slice(0, 80);
      const nowTs = Date.now();
      state.projects.push({
        id: projectId,
        workspaceId: ws.id,
        name: newName,
        description: `從 ${sourceType.toUpperCase()} 匯入（含 30 天原系統對照期）`,
        visibility: 'workspace',
        status: 'active',
        createdBy: req.user.id,
        createdAt: nowTs,
        updatedAt: nowTs,
      });
      state.projectMembers.push({ projectId, userId: req.user.id, role: 'owner', addedAt: nowTs });
      createdProject = { id: projectId, name: newName };
    } else {
      const access = resolveAccess(state, req.user.id, projectId);
      if (!access || !canEditProject(access.projectRole)) {
        return res.status(403).json({ error: '無法匯入至此專案。' });
      }
    }

    const now = Date.now();
    const today = todayTaipeiIso();
    const jobId = crypto.randomUUID();
    let importedCount = 0;
    let skippedCount = 0;

    items.forEach((raw, i) => {
      const title = String(raw?.title || '').trim().slice(0, 140);
      if (!title) { skippedCount++; return; }
      const statusCol = mapStatusCol(raw.status);
      const dueDate = raw.dueDate || addDays(today, 3 + (i % 7));
      const startDate = raw.startDate || today;
      const taskId = crypto.randomUUID();
      const comments = Array.isArray(raw.comments) ? raw.comments : raw.comments ? [String(raw.comments)] : [];
      const extKey = String(raw.externalKey || `${sourceType.toUpperCase()}-${i + 1}`);
      let desc = String(raw.description || '').trim();
      if (comments.length) desc = `${desc ? `${desc}\n\n` : ''}【匯入留言（${extKey}）】\n${comments.map((c) => `• ${c}`).join('\n')}`;
      state.tasks.push({
        id: taskId,
        projectId,
        title,
        description: desc,
        statusCol,
        sortOrder: i,
        priority: mapPriority(raw.priority),
        assigneeId: null,
        assigneeName: String(raw.assignee || '').trim(),
        labels: Array.from(new Set([...(Array.isArray(raw.labels) ? raw.labels : []), sourceType.toUpperCase()])),
        blockerNote: String(raw.blockerNote || '').trim(),
        startDate,
        dueDate,
        accepted: statusCol === 'done',
        version: 1,
        createdBy: req.user.id,
        createdAt: now,
        updatedAt: now,
      });
      state.importItems.push({
        id: crypto.randomUUID(),
        importJobId: jobId,
        projectId,
        taskId,
        externalKey: extKey,
        externalTitle: title,
        externalStatus: statusCol,
        externalDueDate: dueDate,
        externalAssignee: String(raw.assignee || '').trim(),
        commentsCount: comments.length,
        createdAt: now,
      });
      importedCount++;
    });

    const job = {
      id: jobId,
      workspaceId: ws.id,
      projectId,
      sourceType,
      sourceName,
      status: 'reconciling',
      totalRows: items.length,
      importedCount,
      skippedCount,
      fieldMapping: req.body?.fieldMapping || {},
      reconcileUntil: now + SHADOW_SYNC_DAYS * DAY_MS,
      verifiedAt: null,
      createdBy: req.user.id,
      createdAt: now,
    };
    state.importJobs.push(job);
    addLog(state, {
      workspaceId: ws.id,
      projectId,
      user: req.user,
      entityType: 'import',
      entityId: jobId,
      action: 'create',
      summary: `從 ${sourceType.toUpperCase()} 匯入 ${importedCount} 筆任務（啟動 30 天對照期）`,
    });
    saveState(state);
    res.status(201).json({
      message: `已成功從 ${sourceType.toUpperCase()} 匯入 ${importedCount} 筆任務，並啟動 30 天原系統對照期！`,
      job: formatJob(state, job),
      createdProject,
    });
  });

  app.get('/api/workspaces/:wid/imports/:jobId/reconcile', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const job = state.importJobs.find((j) => j.id === req.params.jobId && j.workspaceId === req.params.wid);
    if (!job) return res.status(404).json({ error: '找不到此匯入紀錄。' });
    const items = state.importItems
      .filter((ii) => ii.importJobId === job.id)
      .map((ii) => {
        const live = state.tasks.find((t) => t.id === ii.taskId);
        const diffs = [];
        let itemState = 'matched';
        if (!live) {
          itemState = 'missing';
          diffs.push('已在 Cadence 刪除');
        } else {
          if (live.statusCol !== ii.externalStatus) diffs.push(`狀態：${ii.externalStatus} → ${live.statusCol}`);
          if ((live.dueDate || '') !== (ii.externalDueDate || '')) diffs.push(`截止日：${ii.externalDueDate || '-'} → ${live.dueDate || '-'}`);
          if (diffs.length) itemState = 'drifted';
        }
        return Object.assign({}, ii, {
          liveTitle: live?.title || null,
          liveStatus: live?.statusCol || null,
          liveDueDate: live?.dueDate || null,
          state: itemState,
          diffs,
        });
      });
    res.json({
      job: formatJob(state, job),
      stats: {
        total: items.length,
        matched: items.filter((i) => i.state === 'matched').length,
        drifted: items.filter((i) => i.state === 'drifted').length,
        missing: items.filter((i) => i.state === 'missing').length,
      },
      items,
    });
  });

  app.post('/api/workspaces/:wid/imports/:jobId/complete', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const job = state.importJobs.find((j) => j.id === req.params.jobId && j.workspaceId === req.params.wid);
    if (!job) return res.status(404).json({ error: '找不到此匯入紀錄。' });
    job.status = 'completed';
    job.verifiedAt = Date.now();
    saveState(state);
    res.json({ message: '已確認無漏資料，正式完成系統切換！' });
  });

  app.post('/api/workspaces/:wid/imports/:jobId/rollback', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const job = state.importJobs.find((j) => j.id === req.params.jobId && j.workspaceId === req.params.wid);
    if (!job) return res.status(404).json({ error: '找不到此匯入紀錄。' });
    const ids = new Set(state.importItems.filter((ii) => ii.importJobId === job.id).map((ii) => ii.taskId));
    state.tasks = state.tasks.filter((t) => !ids.has(t.id));
    job.status = 'rolled_back';
    job.verifiedAt = Date.now();
    saveState(state);
    res.json({ message: `已還原此次匯入，移除了 ${ids.size} 筆任務。` });
  });

  app.get('/api/workspaces/:wid/integrations', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區。' });
    res.json({
      integrations: state.integrations.filter((i) => i.workspaceId === ws.id).map(formatInteg),
      events: state.integrationEvents.filter((e) => e.workspaceId === ws.id).slice(0, 20),
      canManage: myMem.role === 'owner' || myMem.role === 'admin',
      entitlement: getEntitlement(state, ws),
    });
  });

  app.post('/api/workspaces/:wid/integrations', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!myMem || (myMem.role !== 'owner' && myMem.role !== 'admin')) {
      return res.status(403).json({ error: '只有工作區擁有者或管理員可新增外部整合。' });
    }
    const provider = VALID_PROVIDERS.has(req.body?.provider) ? req.body.provider : '';
    if (!provider) return res.status(400).json({ error: '無效的整合類型。' });
    const now = Date.now();
    const integ = {
      id: crypto.randomUUID(),
      workspaceId: req.params.wid,
      projectId: req.body?.projectId || null,
      provider,
      name: String(req.body?.name || `${provider.toUpperCase()} 整合`).trim().slice(0, 80),
      enabled: true,
      webhookUrl: String(req.body?.webhookUrl || '').trim(),
      webhookSecret: String(req.body?.webhookSecret || '').trim(),
      repoFullName: String(req.body?.repoFullName || '').trim(),
      channelLabel: String(req.body?.channelLabel || '').trim(),
      notifyMode: VALID_NOTIFY_MODES.has(req.body?.notifyMode) ? req.body.notifyMode : 'decisions_only',
      lastTriggeredAt: null,
      lastStatus: '',
      lastError: '',
      createdBy: req.user.id,
      createdAt: now,
      updatedAt: now,
    };
    state.integrations.unshift(integ);
    saveState(state);
    res.status(201).json({ integration: formatInteg(integ), message: `已建立 ${provider.toUpperCase()} 整合。` });
  });

  app.patch('/api/workspaces/:wid/integrations/:iid', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const integ = state.integrations.find((i) => i.id === req.params.iid && i.workspaceId === req.params.wid);
    if (!integ) return res.status(404).json({ error: '找不到此整合。' });
    if (req.body?.enabled !== undefined) integ.enabled = Boolean(req.body.enabled);
    if (req.body?.notifyMode && VALID_NOTIFY_MODES.has(req.body.notifyMode)) integ.notifyMode = req.body.notifyMode;
    if (req.body?.name) integ.name = String(req.body.name).trim();
    integ.updatedAt = Date.now();
    saveState(state);
    res.json({ integration: formatInteg(integ), message: '整合設定已更新。' });
  });

  app.delete('/api/workspaces/:wid/integrations/:iid', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    state.integrations = state.integrations.filter((i) => !(i.id === req.params.iid && i.workspaceId === req.params.wid));
    saveState(state);
    res.json({ message: '已移除外部整合。' });
  });

  app.post('/api/workspaces/:wid/integrations/:iid/test', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const integ = state.integrations.find((i) => i.id === req.params.iid && i.workspaceId === req.params.wid);
    if (!integ) return res.status(404).json({ error: '找不到此整合。' });
    const now = Date.now();
    integ.lastTriggeredAt = now;
    integ.lastStatus = 'simulated';
    state.integrationEvents.unshift({
      id: crypto.randomUUID(),
      workspaceId: req.params.wid,
      integrationId: integ.id,
      provider: integ.provider,
      direction: 'outbound',
      eventType: 'test',
      summary: 'Cadence 整合測試通知（本機模擬驗證通過）',
      status: 'sent',
      httpStatus: 200,
      detail: '本機測試模式',
      createdAt: now,
    });
    saveState(state);
    res.json({ message: `已完成 ${integ.provider.toUpperCase()} 通知測試！` });
  });

  app.post('/api/workspaces/:wid/integrations/:iid/simulate-github', requireAuth, (req, res) => {
    const state = ensurePhase3Arrays(loadState());
    const integ = state.integrations.find((i) => i.id === req.params.iid && i.workspaceId === req.params.wid);
    if (!integ) return res.status(404).json({ error: '找不到此 GitHub 整合。' });
    const proj = state.projects.find((p) => p.workspaceId === req.params.wid && p.status === 'active');
    if (!proj) return res.status(400).json({ error: '工作區沒有進行中專案。' });
    const num = Math.floor(100 + Math.random() * 900);
    const now = Date.now();
    const today = todayTaipeiIso();
    const title = `[PR#${num}] feat: 支援 Slack 僅推送待拍板決策通知`;
    const taskId = crypto.randomUUID();
    state.tasks.push({
      id: taskId,
      projectId: proj.id,
      title,
      description: `來自 ${integ.repoFullName || 'GitHub'} 的模擬 PR 事件。`,
      statusCol: 'in_progress',
      sortOrder: 0,
      priority: 'normal',
      assigneeId: null,
      assigneeName: req.user.name || 'GitHub Bot',
      labels: ['GitHub', 'PR'],
      blockerNote: '',
      startDate: today,
      dueDate: addDays(today, 3),
      accepted: false,
      version: 1,
      createdBy: req.user.id,
      createdAt: now,
      updatedAt: now,
    });
    state.integrationEvents.unshift({
      id: crypto.randomUUID(),
      workspaceId: req.params.wid,
      integrationId: integ.id,
      provider: 'github',
      direction: 'inbound',
      eventType: 'github.pull_request',
      summary: `GitHub pull_request 自動建立任務「${title}」`,
      status: 'received',
      httpStatus: 200,
      detail: `task=${taskId}`,
      createdAt: now,
    });
    saveState(state);
    res.json({ message: `GitHub pull_request 自動建立任務「${title}」` });
  });
}

module.exports = { registerLocalPhase3Routes };
