// Panel copy in the languages this extension ships. The host reports the
// active OpenChamber locale; anything that is not Chinese reads as English.
// Markdown, YAML and the injected instruction text stay in English: they are
// data, not interface.

import type { RuleType } from '../shared.ts';

export type Locale = 'en' | 'zh';
export type Params = Record<string, string | number>;
export type MessageKey = keyof typeof en;

const en = {
  'app.title': 'Rules',
  'header.subtitle': 'Project rules, shared by every session in a directory.',
  'header.refresh': 'Refresh',
  'header.working': 'Working…',
  'header.more': 'More',
  'more.directories': 'Project directories',
  'more.kindRoot': 'Root',
  'more.kindWorktree': 'Worktree',
  'more.copyPath': 'Copy path',
  'more.copied': 'Path copied.',
  'more.copyFailed': 'Could not copy the path.',
  'more.worktrees': 'Worktrees',
  'tabs.sets': 'Rule sets',
  'tabs.project': 'This project',

  'actions.cancel': 'Cancel',
  'actions.create': 'Create',
  'actions.save': 'Save',
  'actions.edit': 'Edit',
  'actions.delete': 'Delete',
  'actions.dismiss': 'Dismiss',
  'actions.open': 'Open',
  'actions.addRule': 'Add rule',
  'actions.saveRule': 'Save rule',
  'actions.newRuleSet': 'New rule set',

  'notice.setCreated': 'Rule set created.',
  'notice.setSaved': 'Rule set saved.',
  'notice.setDeleted': 'Rule set deleted.',
  'notice.ruleAdded': 'Rule added.',
  'notice.ruleSaved': 'Rule saved.',
  'notice.ruleDeleted': 'Rule deleted.',
  'notice.privateCreated': 'Private rule set created.',
  'notice.applied': 'Rules applied to this project.',

  'error.serviceHttp': 'The Rules service answered HTTP {status}.',
  'error.unavailable': 'The Rules service is not available. Approve it under Settings → Extensions, then press Refresh.',
  'error.unreachable': 'OpenChamber could not reach the Rules service. Press Refresh to start it again.',
  'error.didNotWork': 'That did not work',
  'error.rulesFileNotApplied': 'A rules file was not applied',
  'error.code.duplicate': 'A private rule set already exists for this project.',
  'error.code.invalid': 'A value violates the data model.',
  'error.code.missingReference': 'Something this change refers to no longer exists.',
  'error.code.filesWriteFailed': 'Saved in memory, but the YAML files could not be written. {detail}',
  'error.code.injectFailed': 'Saved, but the instruction text could not be written. {detail}',
  'error.code.notFound': 'That item no longer exists.',
  'error.code.serviceError': 'The Rules service failed to handle this request.',

  'count.rule': '{count} rule|{count} rules',
  'count.project': '{count} project|{count} projects',
  'count.worktree': '{count} worktree|{count} worktrees',
  'count.directory': '{count} directory|{count} directories',
  'count.more': ' and {count} more',

  'time.now': 'just now',
  'time.minutes': '{count} min ago',
  'time.hours': '{count} h ago',
  'time.days': '{count} d ago',

  'scope.global': 'Global',
  'scope.globalEveryProject': 'Global · every project',
  'scope.privateTo': 'Private to {name}',
  'scope.privateProject': 'Private to this project',
  'scope.summaryPrivate': 'Private to this project · {rules}',
  'scope.summaryGlobal': 'Global · every project · {rules}',
  'scope.agents': 'agents: {agents}',

  'form.name': 'Name',
  'form.scope': 'Scope',
  'form.description': 'Description',
  'form.type': 'Type',
  'form.rule': 'Rule',
  'form.agent': 'Agent scope',
  'form.agentPlaceholder': 'All agents',
  'form.agentHelper': 'Empty means every agent reads it; a name that is not listed can be typed in.',
  'form.agentInvalid': 'Use letters, digits, dot, dash or underscore, starting with a letter or digit.',
  'form.agentSearch': 'Filter agents, or type a name',
  'form.agentEnter': 'Press Enter to add a name that is not listed.',
  'form.agentNoMatch': 'No agent matches.',
  'form.agentRemove': 'Remove {name}',
  'form.agentHidden': 'hidden',
  'form.agentLoading': 'Loading the agent list…',
  'form.agentFallback': 'The agent list could not be read; showing the built-ins and this set\'s own names. A name can still be typed in.',
  'form.agentSource.builtin': 'builtin',
  'form.agentSource.user': 'user',
  'form.agentSource.project': 'project',
  'form.agentSource.used': 'already used',
  'form.nameRequired': 'A name is required.',
  'form.namePlaceholder': 'Team standards',
  'form.descriptionPlaceholder': 'What this set is for',
  'form.privateNamePlaceholder': 'Project rules',
  'form.ruleHelper': 'This text is what the agent reads.',
  'form.ruleAgentInherit': 'Follows the rule set',
  'form.ruleAgentInheritSet': 'Follows the rule set · {agents}',
  'form.ruleAgentHelper': 'Empty follows the rule set\'s agent scope; pick agents to override it for this rule only.',

  'sets.title': 'Rule sets',
  'sets.empty': 'No rule sets yet.',
  'sets.select': 'Select a rule set',
  'sets.emptyBody': 'A private set is read by one project; a global set is read by every project. Start with the rules every project should follow.',
  'sets.new': 'New',
  'sets.deleteConfirm': 'Delete “{name}” and the rules in it? Every project stops reading them.',

  'rules.title': 'Rules',
  'rules.emptyTitle': 'No rules in this set',
  'rules.emptyBody': 'Add the first rule. Required rules are read before the other types.',
  'rules.addSlot': 'Add a rule',
  'rules.enable': 'Enable rule',
  'rules.disable': 'Disable rule',
  'rules.moveUp': 'Move rule up',
  'rules.moveDown': 'Move rule down',
  'rules.edit': 'Edit rule…',
  'rules.delete': 'Delete rule…',
  'rules.deleteConfirm': 'Delete “{text}”?',
  'rules.agentOverride': 'only {agents}',

  'project.privateTitle': 'Private rule sets',
  'project.privateCreate': '+ Create a private set',
  'project.moveUp': 'Move set up',
  'project.moveDown': 'Move set down',
  'project.effectiveTitle': 'Effective instructions',
  'project.apply': 'Apply now',
  'project.nothing': 'Nothing to show.',
  'project.droppedTitle': '{count} rule does not fit the budget|{count} rules do not fit the budget',
  'project.droppedBody': 'Dropped from the Preferred end: {texts}{more}. Shorten or disable rules to make room; Required rules are kept first.',
  'project.droppedRule': '{set}: {text}',
  'project.noEnabled': 'No enabled rules. Turn one on in the sets below.',
  'project.noRules': 'No rules in effect. Add a rule to a global or private set.',
  'project.agentOnly': 'No rules apply to every agent; each text below reaches only its named agents.',
  'project.agentOnlyDropped': 'Every rule for every agent was dropped by the budget; each text below reaches only its named agents.',
  'project.agentScoped': '{rules} · only the named agents read this',
  'project.progress': '{chars} / {budget} characters · {kept} rules kept',
  'project.progressSplit': '{global} global + {project} project characters, each capped at {budget} · {kept} rules kept',
  'project.lastWritten': 'Last written {time} to {count} directory|Last written {time} to {count} directories',
  'project.notWritten': 'Not written yet. Apply now to send this text to the project.',
  'project.chars': '{count} chars',
  'project.directories': 'Directories',
  'project.root': 'root',
  'project.worktree': '{count} worktree|{count} worktrees',
  'project.noProjectTitle': 'No project is open',
  'project.noProjectBody': 'Open a project in OpenChamber to give its sessions rules. Rules are injected for the project directory, so every session in it reads them.',


  'empty.loading': 'Loading rules…',
  'empty.unavailableTitle': 'Rules are not available yet',
  'empty.unavailableBody': 'Connect to the Rules service from OpenChamber to manage project rules.',

  'type.required': 'Required',
  'type.expected': 'Expected',
  'type.preferred': 'Preferred',
  'type.required.hint': 'must be followed, no exceptions (including prohibitions)',
  'type.expected.hint': 'expected unless there is a reason',
  'type.preferred.hint': 'preferred, not required',
} as const;

const zh: Record<MessageKey, string> = {
  'app.title': '规则',
  'header.subtitle': '项目规则，同一目录下的所有会话共享。',
  'header.refresh': '刷新',
  'header.working': '处理中…',
  'header.more': '更多',
  'more.directories': '项目目录',
  'more.kindRoot': '根目录',
  'more.kindWorktree': '工作树',
  'more.copyPath': '复制路径',
  'more.copied': '已复制路径。',
  'more.copyFailed': '无法复制路径。',
  'more.worktrees': '工作树',
  'tabs.sets': '规则集',
  'tabs.project': '当前项目',

  'actions.cancel': '取消',
  'actions.create': '创建',
  'actions.save': '保存',
  'actions.edit': '编辑',
  'actions.delete': '删除',
  'actions.dismiss': '关闭',
  'actions.open': '打开',
  'actions.addRule': '添加规则',
  'actions.saveRule': '保存规则',
  'actions.newRuleSet': '新建规则集',

  'notice.setCreated': '规则集已创建。',
  'notice.setSaved': '规则集已保存。',
  'notice.setDeleted': '规则集已删除。',
  'notice.ruleAdded': '规则已添加。',
  'notice.ruleSaved': '规则已保存。',
  'notice.ruleDeleted': '规则已删除。',
  'notice.privateCreated': '私有规则集已创建。',
  'notice.applied': '规则已应用到当前项目。',

  'error.serviceHttp': '规则服务返回 HTTP {status}。',
  'error.unavailable': '规则服务不可用。请在“设置 → 扩展”中批准后点击刷新。',
  'error.unreachable': 'OpenChamber 无法连接规则服务，请点击刷新重新启动。',
  'error.didNotWork': '操作未完成',
  'error.rulesFileNotApplied': '规则文件未生效',
  'error.code.duplicate': '当前项目已经有私有规则集。',
  'error.code.invalid': '有字段不符合要求。',
  'error.code.missingReference': '本次修改引用的内容已不存在。',
  'error.code.filesWriteFailed': '更改已保存在内存中，但 YAML 文件写入失败。{detail}',
  'error.code.injectFailed': '更改已保存，但指令文本写入失败。{detail}',
  'error.code.notFound': '该项已不存在。',
  'error.code.serviceError': '规则服务处理请求失败。',

  'count.rule': '{count} 条规则',
  'count.project': '{count} 个项目',
  'count.worktree': '{count} 个工作树',
  'count.directory': '{count} 个目录',
  'count.more': '，另有 {count} 条',

  'time.now': '刚刚',
  'time.minutes': '{count} 分钟前',
  'time.hours': '{count} 小时前',
  'time.days': '{count} 天前',

  'scope.global': '全局',
  'scope.globalEveryProject': '全局 · 所有项目',
  'scope.privateTo': '仅 {name} 使用',
  'scope.privateProject': '仅当前项目使用',
  'scope.summaryPrivate': '仅当前项目使用 · {rules}',
  'scope.summaryGlobal': '全局 · 所有项目 · {rules}',
  'scope.agents': 'agent：{agents}',

  'form.name': '名称',
  'form.scope': '范围',
  'form.description': '描述',
  'form.type': '类型',
  'form.rule': '规则',
  'form.agent': 'agent 范围',
  'form.agentPlaceholder': '所有 agent',
  'form.agentHelper': '空着表示所有 agent 都能读到；列表里没有的名字可以直接输入。',
  'form.agentInvalid': '只能使用字母、数字、点、连字符或下划线，且以字母或数字开头。',
  'form.agentSearch': '筛选 agent，或直接输入名称',
  'form.agentEnter': '列表里没有的名字，按回车添加。',
  'form.agentNoMatch': '没有匹配的 agent。',
  'form.agentRemove': '移除 {name}',
  'form.agentHidden': '隐藏',
  'form.agentLoading': '正在读取 agent 列表…',
  'form.agentFallback': '读不到 agent 列表；先显示内置 agent 和这个规则集已有的名字，仍然可以直接输入。',
  'form.agentSource.builtin': '内置',
  'form.agentSource.user': '用户',
  'form.agentSource.project': '项目',
  'form.agentSource.used': '已在用',
  'form.nameRequired': '必须填写名称。',
  'form.namePlaceholder': '团队规范',
  'form.descriptionPlaceholder': '这个规则集的用途',
  'form.privateNamePlaceholder': '项目规则',
  'form.ruleHelper': '这段文本就是 agent 读到的内容。',
  'form.ruleAgentInherit': '跟随规则集',
  'form.ruleAgentInheritSet': '跟随规则集 · {agents}',
  'form.ruleAgentHelper': '空着表示跟随规则集的 agent 范围；选择 agent 只为这一条规则覆盖。',

  'sets.title': '规则集',
  'sets.empty': '还没有规则集。',
  'sets.select': '选择一个规则集',
  'sets.emptyBody': '私有规则集只供一个项目读取；全局规则集由所有项目读取。先写所有项目都该遵守的规则。',
  'sets.new': '新建',
  'sets.deleteConfirm': '删除“{name}”及其中规则？所有项目将不再读取。',

  'rules.title': '规则',
  'rules.emptyTitle': '这个规则集还没有规则',
  'rules.emptyBody': '添加第一条规则。「必须」会先于其他类型被读取。',
  'rules.addSlot': '添加规则',
  'rules.enable': '启用规则',
  'rules.disable': '停用规则',
  'rules.moveUp': '上移规则',
  'rules.moveDown': '下移规则',
  'rules.edit': '编辑规则…',
  'rules.delete': '删除规则…',
  'rules.deleteConfirm': '删除“{text}”？',
  'rules.agentOverride': '仅 {agents}',

  'project.privateTitle': '私有规则集',
  'project.privateCreate': '+ 创建私有规则集',
  'project.moveUp': '上移规则集',
  'project.moveDown': '下移规则集',
  'project.effectiveTitle': '实际生效的指令',
  'project.apply': '立即应用',
  'project.nothing': '暂无内容。',
  'project.droppedTitle': '{count} 条规则超出预算',
  'project.droppedBody': '从「优先」末尾开始被丢弃：{texts}{more}。精简或停用规则以腾出空间；「必须」会优先保留。',
  'project.droppedRule': '「{set}」：{text}',
  'project.noEnabled': '没有启用的规则。请在下方规则集中启用。',
  'project.noRules': '当前没有生效的规则。请在全局或私有规则集中添加规则。',
  'project.agentOnly': '没有适用于所有 agent 的规则；以下文本只注入到对应的 agent。',
  'project.agentOnlyDropped': '所有 agent 的规则都被预算丢弃；以下文本只注入到对应的 agent。',
  'project.agentScoped': '{rules} · 只注入到指定的 agent',
  'project.progress': '{chars} / {budget} 个字符 · 保留 {kept} 条规则',
  'project.progressSplit': '全局 {global} 个字符 + 项目 {project} 个字符，各自上限 {budget} · 保留 {kept} 条规则',
  'project.lastWritten': '上次写入：{time}，共 {count} 个目录',
  'project.notWritten': '尚未写入。点击“立即应用”把这段文本发送到项目。',
  'project.chars': '{count} 个字符',
  'project.directories': '目录',
  'project.root': '根目录',
  'project.worktree': '{count} 个工作树',
  'project.noProjectTitle': '没有打开的项目',
  'project.noProjectBody': '在 OpenChamber 中打开一个项目，为它的会话提供规则。规则按项目目录注入，因此目录下的每个会话都会读到。',


  'empty.loading': '正在加载规则…',
  'empty.unavailableTitle': '规则尚未就绪',
  'empty.unavailableBody': '请从 OpenChamber 连接规则服务以管理项目规则。',

  'type.required': '必须',
  'type.expected': '应当',
  'type.preferred': '优先',
  'type.required.hint': '必须遵守，没有例外（包括禁止类规则）',
  'type.expected.hint': '默认遵守，例外需有理由',
  'type.preferred.hint': '推荐做法，不强制',
};

const catalogs: Record<Locale, Record<MessageKey, string>> = { en, zh };

export const detectLocale = (value: string | null | undefined): Locale => (
  typeof value === 'string' && value.toLowerCase().startsWith('zh') ? 'zh' : 'en'
);

let locale: Locale = detectLocale(
  typeof navigator === 'undefined' ? undefined : navigator.language,
);

export const setLocale = (value: string | null | undefined): void => {
  locale = detectLocale(value);
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }
};

export const getLocale = (): Locale => locale;

export const t = (key: MessageKey, params?: Params): string => {
  let message = catalogs[locale][key] ?? en[key];
  if (params && 'count' in params) {
    const forms = message.split('|');
    message = Number(params.count) === 1 ? forms[0] : forms[1] ?? forms[0];
  }
  if (!params) return message;
  return message.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = params[name];
    return value === undefined ? `{${name}}` : String(value);
  });
};

export const typeName = (type: RuleType): string => t(`type.${type}` as MessageKey);
export const typeHint = (type: RuleType): string => t(`type.${type}.hint` as MessageKey);
