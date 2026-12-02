/**
 * Cadence Phase 4 API — Enterprise Governance, Audit CSV Export, SSO (SAML/OIDC), SCIM v2 & Data Residency
 *
 * Workspace Enterprise Routes (Bearer user session):
 *   GET    /api/workspaces/:wid/audit-logs
 *   GET    /api/workspaces/:wid/audit-logs/export        (UTF-8 BOM CSV download)
 *   GET    /api/workspaces/:wid/enterprise
 *   PUT    /api/workspaces/:wid/enterprise/sso
 *   PUT    /api/workspaces/:wid/enterprise/region
 *   PUT    /api/workspaces/:wid/enterprise/plan
 *   POST   /api/workspaces/:wid/enterprise/scim-tokens
 *   DELETE /api/workspaces/:wid/enterprise/scim-tokens/:tid
 *   POST   /api/workspaces/:wid/enterprise/scim-simulate
 *
 * SCIM 2.0 Standard Provisioning Routes (Bearer `cad_scim_...` token):
 *   GET    /scim/v2/Users
 *   POST   /scim/v2/Users
 *   PATCH  /scim/v2/Users/:uid
 *   DELETE /scim/v2/Users/:uid
 */

import {
  writeAuditLog,
  getWorkspaceWithUsage,
} from './workspace-routes.js';

const VALID_PROTOCOLS = new Set(['oidc', 'saml']);
const VALID_REGIONS = new Set(['sg', 'jp', 'eu']);
const VALID_PLANS = new Set(['starter', 'team', 'enterprise', 'trialing']);

const REGION_META = {
  sg: { code: 'sg', label: '新加坡（SG · 預設）', cluster: 'APAC-SG-01', compliance: 'PDPA / ISO 27001' },
  jp: { code: 'jp', label: '日本（JP · Enterprise）', cluster: 'APAC-JP-01', compliance: 'APPI / ISO 27001' },
  eu: { code: 'eu', label: '歐洲（EU · Enterprise）', cluster: 'EU-WEST-01', compliance: 'GDPR / ISO 27001' },
};

function bufToHex(buf) {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bufToHex(bytes);
}

async function sha256Hex(str) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return bufToHex(hash);
}

function csvCell(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function isValidHttpUrl(str) {
  if (!str) return true;
  try {
    const u = new URL(str);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatSsoConfig(row, ws) {
  return {
    workspaceId: ws.id,
    enabled: Boolean(row?.enabled),
    protocol: VALID_PROTOCOLS.has(row?.protocol) ? row.protocol : 'oidc',
    providerName: row?.provider_name || 'Okta',
    issuerUrl: row?.issuer_url || '',
    clientId: row?.client_id || '',
    ssoLoginUrl: row?.sso_login_url || '',
    emailDomain: row?.email_domain || '',
    enforceSso: Boolean(row?.enforce_sso),
    updatedAt: row?.updated_at || null,
  };
}

function formatScimUser(u, wsRole) {
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    id: u.id,
    userName: u.email,
    displayName: u.name,
    active: true,
    emails: [{ value: u.email, primary: true }],
    roles: [{ value: wsRole || 'member' }],
    meta: {
      resourceType: 'User',
      created: new Date(u.created_at || Date.now()).toISOString(),
    },
  };
}

async function authenticateScimRequest(request, db) {
  const auth = request.headers.get('Authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const rawToken = m[1].trim();
  if (!rawToken.startsWith('cad_scim_')) return null;

  const tokenHash = await sha256Hex(rawToken);
  const row = await db
    .prepare('SELECT * FROM scim_tokens WHERE token_hash = ? AND enabled = 1')
    .bind(tokenHash)
    .first();
  if (!row) return null;

  await db
    .prepare('UPDATE scim_tokens SET last_used_at = ? WHERE id = ?')
    .bind(Date.now(), row.id)
    .run();

  return row;
}

async function provisionScimUser(db, workspaceId, { email, displayName, role = 'member' }, actorUser) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!normalized || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw Object.assign(new Error('SCIM userName / email 格式不正確。'), { status: 400 });
  }
  const name = String(displayName || normalized.split('@')[0]).trim().slice(0, 80);
  const now = Date.now();

  let userRow = await db.prepare('SELECT * FROM users WHERE email = ?').bind(normalized).first();
  if (!userRow) {
    const uid = crypto.randomUUID();
    const salt = randomHex(16);
    const pwHash = await sha256Hex(`${randomHex(24)}:${salt}`);
    await db
      .prepare(
        'INSERT INTO users (id, name, email, pw_hash, salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .bind(uid, name, normalized, pwHash, salt, now, now)
      .run();
    userRow = await db.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
  }

  const existingMem = await db
    .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .bind(workspaceId, userRow.id)
    .first();

  const targetRole = ['admin', 'member', 'guest'].includes(role) ? role : 'member';
  if (!existingMem) {
    await db
      .prepare('INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
      .bind(workspaceId, userRow.id, targetRole, now)
      .run();
  }

  await writeAuditLog(db, {
    workspaceId,
    projectId: null,
    user: actorUser || { id: 'scim-idp', name: 'SCIM v2 IdP', email: 'scim@idp' },
    entityType: 'scim_user',
    entityId: userRow.id,
    action: existingMem ? 'sync' : 'provision',
    summary: `SCIM v2 佈建同步成員 ${name}（${normalized} · ${existingMem ? existingMem.role : targetRole}）`,
  });

  return formatScimUser(userRow, existingMem ? existingMem.role : targetRole);
}

/* ---------- Main Phase 4 Route Dispatcher ---------- */

export async function handlePhase4Route(request, env, cors, helpers) {
  const { json, readJson, getAuthenticatedUser } = helpers;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;
  const db = env.DB;

  /* ===== Standard SCIM 2.0 Provisioning Endpoints (/scim/v2/Users) ===== */
  if (path === '/scim/v2/Users' || /^\/scim\/v2\/Users\/[^/]+$/.test(path)) {
    const scimTok = await authenticateScimRequest(request, db);
    if (!scimTok) {
      return json(
        {
          schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
          detail: '無效或已撤銷的 SCIM Bearer Token。',
          status: '401',
        },
        401,
        cors
      );
    }

    const wid = scimTok.workspace_id;

    if (path === '/scim/v2/Users' && method === 'GET') {
      const res = await db
        .prepare(
          `SELECT u.id, u.name, u.email, u.created_at, wm.role
           FROM workspace_members wm
           JOIN users u ON u.id = wm.user_id
           WHERE wm.workspace_id = ?
           ORDER BY wm.joined_at ASC`
        )
        .bind(wid)
        .all();
      const resources = (res.results || []).map((r) => formatScimUser(r, r.role));
      return json(
        {
          schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
          totalResults: resources.length,
          startIndex: 1,
          itemsPerPage: resources.length,
          Resources: resources,
        },
        200,
        cors
      );
    }

    if (path === '/scim/v2/Users' && method === 'POST') {
      const body = await readJson(request);
      const primaryEmail =
        (Array.isArray(body.emails) && body.emails[0]?.value) || body.userName || '';
      const displayName =
        body.displayName ||
        [body.name?.givenName, body.name?.familyName].filter(Boolean).join(' ') ||
        primaryEmail.split('@')[0];
      const scimUser = await provisionScimUser(
        db,
        wid,
        { email: primaryEmail, displayName, role: 'member' },
        { id: scimTok.id, name: `SCIM (${scimTok.label})`, email: 'scim@idp' }
      );
      return json(scimUser, 201, cors);
    }

    const um = path.match(/^\/scim\/v2\/Users\/([^/]+)$/);
    if (um) {
      const uid = decodeURIComponent(um[1]);

      if (method === 'PATCH') {
        const body = await readJson(request);
        let active = body.active;
        let nextName = body.displayName;
        if (Array.isArray(body.Operations)) {
          for (const op of body.Operations) {
            const p = String(op.path || '').toLowerCase();
            if (p === 'active' || (op.value && typeof op.value === 'object' && 'active' in op.value)) {
              active = typeof op.value === 'object' ? op.value.active : op.value;
            }
            if (p === 'displayname' && typeof op.value === 'string') {
              nextName = op.value;
            }
          }
        }

        if (active === false) {
          const targetMem = await db
            .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
            .bind(wid, uid)
            .first();
          if (targetMem && targetMem.role !== 'owner') {
            await db
              .prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
              .bind(wid, uid)
              .run();
            await writeAuditLog(db, {
              workspaceId: wid,
              projectId: null,
              user: { id: scimTok.id, name: `SCIM (${scimTok.label})`, email: 'scim@idp' },
              entityType: 'scim_user',
              entityId: uid,
              action: 'deprovision',
              summary: `SCIM v2 停用並移出成員 ${uid}`,
            });
          }
          return json({ id: uid, active: false }, 200, cors);
        }

        if (nextName) {
          await db
            .prepare('UPDATE users SET name = ?, updated_at = ? WHERE id = ?')
            .bind(String(nextName).trim().slice(0, 80), Date.now(), uid)
            .run();
        }
        const u = await db.prepare('SELECT * FROM users WHERE id = ?').bind(uid).first();
        if (!u) return json({ detail: 'User not found', status: '404' }, 404, cors);
        return json(formatScimUser(u, 'member'), 200, cors);
      }

      if (method === 'DELETE') {
        const targetMem = await db
          .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
          .bind(wid, uid)
          .first();
        if (targetMem && targetMem.role === 'owner') {
          return json({ detail: '不可透過 SCIM 移除工作區擁有者', status: '400' }, 400, cors);
        }
        await db
          .prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
          .bind(wid, uid)
          .run();
        await writeAuditLog(db, {
          workspaceId: wid,
          projectId: null,
          user: { id: scimTok.id, name: `SCIM (${scimTok.label})`, email: 'scim@idp' },
          entityType: 'scim_user',
          entityId: uid,
          action: 'deprovision',
          summary: `SCIM v2 移除成員 ${uid}`,
        });
        return new Response(null, { status: 204, headers: cors });
      }
    }
  }

  /* ===== Authenticated Workspace Enterprise & Audit Routes ===== */
  const isPhase4Path =
    /^\/api\/workspaces\/[^/]+\/audit-logs(\/export)?$/.test(path) ||
    /^\/api\/workspaces\/[^/]+\/enterprise(\/(sso|region|plan|scim-tokens|scim-simulate)(\/[^/]+)?)?$/.test(path);

  if (!isPhase4Path) return null;

  const user = await getAuthenticatedUser(request, env);
  if (!user) {
    return json({ error: '請先登入 Cadence 帳號。' }, 401, cors);
  }

  /* ===== Workspace Audit Logs Query & CSV Export ===== */
  let m = path.match(/^\/api\/workspaces\/([^/]+)\/audit-logs(\/export)?$/);
  if (m && method === 'GET') {
    const wid = decodeURIComponent(m[1]);
    const isExport = Boolean(m[2]);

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

    const entityFilter = (url.searchParams.get('entityType') || '').trim();
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const limit = Math.min(isExport ? 500 : 100, Math.max(10, Number(url.searchParams.get('limit')) || 80));

    let logsRes;
    if (entityFilter) {
      logsRes = await db
        .prepare(
          'SELECT * FROM audit_logs WHERE workspace_id = ? AND entity_type = ? ORDER BY created_at DESC LIMIT ?'
        )
        .bind(wid, entityFilter, limit)
        .all();
    } else {
      logsRes = await db
        .prepare('SELECT * FROM audit_logs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?')
        .bind(wid, limit)
        .all();
    }

    let logs = logsRes.results || [];
    if (q) {
      logs = logs.filter((l) =>
        [l.actor_name, l.entity_type, l.action, l.summary].join(' ').toLowerCase().includes(q)
      );
    }

    if (!isExport) {
      return json({ logs, total: logs.length }, 200, cors);
    }

    if (member.role !== 'owner' && member.role !== 'admin') {
      return json({ error: '只有工作區擁有者或管理員可以匯出稽核 CSV。' }, 403, cors);
    }

    await writeAuditLog(db, {
      workspaceId: wid,
      projectId: null,
      user,
      entityType: 'audit',
      entityId: wid,
      action: 'export_csv',
      summary: `匯出工作區稽核紀錄 CSV（共 ${logs.length} 筆）`,
    });

    const header = ['timestamp_iso', 'actor_name', 'entity_type', 'action', 'project_id', 'entity_id', 'summary'];
    const csvLines = [
      header.join(','),
      ...logs.map((l) =>
        [
          new Date(l.created_at).toISOString(),
          l.actor_name,
          l.entity_type,
          l.action,
          l.project_id || '',
          l.entity_id || '',
          l.summary || '',
        ]
          .map(csvCell)
          .join(',')
      ),
    ];

    const dateTag = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const filename = `cadence-audit-${wsInfo.ws.slug || 'workspace'}-${dateTag}.csv`;
    const bodyCsv = `\uFEFF${csvLines.join('\r\n')}`;

    return new Response(bodyCsv, {
      status: 200,
      headers: Object.assign(
        {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        },
        cors
      ),
    });
  }

  /* ===== GET /api/workspaces/:wid/enterprise ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/enterprise$/);
  if (m && method === 'GET') {
    const wid = decodeURIComponent(m[1]);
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

    let ssoRow = null;
    let scimRows = [];
    try {
      ssoRow = await db.prepare('SELECT * FROM sso_configs WHERE workspace_id = ?').bind(wid).first();
      const scimRes = await db
        .prepare(
          'SELECT id, label, token_prefix, enabled, last_used_at, created_at FROM scim_tokens WHERE workspace_id = ? ORDER BY created_at DESC'
        )
        .bind(wid)
        .all();
      scimRows = scimRes.results || [];
    } catch {
      ssoRow = null;
      scimRows = [];
    }

    const origin = url.origin;
    return json(
      {
        workspace: {
          id: wsInfo.ws.id,
          name: wsInfo.ws.name,
          slug: wsInfo.ws.slug,
          region: wsInfo.ws.region || 'sg',
          regionInfo: REGION_META[wsInfo.ws.region] || REGION_META.sg,
          timezone: wsInfo.ws.timezone || 'Asia/Taipei',
        },
        entitlement: wsInfo.entitlement,
        canManage: member.role === 'owner' || member.role === 'admin',
        isOwner: member.role === 'owner',
        ssoConfig: formatSsoConfig(ssoRow, wsInfo.ws),
        scimTokens: scimRows.map((r) => ({
          id: r.id,
          label: r.label,
          tokenPrefix: r.token_prefix,
          enabled: Boolean(r.enabled),
          lastUsedAt: r.last_used_at || null,
          createdAt: r.created_at,
        })),
        scimBaseUrl: `${origin}/scim/v2`,
        regions: Object.values(REGION_META),
        sla: {
          target: '99.9%',
          architecture: 'Cloudflare Workers + D1 Edge',
          auditRetention: '完整不可變時間戳紀錄，支援 CSV 匯出',
        },
      },
      200,
      cors
    );
  }

  /* ===== PUT /api/workspaces/:wid/enterprise/sso ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/enterprise\/sso$/);
  if (m && method === 'PUT') {
    const wid = decodeURIComponent(m[1]);
    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
      return json({ error: '只有工作區擁有者或管理員可設定企業 SSO。' }, 403, cors);
    }

    const body = await readJson(request);
    const enabled = Boolean(body.enabled);
    const protocol = VALID_PROTOCOLS.has(body.protocol) ? body.protocol : 'oidc';
    const providerName = String(body.providerName || 'Okta').trim().slice(0, 60);
    const issuerUrl = String(body.issuerUrl || '').trim().slice(0, 300);
    const clientId = String(body.clientId || '').trim().slice(0, 160);
    const ssoLoginUrl = String(body.ssoLoginUrl || '').trim().slice(0, 300);
    const emailDomain = String(body.emailDomain || '').trim().toLowerCase().replace(/^@/, '').slice(0, 120);
    const enforceSso = Boolean(body.enforceSso);

    if (!isValidHttpUrl(issuerUrl) || !isValidHttpUrl(ssoLoginUrl)) {
      return json({ error: 'Issuer URL 與 SSO Login URL 必須為有效的 http(s) 網址。' }, 400, cors);
    }

    const now = Date.now();
    await db
      .prepare(
        `INSERT INTO sso_configs
         (workspace_id, enabled, protocol, provider_name, issuer_url, client_id, sso_login_url, email_domain, enforce_sso, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           enabled = excluded.enabled,
           protocol = excluded.protocol,
           provider_name = excluded.provider_name,
           issuer_url = excluded.issuer_url,
           client_id = excluded.client_id,
           sso_login_url = excluded.sso_login_url,
           email_domain = excluded.email_domain,
           enforce_sso = excluded.enforce_sso,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
      .bind(
        wid,
        enabled ? 1 : 0,
        protocol,
        providerName,
        issuerUrl,
        clientId,
        ssoLoginUrl,
        emailDomain,
        enforceSso ? 1 : 0,
        user.id,
        now
      )
      .run();

    await writeAuditLog(db, {
      workspaceId: wid,
      projectId: null,
      user,
      entityType: 'sso',
      entityId: wid,
      action: 'update',
      summary: `更新企業 SSO 設定（${enabled ? '啟用' : '停用'} · ${providerName} / ${protocol.toUpperCase()}${emailDomain ? ` · @${emailDomain}` : ''}）`,
    });

    const wsInfo = await getWorkspaceWithUsage(db, wid);
    const saved = await db.prepare('SELECT * FROM sso_configs WHERE workspace_id = ?').bind(wid).first();
    return json(
      {
        message: '企業 SSO 設定已儲存。',
        ssoConfig: formatSsoConfig(saved, wsInfo.ws),
      },
      200,
      cors
    );
  }

  /* ===== PUT /api/workspaces/:wid/enterprise/region ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/enterprise\/region$/);
  if (m && method === 'PUT') {
    const wid = decodeURIComponent(m[1]);
    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
      return json({ error: '只有工作區擁有者或管理員可切換資料落地區域。' }, 403, cors);
    }

    const body = await readJson(request);
    const region = String(body.region || '').trim().toLowerCase();
    if (!VALID_REGIONS.has(region)) {
      return json({ error: '資料落地區域僅支援 sg（新加坡）、jp（日本）或 eu（歐洲）。' }, 400, cors);
    }

    await db.prepare('UPDATE workspaces SET region = ? WHERE id = ?').bind(region, wid).run();

    await writeAuditLog(db, {
      workspaceId: wid,
      projectId: null,
      user,
      entityType: 'workspace',
      entityId: wid,
      action: 'region_change',
      summary: `更新資料落地區域為 ${REGION_META[region].label}（${REGION_META[region].compliance}）`,
    });

    return json(
      {
        message: `資料落地區域已切換至 ${REGION_META[region].label}。`,
        region,
        regionInfo: REGION_META[region],
      },
      200,
      cors
    );
  }

  /* ===== PUT /api/workspaces/:wid/enterprise/plan ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/enterprise\/plan$/);
  if (m && method === 'PUT') {
    const wid = decodeURIComponent(m[1]);
    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || member.role !== 'owner') {
      return json({ error: '僅工作區擁有者可切換方案層級。' }, 403, cors);
    }

    const body = await readJson(request);
    const planMode = String(body.plan || '').trim().toLowerCase();
    if (!VALID_PLANS.has(planMode)) {
      return json({ error: '無效的方案層級。' }, 400, cors);
    }

    const now = Date.now();
    if (planMode === 'trialing') {
      await db
        .prepare(
          "UPDATE workspaces SET plan = 'team', subscription_status = 'trialing', trial_ends_at = ?, retention_ends_at = NULL WHERE id = ?"
        )
        .bind(now + 14 * 24 * 60 * 60 * 1000, wid)
        .run();
    } else {
      await db
        .prepare(
          "UPDATE workspaces SET plan = ?, subscription_status = 'active', retention_ends_at = NULL WHERE id = ?"
        )
        .bind(planMode, wid)
        .run();
    }

    await writeAuditLog(db, {
      workspaceId: wid,
      projectId: null,
      user,
      entityType: 'billing',
      entityId: wid,
      action: 'plan_change',
      summary: `切換工作區方案為 ${planMode.toUpperCase()}`,
    });

    const wsInfo = await getWorkspaceWithUsage(db, wid);
    return json(
      {
        message: `工作區方案已切換為 ${planMode.toUpperCase()}。`,
        entitlement: wsInfo.entitlement,
      },
      200,
      cors
    );
  }

  /* ===== POST /api/workspaces/:wid/enterprise/scim-tokens ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/enterprise\/scim-tokens$/);
  if (m && method === 'POST') {
    const wid = decodeURIComponent(m[1]);
    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
      return json({ error: '只有工作區擁有者或管理員可簽發 SCIM Token。' }, 403, cors);
    }

    const body = await readJson(request).catch(() => ({}));
    const label = String(body.label || 'Okta / Entra SCIM').trim().slice(0, 60);
    const rawToken = `cad_scim_${randomHex(24)}`;
    const tokenPrefix = rawToken.slice(0, 16);
    const tokenHash = await sha256Hex(rawToken);
    const id = crypto.randomUUID();
    const now = Date.now();

    await db
      .prepare(
        `INSERT INTO scim_tokens (id, workspace_id, label, token_prefix, token_hash, enabled, last_used_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?)`
      )
      .bind(id, wid, label, tokenPrefix, tokenHash, user.id, now)
      .run();

    await writeAuditLog(db, {
      workspaceId: wid,
      projectId: null,
      user,
      entityType: 'scim_token',
      entityId: id,
      action: 'create',
      summary: `簽發 SCIM v2 Token「${label}」（${tokenPrefix}•••）`,
    });

    return json(
      {
        message: '已簽發新的 SCIM v2 Token（請立即複製，系統不會再次顯示完整金鑰）。',
        token: rawToken,
        tokenRecord: { id, label, tokenPrefix, enabled: true, lastUsedAt: null, createdAt: now },
      },
      201,
      cors
    );
  }

  /* ===== DELETE /api/workspaces/:wid/enterprise/scim-tokens/:tid ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/enterprise\/scim-tokens\/([^/]+)$/);
  if (m && method === 'DELETE') {
    const wid = decodeURIComponent(m[1]);
    const tid = decodeURIComponent(m[2]);

    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
      return json({ error: '只有工作區擁有者或管理員可撤銷 SCIM Token。' }, 403, cors);
    }

    await db
      .prepare('DELETE FROM scim_tokens WHERE id = ? AND workspace_id = ?')
      .bind(tid, wid)
      .run();

    await writeAuditLog(db, {
      workspaceId: wid,
      projectId: null,
      user,
      entityType: 'scim_token',
      entityId: tid,
      action: 'revoke',
      summary: '撤銷 SCIM v2 Provisioning Token',
    });

    return json({ message: '已撤銷 SCIM Token。' }, 200, cors);
  }

  /* ===== POST /api/workspaces/:wid/enterprise/scim-simulate ===== */
  m = path.match(/^\/api\/workspaces\/([^/]+)\/enterprise\/scim-simulate$/);
  if (m && method === 'POST') {
    const wid = decodeURIComponent(m[1]);
    const member = await db
      .prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
      .bind(wid, user.id)
      .first();
    if (!member || (member.role !== 'owner' && member.role !== 'admin')) {
      return json({ error: '只有工作區擁有者或管理員可模擬 SCIM 同步。' }, 403, cors);
    }

    const body = await readJson(request).catch(() => ({}));
    const suffix = Math.floor(100 + Math.random() * 900);
    const email = String(body.email || `scim.member${suffix}@corp.example.com`).trim().toLowerCase();
    const displayName = String(body.displayName || `SCIM 同步員工 #${suffix}`).trim();

    const scimUser = await provisionScimUser(db, wid, { email, displayName, role: 'member' }, user);
    return json(
      {
        message: `SCIM v2 模擬佈建成功：已將「${displayName}（${email}）」自動加入工作區！`,
        user: scimUser,
      },
      201,
      cors
    );
  }

  return null;
}
