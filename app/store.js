/**
 * Single Source of Truth Store shared by Kanban, Timeline, and Access/Audit views.
 */

const listeners = new Set();

export const state = {
  user: null,
  workspaces: [],
  activeWorkspaceId: null,
  projects: [],
  activeProjectId: null,
  board: null, // { project, myRole, canEdit, canManage, members, tasks, dependencies, decisions, recentLogs }
  activeView: 'kanban', // 'kanban' | 'timeline' | 'decisions' | 'digests' | 'connect' | 'access'
  decisionFilter: 'all', // 'all' | 'proposed' | 'decided' | 'superseded'
  digestState: null, // { config, entitlement, canManage, mailProvider, members, runs, preview }
  connectSubTab: 'imports', // 'imports' | 'integrations'
  importsState: null, // { jobs, canImport }
  reconcileDetail: null, // { job, stats, items }
  integrationsState: null, // { integrations, events, canManage, entitlement }
  accessSubTab: 'rbac', // 'rbac' | 'enterprise'
  workspaceAuditLogs: null, // array of workspace-wide audit_logs
  auditFilterEntity: '',
  enterpriseState: null, // { workspace, entitlement, canManage, isOwner, ssoConfig, scimTokens, scimBaseUrl, regions, sla }
  latestScimToken: null, // one-time display after issuance
  searchQuery: '',
  onlyBlocked: false,
};

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function notify() {
  for (const fn of listeners) fn(state);
}

export function getActiveWorkspace() {
  return state.workspaces.find((w) => w.id === state.activeWorkspaceId) || null;
}

export function getFilteredTasks() {
  const tasks = state.board?.tasks || [];
  const q = state.searchQuery.trim().toLowerCase();
  return tasks.filter((t) => {
    if (state.onlyBlocked && !t.blockerNote) return false;
    if (!q) return true;
    const hay = [
      t.title,
      t.description,
      t.assigneeName,
      t.blockerNote,
      ...(t.labels || []),
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(q);
  });
}

export function upsertTasksInStore(tasksToUpsert) {
  if (!state.board) return;
  const byId = new Map(state.board.tasks.map((t) => [t.id, t]));
  for (const t of tasksToUpsert) {
    byId.set(t.id, t);
  }
  state.board.tasks = Array.from(byId.values()).sort(
    (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.createdAt || 0) - (b.createdAt || 0)
  );
  notify();
}

export function removeTaskFromStore(taskId) {
  if (!state.board) return;
  state.board.tasks = state.board.tasks.filter((t) => t.id !== taskId);
  state.board.dependencies = state.board.dependencies.filter(
    (d) => d.predecessorId !== taskId && d.successorId !== taskId
  );
  notify();
}

export function addDependencyInStore(dep) {
  if (!state.board) return;
  state.board.dependencies = [...state.board.dependencies, dep];
  notify();
}

export function removeDependencyFromStore(depId) {
  if (!state.board) return;
  state.board.dependencies = state.board.dependencies.filter((d) => d.id !== depId);
  notify();
}

export function upsertDecisionInStore(decision) {
  if (!state.board) return;
  const list = state.board.decisions || [];
  const idx = list.findIndex((d) => d.id === decision.id);
  if (idx >= 0) {
    list[idx] = decision;
  } else {
    list.unshift(decision);
  }
  state.board.decisions = [...list].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  notify();
}

export function removeDecisionFromStore(decisionId) {
  if (!state.board) return;
  state.board.decisions = (state.board.decisions || []).filter((d) => d.id !== decisionId);
  notify();
}
