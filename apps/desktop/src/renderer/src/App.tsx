import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { parseConfirmation, QuestionHistoryCard } from './question-history.tsx';
import { ChatMarkdown } from './markdown.tsx';
import { api, formatCost, formatTokens, setCurrency, setViewedSession, type Database, type Server, type ServerPerm, type Agent, type AgentTemplate, type CardPreview, type ChatEvent, type GitStatusInfo, type Group, type GroupTemplate, type ApprovalMode, type ChangeSummary, type ModelInfo, type NotesInfo, type QuestionAnswers, type Session, type SessionDetail, type Thinking } from './api.ts';
import { ModelPicker } from './picker.tsx';
import { ComposerResize, composerFiles } from './composer.tsx';
import { usePopover } from './interaction.ts';
import { Journal, Settings, Usage } from './pages.tsx';
import { Memory } from './memory.tsx';
import { Extensions } from './extensions.tsx';
import { Onboarding } from './onboarding.tsx';
import { Reminders } from './reminders.tsx';
import { greeting, NO_MEMORY_SUGGESTIONS, SUGGESTIONS } from './brand.tsx';
import { SearchPanel, paintHighlights, type SearchTarget } from './search.tsx';
import { NoteDialog } from './note.tsx';
import { isMac, mod, modDown } from './platform.ts';
import { UpdateCard, UpdateDialog, useUpdate } from './update.tsx';
import { clearRequest, clearSuggestions, endTurnStream, getLive, liveSetters, retainLive, setSuggestions, updateLive, updateTurnContent, useLive, useLiveStatus, useSuggestions, type Turn } from './live.ts';
import { NextSteps } from './next-steps.tsx';
import { CopyButton, RefChips, RenameInput, ResourceChips, loadDraft, loadSent, rememberSent, saveDraft, splitAttachments, withAttachments, type ResourceRef } from './bits.tsx';
import { ApprovalPicker, ChangesDialog, DiffDialog, folderName } from './workspace.tsx';
import { AssistantContent } from './turn-content.tsx';
import { documentHistory } from './document-previews.ts';
import { SessionApproval } from './session-approval.tsx';
import { SessionBoard } from './session-board.tsx';
import { DshImportDialog } from './dsh.tsx';
import { prCache } from './pr-cache.ts';
import { GitChip, GitDialog, ModeToggle, NewWorktreeDialog, QuestionCard, ResourcePickerButton, useFileMentions } from './coding.tsx';
import { OfficePreview } from './office.tsx';
import type { OfficeFile, OfficeInput } from '@kaze/core';
import { FileDrawer, SessionMenu } from './files.tsx';
import { WhatsNew, markSeen, releasesToShow, type Release } from './whatsnew.tsx';
import { ImageStrip, MessageImages, base64Blob, loadPendingImages, prepareImage, savePendingImages, type PendingImage } from './images.tsx';
import { AddServerDialog, EnvBadge, ServerIcon, ServerPermPicker, ServersPage, address } from './servers.tsx';
import { DB_KIND, DatabaseDialog, DbIcon, DbPermPicker, dbAddress } from './databases.tsx';
import { AgentAvatar, AgentDialog, CardExportDialog, CardImportDialog } from './agents.tsx';
import { turnFace } from './chibi.tsx';
import { SoraApprovalFrame, SoraCompanion } from './sora.tsx';
import { PrismCat, PrismVial, resolvePrismCatState } from './prism.tsx';
import { useUi } from './theme.tsx';
import { Rail, type RailView } from './rail.tsx';
import { TodosPage } from './todos.tsx';
import { GroupAvatar, GroupDialog, GroupSettings, GroupWelcome, PlanCard, RelayCard, ReviewCard, mentionHint, nameOf, stageLabel, useMentions, withMentions } from './groups.tsx';

/** 侧边栏对话名后面的小点：在后台回答时一闪一闪，等你确认操作时变成强调色 */
function LiveDot({ id }: { id: string }) {
  const status = useLiveStatus(id);
  return status && <span className={`live-dot ${status}`} title={status === 'approval' ? '等你确认一个操作' : '正在回答'} />;
}

function SidebarCaret({ open }: { open: boolean }) {
  return <svg className={`project-caret ${open ? 'open' : ''}`} width="9" height="9" viewBox="0 0 10 10" aria-hidden><path d="M3.5 2 6.5 5 3.5 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function FolderIcon() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden><path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.6h5.95a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z" /></svg>;
}

type View = RailView;
const VIEW_NAMES: Record<View, string> = { chat: '对话', board: '会话看板', memory: '记忆', todos: '待办', reminders: '提醒', servers: '连接管理', extensions: '技能与工具', journal: '改动记录', usage: '用量', settings: '设置' };
const SIDEBAR_DEFAULT = 248;
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 560;
const clampSidebarWidth = (w: number) => {
  const maxAllowed = typeof window === 'undefined' ? SIDEBAR_MAX : Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN + 40, window.innerWidth - 420));
  return Math.round(Math.min(maxAllowed, Math.max(SIDEBAR_MIN, w)));
};

/** 任意一家服务商有 Key 就算连上了 */
const anyKey = () => api.providers().then((r) => r.providers.some((p) => p.hasKey)).catch(() => true);

export function App() {
  const [view, setView] = useState<View>('chat');
  // 侧栏待办图标上的数字：今天到期和已过期的条数。对话里 Kaze 可能刚加了一条、过了零点会变，所以隔一会儿、回到窗口、换页时都问一次
  const [boardDue, setBoardDue] = useState(0);
  const [boardOrigin, setBoardOrigin] = useState<string | null>(null);
  const [todoDue, setTodoDue] = useState(0);
  useEffect(() => {
    const load = () => void api.todoCount().then((r) => setTodoDue(r.due)).catch(() => {});
    load();
    const t = setInterval(load, 30_000);
    window.addEventListener('focus', load);
    return () => { clearInterval(t); window.removeEventListener('focus', load); };
  }, [view]);
  /** 从对话标题栏的「项目记忆」点进记忆页时，直接打开这个文件夹的那篇 */
  const [memoryProject, setMemoryProject] = useState<string | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  useLayoutEffect(() => {
    setViewedSession(view === 'chat' ? current : null);
    return () => setViewedSession(null);
  }, [view, current]);
  /** 同一个对话可以出现在栏目和最近对话两处，只在点中的那一行改名 */
  const [renaming, setRenaming] = useState<string | null>(null);
  // 侧边栏宽度：支持右边缘拖动拉伸与双击复原，持久化到本机
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('kaze.sidebarWidth'));
      if (Number.isFinite(saved) && saved >= SIDEBAR_MIN) return clampSidebarWidth(saved);
    } catch { /* ignore */ }
    return SIDEBAR_DEFAULT;
  });
  const [sidebarResizing, setSidebarResizing] = useState(false);
  useEffect(() => {
    const onResize = () => setSidebarWidth((w) => clampSidebarWidth(w));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const startSidebarResize = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    let latest = startW;
    setSidebarResizing(true);
    document.body.classList.add('resizing-col');
    const onMove = (ev: MouseEvent) => {
      latest = clampSidebarWidth(startW + (ev.clientX - startX));
      setSidebarWidth(latest);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
      document.body.classList.remove('resizing-col');
      setSidebarResizing(false);
      try { localStorage.setItem('kaze.sidebarWidth', String(latest)); } catch { /* ignore */ }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
  };
  const resetSidebarWidth = () => {
    const next = clampSidebarWidth(SIDEBAR_DEFAULT);
    setSidebarWidth(next);
    try { localStorage.setItem('kaze.sidebarWidth', String(next)); } catch { /* ignore */ }
  };
  const [hasKey, setHasKey] = useState(true);
  const [notes, setNotes] = useState<NotesInfo | null>(null);
  const [, setCurrencyTick] = useState(0);
  const [modelsTick, setModelsTick] = useState(0);
  const [coreError, setCoreError] = useState<string | null>(null);
  const [compactSidebarOpen, setCompactSidebarOpen] = useState(false);
  const compactSidebarButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!compactSidebarOpen) return;
    const focus = requestAnimationFrame(() => document.querySelector<HTMLElement>('#chat-sidebar .new-chat')?.focus({ preventScroll: true }));
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('.sidebar .server-menu, .sidebar .dialog')) return;
      event.preventDefault();
      setCompactSidebarOpen(false);
      compactSidebarButton.current?.focus();
    };
    const resize = () => { if (innerWidth > 980) setCompactSidebarOpen(false); };
    window.addEventListener('keydown', keydown);
    window.addEventListener('resize', resize);
    return () => {
      cancelAnimationFrame(focus);
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('resize', resize);
    };
  }, [compactSidebarOpen]);
  /** null：还在判断；true：显示首次引导 */
  const [onboarding, setOnboarding] = useState<boolean | null>(null);
  // 多个 Agent：当前是哪个（记在本机，下次打开还是它），侧栏只列它的对话
  const [agents, setAgents] = useState<Agent[]>([]);
  const [templates, setTemplates] = useState<AgentTemplate[]>([]);
  const [agentId, setAgentId] = useState<string>(() => { try { return localStorage.getItem('kaze.agent') ?? 'kaze'; } catch { return 'kaze'; } });
  const agentRef = useRef(agentId);
  agentRef.current = agentId;
  /** 正在新建（agent 为 null）或编辑的 Agent */
  const [agentDialog, setAgentDialog] = useState<{ agent: Agent | null } | null>(null);
  /** 角色卡：正在导出的 Agent、正在导入的文件 */
  const [cardExport, setCardExport] = useState<Agent | null>(null);
  const [cardImport, setCardImport] = useState<{ text: string; preview: CardPreview } | null>(null);
  // 群聊：左边窄栏里和 Agent 放在一起，选中群时 agentId 就是群的 id
  const [groups, setGroups] = useState<Group[]>([]);
  const [groupTemplates, setGroupTemplates] = useState<GroupTemplate[]>([]);
  const [groupDialog, setGroupDialog] = useState(false);
  const [skillNames, setSkillNames] = useState<Record<string, string>>({});
  const group = groups.find((g) => g.id === agentId);
  const agent = agents.find((a) => a.id === agentId) ?? agents.find((a) => a.isDefault);

  const refreshSkillNames = useCallback(async () => {
    try {
      const r = await api.skills();
      const map: Record<string, string> = {};
      for (const p of r.presets) map[p.id] = p.name;
      for (const s of r.skills) map[s.id] = s.name;
      setSkillNames(map);
    } catch {
      // 后台没连上时忽略
    }
  }, []);

  const refreshAgents = useCallback(async () => {
    try {
      const [r, g] = await Promise.all([api.agents(), api.groups()]);
      setAgents(r.agents);
      setTemplates(r.templates);
      setGroups(g.groups);
      setGroupTemplates(g.templates);
      void refreshSkillNames();
      // 记住的 Agent 或群被删了：回到 Kaze
      if (!r.agents.some((a) => a.id === agentRef.current) && !g.groups.some((x) => x.id === agentRef.current)) setAgentId('kaze');
    } catch {
      // 后台没连上时状态栏会提示
    }
  }, [refreshSkillNames]);

  const refreshSessions = useCallback(async (forAgent?: string) => {
    try {
      const list = await api.sessions(forAgent ?? agentRef.current);
      setSessions(list);
      setCoreError(null);
      return list;
    } catch (e) {
      setCoreError(String(e));
      return [];
    }
  }, []);

  /** 选一个 .kaze 文件，读出来先给用户预览 */
  const importCard = async () => {
    try {
      const text = await window.kaze.openCard();
      if (!text) return;
      setCardImport({ text, preview: await api.previewCard(text) });
    } catch (e) {
      alert((e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  };

  const switchAgent = async (id: string) => {
    setAgentId(id);
    agentRef.current = id;
    try { localStorage.setItem('kaze.agent', id); } catch { /* 记不住也没关系 */ }
    const list = await refreshSessions(id);
    setCurrent(list[0]?.id ?? null);
    setView('chat');
  };
  /** 打开一个对话（搜索结果、提醒、通知点进来的）：属于别的 Agent 就先切过去 */
  const openSession = async (id: string, fromBoard = false) => {
    try {
      const d = await api.session(id);
      if (d.agentId !== agentRef.current) {
        setAgentId(d.agentId);
        agentRef.current = d.agentId;
        try { localStorage.setItem('kaze.agent', d.agentId); } catch { /* 同上 */ }
      }
    } catch (e) {
      if (fromBoard) throw e;
      // 旧通知指向的会话可能已删除，保留当前页面。
      alert('无法打开会话，请检查连接或确认会话是否已删除。');
      return;
    }
    setBoardOrigin(fromBoard ? id : null);
    if (fromBoard) setFocus(null);
    await refreshSessions();
    setCurrent(id);
    setView('chat');
  };

  const refreshNotes = useCallback(async () => {
    try {
      setNotes(await api.notes());
    } catch {
      // 状态栏会显示后台未连接
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    const c = await api.settings();
    setCurrency(c.currency);
    setCurrencyTick((t) => t + 1);
    setModelsTick((t) => t + 1);
  }, []);

  // 更新后第一次打开：弹出这次更新了什么（刚装好走引导的不弹）
  const [whatsNew, setWhatsNew] = useState<{ releases: Release[]; current: string } | null>(null);
  useEffect(() => {
    if (onboarding === null) return;
    void window.kaze.appInfo().then(({ version }) => {
      const releases = releasesToShow(version, onboarding);
      if (releases.length) setWhatsNew({ releases, current: version });
    }).catch(() => {});
  }, [onboarding]);

  // 没走过引导、而且 Key 或笔记文件夹还缺一样时显示引导；老用户两样都有就直接标记为已完成
  useEffect(() => {
    void (async () => {
      try {
        const [c, key, n] = await Promise.all([api.settings(), anyKey(), api.notes()]);
        const need = !c.onboarded && !(key && n.path);
        if (!c.onboarded && !need) void api.updateSettings({ onboarded: true });
        setOnboarding(need);
      } catch {
        setOnboarding(false);
      }
    })();
  }, []);

  useEffect(() => {
    void anyKey().then(setHasKey);
    void refreshAgents();
    void refreshSessions().then((list) => setCurrent((c) => c ?? list[0]?.id ?? null));
    void refreshNotes();
    void refreshSettings();
  }, [refreshSessions, refreshNotes, refreshSettings, refreshAgents]);

  // 快速唤起里点了「在主窗口继续」，或点击系统通知回到会话。
  const [autoSend, setAutoSend] = useState<{ id: string; text: string } | null>(null);
  useEffect(() => window.kaze.onOpenSession((id, text) => {
    setSearching(false);
    setFocus(null);
    setCompactSidebarOpen(false);
    if (text) setAutoSend({ id, text });
    void openSession(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);

  // 点了提醒、待办或快速唤起中待处理请求的系统通知
  useEffect(() => window.kaze.onOpenView((v) => { if (v in VIEW_NAMES) setView(v as View); }), []);

  // 检查更新：有新版本时侧边栏底部出现提示；点「以后再说」这个版本就不再提示，直到下次打开
  const update = useUpdate();
  const [updateOpen, setUpdateOpen] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => window.kaze.update.onOpen(() => setUpdateOpen(true)), []);
  const showUpdateCard = !!update?.info && ['available', 'downloading', 'ready'].includes(update.status) && dismissed !== update.info.version;

  // 全局搜索：⌘K 打开，点结果跳到对应对话的那一条
  const [searching, setSearching] = useState(false);
  const [focus, setFocus] = useState<SearchTarget | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (view !== 'board' && modDown(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearching((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view]);
  const openHit = (t: SearchTarget) => {
    setFocus(t);
    void openSession(t.sessionId);
  };

  useEffect(() => {
    if (view === 'chat') {
      void refreshSkillNames();
      setModelsTick((t) => t + 1);
    }
  }, [view, refreshSkillNames]);

  const newChat = async (workspace?: string, server?: string, db?: string, draft?: string, worktree?: boolean | { branch?: string; baseRef?: string }) => {
    try {
      const wtOpts = worktree ? (typeof worktree === 'object' ? { worktree: true, ...worktree } : { worktree: true }) : undefined;
      const s = await api.createSession(agentRef.current, workspace, server, db, wtOpts);
      if (draft) saveDraft(s.id, splitAttachments(draft));
      await refreshSessions();
      void refreshAgents();
      setCurrent(s.id);
      setView('chat');
    } catch (e) {
      if (typeof worktree === 'object') throw e;
      alert((e as Error).message);
    }
  };
  // 在文件夹里干活：选一个文件夹，新对话（或群聊话题）绑定它
  const newFolderChat = async () => {
    const path = await window.kaze.pickFolder(group ? `选一个项目文件夹，${group.name}会在里面协作开发` : '选一个文件夹，Kaze 会在里面干活');
    if (path) await newChat(path);
  };
  // 服务器、数据库：侧边栏按服务器、数据库分组要用名字；新对话按钮旁边可以直接连一台服务器或一个数据库
  const [servers, setServers] = useState<Server[]>([]);
  const refreshServers = useCallback(() => { void api.servers().then(setServers).catch(() => {}); }, []);
  useEffect(() => { refreshServers(); }, [refreshServers]);
  const [databases, setDatabases] = useState<Database[]>([]);
  const refreshDatabases = useCallback(() => { void api.databases().then(setDatabases).catch(() => {}); }, []);
  useEffect(() => { refreshDatabases(); }, [refreshDatabases]);
  const [serverMenu, setServerMenu] = useState(false);
  const serverMenuRef = useRef<HTMLDivElement>(null);
  usePopover(serverMenu, serverMenuRef, '.server-menu', () => setServerMenu(false));
  const [addServer, setAddServer] = useState(false);
  const [addDb, setAddDb] = useState(false);
  const [dshImport, setDshImport] = useState(false);
  /** 正在为哪个项目文件夹新建独立 Git Worktree */
  const [newWorktreeProject, setNewWorktreeProject] = useState<string | null>(null);
  /** 「管理…」去「服务器」页的哪一栏（页面自己记着上次看的那栏） */
  const manage = (tab: 'servers' | 'databases') => {
    try { localStorage.setItem('kaze.serversTab', tab); } catch { /* 记不住就算了 */ }
    setView('servers');
  };
  // 侧边栏：绑定了文件夹的对话和群聊话题按项目分组（独立 Worktree 会话归回主项目文件夹下）。「最近对话」直接用 Core 按更新时间倒序返回的完整列表
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const projects = [...sessions.reduce((m, s) => {
    const proj = s.worktreeParent || s.workspace;
    if (proj) m.set(proj, [...(m.get(proj) ?? []), s]);
    return m;
  }, new Map<string, Session[]>())];
  // 连着服务器的对话按服务器分组，连着数据库的按数据库分组
  const serverGroups = group ? [] : [...sessions.reduce((m, s) => {
    if (s.server) m.set(s.server, [...(m.get(s.server) ?? []), s]);
    return m;
  }, new Map<string, Session[]>())];
  const dbGroups = group ? [] : [...sessions.reduce((m, s) => {
    if (s.db) m.set(s.db, [...(m.get(s.db) ?? []), s]);
    return m;
  }, new Map<string, Session[]>())];
  const toggleCollapsed = (key: string) => setCollapsed((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const sectionHeader = (key: string, label: string) => (
    <button className="section-label" aria-expanded={!collapsed.has(key)} onClick={() => toggleCollapsed(key)}>
      <SidebarCaret open={!collapsed.has(key)} />
      {label}
    </button>
  );
  const deleteSession = async (s: Session) => {
    const sameWtCount = s.worktreeParent && s.workspace
      ? sessions.filter((x) => x.workspace === s.workspace).length
      : 0;
    const msg = s.worktreeBranch
      ? sameWtCount > 1
        ? `删除对话「${s.title}」？\n\n仅删除此对话，Worktree 目录（分支 ${s.worktreeBranch}）仍由另外 ${sameWtCount - 1} 个对话使用，不会被清理。`
        : `删除 Worktree 分支「${s.worktreeBranch}」下的最后一个对话「${s.title}」？\n\n对话内容会彻底删掉，对应的隔离 Worktree 目录及其中未提交的改动也会一并清理；主仓库与笔记不受影响。`
      : `删除对话「${s.title}」？\n\n对话内容会彻底删掉，以后也搜不到；Kaze 在这个对话里改过的笔记不受影响。`;
    if (!confirm(msg)) return;
    try {
      await api.deleteSession(s.id);
    } catch (e) {
      alert((e as Error).message);
      return;
    }
    saveDraft(s.id, { text: '', refs: [] });
    if (current === s.id) setCurrent(null);
    await refreshSessions();
  };

  const deleteWorktreeGroup = async (wtPath: string, branch: string, list: Session[]) => {
    if (!confirm(`删除独立 Worktree（分支 ${branch}）？\n\n将彻底删除该 Worktree 下的全部 ${list.length} 个对话，并清理对应的隔离目录及未提交改动；主仓库与笔记不受影响。`)) return;
    try {
      await api.deleteWorktree(wtPath);
    } catch (e) {
      alert((e as Error).message);
      return;
    }
    for (const s of list) saveDraft(s.id, { text: '', refs: [] });
    if (list.some((s) => s.id === current)) setCurrent(null);
    await refreshSessions();
  };

  const renameSession = async (id: string, title: string | null) => {
    setRenaming(null);
    if (!title) return;
    try {
      await api.renameSession(id, title);
    } catch (e) {
      alert((e as Error).message);
    }
    await refreshSessions();
  };

  const sessionButton = (s: Session, location: 'recent' | 'server' | 'db' | 'project' | 'worktree') => {
    const nested = location !== 'recent';
    const rowKey = `${location}:${s.id}`;
    const editing = renaming === rowKey;
    const metaParts = [
      !nested && s.server ? `服务器：${servers.find((it) => it.id === s.server)?.name ?? '已删除'}` : '',
      !nested && s.db ? `数据库与中间件：${databases.find((it) => it.id === s.db)?.name ?? '已删除'}` : '',
      s.worktreeBranch ? `独立 Worktree 分支：${s.worktreeBranch}` : '',
      (!nested || s.worktreeParent) && s.workspace ? `目录：${s.workspace}` : '',
      s.memoryOff ? '不带记忆的对话' : '',
      '双击改名',
    ].filter(Boolean);
    const fullTip = metaParts.length ? `${s.title}\n${metaParts.join(' · ')}` : s.title;
    return (
      <div key={rowKey} className={`session ${nested ? 'nested' : ''} ${location === 'worktree' ? 'nested-wt' : ''} ${s.id === current && view === 'chat' ? 'active' : ''} ${editing ? 'renaming' : ''}`}>
        {editing ? (
          <RenameInput value={s.title} className="session-rename" onDone={(t) => void renameSession(s.id, t)} />
        ) : (
          <button className="session-title" title={fullTip} onClick={() => { setCurrent(s.id); setView('chat'); }} onDoubleClick={() => setRenaming(rowKey)}>
            {!nested && (s.server ? <ServerIcon /> : s.db ? <DbIcon /> : s.workspace ? <FolderIcon /> : null)}
            {s.memoryOff && <NoMemoryIcon className="session-nomem" />}
            <span className="session-title-text">{s.title}</span>
          </button>
        )}
        <LiveDot id={s.id} />
        <button className="session-act" title="改名" aria-label={`给对话「${s.title}」改名`} onClick={() => setRenaming(rowKey)}>
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M10.5 2.75 13.25 5.5 5.5 13.25H2.75V10.5Z" /></svg>
        </button>
        <button className="session-act session-del" title="删除对话" aria-label={`删除对话「${s.title}」`} onClick={() => void deleteSession(s)}>
          <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
        </button>
      </div>
    );
  };
  /** 侧边栏里一台服务器、一个数据库下面的对话：可以收起，旁边的「+」在它上面开新对话；它被删掉了就用 gone 的名字、没有「+」 */
  const connGroup = (kind: 'server' | 'db', id: string, list: Session[], it: { name: string; env: Server['env']; title: string; addTitle: string; onAdd: () => void } | undefined, gone: { name: string; title: string }) => {
    const key = `${kind}:${id}`;
    const shut = collapsed.has(key);
    return (
      <div key={key} className="project">
        <div className="project-head">
          <button
            className="project-name"
            title={it?.title ?? gone.title}
            aria-expanded={!shut}
            onClick={() => toggleCollapsed(key)}
          >
            <SidebarCaret open={!shut} />
            {kind === 'server' ? <ServerIcon /> : <DbIcon />}
            <span>{it?.name ?? gone.name}</span>
            {it && <EnvBadge env={it.env} />}
          </button>
          {it && (
            <button className="project-add" title={it.addTitle} onClick={it.onAdd}>
              <svg width="12" height="12" viewBox="0 0 14 14" aria-hidden><path d="M7 2.5v9M2.5 7h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>
          )}
        </div>
        {!shut && list.map((s) => sessionButton(s, kind))}
      </div>
    );
  };

  if (onboarding === null) return <div className="app" />;
  if (onboarding) {
    return (
      <Onboarding
        onDone={() => {
          setOnboarding(false);
          void anyKey().then(setHasKey);
          void refreshNotes();
          void refreshSessions();
        }}
      />
    );
  }

  return (
    <div className={view === 'board' ? 'app board-open' : 'app'}>
      <Rail
        agents={agents}
        groups={groups}
        currentId={group ? group.id : agent?.id ?? 'kaze'}
        view={view}
        names={VIEW_NAMES}
        settingsTip={coreError ? '后台未连接' : notes?.path ? `后台运行中 · 已索引 ${notes.notes} 篇笔记` : '后台运行中'}
        settingsBad={!!coreError}
        boardDue={boardDue}
        todoDue={todoDue}
        onSwitch={(id) => { setCompactSidebarOpen(false); void switchAgent(id); }}
        onView={(v) => { setCompactSidebarOpen(false); setMemoryProject(null); setView(v); }}
        onNew={() => setAgentDialog({ agent: null })}
        onEdit={(a) => setAgentDialog({ agent: a })}
        onImport={() => void importCard()}
        onNewGroup={() => setGroupDialog(true)}
      />
      {compactSidebarOpen && <button className="sora-sidebar-backdrop" aria-label="关闭对话列表" onClick={() => { setCompactSidebarOpen(false); compactSidebarButton.current?.focus(); }} />}
      <aside id="chat-sidebar" className={`sidebar ${compactSidebarOpen ? 'sora-sidebar-open' : ''}`} style={{ width: sidebarWidth }} onClick={(event) => {
        if ((event.target as Element).closest('.session-title, .new-chat')) setCompactSidebarOpen(false);
      }}>
        <div className="drag" />
        <div className="panel-head">
          <div className="panel-head-text">
            <div className="agent-name">{group?.name ?? agent?.name ?? 'Kaze'}{!group && (!agent || agent.isDefault) && <span className="agent-kanji">風</span>}</div>
            <div className="muted small">{group ? `${group.members.length} 位成员${group.mode === 'lead' ? ' · 组长拆任务' : ''}` : agent?.role || (!agent || agent.isDefault ? '懂你的私人助理' : agent.sessions ? `${agent.sessions} 个对话` : '还没有对话')}</div>
          </div>
          {!group && agent && (
            <button className="panel-edit" title={`编辑「${agent.name}」`} aria-label={`编辑「${agent.name}」`} onClick={() => setAgentDialog({ agent })}>
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M10.5 2.75 13.25 5.5 5.5 13.25H2.75V10.5Z" /></svg>
            </button>
          )}
        </div>
        <div className="new-row">
          <button className="new-chat" onClick={() => void newChat()}>
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden><path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            {group ? '新话题' : '新对话'}
          </button>
          <button className="new-folder" title={group ? `在项目文件夹里开新话题：选一个文件夹，${group.name}可以在里面协作读写代码、跑测试` : '在文件夹里干活：选一个文件夹，Kaze 可以在里面看文件、改文件、执行命令'} onClick={() => void newFolderChat()}>
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.6h5.95a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z" /><path d="M8 7.4v3.6M6.2 9.2h3.6" strokeLinecap="round" /></svg>
          </button>
          {!group && (
            <div className="server-menu-wrap" ref={serverMenuRef}>
              <button className="new-folder" title="选择已保存的连接并开启专用对话" aria-expanded={serverMenu} aria-haspopup="menu" onClick={() => setServerMenu((v) => !v)}>
                <ServerIcon size={15} />
              </button>
              {serverMenu && (
                <div className="server-menu" role="menu">
                  <div className="mp-section">{servers.length ? '在哪台服务器上开新对话' : '服务器'}</div>
                  {servers.map((x) => (
                    <button key={x.id} role="menuitem" className="server-menu-item" title={address(x)} onClick={() => { setServerMenu(false); void newChat(undefined, x.id); }}>
                      <ServerIcon /><span>{x.name}</span><EnvBadge env={x.env} />
                    </button>
                  ))}
                  <button role="menuitem" className="server-menu-item muted" onClick={() => { setServerMenu(false); setAddServer(true); }}>＋ 添加服务器</button>
                  <div className="mp-section">数据库与中间件</div>
                  {databases.map((x) => (
                    <button key={x.id} role="menuitem" className="server-menu-item" title={`${DB_KIND[x.kind].label} · ${dbAddress(x)}`} onClick={() => { setServerMenu(false); void newChat(undefined, undefined, x.id); }}>
                      <DbIcon /><span>{x.name}</span><EnvBadge env={x.env} />
                    </button>
                  ))}
                  <button role="menuitem" className="server-menu-item muted" onClick={() => { setServerMenu(false); setAddDb(true); }}>＋ 添加数据库或中间件</button>
                  <div className="server-menu-sep" />
                  <button role="menuitem" className="server-menu-item muted" onClick={() => { setServerMenu(false); manage(servers.length || !databases.length ? 'servers' : 'databases'); }}>管理连接…</button>
                </div>
              )}
            </div>
          )}
          {!group && (
            <button className="new-folder" title="一键导入 DSH（DeepSeek Harness）历史会话" aria-label="一键导入 DSH 会话" onClick={() => setDshImport(true)}>
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M8 2.5v7.5M5.2 7.4 8 10.2l2.8-2.8" />
                <path d="M2.75 10.5v1.75A1.25 1.25 0 0 0 4 13.5h8a1.25 1.25 0 0 0 1.25-1.25V10.5" />
              </svg>
            </button>
          )}
        </div>
        <button className="side-search" onClick={() => setSearching(true)}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden><circle cx="7" cy="7" r="4.6" /><path d="m10.4 10.4 3.4 3.4" /></svg>
          <span>搜索对话</span>
          <kbd>{mod('K')}</kbd>
        </button>
        <div className="sessions">
          {serverGroups.length > 0 && sectionHeader('section:servers', '服务器')}
          {!collapsed.has('section:servers') && serverGroups.map(([id, list]) => {
            const srv = servers.find((x) => x.id === id);
            return connGroup('server', id, list, srv && { name: srv.name, env: srv.env, title: address(srv), addTitle: '在这台服务器上开一个新对话', onAdd: () => void newChat(undefined, id) },
              { name: '已删除的服务器', title: '这台服务器已经从 Kaze 里删掉了' });
          })}
          {dbGroups.length > 0 && sectionHeader('section:databases', '数据库与中间件')}
          {!collapsed.has('section:databases') && dbGroups.map(([id, list]) => {
            const d = databases.find((x) => x.id === id);
            return connGroup('db', id, list, d && { name: d.name, env: d.env, title: `${DB_KIND[d.kind].label} · ${dbAddress(d)}`, addTitle: '为这个连接开启新对话', onAdd: () => void newChat(undefined, undefined, id) },
              { name: '已删除的连接', title: '这个连接已经从 Kaze 里删掉了' });
          })}
          {projects.length > 0 && sectionHeader('section:projects', '项目')}
          {!collapsed.has('section:projects') && projects.map(([path, list]) => {
            const shut = collapsed.has(path);
            const mainSessions = list.filter((s) => !s.worktreeParent);
            const wtGroups = [...list.reduce((m, s) => {
              if (s.worktreeParent && s.workspace) m.set(s.workspace, [...(m.get(s.workspace) ?? []), s]);
              return m;
            }, new Map<string, Session[]>())];
            return (
              <div key={path} className="project">
                <div className="project-head">
                  <button
                    className="project-name"
                    title={path}
                    aria-expanded={!shut}
                    onClick={() => toggleCollapsed(path)}
                  >
                    <SidebarCaret open={!shut} />
                    <FolderIcon />
                    <span>{folderName(path)}</span>
                  </button>
                  {!group && (
                    <button className="project-add" title="新建独立 Git Worktree（可自定义分支，并在该 Worktree 下开多个对话）" onClick={() => setNewWorktreeProject(path)}>
                      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="4.5" cy="4" r="1.7" /><circle cx="4.5" cy="12" r="1.7" /><circle cx="11.5" cy="6" r="1.7" /><path d="M4.5 5.7v4.6M11.5 7.7c0 2.1-2 2.4-7 2.4" /></svg>
                    </button>
                  )}
                  <button className="project-add" title="在这个文件夹里开一个新对话" onClick={() => void newChat(path)}>
                    <svg width="12" height="12" viewBox="0 0 14 14" aria-hidden><path d="M7 2.5v9M2.5 7h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
                  </button>
                </div>
                {!shut && mainSessions.map((s) => sessionButton(s, 'project'))}
                {!shut && wtGroups.map(([wtPath, wtList]) => {
                  const wtKey = `wt:${wtPath}`;
                  const wtShut = collapsed.has(wtKey);
                  const branch = wtList.find((x) => x.worktreeBranch)?.worktreeBranch ?? folderName(wtPath);
                  return (
                    <div key={wtPath} className="wt-group">
                      <div className="wt-head">
                        <button
                          className="wt-name"
                          title={`独立 Git Worktree 分支：${branch}\n目录：${wtPath}\n点右侧「+」可在这个 Worktree 里再开新对话`}
                          aria-expanded={!wtShut}
                          onClick={() => toggleCollapsed(wtKey)}
                        >
                          <SidebarCaret open={!wtShut} />
                          <svg className="wt-branch-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                            <circle cx="4.5" cy="4" r="1.7" /><circle cx="4.5" cy="12" r="1.7" /><circle cx="11.5" cy="6" r="1.7" />
                            <path d="M4.5 5.7v4.6M11.5 7.7c0 2.1-2 2.4-7 2.4" />
                          </svg>
                          <span className="wt-label">{branch}</span>
                          <span className="wt-count">{wtList.length}</span>
                        </button>
                        <button className="project-add" title={`在 Worktree（${branch}）里开新对话`} onClick={() => void newChat(wtPath)}>
                          <svg width="11" height="11" viewBox="0 0 14 14" aria-hidden><path d="M7 2.5v9M2.5 7h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
                        </button>
                        <button className="project-add wt-del" title={`删除 Worktree（${branch}）及其下全部 ${wtList.length} 个对话`} onClick={() => void deleteWorktreeGroup(wtPath, branch, wtList)}>
                          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                            <path d="M2.75 4.25h10.5M6 4.25V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.25M4.25 4.25l.6 8.5a1 1 0 0 0 1 .95h4.3a1 1 0 0 0 1-.95l.6-8.5" />
                          </svg>
                        </button>
                      </div>
                      {!wtShut && wtList.map((s) => sessionButton(s, 'worktree'))}
                    </div>
                  );
                })}
              </div>
            );
          })}
          <div className="section-label">{group ? '最近话题' : '最近对话'}</div>
          {sessions.map((s) => sessionButton(s, 'recent'))}
        </div>
        {showUpdateCard && <UpdateCard s={update!} onOpen={() => setUpdateOpen(true)} onDismiss={() => setDismissed(update!.info!.version)} />}
        {/* 正常时后台状态是设置图标上的小绿点；连不上时在这里明说 */}
        {coreError && <div className="status"><span className="dot bad" />后台未连接</div>}
        <SoraCompanion key={current ?? 'empty'} sessionId={current} agent={group ? agents.find((a) => a.id === group.members[0]) : agent} members={group ? agents.filter((a) => group.members.includes(a.id)) : undefined} connected={!coreError} notes={notes?.path ? notes.notes : undefined} />
        <div
          className={`sidebar-resizer ${sidebarResizing ? 'dragging' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="拖动调整侧边栏宽度（双击恢复默认）"
          title="拖动调整侧边栏宽度，双击恢复默认"
          onMouseDown={startSidebarResize}
          onDoubleClick={resetSidebarWidth}
        />
      </aside>
      <main className="main">
        <div className="sora-compact-toolbar"><button ref={compactSidebarButton} aria-controls="chat-sidebar" aria-expanded={compactSidebarOpen} onClick={() => setCompactSidebarOpen((open) => !open)}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2" /><path d="M6 2.5v11" /></svg>
          {compactSidebarOpen ? '收起对话列表' : '对话列表'}
        </button></div>
        {/* 切到其他页面时对话保持挂载，正在生成的回复和待确认的弹窗不会丢 */}
        <div className="view" hidden={view !== 'chat'}>
            {!hasKey && (
              <div className="banner">还没有连接模型服务，Kaze 现在没法回答。<button className="link" onClick={() => setView('settings')}>去设置</button></div>
            )}
            {hasKey && notes && !notes.path && (
              <div className="banner">还没有连接笔记文件夹，Kaze 现在读不到你的笔记。<button className="link" onClick={() => setView('settings')}>去连接</button></div>
            )}
            {current ? (
              <Chat
                key={current}
                active={view === 'chat'}
                fromBoard={boardOrigin === current}
                onBoard={() => { setCompactSidebarOpen(false); setView('board'); }}
                sessionId={current}
                agent={group ? undefined : agent}
                group={group}
                agents={agents}
                skillNames={skillNames}
                modelsTick={modelsTick}
                onPickFolder={() => void newFolderChat()}
                onGroupChanged={() => void refreshAgents()}
                onOpenMember={(id) => void switchAgent(id)}
                onGroupDeleted={() => void refreshAgents().then(() => switchAgent('kaze'))}
                autoSend={autoSend?.id === current ? autoSend.text : undefined}
                onAutoSent={() => setAutoSend(null)}
                title={sessions.find((s) => s.id === current)?.title}
                onTurnDone={() => { void refreshSessions(); void refreshNotes(); }}
                focus={focus?.sessionId === current ? focus : null}
                onFocusDone={() => setFocus(null)}
                onOpenProjectMemory={(root) => { setMemoryProject(root); setView('memory'); }}
                onOpenForkedSession={async (id, draftText) => {
                  if (draftText) saveDraft(id, splitAttachments(draftText));
                  await refreshSessions();
                  void refreshAgents();
                  setCurrent(id);
                  setView('chat');
                }}
              />
            ) : group ? (
              <div className="empty">
                <GroupWelcome
                  group={group}
                  members={group.members.flatMap((id) => agents.find((a) => a.id === id) ?? [])}
                  skillNames={skillNames}
                  onPick={(t) => void newChat(undefined, undefined, undefined, t)}
                />
                <div className="empty-actions">
                  {group.mode === 'lead' ? (
                    <>
                      <button className="btn-primary" onClick={() => void newFolderChat()}>选项目文件夹开始</button>
                      <button className="btn-outline" onClick={() => void newChat()}>开始新话题</button>
                    </>
                  ) : (
                    <>
                      <button className="btn-primary" onClick={() => void newChat()}>开始新话题</button>
                      <button className="btn-outline" onClick={() => void newFolderChat()}>在文件夹里干活</button>
                    </>
                  )}
                </div>
              </div>
            ) : (
              <Empty agent={agent} onNew={() => void newChat()} onFolder={() => void newFolderChat()} />
            )}
        </div>
        <SessionBoard active={view === 'board'} agents={agents} groups={groups} servers={servers} databases={databases}
          onCount={setBoardDue} onOpen={id => openSession(id, true)} />
        {view === 'memory' && (group ? (
          <div className="page">
            <div className="drag page-drag" />
            <h1>{group.name} 的记忆</h1>
            <p className="muted">群里每个成员的记忆各归各的，在它们自己的「记忆」页里看；这个群定下的事写在群公告里（{group.noticePath ?? '连接笔记文件夹后才有'}），在群设置里能改。</p>
            <section className="box">
              {group.members.flatMap((id) => agents.find((a) => a.id === id) ?? []).map((a) => (
                <div key={a.id} className="row"><span className="member-cell"><AgentAvatar agent={a} size={26} />{nameOf(a)}</span><button className="link" onClick={() => void switchAgent(a.id).then(() => setView('memory'))}>看它的记忆</button></div>
              ))}
            </section>
          </div>
        ) : <Memory key={agentId} agent={agent} project={memoryProject} onOpenJournal={() => setView('journal')} onGoSettings={() => setView('settings')} />)}
        {view === 'todos' && <TodosPage onGoSettings={() => setView('settings')} onDueCount={setTodoDue} />}
        {view === 'reminders' && <Reminders agents={agents} agentId={agentId} onOpenSession={(id) => void openSession(id)} />}
        {view === 'servers' && <ServersPage onNewChat={(id) => void newChat(undefined, id)} onNewDbChat={(id) => void newChat(undefined, undefined, id)} onOpenSession={(id) => void openSession(id)} onChanged={refreshServers} onDbChanged={refreshDatabases} />}
        {view === 'extensions' && <Extensions />}
        {view === 'journal' && <Journal onOpenSession={(id) => void openSession(id)} onChanged={() => void refreshNotes()} />}
        {view === 'usage' && <Usage />}
        {view === 'settings' && (
          <Settings
            notes={notes}
            onNotesChanged={refreshNotes}
            onSettingsChanged={refreshSettings}
            onOpenUpdate={() => setUpdateOpen(true)}
            onOpenDshImport={() => setDshImport(true)}
            onKeySaved={async () => {
              setHasKey(true);
              setModelsTick((t) => t + 1);
              await refreshSessions();
              await refreshNotes();
            }}
          />
        )}
      </main>
      {addServer && <AddServerDialog onClose={() => setAddServer(false)} onAdded={(x) => { setAddServer(false); refreshServers(); void newChat(undefined, x.id); }} />}
      {newWorktreeProject && (
        <NewWorktreeDialog
          projectPath={newWorktreeProject}
          projectName={folderName(newWorktreeProject)}
          onClose={() => setNewWorktreeProject(null)}
          onCreate={async (opts) => {
            await newChat(newWorktreeProject, undefined, undefined, undefined, opts);
            setNewWorktreeProject(null);
          }}
        />
      )}
      {addDb && <DatabaseDialog db={null} servers={servers} onClose={() => setAddDb(false)} onAddServer={() => { setAddDb(false); setAddServer(true); }}
        onSaved={(x) => { setAddDb(false); refreshDatabases(); void newChat(undefined, undefined, x.id); }} />}
      {dshImport && (
        <DshImportDialog
          agentId={group ? 'kaze' : (agent?.id ?? 'kaze')}
          agentName={group ? 'Kaze' : (agent?.name ?? 'Kaze')}
          onImported={async () => {
            await refreshSessions(group ? 'kaze' : undefined);
            void refreshAgents();
          }}
          onOpenSession={(id) => void openSession(id)}
          onClose={() => setDshImport(false)}
        />
      )}
      {whatsNew && <WhatsNew releases={whatsNew.releases} current={whatsNew.current} onClose={() => { markSeen(whatsNew.current); setWhatsNew(null); }} />}
      <SearchPanel open={searching} onClose={() => setSearching(false)} onOpen={openHit} ownerName={(id) => agents.find((a) => a.id === id)?.name ?? groups.find((g) => g.id === id)?.name ?? 'Kaze'} />
      {agentDialog && (
        <AgentDialog
          agent={agentDialog.agent}
          templates={templates}
          onClose={() => setAgentDialog(null)}
          onSave={async (b) => {
            if (agentDialog.agent) {
              await api.updateAgent(agentDialog.agent.id, { name: b.name, role: b.role, avatar: b.avatar, color: b.color, skills: b.skills });
              await refreshAgents();
            } else {
              const a = await api.createAgent(b);
              await refreshAgents();
              await switchAgent(a.id);
            }
            setAgentDialog(null);
          }}
          onEditPersona={() => { const a = agentDialog.agent!; setAgentDialog(null); void switchAgent(a.id).then(() => setView('memory')); }}
          onExport={() => { setCardExport(agentDialog.agent); setAgentDialog(null); }}
          onDelete={async () => {
            const a = agentDialog.agent!;
            const what = [a.sessions && `${a.sessions} 个对话`, a.schedules && `${a.schedules} 个提醒和定时任务`].filter(Boolean).join('、');
            if (!confirm(`删除「${a.name}」？\n\n${what ? `它的${what}会一起删掉。` : ''}它在笔记文件夹里的人格和记忆（Kaze/Agents/${a.folder}/）会留着，不想要可以自己删。`)) return;
            await api.deleteAgent(a.id);
            setAgentDialog(null);
            await refreshAgents();
            if (a.id === agentId) await switchAgent('kaze');
          }}
        />
      )}
      {groupDialog && (
        <GroupDialog
          agents={agents}
          templates={groupTemplates}
          skillNames={skillNames}
          onClose={() => setGroupDialog(false)}
          onCreate={async (b) => {
            const r = await api.createGroup(b);
            setGroupDialog(false);
            await refreshAgents();
            await switchAgent(r.group.id);
            await newChat();
          }}
        />
      )}
      {cardExport && <CardExportDialog agent={cardExport} onClose={() => setCardExport(null)} />}
      {cardImport && (
        <CardImportDialog
          text={cardImport.text}
          preview={cardImport.preview}
          onClose={() => setCardImport(null)}
          onDone={async (a, warnings) => {
            setCardImport(null);
            await refreshAgents();
            await switchAgent(a.id);
            if (warnings.length) alert(`「${a.name}」导入好了，有几点要说明：\n\n${warnings.map((w) => `· ${w}`).join('\n')}`);
          }}
        />
      )}
      {updateOpen && update?.info && <UpdateDialog s={update} onClose={() => setUpdateOpen(false)} />}
    </div>
  );
}

function Empty({ agent, onNew, onFolder }: { agent?: Agent; onNew: () => void; onFolder: () => void }) {
  return (
    <div className="empty">
      <Welcome agent={agent} />
      <div className="empty-actions">
        <button className="btn-primary" onClick={onNew}>开始新对话</button>
        <button className="btn-outline" onClick={onFolder}>在文件夹里干活</button>
      </div>
    </div>
  );
}

const FOLDER_SUGGESTIONS = ['看看这个文件夹里都有什么，是做什么的', '跑一下测试，看看有没有失败的', '找找代码里的 TODO，列个清单'];
const DB_SUGGESTIONS = ['有哪些表？每张表大概是存什么的', '数据最多的是哪几张表，各有多少行', '最近 7 天每天新增了多少条数据'];

/** 不带记忆的对话：虚线的对话气泡 */
function NoMemoryIcon({ size = 14, className }: { size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M8 2.6c3.2 0 5.4 2 5.4 4.5S11.2 11.6 8 11.6c-.6 0-1.2-.1-1.8-.2l-2.9 1.7.7-2.6C3.1 9.7 2.6 8.5 2.6 7.1 2.6 4.6 4.8 2.6 8 2.6Z" strokeDasharray="2.4 1.9" />
    </svg>
  );
}

/**
 * 新对话的欢迎页：头像、按时间打招呼、几个可以直接点的开场白；绑定了文件夹就说明能在里面做什么。
 * memory：还没聊过时可以换成不带记忆（连着笔记文件夹、不是群聊才有）
 */
function Welcome({ onPick, folder, db, agent, memory }: { onPick?: (text: string) => void; folder?: string | null; db?: string; agent?: Agent; memory?: { off: boolean; onToggle: (off: boolean) => void } }) {
  const other = agent && !agent.isDefault;
  const off = !!memory?.off;
  return (
    <div className="welcome">
      <div className="welcome-mark"><AgentAvatar agent={agent} size={76} /></div>
      {db ? (
        <>
          <h2 className="welcome-title">在「{db}」上查数据</h2>
          <p className="welcome-sub">我可以看表结构、查数据。要改数据，我先试跑一遍，告诉你会改几行、改的是哪些，你同意了才执行；能做到哪一步，在输入框下面选。</p>
        </>
      ) : folder ? (
        <>
          <h2 className="welcome-title">在「{folderName(folder)}」里干活</h2>
          <p className="welcome-sub">我可以看这个文件夹里的文件、改文件、执行命令。改过的文件都能撤销；哪些事要先问你，在输入框下面选。</p>
        </>
      ) : (
        <>
          <h2 className="welcome-title">{greeting()}{other ? `，我是${agent.name}` : '，今天想聊点什么？'}</h2>
          <p className="welcome-sub">
            {off
              ? '想问什么都行，我也能翻你的笔记。'
              : other ? '我有自己的说话方式和记忆，你告诉 Kaze 的「关于我」我也知道。说「记住……」我就会记下来。' : '我记得你告诉过我的事，也能翻你的笔记。说「记住……」我就会记下来。'}
          </p>
        </>
      )}
      {memory && (
        <button
          role="switch"
          aria-checked={off}
          className={`memory-toggle ${off ? 'on' : ''}`}
          title={off ? '发第一条消息之前都能关掉' : '打开后，这个对话不看你的记忆和以前的对话，聊完也不记下来。发了第一条消息就不能再改'}
          onClick={() => memory.onToggle(!off)}
        >
          <span className={`switch ${off ? 'on' : ''}`}><span /></span>
          不带记忆
        </button>
      )}
      {off && <p className="welcome-hint">这次不看你的记忆和以前的对话，聊完也不会记下来。笔记照常能用。</p>}
      {onPick && (
        <div className="suggestions">
          {(db ? DB_SUGGESTIONS : folder ? FOLDER_SUGGESTIONS : off ? NO_MEMORY_SUGGESTIONS : SUGGESTIONS).map((s, i) => (
            <button key={s} className="suggestion" style={{ animationDelay: `${200 + i * 60}ms` }} onClick={() => onPick(s)}>{s}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function Chat({ active, fromBoard, onBoard, sessionId, agent, group, agents = [], skillNames = {}, modelsTick = 0, onPickFolder, title, autoSend, onAutoSent, onTurnDone, focus, onFocusDone, onGroupChanged, onOpenMember, onGroupDeleted, onOpenProjectMemory, onOpenForkedSession }: {
  active: boolean; fromBoard: boolean; onBoard: () => void;
  /** 侧边栏里的名字（改名、自动起名后会变）；agent：这个对话属于哪个 Agent（头像和名字）；group：这是群聊话题 */
  sessionId: string; agent?: Agent; group?: Group; agents?: Agent[]; skillNames?: Record<string, string>; modelsTick?: number; onPickFolder?: () => void; title?: string; autoSend?: string; onAutoSent?: () => void; onTurnDone: () => void;
  focus?: SearchTarget | null; onFocusDone?: () => void;
  onGroupChanged?: () => void; onOpenMember?: (id: string) => void; onGroupDeleted?: () => void;
  /** 标题栏的「项目记忆」：到记忆页打开这个文件夹的那篇 */
  onOpenProjectMemory?: (root: string) => void;
  onOpenForkedSession?: (id: string, draftText: string) => Promise<void>;
}) {
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  // 消息、是否在回答、出错、待确认的操作放在对话页外面：切走时这一轮在后台接着跑
  const { turns, busy, error, approval, question, nextUp } = useLive(sessionId);
  const prism = useUi().theme === 'prism';
  const [prismHappy, setPrismHappy] = useState(false);
  const wasBusyRef = useRef(false);
  const latestTurn = turns.findLast((t) => t.streaming) ?? turns.findLast((t) => t.role === 'assistant');
  const lastStopped = latestTurn?.parts?.some((p) => p.kind === 'tool' && p.status === 'stopped');
  const lastFailed = turnFace(latestTurn) === 'oops';
  useEffect(() => {
    if (!prism) {
      wasBusyRef.current = busy;
      setPrismHappy(false);
      return;
    }
    if (wasBusyRef.current && !busy && !error && !lastFailed && !lastStopped && latestTurn?.text.trim()) {
      setPrismHappy(true);
      const timer = setTimeout(() => setPrismHappy(false), 3200);
      wasBusyRef.current = busy;
      return () => clearTimeout(timer);
    }
    if (busy) setPrismHappy(false);
    wasBusyRef.current = busy;
  }, [prism, busy, error, lastFailed, lastStopped, latestTurn?.text, sessionId]);
  const { setTurns, setBusy, setError, setApproval, setQuestion, setNextUp } = useMemo(() => liveSetters(sessionId), [sessionId]);
  useEffect(() => retainLive(sessionId), [sessionId]);
  const nextSuggestions = useSuggestions(sessionId);
  const suggestAbort = useRef<AbortController | null>(null);
  const fetchSuggestions = useCallback(() => {
    suggestAbort.current?.abort();
    const ctrl = new AbortController();
    suggestAbort.current = ctrl;
    void api.suggestions(sessionId, ctrl.signal)
      .then((res) => {
        if (!ctrl.signal.aborted && !getLive(sessionId).busy) setSuggestions(sessionId, res.suggestions);
      })
      .catch(() => {});
  }, [sessionId]);
  const cancelSuggestions = useCallback(() => {
    suggestAbort.current?.abort();
    suggestAbort.current = null;
    clearSuggestions(sessionId);
  }, [sessionId]);
  // 草稿：从上次没发出去的接着写（Chat 按对话 key，换对话会重新挂载）
  const [input, setInput] = useState(() => loadDraft(sessionId).text);
  /** 输入框「+」引用的文件 */
  const [refs, setRefs] = useState<string[]>(() => loadDraft(sessionId).refs);
  /** 通过 @ 或资源按钮选中的数据库 / 服务器 */
  const [resources, setResources] = useState<ResourceRef[]>(() => loadDraft(sessionId).resources ?? []);
  useEffect(() => saveDraft(sessionId, { text: input, refs, resources }), [sessionId, input, refs, resources]);
  const [allDatabases, setAllDatabases] = useState<Database[]>([]);
  const [allServers, setAllServers] = useState<Server[]>([]);
  /** 要一起发的图片（粘贴、拖进来、「+」选的） */
  const [images, setImages] = useState<PendingImage[]>(() => loadPendingImages(sessionId));
  const [dragging, setDragging] = useState(false);
  useEffect(() => savePendingImages(sessionId, images), [sessionId, images]);
  const addImages = async (blobs: Blob[]) => {
    for (const b of blobs) {
      try {
        const im = await prepareImage(b);
        setImages((l) => (l.length >= 10 ? l : [...l, im]));
      } catch (e) {
        setError((e as Error).message);
      }
    }
    inputRef.current?.focus();
  };
  const attachFiles = (files: FileList, clipboardText?: string) => {
    const batch = composerFiles([...files], window.kaze.pathOf, clipboardText);
    if (!batch) return false;
    history.current = null;
    if (batch.images.length) void addImages(batch.images);
    if (group && (batch.paths.length || batch.missing)) {
      setError('群聊里只能添加图片');
    } else if (!group) {
      if (batch.paths.length) setRefs((prev) => [...new Set([...prev, ...batch.paths])]);
      if (batch.missing) setError('部分文件找不到本机路径，请用左下角的「+」选择');
    }
    inputRef.current?.focus();
    return true;
  };
  const [editingTitle, setEditingTitle] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loaded, setLoaded] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  /** 跟着最新的内容往下滚：用户往上翻了就不跟，翻回到底（或者发了新消息）再接着跟 */
  const stick = useRef(true);
  const lastTop = useRef(0);
  const [away, setAway] = useState(false);
  /** 从搜索结果跳过来：命中的几条在列表里的位置，当前看的是第几条 */
  const [find, setFind] = useState<{ rows: number[]; at: number; words: string[]; query: string } | null>(null);
  const [flash, setFlash] = useState<{ row: number; n: number } | null>(null);
  const [noting, setNoting] = useState(false);
  /** 这个对话在工作文件夹里改过的文件；正在查看哪一处改动；是否打开改动列表 */
  const [changes, setChanges] = useState<ChangeSummary[]>([]);
  const [viewing, setViewing] = useState<number | null>(null);
  const [showChanges, setShowChanges] = useState(false);
  const changeMap = useMemo(() => new Map(changes.map((c) => [c.id, c])), [changes]);
  const documents = useMemo(() => documentHistory(turns, changeMap), [turns, changeMap]);
  const [git, setGit] = useState<GitStatusInfo | null>(null);
  const [prOv, setPrOv] = useState<import('./api.ts').PullRequestOverview | null>(null);
  const [showGit, setShowGit] = useState(false);
  /** 右侧文件浏览/预览抽屉：showFiles 控制展开，previewPath 为具体预览文件路径 */
  const [showFiles, setShowFiles] = useState(false);
  const [previewPath, setPreviewPath] = useState<{ path: string; markdown?: boolean; office?: OfficeFile } | null>(null);
  const officeDrafts = useRef(new Map<string, OfficeInput>());
  const saveOffice = async (revision: string, draft: OfficeInput) => {
    const file = await api.saveAttachment(sessionId, revision, draft);
    setTurns(turns => turns.map(t => !t.activity ? t : { ...t, activity: t.activity.map(a =>
      'revision' in a && a.revision === revision ? file : a) }));
    setPreviewPath(p => p?.office?.revision === revision ? { path: file.filename, office: file } : p);
  };
  const openOfficePreview = useCallback((office: OfficeFile) => {
    setPreviewPath({ path: office.filename, office });
    setShowFiles(true);
  }, []);
  const closePreview = () => { setShowFiles(false); setPreviewPath(null); };
  const openFilePreview = useCallback((path: string) => {
    setPreviewPath({ path });
    setShowFiles(true);
  }, []);
  const openMarkdownPreview = useCallback((path: string) => {
    setPreviewPath({ path, markdown: true });
    setShowFiles(true);
  }, []);
  const [steerHint, setSteerHint] = useState<string | null>(null);
  // 群聊：成员、正在说话的人后面排着谁、群设置
  const members = group ? group.members.flatMap((id) => agents.find((a) => a.id === id) ?? []) : [];
  const who = (id?: string) => agents.find((a) => a.id === id);
  const [showSettings, setShowSettings] = useState(false);
  const refreshResources = useCallback(() => {
    void api.databases().then(setAllDatabases).catch(() => {});
    void api.servers().then(setAllServers).catch(() => {});
  }, []);
  const selectableDbs = !group && !detail?.database ? allDatabases : [];
  const selectableServers = !group && !detail?.server && !detail?.database ? allServers : [];
  const resourceEnvOf = useCallback((r: ResourceRef): 'prod' | 'test' | undefined => {
    if (r.kind === 'db') return allDatabases.find((d) => d.name === r.name)?.env;
    return allServers.find((s) => s.name === r.name)?.env;
  }, [allDatabases, allServers]);
  const toggleResource = useCallback((r: ResourceRef) => {
    setResources((prev) => prev.some((x) => x.kind === r.kind && x.name === r.name)
      ? prev.filter((x) => !(x.kind === r.kind && x.name === r.name))
      : [...prev, r]);
  }, []);
  const mention = useMentions(members, input, setInput, inputRef);
  const fileMention = useFileMentions(sessionId, !group ? detail?.workspace : null, input, setInput, setRefs, inputRef, {
    databases: selectableDbs,
    servers: selectableServers,
    setResources,
    onOpen: refreshResources,
  });
  const speaking = turns.findLast((t) => t.streaming)?.speaker;
  const loadChanges = useCallback(() => { void api.changes(sessionId).then(setChanges).catch(() => {}); }, [sessionId]);
  const loadGit = useCallback((ws?: string | null) => {
    if (group || !(ws ?? detail?.workspace)) { setGit(null); setPrOv(null); return; }
    void api.gitStatus(sessionId).then((st) => {
      setGit(st);
      setPrOv((prior) => st.isRepo && prior?.branch === st.branch ? prior : null);
    }).catch(() => {});
  }, [sessionId, group, detail?.workspace]);

  const load = useCallback(async () => {
    const [d, m] = await Promise.all([api.session(sessionId), api.messages(sessionId)]);
    setDetail(d);
    // 还在后台回答的话，接着显示正在生成的内容
    if (!getLive(sessionId).busy) setTurns(m);
    setLoaded(true);
    loadChanges();
    loadGit(d.workspace);
  }, [sessionId, loadChanges, loadGit, setTurns]);

  // 从看板跳到快速唤起或定时任务时，主窗口没有订阅它的输出。展示本轮要求，结束后读取落库回复。
  const [external, setExternal] = useState<{ at: number; prompt: string } | null>(null);
  useEffect(() => {
    if (!fromBoard || !active || busy || group) { setExternal(null); return; }
    let disposed = false;
    let watching = false;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const turn = await api.boardTurn(sessionId);
        if (disposed) return;
        setExternal(turn);
        if (turn) timer = setTimeout(check, 2500);
        else if (watching) { await load(); fetchSuggestions(); }
        watching = !!turn;
      } catch {
        // 本地服务短暂断开后仍需重新确认任务是否结束，避免输入框一直锁定。
        if (!disposed) timer = setTimeout(check, 5000);
      }
    };
    void check();
    return () => { disposed = true; clearTimeout(timer); };
  }, [active, busy, fromBoard, group, load, sessionId]);

  const refreshModels = useCallback(() => {
    void api.models().then((r) => setModels(r.models)).catch(() => {});
  }, []);

  useEffect(() => {
    void load();
    refreshModels();
    refreshResources();
  }, [load, refreshModels, refreshResources]);

  // 在设置页新增服务商、填 Key 或切换默认模型后，保持挂载中的对话立即同步最新可选模型与默认模型
  useEffect(() => {
    if (!modelsTick) return;
    refreshModels();
    refreshResources();
    void api.session(sessionId).then(setDetail).catch(() => {});
  }, [modelsTick, sessionId, refreshModels, refreshResources]);

  const changeModel = async (model: string, thinking: Thinking) => {
    setDetail((d) => (d ? { ...d, model, thinking } : d));
    try {
      const synced = await api.setSessionModel(sessionId, model, thinking);
      setDetail((d) => (d ? { ...d, model: synced.model, thinking: synced.thinking } : d));
    } catch (e) {
      setError(String(e));
      void load();
    }
  };
  const changeApproval = async (mode: ApprovalMode) => {
    setDetail((d) => (d ? { ...d, approval: mode } : d));
    try {
      await api.setApproval(sessionId, mode);
    } catch (e) {
      setError(String(e));
      void load();
    }
  };
  const changeMode = async (mode: 'chat' | 'plan') => {
    setDetail((d) => (d ? { ...d, interactionMode: mode } : d));
    try {
      await api.setSessionMode(sessionId, mode);
    } catch (e) {
      setError((e as Error).message);
      void load();
    }
  };
  const rewindTo = async (seq: number) => {
    if (!confirm('回退到这一步提问之前？\n\n这一步及之后的对话消息会移除，Kaze 在这期间修改/新建/删除的文件会自动逆序恢复，你的原话会填回输入框。')) return;
    cancelSuggestions();
    try {
      const r = await api.rewindSession(sessionId, seq);
      const restored = splitAttachments(r.restoredText);
      setInput(restored.text);
      setRefs(restored.refs);
      setResources(restored.resources);
      await load();
      onTurnDone();
      if (r.skippedFiles.length) {
        setError(`已回退消息与 ${r.revertedFiles} 个文件；以下文件因之后被手动改过未覆盖：${r.skippedFiles.join('、')}`);
      }
      requestAnimationFrame(() => inputRef.current?.focus());
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const forkFrom = async (beforeSeq: number) => {
    try {
      const r = await api.forkSession(sessionId, beforeSeq);
      await onOpenForkedSession?.(r.session.id, r.draftText);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const changeServerPerm = async (perm: ServerPerm) => {
    setDetail((d) => (d?.server && !d.server.missing ? { ...d, server: { ...d.server, perm } } : d));
    try {
      await api.setServerPerm(sessionId, perm);
    } catch (e) {
      setError((e as Error).message);
      void load();
    }
  };
  const changeDbPerm = async (perm: ServerPerm) => {
    setDetail((d) => (d?.database && !d.database.missing ? { ...d, database: { ...d.database, perm } } : d));
    try {
      await api.setDbPerm(sessionId, perm);
    } catch (e) {
      setError((e as Error).message);
      void load();
    }
  };
  const revertChange = async (id: number) => {
    try {
      await api.revertChange(id);
    } catch (e) {
      setError((e as Error).message);
    }
    loadChanges();
  };

  // 问题较多时从第一项开始看。用户正在翻历史时不移动阅读位置。
  const followLatest = useCallback((el: HTMLDivElement) => {
    const card = question && el.querySelector<HTMLElement>('.question-card');
    if (card && card.offsetHeight + 64 > el.clientHeight) {
      el.scrollTop += card.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [question]);
  // 跟着往下滚：滚到真正的最底下（含底部留白）。滚到最后一个元素会差一截留白，从最底下往回挪，就被当成用户往上翻了
  useEffect(() => {
    const el = listRef.current;
    if (el && stick.current) followLatest(el);
  }, [turns, followLatest]);
  // 图片、公式和图表会异步改变消息高度；只在用户本来跟随底部时继续跟随。
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const resize = new ResizeObserver(() => {
      if (stick.current) followLatest(el);
    });
    resize.observe(el); // 输入框自动增高或手动拉伸也会改变消息区高度
    for (const child of el.children) resize.observe(child);
    return () => resize.disconnect();
  }, [turns.length, loaded, followLatest]);
  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const top = el.scrollTop;
    const gap = el.scrollHeight - top - el.clientHeight;
    // 在最底下（包括内容变短被顶到底）→ 跟；往上翻了 → 不跟；又翻回到底附近 → 接着跟
    if (gap <= 1) stick.current = true;
    else if (top < lastTop.current) stick.current = false;
    else if (gap < 60) stick.current = true;
    lastTop.current = top;
    const card = question && el.querySelector('.question-card');
    setAway(card ? card.getBoundingClientRect().top >= el.getBoundingClientRect().bottom - 32 : !stick.current);
  };
  // 直接跳到底，不用平滑滚动：正在生成时平滑滚动的下一帧会把位置往回拉，被当成用户往上翻
  const toBottom = () => {
    stick.current = true;
    setAway(false);
    if (listRef.current) followLatest(listRef.current);
  };

  // 搜索结果跳过来：把命中的消息序号换成列表里的气泡（连续几条助手消息合成了一个气泡），滚过去并闪一下
  const rowOf = (seq: number) => turns.findLastIndex((t) => t.seq != null && t.seq <= seq);
  const goRow = (row: number, smooth: boolean) => {
    stick.current = false;
    void rowRefs.current[row]?.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'instant' });
    setFlash((f) => ({ row, n: (f?.n ?? 0) + 1 }));
  };
  useEffect(() => {
    if (!focus || !loaded) return;
    onFocusDone?.();
    if (focus.seq == null) { setFind(null); return; }
    const rows = [...new Set(focus.seqs.map(rowOf).filter((r) => r >= 0))].sort((a, b) => a - b);
    const row = rowOf(focus.seq);
    if (row < 0) return;
    setFind({ rows, at: Math.max(0, rows.indexOf(row)), words: focus.highlight, query: focus.query });
    goRow(row, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce, loaded]);
  const step = (d: number) => {
    if (!find) return;
    const at = (find.at + d + find.rows.length) % find.rows.length;
    setFind({ ...find, at });
    goRow(find.rows[at], true);
  };
  // 高亮命中的词；当前这一条颜色更深
  useEffect(() => {
    paintHighlights(listRef.current, find?.words ?? [], find ? rowRefs.current[find.rows[find.at]] ?? null : null);
  }, [find, turns]);
  useEffect(() => () => paintHighlights(null, [], null), []);
  useEffect(() => {
    if (!find) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.overlay')) setFind(null);
      if (modDown(e) && e.key.toLowerCase() === 'g') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // 从快速唤起转过来的问题：加载完就自动发出
  useEffect(() => {
    if (!autoSend || !loaded || busy) return;
    onAutoSent?.();
    void send(autoSend);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSend, loaded]);

  /** 事件流的处理：单聊只有一个回答；群聊里每个成员轮到时（turn）开一个新的回答 */
  const onEvent = (e: ChatEvent) => {
    // 并行步骤各自有一个正在生成的回答。
    const patchLast = (f: (t: Turn) => Turn) => setTurns((ts) => {
      const i = ts.findLastIndex((t) => t.streaming && (!e.turnKey || t.turnKey === e.turnKey));
      return i < 0 ? ts : [...ts.slice(0, i), f(ts[i]), ...ts.slice(i + 1)];
    });
    const stopStreaming = (ts: Turn[]) => ts.map(endTurnStream);
    if (e.type === 'turn') {
      setNextUp(e.next ?? null);
      setTurns((ts) => [...(e.turnKey ? ts : stopStreaming(ts)), { role: 'assistant', turnKey: e.turnKey, speaker: e.speaker, relayFrom: e.relayFrom, stage: e.stage, stepTitle: e.stepTitle, text: '', streaming: true }]);
    }
    else if (e.type === 'route') setTurns((ts) => [...ts, { role: 'notice', kind: 'route', speaker: e.speaker, text: e.why }]);
    else if (e.type === 'pass') setTurns((ts) => {
      const i = ts.findLastIndex((t) => t.streaming);
      return i < 0 ? ts : [...ts.slice(0, i), { role: 'notice', kind: 'pass', speaker: e.speaker, text: '没有补充' }, ...ts.slice(i + 1)];
    });
    else if (e.type === 'cap') setTurns((ts) => [...stopStreaming(ts), { role: 'notice', kind: 'cap', seq: e.seq, next: e.next, text: `已经接力 ${e.count} 次` }]);
    else if (e.type === 'plan') setTurns((ts) => {
      const existing = ts.findIndex((t) => t.kind === 'plan' && t.seq === e.seq);
      if (existing >= 0) return [...ts.slice(0, existing), { ...ts[existing], text: e.plan.goal, plan: e.plan }, ...ts.slice(existing + 1)];
      const card: Turn = { role: 'notice', kind: 'plan', seq: e.seq, speaker: e.speaker, text: e.plan.goal, plan: e.plan };
      const planning = ts.findLastIndex((t) => t.streaming && t.stage === 'plan');
      return planning >= 0 ? [...ts.slice(0, planning), card, ...ts.slice(planning + 1)] : [...stopStreaming(ts), card];
    });
    else if (e.type === 'review') setTurns((ts) => {
      const card: Turn = {
        role: 'notice', kind: 'review', seq: e.seq, speaker: e.speaker, text: e.summary,
        review: { stepId: e.stepId, stepTitle: e.stepTitle, worker: e.worker, pass: e.pass, summary: e.summary, issues: e.issues, attempt: e.attempt },
      };
      const reviewing = ts.findLastIndex((t) => t.stage === 'review' && (e.turnKey ? t.turnKey === e.turnKey : t.streaming));
      return reviewing >= 0 ? [...ts.slice(0, reviewing), card, ...ts.slice(reviewing + 1)] : [...(e.turnKey ? ts : stopStreaming(ts)), card];
    });
    else if (e.type === 'resume') setTurns((ts) => {
      const i = ts.findLastIndex((t) => t.streaming);
      return i < 0 ? ts : [...ts.slice(0, i), { role: 'notice', text: e.text }, ...ts.slice(i)];
    });
    else if (e.type === 'assistant_end') patchLast(endTurnStream);
    else if (e.type === 'notice') setTurns((ts) => [...(e.turnKey ? ts.map((t) => t.turnKey === e.turnKey ? endTurnStream(t) : t) : stopStreaming(ts)), { role: 'notice', text: e.text }]);
    else if (e.type === 'verification') patchLast((t) => ({
      ...t,
      verification: { state: e.state, text: e.text },
    }));
    else if (e.type === 'assistant_step' || e.type === 'correction' || e.type === 'delta' || e.type === 'thinking' || e.type === 'retry' || e.type === 'tool' || e.type === 'output' || e.type === 'activity') {
      patchLast((t) => updateTurnContent(t, e));
      if (e.type === 'tool' && e.state === 'end' && e.name.startsWith('git_') && e.name !== 'git_status') {
        prCache.invalidate();
        setPrOv(null);
      }
      if (e.type === 'tool' && e.state === 'end' && (e.activity?.kind === 'file' || e.activity?.kind === 'patch')) {
        loadChanges();
        loadGit();
      }
    }
    else if (e.type === 'approval') { setApprovalError(null); setApproval(e); }
    else if (e.type === 'question') setQuestion(e);
    else if (e.type === 'user_injected') {
      setSteerHint(null);
      setTurns((ts) => [
        ...stopStreaming(ts),
        { role: 'user', text: e.text },
        { role: 'assistant', text: '', thinking: '', streaming: true, tools: [] },
      ]);
    }
    else if (e.type === 'compact') patchLast((t) => ({ ...t, compacting: e.state === 'start' }));
    else if (e.type === 'vision') {
      patchLast((t) => ({ ...t, looking: e.state === 'start' ? e.model : undefined }));
      // 看完了：用户那条消息下面标上是谁看的
      if (e.state === 'end') setTurns((ts) => {
        const i = ts.findLastIndex((t) => t.role === 'user' && !!t.images?.length);
        return i < 0 ? ts : [...ts.slice(0, i), { ...ts[i], seenBy: e.model }, ...ts.slice(i + 1)];
      });
    }
    else if (e.type === 'usage')
      patchLast((t) => {
        const u = t.usage ?? { input: 0, cacheRead: 0, output: 0, costUsd: 0 };
        return { ...t, usage: { input: u.input + e.input, cacheRead: u.cacheRead + e.cacheRead, output: u.output + e.output, costUsd: u.costUsd + e.costUsd, lastCallTokens: e.lastCallTokens ?? u.lastCallTokens } };
      });
    else if (e.type === 'error') setError(e.message);
  };

  /** 每次开始说话加一，晚到的重新加载不会盖掉新的一轮 */
  const runRef = useRef(0);
  const stream = async (start: () => { done: Promise<void>; abort: () => void }) => {
    const run = ++runRef.current;
    cancelSuggestions();
    setError(null);
    setBusy(true);
    let streamFailed = false;
    const { done, abort } = start();
    updateLive(sessionId, { abort });
    try {
      await done;
    } catch (e) {
      streamFailed = true;
      if ((e as Error).name !== 'AbortError') setError(String(e));
    } finally {
      setBusy(false);
      setApproval(null);
      setQuestion(null);
      setSteerHint(null);
      setNextUp(null);
      setTurns((ts) => ts.map(endTurnStream));
      void api.session(sessionId).then(setDetail);
      loadChanges();
      loadGit();
      if (group) {
        loadChanges();
        // 群聊被停止时，后台随后会记一行「已停止…」，这边已经断开收不到：稍等一下按后台记下的重新显示
        const reloadRun = ++runRef.current;
        setTimeout(() => { if (runRef.current === reloadRun) void api.messages(sessionId).then(setTurns).catch(() => {}); }, 800);
      }
      if (!streamFailed && !getLive(sessionId).error && (group || runRef.current === run)) {
        const last = getLive(sessionId).turns.at(-1);
        const waitingRelay = last?.kind === 'cap' && !last.done;
        if (!waitingRelay) fetchSuggestions();
      }
      onTurnDone();
    }
  };

  /**
   * 输入框里按 ↑ / ↓ 翻发过的话：先是这个对话里的（从最近的往前），再是别的对话里最近发的。
   * 输入框是空的才开始翻；翻的过程中一直按 ↑ / ↓ 换，打字或点一下输入框就停在当前这条；
   * ↓ 翻过最新的一条回到翻之前的草稿。
   */
  const history = useRef<{ at: number; list: string[]; draft: { text: string; refs: string[]; resources: ResourceRef[] } } | null>(null);
  const recall = (dir: 1 | -1): boolean => {
    let h = history.current;
    if (!h) {
      if (dir === -1 || input.trim() || refs.length || resources.length) return false;
      const own = turns.filter((t) => t.role === 'user').map((t) => t.text).reverse();
      const list = [...new Set([...own, ...loadSent()])].filter((t) => t.trim());
      if (!list.length) return false;
      h = history.current = { at: -1, list, draft: { text: input, refs, resources } };
    }
    const at = h.at + dir;
    if (at >= h.list.length) return true;
    h.at = at;
    const next = at < 0 ? h.draft : splitAttachments(h.list[at]);
    if (at < 0) history.current = null;
    setInput(next.text);
    setRefs(next.refs);
    setResources(next.resources);
    requestAnimationFrame(() => {
      const ta = inputRef.current;
      if (ta) ta.setSelectionRange(ta.value.length, ta.value.length);
    });
    return true;
  };

  const send = async (preset?: string) => {
    if (external) return;
    const typed = (preset ?? input).trim();
    const text = preset ? typed : withAttachments(typed, refs, resources);
    const pics = preset ? [] : images;
    if (!text && !pics.length) return;
    if (busy) {
      if (!group) await sendSteer('steer', text, pics, !preset);
      return;
    }
    if (text) rememberSent(text);
    history.current = null;
    if (!preset) {
      setInput('');
      setRefs([]);
      setResources([]);
      setImages([]);
      mention.close();
      fileMention.close();
    }
    stick.current = true;
    setAway(false);
    // 群聊：先只放用户的话，谁来回答由后台决定（turn 事件）
    setTurns((t) => [...t, { role: 'user', text, ...(pics.length ? { images: pics.map((p) => p.url) } : {}) }, ...(group ? [] : [{ role: 'assistant' as const, text: '', thinking: '', streaming: true, tools: [] }])]);
    await stream(() => api.chat(sessionId, text, onEvent, pics.map(({ data, mimeType }) => ({ data, mimeType }))));
  };

  /** 运行中插话纠偏（steer）或排队（queue） */
  const sendSteer = async (mode: 'steer' | 'queue', textArg?: string, picsArg?: PendingImage[], clearComposer = true) => {
    const typed = input.trim();
    const text = textArg ?? withAttachments(typed, refs, resources);
    const pics = picsArg ?? images;
    if ((!text && !pics.length) || group) return;
    try {
      const r = await api.steer(sessionId, text, mode, pics.map(({ data, mimeType }) => ({ data, mimeType })));
      if (r.idle) {
        await send(text);
        return;
      }
      cancelSuggestions();
      if (text) rememberSent(text);
      if (clearComposer) {
        setInput('');
        setRefs([]);
        setResources([]);
        setImages([]);
        fileMention.close();
      }
      setSteerHint(mode === 'queue' ? '已加入排队：本轮回答结束后自动继续处理' : '已插话纠偏：当前工具步跑完后立即插入上下文');
      stick.current = true;
      setAway(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const answerQuestion = async (answers: QuestionAnswers | null) => {
    if (!question) return;
    const req = question;
    stick.current = true;
    setAway(false);
    try {
      await api.answerQuestion(req.id, answers);
      clearRequest(sessionId, req);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** 群聊接力到上限：继续或先到这里 */
  const relay = async (seq: number, go: boolean) => {
    setTurns((ts) => ts.map((t) => (t.kind === 'cap' && t.seq === seq ? { ...t, done: go ? '你选了继续接力' : '你选了先到这里' } : t)));
    if (!go) {
      void api.endRelay(sessionId, seq).catch((e: Error) => setError(e.message));
      return;
    }
    await stream(() => api.continueRelay(sessionId, seq, onEvent));
  };

  /** 红线操作输错了服务器名：弹窗留着，显示原因 */
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const answer = async (approve: boolean, remember: boolean, confirm?: string) => {
    if (!approval) return;
    const req = approval;
    setApprovalError(null);
    try {
      await api.answerApproval(req.id, approve, remember, confirm);
      clearRequest(sessionId, req);
    } catch (e) {
      if (confirm !== undefined) setApprovalError((e as Error).message);
      else setError(String(e));
    }
  };

  // 欢迎页上的「不带记忆」：还没聊过时能换；侧边栏的小标记跟着刷新
  const toggleMemory = async (off: boolean) => {
    try {
      await api.setSessionMemory(sessionId, off);
      setDetail(await api.session(sessionId));
      onTurnDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const tokens = detail?.usage.tokens ?? 0;
  const activeChangedFiles = new Set(changes.filter((c) => !c.reverted).map((c) => c.path)).size;
  return (
    <div className="chat">
      <header className="chat-header drag">
        <div className="header-left">
          {fromBoard && <button className="chip-btn board-return" onClick={onBoard}>← 返回看板</button>}
          {editingTitle ? (
            <RenameInput
              value={title ?? detail?.title ?? ''}
              className="chat-title-input"
              onDone={(t) => {
                setEditingTitle(false);
                if (t) void api.renameSession(sessionId, t).then(onTurnDone).catch((e: Error) => setError(e.message));
              }}
            />
          ) : (
            <button className="chat-title" title="点一下改名" onClick={() => setEditingTitle(true)}>{title ?? detail?.title ?? ''}</button>
          )}
          {detail?.server && (
            detail.server.missing
              ? <span className="chip-btn folder-chip missing" title="这台服务器已经从 Kaze 里删掉了"><ServerIcon />服务器已删除</span>
              : <span className="chip-btn server-chip" title={`${address(detail.server)}${detail.server.alias ? `（SSH 配置里的 ${detail.server.alias}）` : ''}`}>
                  <ServerIcon />{detail.server.name}<EnvBadge env={detail.server.env} />
                </span>
          )}
          {detail?.database && (
            detail.database.missing
              ? <span className="chip-btn folder-chip missing" title="这个连接已经从 Kaze 里删掉了"><DbIcon />连接已删除</span>
              : <span className="chip-btn server-chip" title={`${DB_KIND[detail.database.kind].label}${detail.database.version ? ` ${detail.database.version}` : ''} · ${dbAddress(detail.database)}${detail.database.viaName ? `\n经过服务器「${detail.database.viaName}」连` : ''}`}>
                  <DbIcon />{detail.database.name}<EnvBadge env={detail.database.env} />
                </span>
          )}
        </div>
        <div className="chips">
          {group && (
            <span className="group-members">
              {members.map((a) => (
                <button key={a.id} className="member-face" title={`${nameOf(a)} · 点一下私聊`} aria-label={`和${a.name}私聊`} onClick={() => onOpenMember?.(a.id)}>
                  <AgentAvatar agent={a} size={24} className={speaking === a.id ? 'live' : ''} />
                </button>
              ))}
            </span>
          )}
          {!group && git?.isRepo && <GitChip git={git} pr={prOv?.pr} onClick={() => setShowGit(true)} />}
          {detail?.workspace && (
            detail.workspaceMissing ? (
              <span className="chip-btn folder-chip missing" title={`文件夹不见了：${detail.workspace}`}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.6h5.95a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z" /></svg>
                {folderName(detail.worktreeParent || detail.workspace)}（不见了）
              </span>
            ) : (
              <button
                className={`chip-btn folder-chip ${showFiles ? 'on' : ''}`}
                title={detail.worktreeParent
                  ? `项目：${detail.worktreeParent}\nWorktree 隔离目录：${detail.workspace}\n点一下展开或收起右侧文件浏览与预览栏`
                  : `${detail.workspace}\n点一下展开或收起右侧文件浏览与预览栏`}
                onClick={() => {
                  if (showFiles) {
                    setShowFiles(false);
                    setPreviewPath(null);
                  } else {
                    setPreviewPath(null);
                    setShowFiles(true);
                  }
                }}
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.6h5.95a1 1 0 0 1 1 1v6.9a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z" /></svg>
                <span className="folder-chip-name">{folderName(detail.worktreeParent || detail.workspace)}</span>
                {activeChangedFiles > 0 && <span className="git-dirty-tag" title={`本会话改了 ${activeChangedFiles} 个文件`}>{activeChangedFiles}</span>}
              </button>
            )
          )}
          {prism && !group && <PrismVial
            model={models.find((m) => m.ref === detail?.model)}
            used={turns.findLast((t) => t.usage?.lastCallTokens)?.usage?.lastCallTokens}
          />}
          <SessionMenu
            isGroup={!!group}
            tokens={tokens}
            costUsd={detail?.usage.costUsd ?? 0}
            memoryOff={detail?.memoryOff}
            workspace={detail?.workspace}
            workspaceMissing={detail?.workspaceMissing}
            project={detail?.project}
            changesCount={activeChangedFiles}
            canNote={!busy && turns.some((t) => t.role === 'user')}
            onOpenChanges={changes.length > 0 ? () => setShowChanges(true) : undefined}
            onOpenProjectMemory={detail?.project && onOpenProjectMemory ? () => onOpenProjectMemory(detail.project!.root) : undefined}
            onOpenNote={!group ? () => setNoting(true) : undefined}
            onOpenFolder={detail?.workspace && !detail.workspaceMissing ? () => void window.kaze.openFolder(detail.workspace!) : undefined}
            onOpenGroupSettings={group ? () => setShowSettings((v) => !v) : undefined}
          />
        </div>
      </header>
      <div className="chat-main">
      <div className="chat-pane">
      {find && (
        <div className="findbar">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden><circle cx="7" cy="7" r="4.6" /><path d="m10.4 10.4 3.4 3.4" /></svg>
          <span className="findbar-q">{find.query}</span>
          <span className="findbar-n">第 {find.at + 1} / {find.rows.length} 处</span>
          <button title={`上一处（${mod('G', true)}）`} disabled={find.rows.length < 2} onClick={() => step(-1)}><svg width="12" height="12" viewBox="0 0 12 12"><path d="M3 7.5 6 4.5l3 3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
          <button title={`下一处（${mod('G')}）`} disabled={find.rows.length < 2} onClick={() => step(1)}><svg width="12" height="12" viewBox="0 0 12 12"><path d="M3 4.5 6 7.5l3-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
          <button title="关闭（esc）" onClick={() => setFind(null)}><svg width="11" height="11" viewBox="0 0 12 12"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg></button>
        </div>
      )}
      <div className={`messages ${find ? 'finding' : ''}`} ref={listRef} onScroll={onScroll}>
        {loaded && !turns.length && !external && (group
          ? <GroupWelcome group={group} members={members} skillNames={skillNames} folder={detail?.workspace} onFolder={onPickFolder} onPick={(t) => { setInput(t); inputRef.current?.focus(); }} />
          : <Welcome
              agent={agent}
              folder={detail?.worktreeParent || detail?.workspace}
              db={detail?.database && !detail.database.missing ? detail.database.name : undefined}
              onPick={(t) => { setInput(t); inputRef.current?.focus(); }}
              memory={detail?.memoryAvailable ? { off: detail.memoryOff, onToggle: (off) => void toggleMemory(off) } : undefined}
            />)}
        {turns.map((t, i) =>
          t.role === 'notice' ? (
            t.kind === 'route' ? (
              <div key={i} className="route-line">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="M3 8h9M9 4.5 12.5 8 9 11.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
                没有 @ 人，由 <b>{who(t.speaker)?.name ?? '成员'}</b> 回答{t.text ? ` · ${t.text}` : ''}
              </div>
            ) : t.kind === 'pass' ? (
              <div key={i} className="pass-line"><AgentAvatar agent={who(t.speaker)} size={18} />{who(t.speaker)?.name ?? '成员'}：没有补充</div>
            ) : t.kind === 'cap' ? (
              <RelayCard key={i} count={t.text} next={who(t.next)} done={t.done} busy={busy} onContinue={() => void relay(t.seq!, true)} onEnd={() => void relay(t.seq!, false)} />
            ) : t.kind === 'plan' && t.plan ? (
              <PlanCard key={i} plan={t.plan} leader={who(t.speaker)} agents={agents} />
            ) : t.kind === 'review' && t.review ? (
              <ReviewCard key={i} reviewer={who(t.speaker)} worker={who(t.review.worker)} review={t.review} />
            ) : (
              <div key={i} className="notice-line"><span>{t.text}</span></div>
            )
          ) : t.role === 'user' ? (
            <UserTurn
              key={i}
              text={t.text}
              images={t.images}
              seenBy={t.seenBy}
              rowRef={(el) => { rowRefs.current[i] = el; }}
              className={flash?.row === i ? `flash f${flash.n % 2}` : ''}
              onOpenRef={openFilePreview}
              envOf={resourceEnvOf}
              onRewind={!group && !busy && t.seq != null ? () => void rewindTo(t.seq!) : undefined}
              onFork={!group && !busy && t.seq != null ? () => void forkFrom(t.seq!) : undefined}
            />
          ) : (
            <div key={i} ref={(el) => { rowRefs.current[i] = el; }} className={`agent-row ${flash?.row === i ? `flash f${flash.n % 2}` : ''}`}>
            <AgentAvatar agent={group ? who(t.speaker) : agent} size={26} className={t.streaming ? 'live' : ''} state={turnFace(t)} />
            <div className="agent-turn">
              {group && (
                <div className="speaker-head">
                  <b>{who(t.speaker)?.name ?? '已离开的成员'}</b>
                  {who(t.speaker)?.role && <span className="muted small">{who(t.speaker)!.role}</span>}
                  {t.relayFrom && <span className="relay-tag">接 {who(t.relayFrom)?.name ?? '成员'} 的话</span>}
                  {!(t.stage === 'plan' && !t.streaming) && stageLabel(t.stage, t.stepTitle) && <span className={`stage-tag st-${t.stage}`}>{stageLabel(t.stage, t.stepTitle)}</span>}
                  {t.streaming && nextUp && <span className="next-tag">接下来：{who(nextUp)?.name}</span>}
                </div>
              )}
              {t.compacting && <div className="compacting">对话比较长了，正在把前面的内容整理成摘要…</div>}
              {t.looking && <div className="compacting">{models.find((m) => m.ref === detail?.model)?.name ?? '现在的模型'} 看不了图，正在请 {t.looking} 看图、把图里的字抄下来…</div>}
              {t.retrying && <div className="compacting">{t.retrying}</div>}
              <AssistantContent turn={t} documents={documents[i]} pendingQuestion={!!question} changes={changeMap} onView={setViewing} onRevert={(id) => void revertChange(id)} onPreviewFile={openFilePreview} onPreviewOffice={openOfficePreview} showLocalScope={!!detail?.server}
                onAllowWrite={detail?.server && !detail.server.missing && detail.server.perm === 'read' ? () => void changeServerPerm('ask')
                  : detail?.database && !detail.database.missing && detail.database.perm === 'read' ? () => void changeDbPerm('ask') : undefined}
                renderText={(text) => {
                  const confirmation = parseConfirmation(text);
                  if (confirmation) return <QuestionHistoryCard {...confirmation} />;
                  return <ChatMarkdown streaming={!!t.streaming} onOpenFile={openMarkdownPreview}>
                    {group ? withMentions(text, members) : text}
                  </ChatMarkdown>;
                }} />
              {!t.streaming && !busy && !group && i === turns.length - 1 && detail?.interactionMode === 'plan' && !!t.text.trim() && (
                <div className="plan-act-bar">
                  <span className="muted small">当前为只读规划模式，方案确认无误后可一键开始落地：</span>
                  <button
                    className="btn-primary small"
                    onClick={async () => {
                      await changeMode('chat');
                      await send('请按上面的方案开始执行。');
                    }}
                  >
                    按此方案开始执行 →
                  </button>
                </div>
              )}
              {!t.streaming && !!t.text && !t.usage && <div className="msg-actions"><CopyButton text={t.text} /></div>}
              {t.usage && !t.streaming && (
                <div className="meta msg-actions">
                  {!!t.text && <CopyButton text={t.text} />}
                  {formatTokens(t.usage.input + t.usage.cacheRead + t.usage.output)} token
                  {' · '}缓存命中 {Math.round((t.usage.cacheRead / Math.max(1, t.usage.input + t.usage.cacheRead)) * 100)}%
                  {' · '}{formatCost(t.usage.costUsd)}
                </div>
              )}
            </div>
            </div>
          ),
        )}
        {external && <div className="banner" role="status">后台正在处理 · {external.prompt || '等待回复'}</div>}
        {question && <QuestionCard key={question.id} req={question} who={(group ? who(speaking) : agent)?.name ?? 'Kaze'} onAnswer={(a) => void answerQuestion(a)} />}
        {error && <div className="error">出错了：{error}</div>}
        {/* 和上面隔开一点留白 */}
        <div />
      </div>
      <div className="composer-wrap">
        {away && (
          <button className="to-bottom" onClick={toBottom}>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M8 3v10M3.5 8.5 8 13l4.5-4.5" /></svg>
            {question ? '回到待确认项' : busy ? '回到最新' : '回到底部'}
          </button>
        )}
        {group && <div className="to-hint">{mentionHint(input, group, members)}</div>}
        {!group && steerHint && <div className="to-hint steer-hint">{steerHint}</div>}
        {!busy && !external && !approval && !question && turns.length > 0 && nextSuggestions.length > 0 && (
          <NextSteps
            items={nextSuggestions}
            onSend={(text) => { cancelSuggestions(); void send(text); }}
            onFill={(text) => {
              history.current = null;
              setInput(text);
              requestAnimationFrame(() => {
                const ta = inputRef.current;
                if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
              });
            }}
            onDismiss={cancelSuggestions}
          />
        )}
        {group ? mention.popup : fileMention.popup}
        <div
          className={`composer ${dragging ? 'dropping' : ''}`}
          onPaste={(e) => {
            if (attachFiles(e.clipboardData.files, e.clipboardData.getData('text/plain'))) e.preventDefault();
          }}
          onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
          onDrop={(e) => {
            setDragging(false);
            if (attachFiles(e.dataTransfer.files)) e.preventDefault();
          }}
        >
          {prism && (() => {
            const cat = resolvePrismCatState({
              error,
              approval,
              question,
              busy,
              external: !!external,
              latestTurn,
              hasDraft: !!(input.trim() || refs.length || images.length || resources.length),
              dragging,
              celebrating: prismHappy,
            });
            return <PrismCat state={cat.state} label={cat.label} />;
          })()}
          <ComposerResize inputRef={inputRef} />
          {dragging && <div className="drop-hint">{group ? '松手，把图片放进来' : '松手，把文件放进来'}</div>}
          <div className="composer-attachments">
            <ImageStrip images={images} onRemove={(id) => setImages((l) => l.filter((x) => x.id !== id))} />
            <ResourceChips resources={resources} envOf={resourceEnvOf} onRemove={toggleResource} />
            <RefChips refs={refs} onOpen={openFilePreview} onRemove={(p) => setRefs((r) => r.filter((x) => x !== p))} />
          </div>
          <textarea
            ref={inputRef}
            value={input}
            placeholder={
              group
                ? '在群里说点什么，打 @ 点名'
                : busy
                  ? '回答进行中：直接输入按 Enter 可插话纠偏（Alt+Enter 排队下一条）…'
                  : detail?.interactionMode === 'plan'
                    ? `【规划模式】先和 ${agent?.name ?? 'Kaze'} 对齐方案（打 @ 可快速引用文件 / 数据库 / 服务器）…`
                    : detail?.workspace
                      ? detail.worktreeBranch
                        ? `在「${folderName(detail.worktreeParent || detail.workspace)}」的隔离分支 ${detail.worktreeBranch} 里做点什么（打 @ 引用文件 / 数据库 / 服务器）…`
                        : `让 ${agent?.name ?? 'Kaze'} 在「${folderName(detail.workspace)}」里做点什么（打 @ 引用文件 / 数据库 / 服务器）…`
                      : detail?.server && !detail.server.missing
                        ? `让 ${agent?.name ?? 'Kaze'} 在本机或「${detail.server.name}」上操作…`
                        : (selectableDbs.length > 0 || selectableServers.length > 0)
                        ? `和 ${agent?.name ?? 'Kaze'} 说点什么（打 @ 可选中数据库或服务器）…`
                        : `和 ${agent?.name ?? 'Kaze'} 说点什么…`
            }
            rows={2}
            onChange={(e) => {
              history.current = null;
              setInput(e.target.value);
              requestAnimationFrame(group ? mention.sync : fileMention.sync);
            }}
            onClick={() => {
              history.current = null;
              if (group) mention.sync();
              else fileMention.sync();
            }}
            onBlur={() => { mention.close(); fileMention.close(); }}
            onKeyDown={(e) => {
              if (group ? mention.onKeyDown(e) : fileMention.onKeyDown(e)) return;
              if (e.key === 'Tab' && e.shiftKey && !group && detail && !busy) {
                e.preventDefault();
                void changeMode(detail.interactionMode === 'plan' ? 'chat' : 'plan');
                return;
              }
              if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) {
                if (recall(e.key === 'ArrowUp' ? 1 : -1)) e.preventDefault();
                return;
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (busy && !group && e.altKey) void sendSteer('queue');
                else void send();
              }
            }}
          />
          <div className="composer-bar">
            {!group && <button
              className="composer-plus"
              title={detail?.server ? '引用本机文件，可让 Kaze 读取或上传到服务器' : '引用文件：选几个文件让 Kaze 看'}
              aria-label="引用文件"
              onClick={() => void window.kaze.pickFiles(detail?.workspace ?? undefined).then(async (paths) => {
                // 选的是图片就当图片发，别的文件照旧引用
                const isImage = (p: string) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(p);
                const files = paths.filter((p) => !isImage(p));
                if (files.length) setRefs((r) => [...new Set([...r, ...files])]);
                const blobs: Blob[] = [];
                for (const p of paths.filter(isImage)) {
                  const f = await window.kaze.readImage(p);
                  if (f) blobs.push(base64Blob(f.data, f.mimeType));
                }
                if (blobs.length) await addImages(blobs);
                inputRef.current?.focus();
              })}
            >
              <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden><path d="M7 2v10M2 7h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            </button>}
            {!group && detail && (
              <ResourcePickerButton
                databases={selectableDbs}
                servers={selectableServers}
                selected={resources}
                disabled={busy}
                onOpen={refreshResources}
                onToggle={toggleResource}
              />
            )}
            {group && <span className="chip" title="每个成员用自己的模型，在它的单聊里换">各自的模型</span>}
            {detail && !group && (
              <ModelPicker key={sessionId} models={models} model={detail.model} thinking={detail.thinking} disabled={busy} onOpen={refreshModels} onChange={(m, t) => void changeModel(m, t)} />
            )}
            {detail?.server && !detail.server.missing && <ServerPermPicker server={detail.server} onChange={(p) => void changeServerPerm(p)} />}
            {detail?.database && !detail.database.missing
              ? <DbPermPicker db={detail.database} onChange={(p) => void changeDbPerm(p)} />
              : detail && <ApprovalPicker mode={detail.approval} local={!!detail.server} onChange={(m) => void changeApproval(m)} />}
            {!group && detail && !detail.server && !detail.database && (
              <ModeToggle mode={detail.interactionMode ?? 'chat'} disabled={busy} onChange={(m) => void changeMode(m)} />
            )}
            <span className="spacer" />
            {busy ? (
              <div className="composer-run-btns">
                {!group && !!(input.trim() || refs.length || resources.length || images.length) && (
                  <>
                    <button className="btn-outline small steer-btn" title="本轮结束后接着处理（Alt+Enter）" onClick={() => void sendSteer('queue')}>排队</button>
                    <button className="btn-primary small steer-btn" title="当前工具步跑完后立即插入纠偏（Enter）" onClick={() => void sendSteer('steer')}>插话</button>
                  </>
                )}
                <button className="send stop" title="停止" onClick={() => void api.stop(sessionId).catch(() => getLive(sessionId).abort())}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden><rect x="2" y="2" width="8" height="8" rx="2" fill="currentColor" /></svg></button>
              </div>
            ) : (
              <button className="send" title="发送（Enter）" disabled={!!external || (!input.trim() && !refs.length && !images.length)} onClick={() => void send()}><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden><path d="M8 13V3.5M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
            )}
          </div>
        </div>
      </div>
      </div>
      {showFiles && (previewPath?.office ?
        <OfficePreview key={previewPath.office.revision ?? previewPath.office.id} file={previewPath.office} onClose={closePreview}
          drafts={officeDrafts.current} onSave={draft => saveOffice(previewPath.office!.revision!, draft)} /> :
        <FileDrawer
          sessionId={sessionId}
          workspace={detail?.workspaceMissing ? null : detail?.workspace}
          changes={changes}
          selection={previewPath}
          activePath={previewPath?.path ?? null}
          fromMarkdown={previewPath?.markdown}
          onSelectPath={(path) => setPreviewPath(path ? { path } : null)}
          onMarkdownPath={openMarkdownPreview}
          onAttachRef={!group ? (absPath) => {
            setRefs((r) => (r.includes(absPath) ? r : [...r, absPath]));
            inputRef.current?.focus();
          } : undefined}
          onViewDiff={setViewing}
          onClose={closePreview}
        />
      )}
      </div>
      {active && approval && <SoraApprovalFrame key={approval.id} agent={group ? who(speaking) : agent} danger={'redline' in approval && !!approval.redline} onDeny={() => void answer(false, false)}>
        <SessionApproval req={approval} who={(group ? who(speaking) : agent)?.name ?? 'Kaze'} error={approvalError}
          folder={detail?.workspace ? folderName(detail.worktreeParent || detail.workspace) : null} onAnswer={answer} />
        <button className="btn-outline board-later" onClick={onBoard}>稍后处理 · 会话看板</button>
      </SoraApprovalFrame>}
      {group && showSettings && (
        <GroupSettings
          group={group}
          agents={agents}
          skillNames={skillNames}
          onChanged={() => onGroupChanged?.()}
          onAgentsChanged={() => onGroupChanged?.()}
          onClose={() => setShowSettings(false)}
          onOpenMember={(id) => onOpenMember?.(id)}
          onDelete={async () => {
            if (!confirm(`删除群「${group.name}」？\n\n它的 ${group.topics} 个话题会一起删掉。成员本身和它们的记忆不受影响；群公告（${group.noticePath ?? '没有'}）留在笔记文件夹里。`)) return;
            try {
              await api.deleteGroup(group.id);
              onGroupDeleted?.();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        />
      )}
      {showGit && git?.isRepo && (
        <GitDialog
          sessionId={sessionId}
          git={git}
          key={sessionId + git.branch}
          onOverview={setPrOv}
          onCommitted={(status) => {
            if (status) {
              setGit(status);
              if (status.branch !== git.branch || status.ahead !== git.ahead) setPrOv(null);
            } else loadGit();
            loadChanges();
          }}
          onAskAgent={(promptText) => {
            setShowGit(false);
            if (detail?.interactionMode === 'plan') void changeMode('chat');
            void send(promptText);
          }}
          onPreviewFile={(filePath) => {
            setShowGit(false);
            openFilePreview(filePath);
          }}
          onClose={() => setShowGit(false)}
        />
      )}
      {showChanges && <ChangesDialog changes={changes} onClose={() => setShowChanges(false)} onView={setViewing} onRevert={(id) => void revertChange(id)} />}
      {viewing !== null && <DiffDialog changeId={viewing} change={changeMap.get(viewing)} onClose={() => setViewing(null)} onRevert={() => { void revertChange(viewing); setViewing(null); }} />}
      {noting && <NoteDialog sessionId={sessionId} onClose={() => setNoting(false)} onSaved={onTurnDone} />}
    </div>
  );
}

/** 用户说的一句话：引用的文件显示成标签，下面有复制、按轮次回退、分叉按钮（鼠标移上来出现） */
function UserTurn({ text, images, seenBy, rowRef, className, onOpenRef, envOf, onRewind, onFork }: {
  text: string; images?: string[]; seenBy?: string; rowRef: (el: HTMLDivElement | null) => void; className: string;
  onOpenRef?: (path: string) => void; envOf?: (r: ResourceRef) => 'prod' | 'test' | undefined; onRewind?: () => void; onFork?: () => void;
}) {
  const { text: body, refs, resources } = splitAttachments(text);
  const confirmation = parseConfirmation(body);
  return (
    <div ref={rowRef} className={`user-row ${className}`}>
      <div className="user-col">
        {!!images?.length && <MessageImages urls={images} seenBy={seenBy} />}
        {(body || refs.length > 0 || resources.length > 0) && <div className="bubble find-scope">
          {confirmation ? <QuestionHistoryCard {...confirmation} /> : body}
          {resources.length > 0 && <ResourceChips resources={resources} envOf={envOf} />}
          {refs.length > 0 && <RefChips refs={refs} onOpen={onOpenRef} />}
        </div>}
        <div className="msg-actions user-actions">
          <CopyButton text={body || refs.join('\n') || resources.map((r) => `${r.kind === 'db' ? '数据库' : '服务器'}：${r.name}`).join('\n')} />
          {onRewind && (
            <button className="copy-btn" title="回退到这一步之前（同时恢复之后改过的文件，原话填回输入框）" onClick={onRewind}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 6.5h6.5a3.5 3.5 0 1 1 0 7H6M5.5 4 3 6.5 5.5 9" /></svg>
              <span>回退</span>
            </button>
          )}
          {onFork && (
            <button className="copy-btn" title="从这一步之前分叉出新对话尝试别的方案（保留当前对话不变）" onClick={onFork}>
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="6.5" r="1.5" /><path d="M4.5 5v6M11.5 8c0 2-2 2.2-7 2.2" /></svg>
              <span>分叉</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
