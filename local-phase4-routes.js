const crypto = require('crypto');

const REGION_META = {
  sg: { code: 'sg', label: '新加坡（SG · 預設）', cluster: 'APAC-SG-01', compliance: 'PDPA / ISO 27001' },
  jp: { code: 'jp', label: '日本（JP · Enterprise）', cluster: 'APAC-JP-01', compliance: 'APPI / ISO 27001' },
  eu: { code: 'eu', label: '歐洲（EU · Enterprise）', cluster: 'EU-WEST-01', compliance: 'GDPR / ISO 27001' },
};

function csvCell(val) {
  const s = String(val ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function registerLocalPhase4Routes(app, ctx) {
  const { requireAuth, loadState, saveState, addLog, getEntitlement, readJson, writeJson, USERS_FILE } = ctx;

  function ensureArrays(state) {
    if (!Array.isArray(state.ssoConfigs)) state.ssoConfigs = [];
    if (!Array.isArray(state.scimTokens)) state.scimTokens = [];
    return state;
  }

  app.get('/api/workspaces/:wid/audit-logs', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!myMem) return res.status(404).json({ error: '找不到此工作區。' });
    const entity = String(req.query.entityType || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();
    let logs = state.auditLogs.filter((l) => l.workspace_id === req.params.wid);
    if (entity) logs = logs.filter((l) => l.entity_type === entity);
    if (q) logs = logs.filter((l) => [l.actor_name, l.entity_type, l.action, l.summary].join(' ').toLowerCase().includes(q));
    logs = logs.slice(0, 100);
    res.json({ logs, total: logs.length });
  });

  app.get('/api/workspaces/:wid/audit-logs/export', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區。' });
    if (myMem.role !== 'owner' && myMem.role !== 'admin') {
      return res.status(403).json({ error: '只有工作區擁有者或管理員可以匯出稽核 CSV。' });
    }
    const entity = String(req.query.entityType || '').trim();
    let logs = state.auditLogs.filter((l) => l.workspace_id === ws.id);
    if (entity) logs = logs.filter((l) => l.entity_type === entity);
    addLog(state, {
      workspaceId: ws.id,
      user: req.user,
      entityType: 'audit',
      entityId: ws.id,
      action: 'export_csv',
      summary: `匯出工作區稽核紀錄 CSV（共 ${logs.length} 筆）`,
    });
    saveState(state);

    const header = ['timestamp_iso', 'actor_name', 'entity_type', 'action', 'project_id', 'entity_id', 'summary'];
    const lines = [
      header.join(','),
      ...logs.map((l) =>
        [new Date(l.created_at).toISOString(), l.actor_name, l.entity_type, l.action, l.project_id || '', l.entity_id || '', l.summary || '']
          .map(csvCell)
          .join(',')
      ),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="cadence-audit-${ws.slug || 'ws'}.csv"`);
    res.send(`\uFEFF${lines.join('\r\n')}`);
  });

  app.get('/api/workspaces/:wid/enterprise', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem) return res.status(404).json({ error: '找不到此工作區。' });
    const sso = state.ssoConfigs.find((s) => s.workspaceId === ws.id) || {
      workspaceId: ws.id,
      enabled: false,
      protocol: 'oidc',
      providerName: 'Okta',
      issuerUrl: '',
      clientId: '',
      ssoLoginUrl: '',
      emailDomain: '',
      enforceSso: false,
      updatedAt: null,
    };
    const tokens = state.scimTokens
      .filter((t) => t.workspaceId === ws.id)
      .map((t) => ({ id: t.id, label: t.label, tokenPrefix: t.tokenPrefix, enabled: t.enabled, lastUsedAt: t.lastUsedAt || null, createdAt: t.createdAt }));
    res.json({
      workspace: {
        id: ws.id,
        name: ws.name,
        slug: ws.slug,
        region: ws.region || 'sg',
        regionInfo: REGION_META[ws.region] || REGION_META.sg,
        timezone: ws.timezone || 'Asia/Taipei',
      },
      entitlement: getEntitlement(state, ws),
      canManage: myMem.role === 'owner' || myMem.role === 'admin',
      isOwner: myMem.role === 'owner',
      ssoConfig: sso,
      scimTokens: tokens,
      scimBaseUrl: `${req.protocol}://${req.get('host')}/scim/v2`,
      regions: Object.values(REGION_META),
      sla: {
        target: '99.9%',
        architecture: 'Local Express Dev / Cloudflare Edge Prod',
        auditRetention: '完整不可變時間戳紀錄，支援 CSV 匯出',
      },
    });
  });

  app.put('/api/workspaces/:wid/enterprise/sso', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!myMem || (myMem.role !== 'owner' && myMem.role !== 'admin')) {
      return res.status(403).json({ error: '只有工作區擁有者或管理員可設定企業 SSO。' });
    }
    const cfg = {
      workspaceId: req.params.wid,
      enabled: Boolean(req.body?.enabled),
      protocol: req.body?.protocol === 'saml' ? 'saml' : 'oidc',
      providerName: String(req.body?.providerName || 'Okta').trim(),
      issuerUrl: String(req.body?.issuerUrl || '').trim(),
      clientId: String(req.body?.clientId || '').trim(),
      ssoLoginUrl: String(req.body?.ssoLoginUrl || '').trim(),
      emailDomain: String(req.body?.emailDomain || '').trim().toLowerCase().replace(/^@/, ''),
      enforceSso: Boolean(req.body?.enforceSso),
      updatedAt: Date.now(),
    };
    state.ssoConfigs = state.ssoConfigs.filter((s) => s.workspaceId !== req.params.wid);
    state.ssoConfigs.push(cfg);
    addLog(state, {
      workspaceId: req.params.wid,
      user: req.user,
      entityType: 'sso',
      entityId: req.params.wid,
      action: 'update',
      summary: `更新企業 SSO 設定（${cfg.enabled ? '啟用' : '停用'} · ${cfg.providerName}）`,
    });
    saveState(state);
    res.json({ message: '企業 SSO 設定已儲存。', ssoConfig: cfg });
  });

  app.put('/api/workspaces/:wid/enterprise/region', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem || (myMem.role !== 'owner' && myMem.role !== 'admin')) {
      return res.status(403).json({ error: '無權限修改資料落地區域。' });
    }
    const region = String(req.body?.region || 'sg').toLowerCase();
    if (!REGION_META[region]) return res.status(400).json({ error: '區域須為 sg、jp 或 eu。' });
    ws.region = region;
    addLog(state, {
      workspaceId: ws.id,
      user: req.user,
      entityType: 'workspace',
      entityId: ws.id,
      action: 'region_change',
      summary: `更新資料落地區域為 ${REGION_META[region].label}`,
    });
    saveState(state);
    res.json({ message: `資料落地區域已切換至 ${REGION_META[region].label}。`, region, regionInfo: REGION_META[region] });
  });

  app.put('/api/workspaces/:wid/enterprise/plan', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    const ws = state.workspaces.find((w) => w.id === req.params.wid);
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!ws || !myMem || myMem.role !== 'owner') return res.status(403).json({ error: '僅擁有者可切換方案。' });
    const plan = String(req.body?.plan || '').toLowerCase();
    if (plan === 'trialing') {
      ws.plan = 'team';
      ws.subscriptionStatus = 'trialing';
      ws.trialEndsAt = Date.now() + 14 * 86400000;
    } else if (['starter', 'team', 'enterprise'].includes(plan)) {
      ws.plan = plan;
      ws.subscriptionStatus = 'active';
    }
    saveState(state);
    res.json({ message: `工作區方案已切換為 ${plan.toUpperCase()}。`, entitlement: getEntitlement(state, ws) });
  });

  app.post('/api/workspaces/:wid/enterprise/scim-tokens', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    const myMem = state.workspaceMembers.find((m) => m.workspaceId === req.params.wid && m.userId === req.user.id);
    if (!myMem || (myMem.role !== 'owner' && myMem.role !== 'admin')) {
      return res.status(403).json({ error: '無權限簽發 SCIM Token。' });
    }
    const rawToken = `cad_scim_${crypto.randomBytes(24).toString('hex')}`;
    const rec = {
      id: crypto.randomUUID(),
      workspaceId: req.params.wid,
      label: String(req.body?.label || 'Okta / Entra SCIM').trim(),
      tokenPrefix: rawToken.slice(0, 16),
      tokenHash: sha256(rawToken),
      enabled: true,
      lastUsedAt: null,
      createdAt: Date.now(),
    };
    state.scimTokens.unshift(rec);
    saveState(state);
    res.status(201).json({
      message: '已簽發新的 SCIM v2 Token（請立即複製）。',
      token: rawToken,
      tokenRecord: { id: rec.id, label: rec.label, tokenPrefix: rec.tokenPrefix, enabled: true, lastUsedAt: null, createdAt: rec.createdAt },
    });
  });

  app.delete('/api/workspaces/:wid/enterprise/scim-tokens/:tid', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    state.scimTokens = state.scimTokens.filter((t) => !(t.id === req.params.tid && t.workspaceId === req.params.wid));
    saveState(state);
    res.json({ message: '已撤銷 SCIM Token。' });
  });

  app.post('/api/workspaces/:wid/enterprise/scim-simulate', requireAuth, (req, res) => {
    const state = ensureArrays(loadState());
    const suffix = Math.floor(100 + Math.random() * 900);
    const email = String(req.body?.email || `scim.member${suffix}@corp.example.com`).trim().toLowerCase();
    const displayName = String(req.body?.displayName || `SCIM 同步員工 #${suffix}`).trim();
    const users = readJson(USERS_FILE, []);
    let u = users.find((x) => x.email === email);
    if (!u) {
      u = { id: crypto.randomUUID(), name: displayName, email, passwordHash: 'scim:disabled', createdAt: new Date().toISOString() };
      users.push(u);
      writeJson(USERS_FILE, users);
    }
    if (!state.workspaceMembers.some((m) => m.workspaceId === req.params.wid && m.userId === u.id)) {
      state.workspaceMembers.push({ workspaceId: req.params.wid, userId: u.id, role: 'member', joinedAt: Date.now() });
    }
    addLog(state, {
      workspaceId: req.params.wid,
      user: req.user,
      entityType: 'scim_user',
      entityId: u.id,
      action: 'provision',
      summary: `SCIM v2 模擬佈建成員 ${displayName}（${email}）`,
    });
    saveState(state);
    res.status(201).json({ message: `SCIM v2 模擬佈建成功：已將「${displayName}（${email}）」加入工作區！` });
  });
}

module.exports = { registerLocalPhase4Routes };
