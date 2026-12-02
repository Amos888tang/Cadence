import { api, clearAuthToken } from './api.js';
import {
  state,
  subscribe,
  notify,
  getActiveWorkspace,
  upsertTasksInStore,
  removeTaskFromStore,
  addDependencyInStore,
  removeDependencyFromStore,
  upsertDecisionInStore,
  removeDecisionFromStore,
} from './store.js';
import { renderKanban } from './views/kanban.js';
import { renderTimeline } from './views/timeline.js';
import { renderDecisionsView } from './views/decisions.js';
import { renderDigestsView } from './views/digests.js';
import { renderImportsPanel } from './views/imports.js';
import { renderIntegrationsPanel } from './views/integrations.js';
import { renderAccessView } from './views/access.js';
import { renderEnterprisePanel } from './views/enterprise.js';

const ROLE_LABELS = {
  owner: '擁有者',
  editor: '編輯者',
  commenter: '留言者',
  viewer: '僅檢視',
};

const REGION_LABELS = {
  sg: '新加坡 SG',
  jp: '日本 JP',
  eu: '歐洲 EU',
};

const els = {
  authGate: document.getElementById('authGate'),
  appShell: document.getElementById('appShell'),
  sidebar: document.getElementById('sidebar'),
  sidebarToggle: document.getElementById('sidebarToggle'),
  sidebarClose: document.getElementById('sidebarClose'),
  workspaceSelect: document.getElementById('workspaceSelect'),
  trialCard: document.getElementById('trialCard'),
  projectList: document.getElementById('projectList'),
  userAvatar: document.getElementById('userAvatar'),
  userName: document.getElementById('userName'),
  userEmail: document.getElementById('userEmail'),
  btnLogout: document.getElementById('btnLogout'),
  btnNewWorkspace: document.getElementById('btnNewWorkspace'),
  btnNewProject: document.getElementById('btnNewProject'),
  btnNewTask: document.getElementById('btnNewTask'),
  btnRefresh: document.getElementById('btnRefresh'),
  projectTitle: document.getElementById('projectTitle'),
  projectDesc: document.getElementById('projectDesc'),
  projectVisibilityBadge: document.getElementById('projectVisibilityBadge'),
  projectRoleBadge: document.getElementById('projectRoleBadge'),
  taskSearch: document.getElementById('taskSearch'),
  filterBlocked: document.getElementById('filterBlocked'),
  syncStatus: document.getElementById('syncStatus'),
  viewKanban: document.getElementById('viewKanban'),
  viewTimeline: document.getElementById('viewTimeline'),
  viewDecisions: document.getElementById('viewDecisions'),
  viewDigests: document.getElementById('viewDigests'),
  viewConnect: document.getElementById('viewConnect'),
  viewAccess: document.getElementById('viewAccess'),
  toast: document.getElementById('toast'),
  taskDialog: document.getElementById('taskDialog'),
  taskForm: document.getElementById('taskForm'),
  decisionDialog: document.getElementById('decisionDialog'),
  decisionForm: document.getElementById('decisionForm'),
  projectDialog: document.getElementById('projectDialog'),
  projectForm: document.getElementById('projectForm'),
  workspaceDialog: document.getElementById('workspaceDialog'),
  workspaceForm: document.getElementById('workspaceForm'),
};

let toastTimer = null;
function showToast(message, isError = false) {
  if (!message) return;
  els.toast.textContent = message;
  els.toast.className = isError ? 'toast toast--error' : 'toast';
  els.toast.removeAttribute('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.setAttribute('hidden', ''), 3600);
}

function setSyncMessage(msg) {
  els.syncStatus.textContent = msg;
}

function todayIso() {
  const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return now.toISOString().slice(0, 10);
}

function addDays(iso, delta) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/* ---------- Data Loading ---------- */

async function loadWorkspaces(preferredWsId) {
  const { workspaces } = await api.listWorkspaces();
  state.workspaces = workspaces || [];
  const nextId =
    preferredWsId && state.workspaces.some((w) => w.id === preferredWsId)
      ? preferredWsId
      : state.workspaces[0]?.id || null;
  state.activeWorkspaceId = nextId;
  await loadProjects();
}

async function loadProjects(preferredProjectId) {
  if (!state.activeWorkspaceId) {
    state.projects = [];
    state.activeProjectId = null;
    state.board = null;
    notify();
    return;
  }
  const { projects } = await api.listProjects(state.activeWorkspaceId);
  state.projects = projects || [];
  const nextPid =
    preferredProjectId && state.projects.some((p) => p.id === preferredProjectId)
      ? preferredProjectId
      : state.projects[0]?.id || null;
  state.activeProjectId = nextPid;
  state.digestState = null;
  state.importsState = null;
  state.reconcileDetail = null;
  state.integrationsState = null;
  state.workspaceAuditLogs = null;
  state.enterpriseState = null;
  state.latestScimToken = null;
  await loadBoard();
  if (state.activeView === 'digests') {
    await loadDigestState();
  } else if (state.activeView === 'connect') {
    await loadConnectState();
  } else if (state.activeView === 'access') {
    await loadAccessAndEnterpriseState();
  }
}

async function loadAccessAndEnterpriseState() {
  if (!state.activeWorkspaceId) return;
  try {
    const [auditData, entData] = await Promise.all([
      api.listWorkspaceAuditLogs(state.activeWorkspaceId, {
        entityType: state.auditFilterEntity,
        limit: 80,
      }),
      api.getEnterprise(state.activeWorkspaceId),
    ]);
    state.workspaceAuditLogs = auditData.logs || [];
    state.enterpriseState = entData;
    notify();
  } catch (err) {
    showToast(err.message || '載入稽核與企業安全設定失敗。', true);
  }
}

async function loadConnectState() {
  if (!state.activeWorkspaceId) return;
  try {
    const [impData, intData] = await Promise.all([
      api.listImports(state.activeWorkspaceId),
      api.listIntegrations(state.activeWorkspaceId),
    ]);
    state.importsState = impData;
    state.integrationsState = intData;
    notify();
  } catch (err) {
    showToast(err.message || '載入匯入與整合設定失敗。', true);
  }
}

async function loadDigestState() {
  if (!state.activeWorkspaceId) {
    state.digestState = null;
    notify();
    return;
  }
  try {
    const [cfgData, prevData] = await Promise.all([
      api.getDigestConfig(state.activeWorkspaceId),
      api.getDigestPreview(state.activeWorkspaceId),
    ]);
    state.digestState = Object.assign({}, cfgData, { preview: prevData.digest });
    notify();
  } catch (err) {
    showToast(err.message || '載入非同步進度廣播失敗。', true);
  }
}

async function loadBoard() {
  if (!state.activeProjectId) {
    state.board = null;
    notify();
    return;
  }
  state.board = await api.getBoard(state.activeProjectId);
  // Sync project task count in sidebar
  const proj = state.projects.find((p) => p.id === state.activeProjectId);
  if (proj && state.board?.tasks) proj.taskCount = state.board.tasks.length;
  setSyncMessage('看板與時間軸已即時同步');
  notify();
}

/* ---------- Task Modal & Dependencies ---------- */

let editingTaskId = null;

function populateTaskModal(task) {
  const board = state.board;
  if (!board) return;

  editingTaskId = task ? task.id : null;
  document.getElementById('taskDialogTitle').textContent = task ? '編輯任務' : '新增任務';
  document.getElementById('taskId').value = task ? task.id : '';
  document.getElementById('taskTitle').value = task ? task.title : '';
  document.getElementById('taskDesc').value = task ? task.description : '';
  document.getElementById('taskStatus').value = task ? task.statusCol : 'todo';
  document.getElementById('taskPriority').value = task ? task.priority : 'normal';

  const today = todayIso();
  document.getElementById('taskStart').value = task?.startDate || today;
  document.getElementById('taskDue').value = task?.dueDate || addDays(today, 2);
  document.getElementById('taskLabels').value = task ? (task.labels || []).join(', ') : '';
  document.getElementById('taskBlocker').value = task ? task.blockerNote || '' : '';
  document.getElementById('taskAccepted').checked = Boolean(task?.accepted);

  const assigneeSel = document.getElementById('taskAssignee');
  assigneeSel.innerHTML =
    '<option value="">未指派</option>' +
    (board.members || [])
      .map(
        (m) =>
          `<option value="${m.id}" ${task?.assigneeId === m.id ? 'selected' : ''}>${m.name}（${m.email}）</option>`
      )
      .join('');

  const canEdit = Boolean(board.canEdit);
  const delBtn = document.getElementById('btnDeleteTask');
  if (task && canEdit) delBtn.removeAttribute('hidden');
  else delBtn.setAttribute('hidden', '');

  els.taskForm.querySelectorAll('input, select, textarea, button[type="submit"]').forEach((el) => {
    if (el.id !== 'taskId') el.disabled = !canEdit;
  });

  renderTaskDependenciesInModal(task);
  renderTaskDecisionsInModal(task);
  els.taskDialog.showModal();
}

function renderTaskDecisionsInModal(task) {
  const box = document.getElementById('taskDecisionsSection');
  const list = document.getElementById('taskDecisionsList');
  const quickBtn = document.getElementById('btnQuickAttachDecision');

  if (!task || !state.board) {
    box.setAttribute('hidden', '');
    return;
  }
  box.removeAttribute('hidden');
  quickBtn.hidden = !state.board.canEdit;

  const linked = (state.board.decisions || []).filter((d) => d.taskId === task.id);
  list.innerHTML = '';
  if (linked.length === 0) {
    const li = document.createElement('li');
    li.style.color = '#4B6360';
    li.textContent = '目前尚未掛載決策紀錄。';
    list.appendChild(li);
    return;
  }

  const labelMap = { proposed: '待拍板', decided: '已拍板', superseded: '已更新取代' };
  for (const dec of linked) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = `[${labelMap[dec.status] || dec.status}] ${dec.title}（v${dec.version || 1}）`;
    li.appendChild(span);

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'text-btn';
    openBtn.textContent = '檢視';
    openBtn.addEventListener('click', () => {
      els.taskDialog.close();
      populateDecisionModal(dec);
    });
    li.appendChild(openBtn);
    list.appendChild(li);
  }
}

let editingDecisionId = null;

function populateDecisionModal(decision, presetTaskId = null) {
  const board = state.board;
  if (!board) return;

  editingDecisionId = decision ? decision.id : null;
  document.getElementById('decisionDialogTitle').textContent = decision ? '編輯／修訂決策紀錄' : '新增決策紀錄';
  document.getElementById('decId').value = decision ? decision.id : '';
  document.getElementById('decTitle').value = decision ? decision.title : '';
  document.getElementById('decStatus').value = decision ? decision.status : 'proposed';
  document.getElementById('decConclusion').value = decision ? decision.conclusion || '' : '';
  document.getElementById('decRationale').value = decision ? decision.rationale || '' : '';
  document.getElementById('decChangeNote').value = '';

  const taskSel = document.getElementById('decTask');
  const selectedTaskId = decision ? decision.taskId : presetTaskId;
  taskSel.innerHTML =
    '<option value="">（不指定任務，掛載於整個專案）</option>' +
    (board.tasks || [])
      .map(
        (t) =>
          `<option value="${t.id}" ${selectedTaskId === t.id ? 'selected' : ''}>${t.title}</option>`
      )
      .join('');

  const deciderSel = document.getElementById('decDecider');
  const defaultDeciderId = decision?.decidedById || state.user?.id || '';
  deciderSel.innerHTML = (board.members || [])
    .map(
      (m) =>
        `<option value="${m.id}" ${defaultDeciderId === m.id ? 'selected' : ''}>${m.name}（${m.email}）</option>`
    )
    .join('');

  const canEdit = Boolean(board.canEdit);
  const delBtn = document.getElementById('btnDeleteDecision');
  if (decision && canEdit) delBtn.removeAttribute('hidden');
  else delBtn.setAttribute('hidden', '');

  els.decisionForm.querySelectorAll('input, select, textarea, button[type="submit"]').forEach((el) => {
    if (el.id !== 'decId') el.disabled = !canEdit;
  });

  els.decisionDialog.showModal();
}

function renderTaskDependenciesInModal(task) {
  const depsBox = document.getElementById('taskDepsSection');
  const depsList = document.getElementById('taskDepsList');
  const predSel = document.getElementById('depPredecessorSelect');

  if (!task || !state.board) {
    depsBox.setAttribute('hidden', '');
    return;
  }

  depsBox.removeAttribute('hidden');
  const incoming = (state.board.dependencies || []).filter((d) => d.successorId === task.id);
  const tasksById = new Map((state.board.tasks || []).map((t) => [t.id, t]));

  depsList.innerHTML = '';
  if (incoming.length === 0) {
    const li = document.createElement('li');
    li.style.color = '#4B6360';
    li.textContent = '目前尚未設定前置任務。';
    depsList.appendChild(li);
  } else {
    for (const dep of incoming) {
      const pred = tasksById.get(dep.predecessorId);
      const li = document.createElement('li');
      const span = document.createElement('span');
      span.textContent = pred ? `${pred.title}（${pred.dueDate || '-'} 截止）` : dep.predecessorId;
      li.appendChild(span);

      if (state.board.canEdit) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'text-btn';
        rm.textContent = '移除';
        rm.addEventListener('click', async () => {
          try {
            await api.deleteDependency(state.activeProjectId, dep.id);
            removeDependencyFromStore(dep.id);
            renderTaskDependenciesInModal(task);
            showToast('已移除相依關係。');
          } catch (err) {
            showToast(err.message, true);
          }
        });
        li.appendChild(rm);
      }
      depsList.appendChild(li);
    }
  }

  const linkedIds = new Set(incoming.map((d) => d.predecessorId));
  const candidates = (state.board.tasks || []).filter(
    (t) => t.id !== task.id && !linkedIds.has(t.id)
  );
  predSel.innerHTML =
    '<option value="">選擇前置任務…</option>' +
    candidates.map((t) => `<option value="${t.id}">${t.title}</option>`).join('');
}

/* ---------- Action Handlers (Shared across Views) ---------- */

const viewHandlers = {
  onOpenTask(task) {
    populateTaskModal(task);
  },

  async onMoveStatus(taskId, nextCol) {
    const curr = state.board?.tasks.find((t) => t.id === taskId);
    if (!curr || curr.statusCol === nextCol) return;
    setSyncMessage('同步中…');
    try {
      const { task } = await api.updateTask(state.activeProjectId, taskId, { statusCol: nextCol });
      upsertTasksInStore([task]);
      setSyncMessage('看板與時間軸已即時同步');
      showToast(`已將「${task.title}」移至${nextCol === 'todo' ? '待辦' : nextCol === 'in_progress' ? '進行中' : '完成'}。`);
    } catch (err) {
      setSyncMessage('同步失敗');
      showToast(err.message, true);
    }
  },

  async onToggleAccepted(taskId, accepted) {
    try {
      const { task } = await api.updateTask(state.activeProjectId, taskId, { accepted });
      upsertTasksInStore([task]);
      showToast(accepted ? '已標記為驗收完成。' : '已取消驗收標記。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onShiftDates(taskId, startDate, dueDate) {
    setSyncMessage('排程同步中…');
    try {
      const { task, cascadedTasks } = await api.updateTask(state.activeProjectId, taskId, {
        startDate,
        dueDate,
      });
      upsertTasksInStore([task, ...(cascadedTasks || [])]);
      setSyncMessage('看板與時間軸已即時同步');
      if (cascadedTasks && cascadedTasks.length > 0) {
        showToast(`已更新排程，並自動順延 ${cascadedTasks.length} 項後續相依任務！`);
      } else {
        showToast(`已調整排程：${startDate} ～ ${dueDate}`);
      }
    } catch (err) {
      setSyncMessage('同步失敗');
      showToast(err.message, true);
      await loadBoard();
    }
  },

  async onUpdateProjectVisibility(visibility) {
    try {
      await api.updateProject(state.activeProjectId, { visibility });
      await loadProjects(state.activeProjectId);
      showToast(`專案已切換為「${visibility === 'private' ? '私密專案' : '工作區皆可見'}」。`);
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onSetProjectMember(userId, role) {
    try {
      await api.setProjectMember(state.activeProjectId, { userId, role });
      await loadBoard();
      showToast('專案成員權限已更新。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onInviteWorkspaceMember(email, role) {
    try {
      await api.addWorkspaceMember(state.activeWorkspaceId, { email, role });
      await loadWorkspaces(state.activeWorkspaceId);
      showToast(`已將 ${email} 加入工作區！`);
    } catch (err) {
      showToast(err.message, true);
    }
  },

  // Phase 2: Decisions & Digests handlers
  onChangeDecisionFilter(filterKey) {
    state.decisionFilter = filterKey;
    notify();
  },

  onOpenDecision(decision, presetTaskId = null) {
    populateDecisionModal(decision, presetTaskId);
  },

  async onApproveDecision(decision) {
    try {
      const { decision: updated } = await api.updateDecision(state.activeProjectId, decision.id, {
        status: 'decided',
        decidedById: state.user?.id,
        changeNote: '確認拍板定案',
      });
      upsertDecisionInStore(updated);
      showToast(`決策「${updated.title}」已拍板定案（v${updated.version}）！`);
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onSaveDigestConfig(payload) {
    try {
      const data = await api.saveDigestConfig(state.activeWorkspaceId, payload);
      await loadDigestState();
      showToast(data.message || '非同步進度廣播設定已儲存。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onSendDigest(onlyMe, btnEl) {
    const orig = btnEl ? btnEl.textContent : '';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '寄送中…';
    }
    try {
      const data = await api.sendDigest(state.activeWorkspaceId, { onlyMe });
      await loadDigestState();
      showToast(data.message || '已寄出非同步進度摘要！');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = orig;
      }
    }
  },

  // Phase 3: Import Wizard & Integration Hub handlers
  async onRunImport(payload, btnEl) {
    const orig = btnEl ? btnEl.textContent : '';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '匯入中…';
    }
    try {
      const data = await api.runImport(state.activeWorkspaceId, payload);
      await loadProjects(data.createdProject?.id || payload.projectId || state.activeProjectId);
      await loadConnectState();
      if (data.job?.id) {
        state.reconcileDetail = await api.reconcileImport(state.activeWorkspaceId, data.job.id);
        notify();
      }
      showToast(data.message || '匯入完成！');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = orig;
      }
    }
  },

  async onReconcileImport(jobId) {
    try {
      state.reconcileDetail = await api.reconcileImport(state.activeWorkspaceId, jobId);
      notify();
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onCompleteImport(jobId) {
    try {
      const data = await api.completeImport(state.activeWorkspaceId, jobId);
      await loadConnectState();
      if (state.reconcileDetail?.job?.id === jobId) {
        state.reconcileDetail = await api.reconcileImport(state.activeWorkspaceId, jobId);
        notify();
      }
      showToast(data.message || '已完成系統切換！');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onRollbackImport(jobId) {
    try {
      const data = await api.rollbackImport(state.activeWorkspaceId, jobId);
      await loadBoard();
      await loadConnectState();
      if (state.reconcileDetail?.job?.id === jobId) {
        state.reconcileDetail = await api.reconcileImport(state.activeWorkspaceId, jobId);
        notify();
      }
      showToast(data.message || '已還原匯入批次。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onCreateIntegration(payload) {
    try {
      const data = await api.createIntegration(state.activeWorkspaceId, payload);
      await loadConnectState();
      showToast(data.message || '已建立外部整合。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onToggleIntegration(integ) {
    try {
      await api.updateIntegration(state.activeWorkspaceId, integ.id, { enabled: !integ.enabled });
      await loadConnectState();
      showToast(integ.enabled ? '已停用此整合。' : '已啟用此整合。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onDeleteIntegration(iid) {
    try {
      await api.deleteIntegration(state.activeWorkspaceId, iid);
      await loadConnectState();
      showToast('已移除外部整合。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onTestIntegration(iid) {
    try {
      const data = await api.testIntegration(state.activeWorkspaceId, iid);
      await loadConnectState();
      showToast(data.message || '測試通知已完成。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onSimulateGithub(iid, kind) {
    try {
      const data = await api.simulateGithubIntegration(state.activeWorkspaceId, iid, { kind });
      await loadBoard();
      await loadConnectState();
      showToast(data.message || '已模擬同步 GitHub 事件至看板！');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  // Phase 4: Audit CSV Export & Enterprise Governance handlers
  async onChangeAuditFilter(entityType) {
    state.auditFilterEntity = entityType;
    await loadAccessAndEnterpriseState();
  },

  async onExportAuditCsv(btnEl) {
    const orig = btnEl ? btnEl.textContent : '';
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = '匯出中…';
    }
    try {
      const { blob, filename } = await api.exportAuditCsv(state.activeWorkspaceId, state.auditFilterEntity);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      await loadAccessAndEnterpriseState();
      showToast(`已匯出稽核 CSV（${filename}）！`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = orig;
      }
    }
  },

  async onSaveSso(payload) {
    try {
      const data = await api.saveSsoConfig(state.activeWorkspaceId, payload);
      await loadAccessAndEnterpriseState();
      showToast(data.message || '企業 SSO 設定已儲存。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onUpdateRegion(region) {
    try {
      const data = await api.updateRegion(state.activeWorkspaceId, region);
      await loadWorkspaces(state.activeWorkspaceId);
      await loadAccessAndEnterpriseState();
      showToast(data.message || '資料落地區域已更新。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onUpdatePlan(plan) {
    try {
      const data = await api.updatePlan(state.activeWorkspaceId, plan);
      await loadWorkspaces(state.activeWorkspaceId);
      await loadAccessAndEnterpriseState();
      showToast(data.message || '工作區方案已更新。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onCreateScimToken(label) {
    try {
      const data = await api.createScimToken(state.activeWorkspaceId, label);
      state.latestScimToken = data.token || null;
      await loadAccessAndEnterpriseState();
      showToast(data.message || '已簽發 SCIM Token！');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onRevokeScimToken(tid) {
    try {
      await api.revokeScimToken(state.activeWorkspaceId, tid);
      state.latestScimToken = null;
      await loadAccessAndEnterpriseState();
      showToast('已撤銷 SCIM Token。');
    } catch (err) {
      showToast(err.message, true);
    }
  },

  async onSimulateScim() {
    try {
      const data = await api.simulateScimProvision(state.activeWorkspaceId, {});
      await loadWorkspaces(state.activeWorkspaceId);
      await loadAccessAndEnterpriseState();
      showToast(data.message || 'SCIM 員工同步成功！');
    } catch (err) {
      showToast(err.message, true);
    }
  },
};

/* ---------- Render Shell & Active View ---------- */

function renderApp() {
  const ws = getActiveWorkspace();
  const board = state.board;

  // User info
  if (state.user) {
    const display = state.user.name || state.user.email;
    els.userAvatar.textContent = display.trim().charAt(0).toUpperCase();
    els.userName.textContent = display;
    els.userEmail.textContent = state.user.email;
  }

  // Workspace selector
  els.workspaceSelect.innerHTML = state.workspaces
    .map((w) => `<option value="${w.id}" ${w.id === state.activeWorkspaceId ? 'selected' : ''}>${w.name}</option>`)
    .join('');

  // Trial / Entitlement card
  if (ws) {
    const ent = ws.entitlement;
    const planText =
      ent.status === 'trialing'
        ? `Team 試用 · 剩 ${ent.trialDaysLeft} 天`
        : ent.effectivePlan === 'starter'
          ? 'Starter 免費方案'
          : `${ent.effectivePlan.toUpperCase()} 方案`;
    const memberUsage =
      ent.limits.maxMembers !== null
        ? `${ent.usage.members} / ${ent.limits.maxMembers} 位成員`
        : `${ent.usage.members} 位成員（無上限）`;
    const projUsage =
      ent.limits.maxActiveProjects !== null
        ? `${ent.usage.activeProjects} / ${ent.limits.maxActiveProjects} 個專案`
        : `${ent.usage.activeProjects} 個進行中專案`;

    els.trialCard.innerHTML = `
      <div class="trial-card__head">
        <span class="trial-card__plan">${planText}</span>
        <span class="trial-card__region">${REGION_LABELS[ws.region] || ws.region}</span>
      </div>
      <div class="trial-card__meta">${memberUsage} · ${projUsage}</div>
      ${
        ent.status === 'downgraded_retention'
          ? '<div class="trial-card__meta" style="color:#9A3412;font-weight:700">試用期滿已自動轉為 Starter（資料保留 90 天）</div>'
          : '<div class="trial-card__meta">14 天試用免信用卡，期滿自動降級不扣款</div>'
      }
    `;
  }

  // Project sidebar list
  els.projectList.innerHTML = '';
  for (const p of state.projects) {
    const li = document.createElement('li');
    li.className = 'project-item';
    const btn = document.createElement('button');
    btn.type = 'button';
    if (p.id === state.activeProjectId) btn.setAttribute('aria-current', 'page');

    const lockSvg =
      p.visibility === 'private'
        ? '<svg class="project-item__lock" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-label="私密專案"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>'
        : '';

    btn.innerHTML = `
      <span class="project-item__left">
        ${lockSvg}
        <span class="project-item__name">${p.name}</span>
      </span>
      <span class="project-item__count">${p.taskCount ?? 0}</span>
    `;
    btn.addEventListener('click', async () => {
      state.activeProjectId = p.id;
      els.sidebar.setAttribute('data-open', 'false');
      await loadBoard();
    });
    li.appendChild(btn);
    els.projectList.appendChild(li);
  }

  // Project header
  if (board?.project) {
    els.projectTitle.textContent = board.project.name;
    els.projectDesc.textContent = board.project.description || '';
    els.projectVisibilityBadge.textContent =
      board.project.visibility === 'private' ? '私密專案' : '團隊可見';
    els.projectVisibilityBadge.className =
      board.project.visibility === 'private' ? 'badge badge--private' : 'badge';
    els.projectRoleBadge.textContent = `你的角色：${ROLE_LABELS[board.myRole] || board.myRole}`;
    els.btnNewTask.disabled = !board.canEdit;
  } else {
    els.projectTitle.textContent = '尚無專案';
    els.projectDesc.textContent = '請從左側建立第一個專案。';
    els.projectVisibilityBadge.textContent = '';
    els.projectRoleBadge.textContent = '';
    els.btnNewTask.disabled = true;
  }

  // Active tab visibility
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.setAttribute('aria-selected', btn.dataset.view === state.activeView ? 'true' : 'false');
  });
  els.viewKanban.hidden = state.activeView !== 'kanban';
  els.viewTimeline.hidden = state.activeView !== 'timeline';
  els.viewDecisions.hidden = state.activeView !== 'decisions';
  els.viewDigests.hidden = state.activeView !== 'digests';
  els.viewConnect.hidden = state.activeView !== 'connect';
  els.viewAccess.hidden = state.activeView !== 'access';

  if (state.activeView === 'kanban') {
    renderKanban(els.viewKanban, viewHandlers);
  } else if (state.activeView === 'timeline') {
    renderTimeline(els.viewTimeline, viewHandlers);
  } else if (state.activeView === 'decisions') {
    renderDecisionsView(els.viewDecisions, viewHandlers);
  } else if (state.activeView === 'digests') {
    renderDigestsView(els.viewDigests, viewHandlers);
  } else if (state.activeView === 'connect') {
    renderConnectView(els.viewConnect, viewHandlers);
  } else {
    renderAccessShell(els.viewAccess, viewHandlers);
  }
}

function renderAccessShell(container, handlers) {
  const wrap = document.createElement('div');
  const subtabs = document.createElement('div');
  subtabs.className = 'subtabs';
  subtabs.setAttribute('role', 'tablist');
  subtabs.innerHTML = `
    <button type="button" role="tab" id="subtabRbac" aria-selected="${state.accessSubTab === 'rbac' ? 'true' : 'false'}">專案權限與稽核 CSV</button>
    <button type="button" role="tab" id="subtabEnterprise" aria-selected="${state.accessSubTab === 'enterprise' ? 'true' : 'false'}">企業安全（SSO / SCIM / 資料落地）</button>
  `;
  subtabs.querySelector('#subtabRbac').addEventListener('click', () => {
    state.accessSubTab = 'rbac';
    notify();
  });
  subtabs.querySelector('#subtabEnterprise').addEventListener('click', () => {
    state.accessSubTab = 'enterprise';
    notify();
  });
  wrap.appendChild(subtabs);

  const body = document.createElement('div');
  if (state.accessSubTab === 'rbac') {
    renderAccessView(body, handlers);
  } else {
    renderEnterprisePanel(body, handlers);
  }
  wrap.appendChild(body);
  container.innerHTML = '';
  container.appendChild(wrap);
}

function renderConnectView(container, handlers) {
  const wrap = document.createElement('div');
  const subtabs = document.createElement('div');
  subtabs.className = 'subtabs';
  subtabs.setAttribute('role', 'tablist');
  subtabs.innerHTML = `
    <button type="button" role="tab" id="subtabImports" aria-selected="${state.connectSubTab === 'imports' ? 'true' : 'false'}">匯入精靈（30 天對照期）</button>
    <button type="button" role="tab" id="subtabIntegrations" aria-selected="${state.connectSubTab === 'integrations' ? 'true' : 'false'}">外部整合（Slack／Teams／GitHub）</button>
  `;
  subtabs.querySelector('#subtabImports').addEventListener('click', () => {
    state.connectSubTab = 'imports';
    notify();
  });
  subtabs.querySelector('#subtabIntegrations').addEventListener('click', () => {
    state.connectSubTab = 'integrations';
    notify();
  });
  wrap.appendChild(subtabs);

  const body = document.createElement('div');
  if (state.connectSubTab === 'imports') {
    renderImportsPanel(body, handlers);
  } else {
    renderIntegrationsPanel(body, handlers);
  }
  wrap.appendChild(body);
  container.innerHTML = '';
  container.appendChild(wrap);
}

/* ---------- Event Listeners ---------- */

subscribe(renderApp);

document.querySelectorAll('[data-view]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const nextView = btn.dataset.view;
    state.activeView = nextView;
    notify();
    if (nextView === 'digests') {
      await loadDigestState();
    } else if (nextView === 'connect') {
      await loadConnectState();
    } else if (nextView === 'access' && state.activeProjectId) {
      await loadBoard();
      await loadAccessAndEnterpriseState();
    }
  });
});

// Light-dismiss fallback for browsers without closedby support (Safari)
if (!('closedBy' in HTMLDialogElement.prototype)) {
  const outside = (e, dlg) => {
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  document.querySelectorAll('dialog[closedby="any"]').forEach((dlg) => {
    let pressedOutside = false;
    dlg.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dlg); });
    dlg.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dlg)) dlg.close(); });
  });
}

document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const dlg = document.getElementById(btn.dataset.closeDialog);
    if (dlg) dlg.close();
  });
});

els.sidebarToggle.addEventListener('click', () => els.sidebar.setAttribute('data-open', 'true'));
els.sidebarClose.addEventListener('click', () => els.sidebar.setAttribute('data-open', 'false'));

els.workspaceSelect.addEventListener('change', async () => {
  state.activeWorkspaceId = els.workspaceSelect.value;
  await loadProjects();
});

els.taskSearch.addEventListener('input', () => {
  state.searchQuery = els.taskSearch.value;
  notify();
});

els.filterBlocked.addEventListener('change', () => {
  state.onlyBlocked = els.filterBlocked.checked;
  notify();
});

els.btnRefresh.addEventListener('click', async () => {
  try {
    await loadBoard();
    if (state.activeView === 'digests') await loadDigestState();
    showToast('已重新同步最新資料。');
  } catch (err) {
    showToast(err.message, true);
  }
});

document.getElementById('btnQuickAttachDecision').addEventListener('click', () => {
  const tid = editingTaskId;
  els.taskDialog.close();
  populateDecisionModal(null, tid);
});

els.decisionForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    title: document.getElementById('decTitle').value.trim(),
    status: document.getElementById('decStatus').value,
    taskId: document.getElementById('decTask').value || null,
    conclusion: document.getElementById('decConclusion').value.trim(),
    rationale: document.getElementById('decRationale').value.trim(),
    decidedById: document.getElementById('decDecider').value || undefined,
    changeNote: document.getElementById('decChangeNote').value.trim() || undefined,
  };
  try {
    if (editingDecisionId) {
      const { decision } = await api.updateDecision(state.activeProjectId, editingDecisionId, payload);
      upsertDecisionInStore(decision);
      els.decisionDialog.close();
      showToast(`已保存決策修訂（v${decision.version}）。`);
    } else {
      const { decision } = await api.createDecision(state.activeProjectId, payload);
      upsertDecisionInStore(decision);
      els.decisionDialog.close();
      showToast('已新增決策留痕紀錄。');
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

document.getElementById('btnDeleteDecision').addEventListener('click', async () => {
  if (!editingDecisionId) return;
  try {
    await api.deleteDecision(state.activeProjectId, editingDecisionId);
    removeDecisionFromStore(editingDecisionId);
    els.decisionDialog.close();
    showToast('決策紀錄已刪除。');
  } catch (err) {
    showToast(err.message, true);
  }
});

els.btnNewTask.addEventListener('click', () => populateTaskModal(null));
els.btnNewProject.addEventListener('click', () => {
  els.projectForm.reset();
  els.projectDialog.showModal();
});
els.btnNewWorkspace.addEventListener('click', () => {
  els.workspaceForm.reset();
  els.workspaceDialog.showModal();
});

els.taskForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    title: document.getElementById('taskTitle').value.trim(),
    description: document.getElementById('taskDesc').value.trim(),
    statusCol: document.getElementById('taskStatus').value,
    priority: document.getElementById('taskPriority').value,
    startDate: document.getElementById('taskStart').value || undefined,
    dueDate: document.getElementById('taskDue').value || undefined,
    assigneeId: document.getElementById('taskAssignee').value || null,
    labels: document
      .getElementById('taskLabels')
      .value.split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean),
    blockerNote: document.getElementById('taskBlocker').value.trim(),
    accepted: document.getElementById('taskAccepted').checked,
  };

  try {
    if (editingTaskId) {
      const { task, cascadedTasks } = await api.updateTask(
        state.activeProjectId,
        editingTaskId,
        payload
      );
      upsertTasksInStore([task, ...(cascadedTasks || [])]);
      els.taskDialog.close();
      showToast(
        cascadedTasks?.length
          ? `已儲存，並自動順延 ${cascadedTasks.length} 項後續相依任務！`
          : '任務已更新，看板與時間軸已同步。'
      );
    } else {
      const { task } = await api.createTask(state.activeProjectId, payload);
      upsertTasksInStore([task]);
      const proj = state.projects.find((p) => p.id === state.activeProjectId);
      if (proj) proj.taskCount = (proj.taskCount || 0) + 1;
      notify();
      els.taskDialog.close();
      showToast('已建立新任務。');
    }
  } catch (err) {
    showToast(err.message, true);
  }
});

document.getElementById('btnDeleteTask').addEventListener('click', async () => {
  if (!editingTaskId) return;
  try {
    await api.deleteTask(state.activeProjectId, editingTaskId);
    removeTaskFromStore(editingTaskId);
    els.taskDialog.close();
    showToast('任務已刪除。');
  } catch (err) {
    showToast(err.message, true);
  }
});

document.getElementById('btnAddDep').addEventListener('click', async () => {
  if (!editingTaskId) return;
  const predId = document.getElementById('depPredecessorSelect').value;
  if (!predId) return;
  try {
    const { dependency, cascadedTasks } = await api.addDependency(state.activeProjectId, {
      predecessorId: predId,
      successorId: editingTaskId,
    });
    addDependencyInStore(dependency);
    if (cascadedTasks?.length) upsertTasksInStore(cascadedTasks);
    const currTask = state.board.tasks.find((t) => t.id === editingTaskId);
    renderTaskDependenciesInModal(currTask);
    showToast(
      cascadedTasks?.length
        ? `已建立相依關係，並自動調整 ${cascadedTasks.length} 項任務日期！`
        : '已建立前置相依關係。'
    );
  } catch (err) {
    showToast(err.message, true);
  }
});

els.projectForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const { project } = await api.createProject(state.activeWorkspaceId, {
      name: document.getElementById('projName').value.trim(),
      description: document.getElementById('projDesc').value.trim(),
      visibility: document.getElementById('projVisibility').value,
    });
    els.projectDialog.close();
    await loadWorkspaces(state.activeWorkspaceId);
    state.activeProjectId = project.id;
    await loadBoard();
    showToast(`已建立專案「${project.name}」。`);
  } catch (err) {
    showToast(err.message, true);
  }
});

els.workspaceForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const { workspace } = await api.createWorkspace({
      name: document.getElementById('wsName').value.trim(),
      region: document.getElementById('wsRegion').value,
      timezone: document.getElementById('wsTimezone').value,
    });
    els.workspaceDialog.close();
    await loadWorkspaces(workspace.id);
    showToast(`已建立工作區「${workspace.name}」（享有 14 天全功能試用）！`);
  } catch (err) {
    showToast(err.message, true);
  }
});

els.btnLogout.addEventListener('click', async () => {
  try {
    await api.logout();
  } catch {}
  clearAuthToken();
  location.href = 'index.html';
});

/* ---------- Bootstrap ---------- */

async function init() {
  try {
    const { user } = await api.me();
    if (!user) {
      els.authGate.removeAttribute('hidden');
      els.appShell.setAttribute('hidden', '');
      return;
    }
    state.user = user;
    els.authGate.setAttribute('hidden', '');
    els.appShell.removeAttribute('hidden');
    await loadWorkspaces();
  } catch (err) {
    els.authGate.removeAttribute('hidden');
    els.appShell.setAttribute('hidden', '');
    showToast(err.message || '無法連線至伺服器，請稍後再試。', true);
  }
}

init();
