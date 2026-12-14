import {
  connectHost,
  type GuestProject,
  type GuestWorktree,
} from '@openchamber/sdk';
import {
  applyHostReady,
  mountBanner,
  mountButton,
  mountCheckbox,
  mountEmpty,
  mountList,
  mountMenu,
  mountProgress,
  mountSelect,
  mountSwitch,
  mountTabs,
  mountTextField,
  type Handle,
} from '@openchamber/sdk/ui';
import {
  AGENT_NAME_PATTERN,
  BUILTIN_AGENTS,
  RULE_TYPES,
  type ApiAgent,
  type ApiAgentSource,
  type ApiAgentPreview,
  type ApiBootstrap,
  type ApiDroppedRule,
  type ApiPreviewText,
  type ApiProject,
  type ApiRule,
  type ApiRuleSet,
  type RuleType,
} from '../shared.ts';
import { setLocale, t, typeHint, typeName } from './i18n.ts';

type TabId = 'sets' | 'project';
type GuestMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const root = document.getElementById('root')!;
const host = connectHost();

const handles: Array<Handle<any>> = [];
const state = {
  directory: null as string | null,
  boot: null as ApiBootstrap | null,
  busy: false,
  tab: 'sets' as TabId,
  selectedSetId: null as string | null,
  editingRuleId: null as string | null,
  confirm: '' as string,
  newSetOpen: false,
  detailsOpen: false,
  addingRule: false,
  privateOpen: false,
  moreOpen: false,
  moreWorktreesOpen: false,
  /**
   * The key of the set form whose agent list is open, or null. Keyed so the
   * create form and the edit form never both show a popover; it closes on
   * outside press and Escape.
   */
  agentOpen: null as string | null,
  agentQuery: '',
  /** null while loading or after a failed fetch; the field then falls back. */
  agents: null as ApiAgent[] | null,
  agentsFailed: false,
  agentsLoading: false,
  /** The set the in-flight agent fetch belongs to; stale answers are dropped. */
  agentsFor: null as string | null,
  serviceError: '',
};

const draft = {
  newSetName: '',
  newSetScope: 'global' as 'global' | 'private',
  newSetAgent: '',
  setName: '',
  setDescription: '',
  setAgent: '',
  newRuleType: 'required' as RuleType,
  newRuleText: '',
  newRuleAgent: '',
  editType: 'required' as RuleType,
  editRuleText: '',
  editRuleAgent: '',
  privateSetName: '',
};

const workspace = {
  loaded: false,
  projects: [] as GuestProject[],
  worktrees: new Map<string, GuestWorktree[]>(),
};

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const controlHandle = <H extends Handle<any>>(
  mount: (node: Element, props: any) => H,
  props: any,
): { node: HTMLElement; handle: H } => {
  const node = el('div');
  const handle = mount(node, props);
  handles.push(handle);
  return { node, handle };
};

const control = (mount: (node: Element, props: any) => Handle<any>, props: any): HTMLElement => (
  controlHandle(mount, props).node
);

/** A text button whose label is an arrow or a menu trigger still needs an accessible name. */
const labelled = (wrapper: HTMLElement, label: string, title?: string): HTMLElement => {
  const target = wrapper.querySelector('button');
  if (target) {
    target.setAttribute('aria-label', label);
    if (title) target.title = title;
  }
  return wrapper;
};

const clear = (): void => {
  for (const handle of handles.splice(0)) {
    try {
      handle.dispose();
    } catch {
      // A disposed control is already gone.
    }
  }
  root.replaceChildren();
};

const api = async <T>(
  method: GuestMethod,
  path: string,
  body?: unknown,
  query?: Record<string, string>,
): Promise<T> => {
  const result = await host.serviceRequest({
    method,
    path,
    ...(query ? { query } : {}),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let parsed: any = null;
  try {
    parsed = result.body ? JSON.parse(result.body) : null;
  } catch {
    parsed = null;
  }
  if (result.status < 200 || result.status >= 300) {
    const message = parsed?.error?.message ?? t('error.serviceHttp', { status: result.status });
    const error = new Error(String(message)) as Error & { code?: string };
    error.code = typeof parsed?.error?.code === 'string' ? parsed.error.code : undefined;
    throw error;
  }
  return parsed as T;
};

const describeError = (error: unknown): string => {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'NOT_GRANTED' || code === 'NO_SERVICE' || code === 'DISABLED') {
    return t('error.unavailable');
  }
  if (code === 'HOST_UNAVAILABLE' || code === 'SERVICE_FAILED' || code === 'REQUEST_FAILED') {
    return t('error.unreachable');
  }
  const codeMessages: Record<string, Parameters<typeof t>[0]> = {
    duplicate: 'error.code.duplicate',
    invalid: 'error.code.invalid',
    missing_reference: 'error.code.missingReference',
    files_write_failed: 'error.code.filesWriteFailed',
    inject_failed: 'error.code.injectFailed',
    not_found: 'error.code.notFound',
    service_error: 'error.code.serviceError',
  };
  const key = code ? codeMessages[code] : undefined;
  const detail = error instanceof Error ? error.message : String(error);
  if (key) return t(key, { detail });
  return detail;
};

const notify = (message: string, kind: 'success' | 'error' | 'info' = 'success'): void => {
  void host.toast({ kind, message }).catch(() => undefined);
};

const currentProject = (): ApiProject | null => state.boot?.currentProject ?? null;

/**
 * The agent names typed into the comma-separated field, or null when one of
 * them is not a valid name. Empty input means every agent.
 */
const typedAgents = (value: string): string[] | null => {
  const agents: string[] = [];
  for (const entry of value.split(',')) {
    const agent = entry.trim();
    if (!agent) continue;
    if (!AGENT_NAME_PATTERN.test(agent)) return null;
    if (!agents.includes(agent)) agents.push(agent);
  }
  return agents;
};

const selectedSet = (): ApiRuleSet | null => {
  const boot = state.boot;
  if (!boot || !state.selectedSetId) return null;
  return boot.sets.find((set) => set.id === state.selectedSetId) ?? null;
};

const syncDraftsFromSet = (set: ApiRuleSet | null): void => {
  draft.setName = set?.name ?? '';
  draft.setDescription = set?.description ?? '';
  draft.setAgent = (set?.agent ?? []).join(', ');
};

/**
 * The agents the picker may offer, fetched once when a set form opens. `key`
 * names the form that asked (a set id, or `new` for the create form), so a late
 * answer for a form the user left is dropped. A failure leaves `agents` null:
 * the field then falls back to the built-ins plus the draft's own names instead
 * of blocking the form.
 */
const loadAgents = async (key: string): Promise<void> => {
  state.agents = null;
  state.agentsFailed = false;
  state.agentsLoading = true;
  state.agentsFor = key;
  const project = currentProject();
  const query: Record<string, string> = {};
  if (project) query.projectId = project.id;
  else if (state.directory) query.directory = state.directory;
  try {
    const result = await api<{ agents: ApiAgent[] }>('GET', '/agents', undefined, query);
    if (state.agentsFor !== key) return;
    state.agents = Array.isArray(result.agents) ? result.agents : [];
  } catch {
    if (state.agentsFor !== key) return;
    state.agents = null;
    state.agentsFailed = true;
  } finally {
    if (state.agentsFor === key) {
      state.agentsLoading = false;
      if (state.detailsOpen || state.newSetOpen || state.addingRule || state.editingRuleId) render();
    }
  }
};

const load = async (): Promise<void> => {
  const boot = await api<ApiBootstrap>(
    'GET',
    '/bootstrap',
    undefined,
    state.directory ? { directory: state.directory } : undefined,
  );
  state.boot = boot;
  state.serviceError = '';
  if (!boot.sets.some((set) => set.id === state.selectedSetId)) {
    const next = boot.sets[0] ?? null;
    state.selectedSetId = next?.id ?? null;
    syncDraftsFromSet(next);
    state.editingRuleId = null;
    state.detailsOpen = false;
    state.addingRule = false;
  }
  await ensureWorktreeSubscription();
};

const run = async (work: () => Promise<void>): Promise<void> => {
  state.busy = true;
  render();
  try {
    await work();
  } catch (error) {
    state.serviceError = describeError(error);
  } finally {
    state.busy = false;
    render();
  }
};

const mutate = async (work: () => Promise<void>): Promise<void> => {
  await run(async () => {
    try {
      await work();
    } catch (error) {
      // A committed change can fail while its instruction text is written;
      // still reload so the panel shows what the service stored.
      await load().catch(() => undefined);
      throw error;
    }
    await load();
  });
};

const syncWorkspace = async (): Promise<void> => {
  const snapshot = await host.listProjects();
  workspace.projects = snapshot.projects;
  const entries = await Promise.all(workspace.projects.map(async (project) => {
    let worktrees = workspace.worktrees.get(project.id);
    if (!worktrees) {
      const listed = await host.listWorktrees(project.id).catch(() => null);
      worktrees = listed?.worktrees ?? [];
      workspace.worktrees.set(project.id, worktrees);
    }
    return {
      id: project.id,
      name: project.name,
      directory: project.directory,
      worktrees: worktrees.filter((worktree) => worktree.status !== 'missing').map((worktree) => worktree.directory),
    };
  }));
  workspace.loaded = true;
  await api('POST', '/workspace', { projects: entries });
};

/** Syncs the workspace, but still shows the panel when an instruction write fails. */
const syncThenLoad = async (): Promise<void> => {
  try {
    await syncWorkspace();
  } catch (error) {
    await load().catch(() => undefined);
    throw error;
  }
  await load();
};

let worktreeSubscription: (() => void) | null = null;
let subscribedProjectDirectory: string | null = null;
let subscribingDirectory: string | null = null;

const ensureWorktreeSubscription = async (): Promise<void> => {
  const project = currentProject();
  const directory = project?.rootDirectory ?? null;
  if (directory === subscribedProjectDirectory || directory === subscribingDirectory) return;
  worktreeSubscription?.();
  worktreeSubscription = null;
  subscribedProjectDirectory = null;
  if (!directory) return;
  const openchamberProject = workspace.projects.find((entry) => entry.directory === directory);
  // The project list may not have arrived yet: leave it unsubscribed so the
  // next load tries again instead of remembering the miss forever.
  if (!openchamberProject) return;
  subscribingDirectory = directory;
  try {
    worktreeSubscription = await host.onWorktrees(openchamberProject.id, (snapshot) => {
      workspace.worktrees.set(openchamberProject.id, snapshot.worktrees);
      scheduleWorkspaceSync();
    });
    subscribedProjectDirectory = directory;
  } catch {
    // A subscription is an optimisation; the next sync reads the same list.
    worktreeSubscription = null;
  } finally {
    if (subscribingDirectory === directory) subscribingDirectory = null;
  }
};

let syncTimer: ReturnType<typeof setTimeout> | null = null;
const scheduleWorkspaceSync = (): void => {
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void run(async () => {
      await syncThenLoad();
    });
  }, 250);
};

/* ---------------------------------- sets --------------------------------- */

const selectSet = (id: string): void => {
  state.selectedSetId = id;
  state.editingRuleId = null;
  state.confirm = '';
  state.detailsOpen = false;
  state.addingRule = false;
  state.agentOpen = null;
  syncDraftsFromSet(state.boot?.sets.find((set) => set.id === id) ?? null);
  render();
};

const createSet = (projectId: string | null): void => {
  const name = draft.newSetName.trim();
  const agent = typedAgents(draft.newSetAgent);
  if (!name || !agent) return;
  void mutate(async () => {
    const created = await api<{ set: ApiRuleSet }>('POST', '/sets', {
      name,
      description: '',
      // The service takes one name or a comma-joined string; omit the field
      // when nothing is picked, since an empty string is not a valid name.
      agent: agent.length > 0 ? agent.join(', ') : undefined,
      projectId: projectId ?? undefined,
    });
    state.selectedSetId = created.set.id;
    syncDraftsFromSet(created.set);
    draft.newSetName = '';
    draft.newSetAgent = '';
    state.newSetOpen = false;
    state.agentOpen = null;
    notify(t('notice.setCreated'));
  });
};

const saveSet = (set: ApiRuleSet): void => {
  const name = draft.setName.trim();
  const agent = typedAgents(draft.setAgent);
  if (!name || !agent) return;
  void mutate(async () => {
    await api('PATCH', `/sets/${set.id}`, { name, description: draft.setDescription, agent });
    state.detailsOpen = false;
    notify(t('notice.setSaved'));
  });
};

const deleteSet = (set: ApiRuleSet): void => {
  void mutate(async () => {
    await api('DELETE', `/sets/${set.id}`);
    state.confirm = '';
    if (state.selectedSetId === set.id) {
      state.selectedSetId = null;
      state.editingRuleId = null;
      state.detailsOpen = false;
      state.addingRule = false;
    }
    notify(t('notice.setDeleted'));
  });
};

const addRule = (set: ApiRuleSet): void => {
  const text = draft.newRuleText.trim();
  const agent = typedAgents(draft.newRuleAgent);
  if (!text || !agent) return;
  void mutate(async () => {
    await api('POST', `/sets/${set.id}/rules`, {
      type: draft.newRuleType,
      text,
      // Empty inherits the set's scope; an empty string is not a valid agent
      // name, so the field is left out entirely.
      ...(agent.length > 0 ? { agent: agent.join(', ') } : {}),
    });
    draft.newRuleText = '';
    draft.newRuleAgent = '';
    state.addingRule = false;
    state.agentOpen = null;
    notify(t('notice.ruleAdded'));
  });
};

const openAddRule = (set: ApiRuleSet): void => {
  state.addingRule = true;
  state.confirm = '';
  state.agentOpen = null;
  draft.newRuleAgent = '';
  void loadAgents(`add:${set.id}`);
  render();
};

const startEditRule = (rule: ApiRule): void => {
  state.editingRuleId = rule.id;
  state.confirm = '';
  state.agentOpen = null;
  draft.editType = rule.type;
  draft.editRuleText = rule.text;
  draft.editRuleAgent = rule.agent.join(', ');
  void loadAgents(rule.id);
  render();
};

const saveRule = (rule: ApiRule): void => {
  const text = draft.editRuleText.trim();
  const agent = typedAgents(draft.editRuleAgent);
  if (!text || !agent) return;
  void mutate(async () => {
    await api('PATCH', `/rules/${rule.id}`, {
      type: draft.editType,
      text,
      // An empty selection inherits the set: a rule that had an override must
      // send `[]` to clear it, since PATCH leaves an omitted field unchanged.
      // A rule that never had one sends nothing, because `''` is a bad name.
      ...(agent.length > 0
        ? { agent: agent.join(', ') }
        : rule.agent.length > 0 ? { agent: [] } : {}),
    });
    state.editingRuleId = null;
    state.agentOpen = null;
    notify(t('notice.ruleSaved'));
  });
};

const toggleRule = (rule: ApiRule, enabled: boolean): void => {
  void mutate(async () => {
    await api('PATCH', `/rules/${rule.id}`, { enabled });
  });
};

const deleteRule = (rule: ApiRule): void => {
  void mutate(async () => {
    await api('DELETE', `/rules/${rule.id}`);
    state.confirm = '';
    if (state.editingRuleId === rule.id) state.editingRuleId = null;
    notify(t('notice.ruleDeleted'));
  });
};

const moveRule = (set: ApiRuleSet, index: number, direction: -1 | 1): void => {
  const ids = set.rules.map((rule) => rule.id);
  const target = index + direction;
  if (target < 0 || target >= ids.length) return;
  [ids[index], ids[target]] = [ids[target], ids[index]];
  void mutate(async () => {
    await api('PUT', `/sets/${set.id}/order`, { ruleIds: ids });
  });
};

/* -------------------------------- project -------------------------------- */

const createPrivateSet = (project: ApiProject): void => {
  const name = draft.privateSetName.trim();
  if (!name) return;
  void mutate(async () => {
    await api('POST', '/sets', { name, projectId: project.id });
    draft.privateSetName = '';
    state.privateOpen = false;
    notify(t('notice.privateCreated'));
  });
};

const movePrivateSet = (project: ApiProject, index: number, direction: -1 | 1): void => {
  const ids = project.privateSets.map((set) => set.id);
  const target = index + direction;
  if (target < 0 || target >= ids.length) return;
  [ids[index], ids[target]] = [ids[target], ids[index]];
  void mutate(async () => {
    await api('PUT', '/private-sets/order', { projectId: project.id, ruleSetIds: ids });
  });
};

const applyNow = (project: ApiProject): void => {
  void mutate(async () => {
    await api('POST', '/inject', { projectId: project.id, force: true });
    notify(t('notice.applied'));
  });
};

/* --------------------------------- render -------------------------------- */

const caption = (text: string, count?: number): HTMLElement => {
  const row = el('div', 'caption-row');
  row.append(el('span', 'caption', text));
  if (count !== undefined) row.append(el('span', 'count', String(count)));
  return row;
};

const ruleCount = (count: number): string => t('count.rule', { count });

const ruleExcerpt = (text: string, max = 80): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const relativeTime = (at: number): string => {
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 45) return t('time.now');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('time.minutes', { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t('time.hours', { count: hours });
  const days = Math.round(hours / 24);
  return t('time.days', { count: days });
};

const scopeLine = (set: ApiRuleSet): string => {
  const rules = ruleCount(set.rules.length);
  const base = set.scope === 'private'
    ? t('scope.summaryPrivate', { rules })
    : t('scope.summaryGlobal', { rules });
  return set.agent.length === 0 ? base : `${base} · ${t('scope.agents', { agents: set.agent.join(', ') })}`;
};

/**
 * A rule's empty agent picker means "inherit the set", not "every agent". When
 * the set is scoped the label names what the rule inherits.
 */
const inheritsSetAgents = (set: ApiRuleSet): { empty: string; helper: string } => ({
  empty: set.agent.length === 0
    ? t('form.ruleAgentInherit')
    : t('form.ruleAgentInheritSet', { agents: set.agent.join(', ') }),
  helper: t('form.ruleAgentHelper'),
});

const renderHeader = (): HTMLElement => {
  const header = el('header', 'top');
  const identity = el('div', 'top-id');
  identity.append(el('h1', 'top-title', t('app.title')));
  const project = currentProject();
  const sub = el('p', 'top-sub');
  if (project) {
    sub.append(el('span', '', project.name));
    sub.append(el('span', 'sep', '·'));
    const path = el('code', 'top-path', project.rootDirectory);
    path.title = project.rootDirectory;
    sub.append(path);
  } else {
    sub.append(el('span', '', t('header.subtitle')));
  }
  identity.append(sub);
  header.append(identity);

  if (state.boot) {
    const tabs = el('div', 'top-tabs');
    tabs.append(control(mountTabs, {
      items: [
        { id: 'sets', label: t('tabs.sets'), count: state.boot.sets.length },
        { id: 'project', label: t('tabs.project') },
      ],
      activeId: state.tab,
      trackBackground: true,
      onChange: (id: string) => {
        state.tab = id as TabId;
        state.confirm = '';
        render();
      },
    }));
    header.append(tabs);
  }

  const actions = el('div', 'top-actions');
  actions.append(control(mountButton, {
    label: state.busy ? t('header.working') : t('header.refresh'),
    size: 'sm',
    variant: 'ghost',
    disabled: state.busy,
    onClick: () => void run(syncThenLoad),
  }));
  if (currentProject()) {
    const moreWrap = el('div', 'more-wrap');
    const more = controlHandle(mountButton, {
      label: t('header.more'),
      size: 'sm',
      variant: 'ghost',
      onClick: () => {
        state.moreOpen = !state.moreOpen;
        if (state.moreOpen) state.moreWorktreesOpen = false;
        render();
      },
    });
    more.node.setAttribute('aria-haspopup', 'dialog');
    more.node.setAttribute('aria-expanded', state.moreOpen ? 'true' : 'false');
    moreWrap.append(more.node);
    if (state.moreOpen) moreWrap.append(renderMore());
    actions.append(moreWrap);
  }
  header.append(actions);
  return header;
};

const renderMore = (): HTMLElement => {
  const panel = el('div', 'more-popover');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', t('more.directories'));
  const project = currentProject();
  if (!project) return panel;
  const head = el('div', 'more-head');
  head.append(el('span', 'more-title', t('more.directories')));
  head.append(el('span', 'more-count', String(project.directories.length)));
  panel.append(head);

  const copyIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15V5a2 2 0 0 1 2-2h10"></path></svg>';
  const dirRow = (entry: { directory: string; kind: string }): HTMLElement => {
    const row = el('button', 'more-dir');
    row.type = 'button';
    row.title = t('more.copyPath');
    row.setAttribute('aria-label', `${t('more.copyPath')}: ${entry.directory}`);
    const text = el('span', 'more-dir-text');
    const title = el('span', 'more-dir-title');
    const name = entry.kind === 'root'
      ? project.name
      : (entry.directory.split('/').filter(Boolean).pop() ?? entry.directory);
    title.append(el('span', 'more-dir-name', name));
    title.append(el('span', 'more-dir-kind', entry.kind === 'root' ? t('more.kindRoot') : t('more.kindWorktree')));
    text.append(title);
    text.append(el('code', 'more-dir-path', entry.directory));
    row.append(text);
    const icon = el('span', 'more-copy');
    icon.innerHTML = copyIcon;
    row.append(icon);
    row.addEventListener('click', () => {
      void host.writeClipboard(entry.directory)
        .then(() => notify(t('more.copied')))
        .catch(() => notify(t('more.copyFailed'), 'error'));
    });
    return row;
  };

  const roots = project.directories.filter((entry) => entry.kind === 'root');
  const worktrees = project.directories.filter((entry) => entry.kind !== 'root');
  const list = el('div', 'more-dirs');
  for (const entry of roots) list.append(dirRow(entry));
  panel.append(list);

  if (worktrees.length > 0) {
    const group = el('button', 'more-group');
    group.type = 'button';
    group.setAttribute('aria-expanded', state.moreWorktreesOpen ? 'true' : 'false');
    group.append(el('span', 'more-group-label', t('more.worktrees')));
    group.append(el('span', 'more-group-count', String(worktrees.length)));
    group.append(el('span', 'more-chevron', '›'));
    group.addEventListener('click', () => {
      state.moreWorktreesOpen = !state.moreWorktreesOpen;
      render();
    });
    panel.append(group);
    if (state.moreWorktreesOpen) {
      const children = el('div', 'more-dirs more-dirs-nested');
      for (const entry of worktrees) children.append(dirRow(entry));
      panel.append(children);
    }
  }
  return panel;
};

const renderBanners = (): HTMLElement | null => {
  const fileErrors = state.boot?.fileErrors ?? [];
  if (!state.serviceError && fileErrors.length === 0) return null;
  const list = el('div', 'banners');
  if (state.serviceError) {
    list.append(control(mountBanner, {
      tone: 'error',
      title: t('error.didNotWork'),
      body: state.serviceError,
      action: {
        label: t('actions.dismiss'),
        onClick: () => {
          state.serviceError = '';
          render();
        },
      },
    }));
  }
  for (const error of fileErrors) {
    list.append(control(mountBanner, {
      tone: 'warning',
      title: t('error.rulesFileNotApplied'),
      body: `${error.file}: ${error.message}`,
    }));
  }
  return list;
};

const renderConfirm = (text: string, onConfirm: () => void, label = 'Delete'): HTMLElement => {
  const box = el('div', 'confirm');
  box.append(el('p', 'confirm-text', text));
  const actions = el('div', 'form-actions');
  actions.append(control(mountButton, {
    label,
    size: 'sm',
    variant: 'destructive',
    onClick: onConfirm,
  }));
  actions.append(control(mountButton, {
    label: t('actions.cancel'),
    size: 'sm',
    variant: 'secondary',
    onClick: () => {
      state.confirm = '';
      render();
    },
  }));
  box.append(actions);
  return box;
};

/* ------------------------------ rule sets tab ----------------------------- */

/** Open the create form on a fresh agent draft and fetch the picker's list. */
const openNewSetForm = (): void => {
  state.newSetOpen = true;
  state.agentOpen = null;
  state.serviceError = '';
  draft.newSetAgent = '';
  void loadAgents('new');
  render();
};

const renderNewSetForm = (): HTMLElement => {
  const boot = state.boot!;
  const form = el('div', 'surface form');
  const agentsValid = (): boolean => typedAgents(draft.newSetAgent) !== null;
  let createButton: Handle<any> | null = null;
  const refreshCreate = (): void => createButton?.update({
    disabled: !draft.newSetName.trim() || !agentsValid(),
  });
  form.append(control(mountTextField, {
    label: t('form.name'),
    value: draft.newSetName,
    placeholder: t('form.namePlaceholder'),
    onChange: (value: string) => {
      draft.newSetName = value;
      refreshCreate();
    },
  }));
  const scopeOptions = [
    { id: 'global', label: t('scope.global') },
    ...(boot.currentProject
      ? [{ id: 'private', label: t('scope.privateTo', { name: boot.currentProject.name }) }]
      : []),
  ];
  if (draft.newSetScope === 'private' && !boot.currentProject) draft.newSetScope = 'global';
  const scopeSelect = controlHandle(mountSelect, {
    label: t('form.scope'),
    value: draft.newSetScope,
    options: scopeOptions,
    onChange: (value: string) => {
      draft.newSetScope = value === 'private' ? 'private' : 'global';
      scopeSelect.handle.update({ value: draft.newSetScope });
    },
  });
  form.append(scopeSelect.node);
  // Same picker as the edit form: the draft is the only difference.
  form.append(renderAgentField('new', 'newSetAgent', refreshCreate));
  const actions = el('div', 'form-actions');
  const create = controlHandle(mountButton, {
    label: t('actions.create'),
    size: 'sm',
    disabled: !draft.newSetName.trim() || !agentsValid(),
    onClick: () => createSet(draft.newSetScope === 'private' ? boot.currentProject?.id ?? null : null),
  });
  createButton = create.handle;
  actions.append(create.node);
  actions.append(control(mountButton, {
    label: t('actions.cancel'),
    size: 'sm',
    variant: 'secondary',
    onClick: () => {
      state.newSetOpen = false;
      state.agentOpen = null;
      render();
    },
  }));
  form.append(actions);
  return form;
};

const renderSetsTab = (): HTMLElement => {
  const boot = state.boot!;
  const layout = el('div', 'set-layout');
  const rail = el('aside', 'rail');
  const railHead = el('div', 'rail-head');
  railHead.append(caption(t('sets.title'), boot.sets.length));
  railHead.append(el('div', 'spacer'));
  railHead.append(control(mountButton, {
    label: state.newSetOpen ? t('actions.cancel') : t('sets.new'),
    size: 'sm',
    variant: state.newSetOpen ? 'secondary' : 'default',
    onClick: () => {
      if (state.newSetOpen) {
        state.newSetOpen = false;
        state.agentOpen = null;
        state.serviceError = '';
        render();
        return;
      }
      openNewSetForm();
    },
  }));
  rail.append(railHead);
  if (state.newSetOpen) rail.append(renderNewSetForm());
  const list = el('div', 'rail-list');
  list.append(control(mountList, {
    items: boot.sets.map((set) => ({
      id: set.id,
      title: set.name,
      subtitle: [
        set.scope === 'private' ? t('scope.privateProject') : t('scope.globalEveryProject'),
        ...(set.agent.length === 0 ? [] : [t('scope.agents', { agents: set.agent.join(', ') })]),
      ].join(' · '),
      meta: ruleCount(set.rules.length),
    })),
    selectedId: state.selectedSetId,
    onSelect: selectSet,
    emptyText: t('sets.empty'),
    ariaLabel: t('sets.title'),
  }));

  rail.append(list);
  layout.append(rail);
  layout.append(renderSetDetail());
  return layout;
};

const AGENT_SOURCE_KEYS: Record<ApiAgentSource, Parameters<typeof t>[0]> = {
  builtin: 'form.agentSource.builtin',
  user: 'form.agentSource.user',
  project: 'form.agentSource.project',
  used: 'form.agentSource.used',
};

/**
 * Chips plus a checkbox list. The draft stays a comma-joined string, so the
 * save path and its validation are unchanged. A name the endpoint did not list
 * can still be typed: the picker adds it as `used`, because an agent that is
 * not declared anywhere must remain scopeable.
 *
 * `key` identifies the form holding the field (a set id, or `new` for the
 * create form) so only one popover can be open at a time. `draftKey` picks the
 * draft string to read and write; `refresh` re-evaluates that form's submit
 * button after every change. `inherit` swaps the empty state's copy for a form
 * whose blank value means "follow something else".
 */
const renderAgentField = (
  key: string,
  draftKey: 'setAgent' | 'newSetAgent' | 'newRuleAgent' | 'editRuleAgent',
  refresh: () => void,
  inherit?: { empty: string; helper: string },
): HTMLElement => {
  const field = el('div', 'agent-field');
  const label = el('span', 'agent-label', t('form.agent'));
  label.id = `agent-label-${key}`;
  const picker = el('div', 'agent-control');
  picker.tabIndex = 0;
  picker.setAttribute('role', 'group');
  picker.setAttribute('aria-labelledby', label.id);
  picker.setAttribute('aria-haspopup', 'dialog');
  picker.setAttribute('aria-expanded', state.agentOpen === key ? 'true' : 'false');
  picker.dataset.open = state.agentOpen === key ? 'true' : 'false';
  const chips = el('div', 'agent-chips');
  const chevron = el('span', 'agent-chevron', '⌄');
  chevron.setAttribute('aria-hidden', 'true');
  picker.append(chips, chevron);
  const error = el('p', 'agent-error');
  error.hidden = true;
  error.setAttribute('role', 'alert');
  const helper = el('p', 'agent-help', state.agentsLoading
    ? t('form.agentLoading')
    : state.agentsFailed ? t('form.agentFallback') : inherit?.helper ?? t('form.agentHelper'));

  const selected = (): string[] => typedAgents(draft[draftKey]) ?? [];
  let search: HTMLInputElement | null = null;
  let paintList = (): void => undefined;

  const write = (names: string[], repaint = false): void => {
    draft[draftKey] = names.join(', ');
    paintChips();
    error.hidden = true;
    refresh();
    if (repaint) paintList();
  };
  const paintChips = (): void => {
    const current = selected();
    chips.replaceChildren();
    if (current.length === 0) {
      chips.append(el('span', 'agent-placeholder', inherit?.empty ?? t('form.agentPlaceholder')));
      return;
    }
    for (const name of current) {
      const chip = el('span', 'agent-chip');
      chip.append(el('span', 'agent-chip-name', name));
      const remove = el('button', 'agent-chip-x');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', t('form.agentRemove', { name }));
      remove.addEventListener('click', (event) => {
        event.stopPropagation();
        write(selected().filter((entry) => entry !== name));
      });
      chip.append(remove);
      chips.append(chip);
    }
  };
  paintChips();

  const open = (): void => {
    if (state.agentOpen === key) return;
    state.agentOpen = key;
    state.agentQuery = '';
    render();
  };
  const close = (): void => {
    if (state.agentOpen !== key) return;
    state.agentOpen = null;
    render();
  };
  picker.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('.agent-chip-x')) return;
    if (state.agentOpen === key) close();
    else open();
  });
  picker.addEventListener('keydown', (event) => {
    if (event.target !== picker) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (state.agentOpen === key) close();
      else open();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      open();
    }
  });

  field.append(label, picker);

  if (state.agentOpen === key) {
    const popover = el('div', 'agent-popover');
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', t('form.agent'));
    search = el('input', 'agent-search');
    search.type = 'text';
    search.value = state.agentQuery;
    search.spellcheck = false;
    search.autocomplete = 'off';
    search.placeholder = t('form.agentSearch');
    search.setAttribute('aria-label', t('form.agentSearch'));
    const list = el('div', 'agent-list');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', t('form.agent'));
    popover.append(search, list, el('p', 'agent-hint', t('form.agentEnter')));

    const choices = (): ApiAgent[] => {
      const current = selected();
      const known: ApiAgent[] = state.agents ?? [
        ...BUILTIN_AGENTS.map((agent) => ({ name: agent.name, mode: agent.mode, source: 'builtin' as const })),
        ...current.map((name) => ({ name, source: 'used' as const })),
      ];
      const seen = new Set(known.map((agent) => agent.name));
      return [
        ...known,
        ...current.filter((name) => !seen.has(name)).map((name) => ({ name, source: 'used' as const })),
      ];
    };

    paintList = (): void => {
      const query = state.agentQuery.trim().toLowerCase();
      const current = choices();
      const visible = query ? current.filter((agent) => agent.name.toLowerCase().includes(query)) : current;
      list.replaceChildren();
      if (visible.length === 0) {
        list.append(el('p', 'agent-empty', t('form.agentNoMatch')));
        return;
      }
      for (const agent of visible) {
        const row = el('div', 'agent-row');
        let box: Handle<any> | null = null;
        const mounted = controlHandle(mountCheckbox, {
          label: agent.name,
          description: t(AGENT_SOURCE_KEYS[agent.source]),
          checked: selected().includes(agent.name),
          onChange: (checked: boolean) => {
            const names = selected();
            write(checked
              ? [...names, agent.name]
              : names.filter((name) => name !== agent.name));
            box?.update({ checked });
          },
        });
        box = mounted.handle;
        row.append(mounted.node);
        if (agent.hidden) row.append(el('span', 'agent-hidden', t('form.agentHidden')));
        list.append(row);
      }
    };

    search.addEventListener('input', () => {
      state.agentQuery = search?.value ?? '';
      paintList();
    });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        const first = list.querySelector<HTMLElement>('[role="checkbox"]');
        if (first) {
          event.preventDefault();
          first.focus();
        }
        return;
      }
      if (event.key !== 'Enter') return;
      event.preventDefault();
      const name = (search?.value ?? '').trim();
      if (!name) return;
      if (!AGENT_NAME_PATTERN.test(name)) {
        error.textContent = t('form.agentInvalid');
        error.hidden = false;
        return;
      }
      if (!selected().includes(name)) write([...selected(), name], true);
      state.agentQuery = '';
      if (search) search.value = '';
      paintList();
      search?.focus();
    });
    paintList();
    field.append(popover);
    queueMicrotask(() => search?.focus());
  }

  field.append(error, helper);
  return field;
};

const renderSetForm = (set: ApiRuleSet): HTMLElement => {
  const form = el('div', 'surface form');
  let saveButton: Handle<any> | null = null;
  const agentsValid = (): boolean => typedAgents(draft.setAgent) !== null;
  const refreshSave = (): void => saveButton?.update({ disabled: !draft.setName.trim() || !agentsValid() });
  form.append(control(mountTextField, {
    label: t('form.name'),
    value: draft.setName,
    onChange: (value: string) => {
      draft.setName = value;
      refreshSave();
    },
    error: draft.setName.trim() ? undefined : t('form.nameRequired'),
  }));
  form.append(control(mountTextField, {
    label: t('form.description'),
    value: draft.setDescription,
    placeholder: t('form.descriptionPlaceholder'),
    onChange: (value: string) => {
      draft.setDescription = value;
    },
  }));
  // The whole set shares one agent scope: a rule has none of its own. The
  // picker writes the same comma-joined string the text field used to.
  form.append(renderAgentField(set.id, 'setAgent', refreshSave));
  const actions = el('div', 'form-actions');
  const save = controlHandle(mountButton, {
    label: t('actions.save'),
    size: 'sm',
    disabled: !draft.setName.trim() || !agentsValid(),
    onClick: () => saveSet(set),
  });
  saveButton = save.handle;
  actions.append(save.node);
  actions.append(control(mountButton, {
    label: t('actions.cancel'),
    size: 'sm',
    variant: 'secondary',
    onClick: () => {
      state.detailsOpen = false;
      state.agentOpen = null;
      syncDraftsFromSet(set);
      render();
    },
  }));
  form.append(actions);
  return form;
};

const renderRuleRow = (set: ApiRuleSet, rule: ApiRule, index: number): HTMLElement => {
  const row = el('article', rule.enabled ? 'rule' : 'rule rule-off');
  const line = el('div', 'rule-line');
  const typeLabel = el('span', 'type', typeName(rule.type));
  typeLabel.dataset.type = rule.type;
  line.append(typeLabel);
  line.append(el('span', 'rule-text', rule.text));
  // The set's own scope is shown in the rail and the detail line, so this badge
  // only marks the exception: this rule reaches fewer agents than its set.
  if (rule.agent.length > 0) {
    line.append(el('span', 'rule-agent', t('rules.agentOverride', { agents: rule.agent.join(', ') })));
  }

  const tools = el('div', 'rule-tools');
  const toggle = controlHandle(mountSwitch, {
    label: '',
    checked: rule.enabled,
    onChange: (checked: boolean) => toggleRule(rule, checked),
  });
  labelled(toggle.node, rule.enabled ? t('rules.disable') : t('rules.enable'));
  tools.append(toggle.node);
  const moves = el('div', 'row-move');
  moves.append(labelled(control(mountButton, {
    label: '↑',
    size: 'xs',
    variant: 'ghost',
    disabled: index === 0,
    onClick: () => moveRule(set, index, -1),
  }), t('rules.moveUp')));
  moves.append(labelled(control(mountButton, {
    label: '↓',
    size: 'xs',
    variant: 'ghost',
    disabled: index === set.rules.length - 1,
    onClick: () => moveRule(set, index, 1),
  }), t('rules.moveDown')));
  tools.append(moves);
  tools.append(control(mountMenu, {
    label: t('header.more'),
    size: 'xs',
    variant: 'ghost',
    items: [
      { id: 'edit', label: t('rules.edit') },
      { id: 'delete', label: t('rules.delete'), destructive: true },
    ],
    onSelect: (id: string) => {
      if (id === 'edit') startEditRule(rule);
      if (id === 'delete') {
        state.confirm = `rule:${rule.id}`;
        render();
      }
    },
  }));
  line.append(tools);
  row.append(line);
  return row;
};

const renderRuleEditor = (set: ApiRuleSet, rule: ApiRule): HTMLElement => {
  const box = el('div', 'surface editor');
  let saveButton: Handle<any> | null = null;
  const agentsValid = (): boolean => typedAgents(draft.editRuleAgent) !== null;
  const refreshSave = (): void => saveButton?.update({
    disabled: !draft.editRuleText.trim() || !agentsValid(),
  });
  const fields = el('div', 'editor-fields');
  const typeWrap = el('div', 'editor-type');
  const editTypeSelect = controlHandle(mountSelect, {
    label: t('form.type'),
    value: draft.editType,
    options: RULE_TYPES.map((type) => ({
      id: type,
      label: typeName(type),
      hint: typeHint(type),
    })),
    onChange: (value: string) => {
      draft.editType = value as RuleType;
      editTypeSelect.handle.update({ value: draft.editType });
    },
  });
  typeWrap.append(editTypeSelect.node);
  fields.append(typeWrap);
  box.append(fields);
  box.append(control(mountTextField, {
    label: t('form.rule'),
    value: draft.editRuleText,
    multiline: true,
    rows: 3,
    helper: t('form.ruleHelper'),
    onChange: (value: string) => {
      draft.editRuleText = value;
      refreshSave();
    },
  }));
  box.append(renderAgentField(rule.id, 'editRuleAgent', refreshSave, inheritsSetAgents(set)));
  const actions = el('div', 'form-actions');
  const save = controlHandle(mountButton, {
    label: t('actions.saveRule'),
    size: 'sm',
    disabled: !draft.editRuleText.trim() || !agentsValid(),
    onClick: () => saveRule(rule),
  });
  saveButton = save.handle;
  actions.append(save.node);
  actions.append(control(mountButton, {
    label: t('actions.cancel'),
    size: 'sm',
    variant: 'secondary',
    onClick: () => {
      state.editingRuleId = null;
      state.agentOpen = null;
      render();
    },
  }));
  box.append(actions);
  return box;
};

const renderAddRule = (set: ApiRuleSet): HTMLElement => {
  const form = el('div', 'surface editor');
  const fields = el('div', 'editor-fields');
  const typeWrap = el('div', 'editor-type');
  const newRuleTypeSelect = controlHandle(mountSelect, {
    label: t('form.type'),
    value: draft.newRuleType,
    options: RULE_TYPES.map((type) => ({
      id: type,
      label: typeName(type),
      hint: typeHint(type),
    })),
    onChange: (value: string) => {
      draft.newRuleType = value as RuleType;
      newRuleTypeSelect.handle.update({ value: draft.newRuleType });
    },
  });
  typeWrap.append(newRuleTypeSelect.node);
  fields.append(typeWrap);
  let addButton: Handle<any> | null = null;
  const agentsValid = (): boolean => typedAgents(draft.newRuleAgent) !== null;
  const refreshAdd = (): void => addButton?.update({
    disabled: !draft.newRuleText.trim() || !agentsValid(),
  });
  form.append(fields);
  form.append(control(mountTextField, {
    label: t('form.rule'),
    value: draft.newRuleText,
    multiline: true,
    rows: 3,
    helper: t('form.ruleHelper'),
    onChange: (value: string) => {
      draft.newRuleText = value;
      refreshAdd();
    },
  }));
  form.append(renderAgentField(`add:${set.id}`, 'newRuleAgent', refreshAdd, inheritsSetAgents(set)));
  const actions = el('div', 'form-actions');
  const add = controlHandle(mountButton, {
    label: t('actions.addRule'),
    size: 'sm',
    disabled: !draft.newRuleText.trim() || !agentsValid(),
    onClick: () => addRule(set),
  });
  addButton = add.handle;
  actions.append(add.node);
  actions.append(control(mountButton, {
    label: t('actions.cancel'),
    size: 'sm',
    variant: 'secondary',
    onClick: () => {
      state.addingRule = false;
      state.agentOpen = null;
      draft.newRuleAgent = '';
      render();
    },
  }));
  form.append(actions);
  return form;
};

const renderRulesSection = (set: ApiRuleSet): HTMLElement => {
  const section = el('section', 'rules-section');
  const head = el('div', 'section-head');
  head.append(caption(t('rules.title'), set.rules.length));
  head.append(el('div', 'spacer'));
  section.append(head);

  if (state.confirm.startsWith('rule:')) {
    const rule = set.rules.find((entry) => `rule:${entry.id}` === state.confirm);
    if (rule) {
      section.append(renderConfirm(t('rules.deleteConfirm', { text: ruleExcerpt(rule.text) }), () => deleteRule(rule)));
    }
  }

  if (set.rules.length === 0) {
    section.append(control(mountEmpty, {
      title: t('rules.emptyTitle'),
      body: t('rules.emptyBody'),
    }));
  }

  for (const [index, rule] of set.rules.entries()) {
    if (state.editingRuleId === rule.id) section.append(renderRuleEditor(set, rule));
    else section.append(renderRuleRow(set, rule, index));
  }

  if (state.addingRule) {
    section.append(renderAddRule(set));
  } else {
    const slot = el('button', 'add-slot');
    slot.type = 'button';
    slot.textContent = t('rules.addSlot');
    slot.addEventListener('click', () => {
      openAddRule(set);
    });
    section.append(slot);
  }
  return section;
};

const renderSetDetail = (): HTMLElement => {
  const detail = el('div', 'detail');
  const set = selectedSet();
  if (!set) {
    detail.append(control(mountEmpty, {
      title: state.boot?.sets.length ? t('sets.select') : t('sets.empty'),
      body: t('sets.emptyBody'),
      action: {
        label: t('actions.newRuleSet'),
        onClick: () => {
          openNewSetForm();
        },
      },
    }));
    return detail;
  }

  const head = el('div', 'detail-head');
  const title = el('div', 'detail-title');
  title.append(el('h2', 'detail-name', set.name));
  title.append(el('p', 'detail-meta', scopeLine(set)));
  if (set.description.trim()) title.append(el('p', 'detail-desc', set.description));
  head.append(title);
  head.append(el('div', 'spacer'));
  const actions = el('div', 'detail-actions');
  actions.append(control(mountButton, {
    label: t('actions.edit'),
    size: 'sm',
    variant: 'ghost',
    onClick: () => {
      state.detailsOpen = true;
      state.agentOpen = null;
      syncDraftsFromSet(set);
      void loadAgents(set.id);
      render();
    },
  }));
  const remove = control(mountButton, {
    label: t('actions.delete'),
    size: 'sm',
    variant: 'ghost',
    onClick: () => {
      state.confirm = `set:${set.id}`;
      state.detailsOpen = false;
      render();
    },
  });
  remove.classList.add('danger-action');
  actions.append(remove);
  head.append(actions);
  detail.append(head);

  if (state.detailsOpen) detail.append(renderSetForm(set));
  if (state.confirm === `set:${set.id}`) {
    detail.append(renderConfirm(
      t('sets.deleteConfirm', { name: set.name }),
      () => deleteSet(set),
    ));
  }
  detail.append(renderRulesSection(set));
  return detail;
};

/* ------------------------------- project tab ------------------------------ */

const renderPrivate = (project: ApiProject): HTMLElement => {
  const section = el('section', 'project-section');
  const head = el('div', 'section-head');
  head.append(caption(t('project.privateTitle'), project.privateSets.length || undefined));
  section.append(head);
  project.privateSets.forEach((set, index) => {
    const row = el('div', 'link-row');
    const main = el('div', 'link-main');
    main.append(
      el('span', 'link-name', set.name),
      el('span', 'muted', ruleCount(set.rules.length)),
      // Same agent scope the Sets rail and the set detail show: without it a set
      // that reaches only some agents reads like any other private set.
      ...(set.agent.length === 0
        ? []
        : [el('span', 'muted', t('scope.agents', { agents: set.agent.join(', ') }))]),
    );
    row.append(main);
    if (project.privateSets.length > 1) {
      const moves = el('div', 'row-move');
      moves.append(labelled(control(mountButton, {
        label: '↑',
        size: 'xs',
        variant: 'ghost',
        disabled: index === 0,
        onClick: () => movePrivateSet(project, index, -1),
      }), t('project.moveUp')));
      moves.append(labelled(control(mountButton, {
        label: '↓',
        size: 'xs',
        variant: 'ghost',
        disabled: index === project.privateSets.length - 1,
        onClick: () => movePrivateSet(project, index, 1),
      }), t('project.moveDown')));
      row.append(moves);
    }
    row.append(control(mountButton, {
      label: t('actions.open'),
      size: 'sm',
      variant: 'secondary',
      onClick: () => {
        state.tab = 'sets';
        selectSet(set.id);
      },
    }));
    section.append(row);
  });

  if (state.privateOpen) {
    const form = el('div', 'surface form');
    let privateButton: Handle<any> | null = null;
    const refreshPrivate = (): void => privateButton?.update({ disabled: !draft.privateSetName.trim() });
    form.append(control(mountTextField, {
      label: t('form.name'),
      value: draft.privateSetName,
      placeholder: t('form.privateNamePlaceholder'),
      onChange: (value: string) => {
        draft.privateSetName = value;
        refreshPrivate();
      },
    }));
    const actions = el('div', 'form-actions');
    const createPrivate = controlHandle(mountButton, {
      label: t('actions.create'),
      size: 'sm',
      disabled: !draft.privateSetName.trim(),
      onClick: () => createPrivateSet(project),
    });
    privateButton = createPrivate.handle;
    actions.append(createPrivate.node);
    actions.append(control(mountButton, {
      label: t('actions.cancel'),
      size: 'sm',
      variant: 'secondary',
      onClick: () => {
        state.privateOpen = false;
        render();
      },
    }));
    form.append(actions);
    section.append(form);
  } else {
    const slot = el('button', 'add-slot');
    slot.type = 'button';
    slot.textContent = t('project.privateCreate');
    slot.addEventListener('click', () => {
      state.privateOpen = true;
      render();
    });
    section.append(slot);
  }
  return section;
};

const droppedBanner = (dropped: ApiDroppedRule[]): HTMLElement => {
  // Drops can come from two compositions (global, then project), so each entry
  // names its own set: the same rule text may be dropped from either part.
  const texts = dropped.slice(0, 6).map((entry) => t('project.droppedRule', {
    set: entry.ruleSetName,
    text: ruleExcerpt(entry.text),
  }));
  const more = dropped.length > texts.length
    ? t('count.more', { count: dropped.length - texts.length })
    : '';
  return control(mountBanner, {
    tone: 'warning',
    title: t('project.droppedTitle', { count: dropped.length }),
    body: t('project.droppedBody', { texts: texts.join(' · '), more }),
  });
};

/** One composed text: how much of the budget it spends, what it lost, and the text. */
const previewBody = (entry: ApiPreviewText): HTMLElement[] => {
  // A text joined from two compositions spends two budgets, so no single cap
  // covers its length: the label names each part's own cap instead.
  const parts = entry.parts ?? [];
  const split = parts.length > 1 ? parts : null;
  const spent = split
    ? Math.max(...split.map((part) => (part.chars / part.budget) * 100))
    : (entry.chars / entry.budget) * 100;
  const nodes = [control(mountProgress, {
    value: Math.min(100, spent),
    tone: entry.dropped.length > 0 ? 'warning' : 'success',
    label: split
      ? t('project.progressSplit', {
          global: (split.find((part) => part.scope === 'global')?.chars ?? 0).toLocaleString(),
          project: (split.find((part) => part.scope === 'private')?.chars ?? 0).toLocaleString(),
          budget: entry.budget.toLocaleString(),
          kept: entry.kept,
        })
      : t('project.progress', {
          chars: entry.chars.toLocaleString(),
          budget: entry.budget.toLocaleString(),
          kept: entry.kept,
        }),
  })];
  if (entry.dropped.length > 0) nodes.push(droppedBanner(entry.dropped));
  if (entry.chars > 0) nodes.push(el('pre', 'preview', entry.text));
  return nodes;
};

/** An agent-scoped text is injected on its own, so it is shown on its own. */
const renderAgentPreview = (entry: ApiAgentPreview): HTMLElement => {
  const box = el('details', 'agent-preview');
  const summary = el('summary', 'agent-preview-head');
  summary.append(el('span', 'agent-preview-name', entry.agent));
  summary.append(el('span', 'muted', t('project.agentScoped', { rules: ruleCount(entry.kept) })));
  box.append(summary);
  for (const node of previewBody(entry)) box.append(node);
  return box;
};

const renderEffective = (project: ApiProject, boot: ApiBootstrap): HTMLElement => {
  const section = el('section', 'project-section');
  const head = el('div', 'section-head');
  head.append(caption(t('project.effectiveTitle')));
  head.append(el('div', 'spacer'));

  const preview = boot.preview;
  // Global sets reach every project, so they count even with no private set.
  const hasInputs = project.privateSets.length > 0
    || boot.sets.some((set) => set.scope === 'global');
  const dropped = preview?.dropped ?? [];
  const agentPreviews = preview?.agents ?? [];
  const hasText = Boolean(preview && preview.chars > 0);
  const hasAgentText = agentPreviews.some((entry) => entry.chars > 0);

  if (hasText || hasAgentText) {
    head.append(control(mountButton, {
      label: t('project.apply'),
      size: 'sm',
      variant: 'secondary',
      disabled: state.busy,
      onClick: () => applyNow(project),
    }));
  }
  section.append(head);

  if (!preview) {
    section.append(el('p', 'empty-line muted', t('project.nothing')));
    return section;
  }

  if (hasText) {
    for (const node of previewBody(preview)) section.append(node);
  } else if (!hasAgentText) {
    if (dropped.length > 0) {
      section.append(droppedBanner(dropped));
      return section;
    }
    section.append(el(
      'p',
      'empty-line muted',
      hasInputs
        ? t('project.noEnabled')
        : t('project.noRules'),
    ));
    return section;
  } else {
    // The all-agent text kept nothing, so whatever the budget removed from it
    // is not shown above. Show that text's budget and drops, then say which of
    // the two cases this is: nothing applied, or something applied and was lost.
    if (dropped.length > 0) section.append(...previewBody(preview));
    section.append(el(
      'p',
      'empty-line muted',
      dropped.length > 0
        ? t('project.agentOnlyDropped')
        : t('project.agentOnly'),
    ));
  }

  for (const entry of agentPreviews) section.append(renderAgentPreview(entry));

  if (project.injections.length > 0) {
    const latest = Math.max(...project.injections.map((injection) => injection.injectedAt));
    const line = el(
      'p',
      'hint last-written',
      t('project.lastWritten', {
        time: relativeTime(latest),
        count: project.injections.length,
      }),
    );
    line.title = project.injections
      .map((injection) => `${injection.directory} · ${t('project.chars', { count: injection.chars })}`)
      .join('\n');
    section.append(line);
  } else {
    section.append(el('p', 'hint last-written', t('project.notWritten')));
  }
  return section;
};

const renderProjectTab = (): HTMLElement => {
  const boot = state.boot!;
  const project = currentProject();
  const wrap = el('div', 'detail project');
  if (!project) {
    wrap.append(control(mountEmpty, {
      title: t('project.noProjectTitle'),
      body: t('project.noProjectBody'),
    }));
    return wrap;
  }
  wrap.append(renderEffective(project, boot));
  wrap.append(renderPrivate(project));
  return wrap;
};

const render = (): void => {
  clear();
  const shell = el('div', 'rules');
  shell.append(renderHeader());
  const banners = renderBanners();
  if (banners) shell.append(banners);
  const body = el('div', 'rules-body');

  if (!state.boot) {
    body.append(control(mountEmpty, {
      title: state.busy ? t('empty.loading') : t('empty.unavailableTitle'),
      body: state.serviceError || t('empty.unavailableBody'),
    }));
  } else if (state.tab === 'sets') {
    body.append(renderSetsTab());
  } else {
    body.append(renderProjectTab());
  }
  shell.append(body);
  root.append(shell);
};

const start = async (): Promise<void> => {
  document.addEventListener('pointerdown', (event) => {
    if (!state.moreOpen && !state.agentOpen) return;
    const target = event.target;
    const inside = (selector: string): boolean => target instanceof Element && target.closest(selector) !== null;
    let changed = false;
    if (state.moreOpen && !inside('.more-wrap')) {
      state.moreOpen = false;
      changed = true;
    }
    // The agent popover sits in the field, so pressing inside it must not close it.
    if (state.agentOpen && !inside('.agent-field')) {
      state.agentOpen = null;
      changed = true;
    }
    if (changed) render();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!state.moreOpen && !state.agentOpen) return;
    state.moreOpen = false;
    state.agentOpen = null;
    render();
  });
  host.onReady((context) => {
    applyHostReady(context, document.documentElement);
    setLocale(context.locale || navigator.language);
    state.directory = context.directory;
    render();
    void run(async () => {
      await syncThenLoad();
    });
  });

  host.onDirectory((directory) => {
    if (directory === state.directory) return;
    state.directory = directory;
    state.editingRuleId = null;
    state.confirm = '';
    state.detailsOpen = false;
    state.addingRule = false;
    state.privateOpen = false;
    state.agentOpen = null;
    void run(async () => {
      await syncThenLoad();
    });
  });

  void host.onProjects((snapshot) => {
    if (!workspace.loaded) return;
    workspace.projects = snapshot.projects;
    scheduleWorkspaceSync();
  }).catch(() => undefined);

  render();
};

void start();
