const AUTH_TOKEN_KEY = 'cadence.authToken';
const CLOUDFLARE_API_BASE = 'https://cadence-auth.neil518-tang.workers.dev';

export const API_BASE =
  location.hostname === '127.0.0.1' || location.hostname === 'localhost'
    ? ''
    : CLOUDFLARE_API_BASE;

export function getAuthToken() {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export function clearAuthToken() {
  try {
    localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {}
}

export async function apiRequest(path, options = {}) {
  const headers = Object.assign({}, options.headers || {});
  const token = getAuthToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (options.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(API_BASE + path, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  let data = {};
  try {
    data = await res.json();
  } catch {}

  if (!res.ok) {
    const err = new Error(data.error || `操作失敗（HTTP ${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  me: () => apiRequest('/api/auth/me'),
  logout: () => apiRequest('/api/auth/logout', { method: 'POST', body: {} }),

  listWorkspaces: () => apiRequest('/api/workspaces'),
  createWorkspace: (payload) => apiRequest('/api/workspaces', { method: 'POST', body: payload }),
  addWorkspaceMember: (wid, payload) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/members`, { method: 'POST', body: payload }),
  removeWorkspaceMember: (wid, uid) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/members/${encodeURIComponent(uid)}`, {
      method: 'DELETE',
    }),

  listProjects: (wid) => apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/projects`),
  createProject: (wid, payload) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/projects`, { method: 'POST', body: payload }),
  updateProject: (pid, payload) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}`, { method: 'PATCH', body: payload }),
  deleteProject: (pid) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}`, { method: 'DELETE' }),
  setProjectMember: (pid, payload) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/members`, { method: 'PUT', body: payload }),

  getBoard: (pid) => apiRequest(`/api/projects/${encodeURIComponent(pid)}/board`),
  createTask: (pid, payload) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/tasks`, { method: 'POST', body: payload }),
  updateTask: (pid, tid, payload) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/tasks/${encodeURIComponent(tid)}`, {
      method: 'PATCH',
      body: payload,
    }),
  deleteTask: (pid, tid) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/tasks/${encodeURIComponent(tid)}`, {
      method: 'DELETE',
    }),

  addDependency: (pid, payload) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/dependencies`, {
      method: 'POST',
      body: payload,
    }),
  deleteDependency: (pid, depId) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/dependencies/${encodeURIComponent(depId)}`, {
      method: 'DELETE',
    }),

  // Phase 2: Decision Ledger
  listDecisions: (pid) => apiRequest(`/api/projects/${encodeURIComponent(pid)}/decisions`),
  createDecision: (pid, payload) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/decisions`, { method: 'POST', body: payload }),
  updateDecision: (pid, did, payload) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/decisions/${encodeURIComponent(did)}`, {
      method: 'PATCH',
      body: payload,
    }),
  deleteDecision: (pid, did) =>
    apiRequest(`/api/projects/${encodeURIComponent(pid)}/decisions/${encodeURIComponent(did)}`, {
      method: 'DELETE',
    }),

  // Phase 2: Async Progress Digests
  getDigestConfig: (wid) => apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/digest-config`),
  saveDigestConfig: (wid, payload) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/digest-config`, {
      method: 'PUT',
      body: payload,
    }),
  getDigestPreview: (wid) => apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/digest-preview`),
  sendDigest: (wid, payload = {}) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/digest-send`, {
      method: 'POST',
      body: payload,
    }),

  // Phase 3: Import Wizard & 30-Day Shadow-Sync Reconciliation
  listImports: (wid) => apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/imports`),
  runImport: (wid, payload) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/imports`, { method: 'POST', body: payload }),
  reconcileImport: (wid, jobId) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/imports/${encodeURIComponent(jobId)}/reconcile`),
  completeImport: (wid, jobId) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/imports/${encodeURIComponent(jobId)}/complete`, {
      method: 'POST',
      body: {},
    }),
  rollbackImport: (wid, jobId) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/imports/${encodeURIComponent(jobId)}/rollback`, {
      method: 'POST',
      body: {},
    }),

  // Phase 3: Integration Hub (Slack / Teams / GitHub)
  listIntegrations: (wid) => apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/integrations`),
  createIntegration: (wid, payload) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/integrations`, { method: 'POST', body: payload }),
  updateIntegration: (wid, iid, payload) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/integrations/${encodeURIComponent(iid)}`, {
      method: 'PATCH',
      body: payload,
    }),
  deleteIntegration: (wid, iid) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/integrations/${encodeURIComponent(iid)}`, {
      method: 'DELETE',
    }),
  testIntegration: (wid, iid) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/integrations/${encodeURIComponent(iid)}/test`, {
      method: 'POST',
      body: {},
    }),
  simulateGithubIntegration: (wid, iid, payload = {}) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/integrations/${encodeURIComponent(iid)}/simulate-github`, {
      method: 'POST',
      body: payload,
    }),

  // Phase 4: Enterprise Governance, Audit CSV Export, SSO, SCIM v2 & Data Residency
  listWorkspaceAuditLogs: (wid, params = {}) => {
    const qs = new URLSearchParams();
    if (params.entityType) qs.set('entityType', params.entityType);
    if (params.q) qs.set('q', params.q);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/audit-logs${suffix}`);
  },
  exportAuditCsv: async (wid, entityType = '') => {
    const headers = {};
    const token = getAuthToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const qs = entityType ? `?entityType=${encodeURIComponent(entityType)}` : '';
    const res = await fetch(
      `${API_BASE}/api/workspaces/${encodeURIComponent(wid)}/audit-logs/export${qs}`,
      { method: 'GET', headers }
    );
    if (!res.ok) {
      let msg = `匯出失敗（HTTP ${res.status}）`;
      try {
        const errData = await res.json();
        if (errData.error) msg = errData.error;
      } catch {}
      throw new Error(msg);
    }
    const cd = res.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename="([^"]+)"/);
    const filename = m ? m[1] : 'cadence-audit.csv';
    const blob = await res.blob();
    return { blob, filename };
  },
  getEnterprise: (wid) => apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/enterprise`),
  saveSsoConfig: (wid, payload) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/enterprise/sso`, { method: 'PUT', body: payload }),
  updateRegion: (wid, region) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/enterprise/region`, { method: 'PUT', body: { region } }),
  updatePlan: (wid, plan) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/enterprise/plan`, { method: 'PUT', body: { plan } }),
  createScimToken: (wid, label) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/enterprise/scim-tokens`, { method: 'POST', body: { label } }),
  revokeScimToken: (wid, tid) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/enterprise/scim-tokens/${encodeURIComponent(tid)}`, {
      method: 'DELETE',
    }),
  simulateScimProvision: (wid, payload = {}) =>
    apiRequest(`/api/workspaces/${encodeURIComponent(wid)}/enterprise/scim-simulate`, {
      method: 'POST',
      body: payload,
    }),
};
