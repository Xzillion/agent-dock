import { create } from 'zustand';
import { bi } from './i18n';
import { loadSessionReadingState, saveSessionReadingState } from './paper-reading/paper-session-memory';
import { isMissingPaperPlaceholder, paperTitleExactMatch, pickByPaperTitle } from './paper-reading/paper-utils';
import type { RouteMode } from './session-url';
import type { OptimisticMessage } from './timeline';

export type PaneKind = 'primary' | 'secondary';

/**
 * 右栏面板的标签类型。
 *
 * 终端与文件都**不是**会话——但服务端把它们划成了会话的子资源
 * （终端 WS 路径是 /api/sessions/:id/terminal、pty 的 cwd 取自会话；fs 路由同样挂在
 * /api/sessions/:id/fs 下并用会话 cwd 做 realpath 收敛，见 fs-paths.ts）。
 * 所以这两种标签靠 anchorSessionId 锚定一个会话，自己不持有会话。
 */
export type PaneTabKind = 'session' | 'terminal' | 'side-chat' | 'files' | 'paper' | 'raw';

export interface PaneTab {
  /** 标签自身身份，与 sessionId 解耦——同一个会话可以同时开「会话」和「终端」两个标签。 */
  id: string;
  kind: PaneTabKind;
  /** 这个标签所属的主会话；切换主会话时只显示该会话自己的标签。 */
  ownerSessionId?: string;
  /** session / side-chat 的会话 id。 */
  sessionId?: string;
  /** terminal / files 锚定的会话 id（服务端按会话划授权面，见上）。 */
  anchorSessionId?: string;
  /** 标签上显示的名字。 */
  title?: string;
  /** Markdown link target for a file preview tab. */
  filePath?: string;
  /** 目标高亮起始行（1-based）。 */
  fileLine?: number;
  /** 目标高亮结束行（1-based，可选）。 */
  fileEndLine?: number;
  /** 每次点击文件链接递增，用于触发复用 Tab 内的重新选中与滚屏定位。 */
  filePreviewNonce?: number;
  /** 每次显式请求接管或聚焦实时 Agent PTY 时递增，驱动 TerminalPanel 切到 Agent PTY 并聚焦 xterm。 */
  terminalFocusNonce?: number;
  /** 论文伴读目标 PDF 路径。 */
  paperPath?: string;
  /** 论文伴读目标 paperId（持久化文献库标识）。 */
  paperId?: string;
  /** 论文伴读目标显示标题。 */
  paperTitle?: string;
  /** 论文伴读目标跳转页码（1-based）。 */
  paperPage?: number;
  /** 精准行级定位用的锚点原文短语（可选，命中后居中滚动并脉冲高亮）。 */
  paperAnchorText?: string;
  /** 每次点击 PDF 或页码引文递增，驱动 PaperReaderPanel 切换文献或跳转页码。 */
  paperNonce?: number;
  /** 是否在无目标文档时自动恢复上次阅读进度（通过 `+` 显式新建的空白阅读标签为 false）。 */
  paperAutoResume?: boolean;
}

export interface PaperQuotePayload {
  paperId: string;
  title: string;
  page: number;
  quote: string;
}

export interface PaperChatDispatch {
  id: number;
  prompt?: string;
  autoSend: boolean;
  paperQuote?: PaperQuotePayload;
}

export type TerminalTargetMode = 'agent' | 'shell';

interface PaneView {
  paneOpen: boolean;
  activeTabId?: string;
}

const paneKey = (id?: string) => id ?? '';
const emptyPane: PaneView = { paneOpen: false };
let paperTabSeq = 1;
/** 路径身份键：统一分隔符，保留大小写（Linux 上 Paper.pdf 与 paper.pdf 是不同文件）。 */
const normalizePaperPathKey = (p?: string) =>
  p ? p.replace(/\\/g, '/').replace(/\/+$/, '') : undefined;

/**
 * 刷新页面或重新打开某会话时，若内存里还没有该会话的副屏状态，
 * 检查该会话上次是否开着「阅读模式」：若是则自动恢复副屏、上次 PDF 与页码。
 */
function restorePersistedPaperPane(
  state: Pick<Store, 'tabs' | 'paneViews'>,
  sessionId: string | undefined
): { tabs: PaneTab[]; paneViews: Record<string, PaneView>; view: PaneView } | undefined {
  if (!sessionId) return undefined;
  const key = paneKey(sessionId);
  if (state.paneViews[key]) return undefined;
  const saved = loadSessionReadingState(sessionId);
  if (!saved?.open) return undefined;
  const tabId = `paper:${sessionId}`;
  const title = saved.paperTitle?.trim() || bi('阅读模式', 'Reading Mode');
  const existing = state.tabs.some(item => item.id === tabId);
  const tabs = existing
    ? state.tabs
    : [
        ...state.tabs,
        {
          id: tabId,
          kind: 'paper' as const,
          ownerSessionId: sessionId,
          anchorSessionId: sessionId,
          ...(saved.paperId ? { paperId: saved.paperId } : {}),
          ...(saved.paperTitle ? { paperTitle: saved.paperTitle } : {}),
          ...(saved.page !== undefined ? { paperPage: saved.page } : {}),
          paperNonce: 1,
          title
        }
      ];
  const view: PaneView = { paneOpen: true, activeTabId: tabId };
  return { tabs, paneViews: { ...state.paneViews, [key]: view }, view };
}

type Store = {
  /** 主区当前路由语义：root(`/`) / main(`/main`) / home(`/new`) / session(`/sessions/:id`)。 */
  routeMode: RouteMode;
  primarySessionId?: string;
  /** 所有会话的右栏标签，保留挂载以维持终端连接。 */
  tabs: PaneTab[];
  paneViews: Record<string, PaneView>;
  /** 副屏显示状态与标签生命周期分离：隐藏时保留终端等已挂载内容。 */
  paneOpen: boolean;
  activeTabId?: string;
  /** 一次性会话草稿：打开新标签前写入，SessionPane 挂载时取出并聚焦。 */
  sessionDrafts: Record<string, string>;
  /** 跨页交接的首条乐观消息：DraftComposer 提交后写入，SessionPane 首帧直接渲染避免切换空白。 */
  pendingSessionMessages: Record<string, OptimisticMessage[]>;
  /** 各会话终端面板当前所处的连接模式（Agent PTY / Shell），供阻塞卡片动态切换按钮状态。 */
  terminalModes: Record<string, TerminalTargetMode>;
  /** 论文伴读发往主会话的快捷指令（翻译/解释立即发送，或引用填入输入框）。 */
  paperDispatches: Record<string, PaperChatDispatch>;
  setSession(id?: string): void;
  /** 进入/绑定固定主会话主路由 `/main`；传入 resolvedId 指向当前活跃主会话（未加载或未认领时可为 undefined）。 */
  setMainSession(resolvedId?: string): void;
  /** 将当前已打开的会话视图原地提升为固定主路由 `/main`，保留右栏标签与开关状态。 */
  promoteCurrentToMain(): void;
  /** 进入显式新建对话页 `/new`（刷新不回跳主路由）。 */
  setHome(): void;
  /** 回到根路由 `/`。 */
  setRoot(): void;
  setSessionDraft(sessionId: string, text: string): void;
  clearSessionDraft(sessionId: string): void;
  addPendingSessionMessage(sessionId: string, message: OptimisticMessage): void;
  clearPendingSessionMessages(sessionId: string): void;
  setTerminalMode(sessionId: string, mode: TerminalTargetMode): void;
  /** 开一个标签并激活它。同 id 已存在时只激活，不重复开。 */
  openTab(tab: PaneTab, ownerSessionId?: string): void;
  /** 打开或聚焦实时终端标签：递增 terminalFocusNonce 驱动 TerminalPanel 切回 Agent PTY 并聚焦 xterm。 */
  openLiveTerminal(sessionId: string, ownerSessionId?: string): void;
  /** 复用右栏单个文件预览标签打开指定文件与可选行号，避免连续点击导致标签爆炸。 */
  openFilePreview(input: { sessionId: string; filePath: string; startLine?: number; endLine?: number; title?: string }): void;
  /** 在右栏打开或聚焦「阅读模式」标签，支持多篇论文并排标签；newTab=true 始终新开空白阅读标签。 */
  openPaperReader(input: { sessionId: string; filePath?: string; paperId?: string; title?: string; page?: number; anchorText?: string; newTab?: boolean }): void;
  /** 打开具体 PDF 后同步该阅读标签的 paperId / 路径 / 标题，供后续复用去重。 */
  syncPaperTab(tabId: string, info: { paperId?: string; paperPath?: string; title: string }): void;
  /** 跳转到当前会话阅读模式标签的指定页码（可选附带锚点短语、paperId、标题、路径或显式书名号引用标题；若该论文标签已关闭则尝试自动重新打开）。 */
  jumpPaperPage(sessionId: string, page: number, anchorText?: string, paperId?: string, paperTitle?: string, paperPath?: string, citationTitle?: string): void;
  /** 从阅读模式向左侧会话发送快捷提示词（如 AI 总结全部高亮）。 */
  dispatchPaperPrompt(sessionId: string, prompt: string, autoSend?: boolean): void;
  /** 从阅读模式把选中段落挂到左侧输入框上方的引用卡片并聚焦输入框（不自动发送）。 */
  dispatchPaperQuote(sessionId: string, paperQuote: PaperQuotePayload): void;
  clearPaperDispatch(sessionId: string): void;
  closeTab(id: string): void;
  activateTab(id: string): void;
  /**
   * 回填会话类标签的标题。会话标签的标题应该来自会话本身，但 URL 还原时会话数据还没到，
   * 只能先拿会话 id 兜底；数据到位后由调用方回填。
   * 注意是原地替换数组里的对象：调用方按 `tabs.filter` 派生视图，换新对象会破坏对象同一性。
   */
  renameTab(id: string, title: string): void;
  closeAllTabs(): void;
  togglePane(): void;
  /** 地址栏导航只覆盖目标会话的显示状态，不清空其他会话的标签。 */
  restoreFromUrl(id?: string, tab?: PaneTab, mode?: RouteMode): void;
};

export const useDockStore = create<Store>(set => ({
  routeMode: 'root',
  primarySessionId: undefined,
  tabs: [],
  paneViews: {},
  paneOpen: false,
  activeTabId: undefined,
  sessionDrafts: {},
  pendingSessionMessages: {},
  terminalModes: {},
  paperDispatches: {},
  setSession: id => set(state => {
    const restored = restorePersistedPaperPane(state, id);
    if (restored) {
      return {
        routeMode: id ? 'session' : 'root',
        primarySessionId: id,
        tabs: restored.tabs,
        paneViews: restored.paneViews,
        paneOpen: restored.view.paneOpen,
        activeTabId: restored.view.activeTabId
      };
    }
    const view = state.paneViews[paneKey(id)] ?? emptyPane;
    return { routeMode: id ? 'session' : 'root', primarySessionId: id, paneOpen: view.paneOpen, activeTabId: view.activeTabId };
  }),
  setMainSession: resolvedId => set(state => {
    const restored = restorePersistedPaperPane(state, resolvedId);
    if (restored) {
      return {
        routeMode: 'main',
        primarySessionId: resolvedId,
        tabs: restored.tabs,
        paneViews: restored.paneViews,
        paneOpen: restored.view.paneOpen,
        activeTabId: restored.view.activeTabId
      };
    }
    const view = resolvedId ? (state.paneViews[paneKey(resolvedId)] ?? emptyPane) : emptyPane;
    return { routeMode: 'main', primarySessionId: resolvedId, paneOpen: view.paneOpen, activeTabId: view.activeTabId };
  }),
  promoteCurrentToMain: () => set({ routeMode: 'main' }),
  setHome: () => set({ routeMode: 'home', primarySessionId: undefined, paneOpen: false, activeTabId: undefined }),
  setRoot: () => set({ routeMode: 'root', primarySessionId: undefined, paneOpen: false, activeTabId: undefined }),
  setSessionDraft: (sessionId, text) => set(state => ({ sessionDrafts: { ...state.sessionDrafts, [sessionId]: text } })),
  clearSessionDraft: sessionId => set(state => {
    if (!(sessionId in state.sessionDrafts)) return {};
    const sessionDrafts = { ...state.sessionDrafts };
    delete sessionDrafts[sessionId];
    return { sessionDrafts };
  }),
  addPendingSessionMessage: (sessionId, message) => set(state => {
    const existing = state.pendingSessionMessages[sessionId] ?? [];
    if (existing.some(item => item.id === message.id || (message.taskId && item.taskId === message.taskId))) {
      return {};
    }
    return {
      pendingSessionMessages: {
        ...state.pendingSessionMessages,
        [sessionId]: [...existing, message]
      }
    };
  }),
  clearPendingSessionMessages: sessionId => set(state => {
    if (!(sessionId in state.pendingSessionMessages)) return {};
    const pendingSessionMessages = { ...state.pendingSessionMessages };
    delete pendingSessionMessages[sessionId];
    return { pendingSessionMessages };
  }),
  setTerminalMode: (sessionId, mode) => set(state => {
    if (state.terminalModes[sessionId] === mode) return {};
    return { terminalModes: { ...state.terminalModes, [sessionId]: mode } };
  }),
  openTab: (tab, ownerSessionId) => set(state => {
    const owner = ownerSessionId ?? tab.ownerSessionId ?? state.primarySessionId;
    const key = paneKey(owner);
    const ownedTab = { ...tab, ownerSessionId: owner };
    const tabs = state.tabs.some(item => item.id === tab.id) ? state.tabs : [...state.tabs, ownedTab];
    const view: PaneView = { paneOpen: true, activeTabId: tab.id };
    return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  openLiveTerminal: (sessionId, ownerSessionId) => set(state => {
    const owner = ownerSessionId ?? state.primarySessionId ?? sessionId;
    const key = paneKey(owner);
    const tabId = `terminal:${owner}`;
    const existingIndex = state.tabs.findIndex(item => item.id === tabId);
    let tabs: PaneTab[];
    if (existingIndex >= 0) {
      const existing = state.tabs[existingIndex]!;
      tabs = [...state.tabs];
      tabs[existingIndex] = {
        ...existing,
        ownerSessionId: owner,
        anchorSessionId: sessionId,
        terminalFocusNonce: (existing.terminalFocusNonce ?? 0) + 1
      };
    } else {
      tabs = [...state.tabs, {
        id: tabId,
        kind: 'terminal',
        ownerSessionId: owner,
        anchorSessionId: sessionId,
        title: bi('终端', 'Terminal'),
        terminalFocusNonce: 1
      }];
    }
    const view: PaneView = { paneOpen: true, activeTabId: tabId };
    return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  openFilePreview: input => set(state => {
    const owner = state.primarySessionId ?? input.sessionId;
    const key = paneKey(owner);
    const tabId = `files:${owner}`;
    const normalizedPath = input.filePath.replace(/\/+$/, '');
    const title = input.title ?? (normalizedPath.split('/').at(-1) || (input.filePath.startsWith('/') ? '/' : bi("文件", "Files")));
    const existingIndex = state.tabs.findIndex(item => item.id === tabId);
    let tabs: PaneTab[];
    if (existingIndex >= 0) {
      const existing = state.tabs[existingIndex]!;
      tabs = [...state.tabs];
      tabs[existingIndex] = {
        ...existing,
        ownerSessionId: owner,
        anchorSessionId: input.sessionId,
        filePath: input.filePath,
        fileLine: input.startLine,
        fileEndLine: input.endLine,
        filePreviewNonce: (existing.filePreviewNonce ?? 0) + 1,
        title
      };
    } else {
      tabs = [...state.tabs, {
        id: tabId,
        kind: 'files',
        ownerSessionId: owner,
        anchorSessionId: input.sessionId,
        filePath: input.filePath,
        fileLine: input.startLine,
        fileEndLine: input.endLine,
        filePreviewNonce: 1,
        title
      }];
    }
    const view: PaneView = { paneOpen: true, activeTabId: tabId };
    return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  openPaperReader: input => set(state => {
    const owner = state.primarySessionId ?? input.sessionId;
    const key = paneKey(owner);
    const normalizedPath = input.filePath?.replace(/\\/g, '/').replace(/\/+$/, '');
    const pathKey = normalizePaperPathKey(normalizedPath);
    const fallbackTitle = normalizedPath
      ? (normalizedPath.split('/').at(-1)?.replace(/\.pdf$/i, '') || bi('阅读模式', 'Reading Mode'))
      : bi('阅读模式', 'Reading Mode');
    const title = input.title?.trim() || fallbackTitle;
    const hasDocTarget = Boolean(input.filePath || input.paperId);

    const makeNewTabId = () => {
      const base = `paper:${owner}`;
      if (!state.tabs.some(item => item.id === base)) return base;
      let candidate = `${base}:${paperTabSeq++}`;
      while (state.tabs.some(item => item.id === candidate)) {
        candidate = `${base}:${paperTabSeq++}`;
      }
      return candidate;
    };

    let targetIndex = -1;
    if (!input.newTab) {
      if (hasDocTarget) {
        // 1. 优先复用已经打开同一篇 PDF 的阅读标签（按 paperId 或归一化路径匹配）
        targetIndex = state.tabs.findIndex(item =>
          item.kind === 'paper'
          && item.ownerSessionId === owner
          && (
            (input.paperId && item.paperId === input.paperId)
            || (pathKey && normalizePaperPathKey(item.paperPath) === pathKey)
          )
        );
        // 2. 若还没有打开该篇 PDF，但存在空白阅读标签（未加载任何文档），则直接复用空白标签
        if (targetIndex < 0) {
          targetIndex = state.tabs.findIndex(item =>
            item.kind === 'paper'
            && item.ownerSessionId === owner
            && !item.paperId
            && !item.paperPath
          );
        }
      } else {
        // 未指定具体文档（如快捷键 Ctrl+Shift+R）：聚焦当前或最近一个阅读标签
        const activeId = state.paneViews[key]?.activeTabId;
        targetIndex = state.tabs.findIndex(item => item.kind === 'paper' && item.ownerSessionId === owner && item.id === activeId);
        if (targetIndex < 0) {
          for (let i = state.tabs.length - 1; i >= 0; i--) {
            if (state.tabs[i]!.kind === 'paper' && state.tabs[i]!.ownerSessionId === owner) {
              targetIndex = i;
              break;
            }
          }
        }
      }
    }

    let tabs: PaneTab[];
    let tabId: string;
    if (targetIndex >= 0) {
      const existing = state.tabs[targetIndex]!;
      tabId = existing.id;
      tabs = [...state.tabs];
      tabs[targetIndex] = {
        ...existing,
        ownerSessionId: owner,
        anchorSessionId: input.sessionId,
        ...(input.filePath !== undefined ? { paperPath: input.filePath } : {}),
        ...(input.paperId !== undefined ? { paperId: input.paperId } : input.filePath ? { paperId: undefined } : {}),
        ...(input.title !== undefined ? { paperTitle: input.title } : {}),
        ...(input.page !== undefined ? { paperPage: input.page } : {}),
        paperAnchorText: input.anchorText,
        paperNonce: (existing.paperNonce ?? 0) + 1,
        title: (input.filePath || input.paperId || input.title) ? title : (existing.title ?? bi('阅读模式', 'Reading Mode'))
      };
    } else {
      tabId = makeNewTabId();
      tabs = [...state.tabs, {
        id: tabId,
        kind: 'paper',
        ownerSessionId: owner,
        anchorSessionId: input.sessionId,
        ...(input.filePath ? { paperPath: input.filePath } : {}),
        ...(input.paperId ? { paperId: input.paperId } : {}),
        ...(input.title ? { paperTitle: input.title } : {}),
        ...(input.page !== undefined ? { paperPage: input.page } : {}),
        ...(input.anchorText ? { paperAnchorText: input.anchorText } : {}),
        paperAutoResume: !input.newTab,
        paperNonce: 1,
        title
      }];
    }

    const view: PaneView = { paneOpen: true, activeTabId: tabId };
    if (!input.newTab || hasDocTarget) {
      saveSessionReadingState(owner, {
        open: true,
        ...(input.paperId !== undefined ? { paperId: input.paperId } : {}),
        ...(input.title !== undefined ? { paperTitle: input.title } : {}),
        ...(input.page !== undefined ? { page: input.page } : {})
      });
    }
    return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  syncPaperTab: (tabId, info) => set(state => {
    const index = state.tabs.findIndex(tab => tab.id === tabId && tab.kind === 'paper');
    if (index < 0) return {};
    const existing = state.tabs[index]!;
    if (
      existing.title === info.title
      && existing.paperId === info.paperId
      && existing.paperPath === info.paperPath
    ) {
      return {};
    }
    const tabs = [...state.tabs];
    tabs[index] = {
      ...existing,
      title: info.title,
      paperTitle: info.title,
      ...(info.paperId !== undefined ? { paperId: info.paperId } : {}),
      ...(info.paperPath !== undefined ? { paperPath: info.paperPath } : {})
    };
    return { tabs };
  }),
  jumpPaperPage: (sessionId, page, anchorText, paperId, paperTitle, paperPath, citationTitle) => set(state => {
    const owner = state.primarySessionId ?? sessionId;
    const key = paneKey(owner);
    const nextPage = Math.max(1, Math.trunc(page));
    const cleanAnchor = anchorText?.trim() || undefined;
    // 占位 missing:… 只表示「文库未命中」，不能锁死后续真实 paperId 解析。
    const resolvedPaperId = paperId && !isMissingPaperPlaceholder(paperId) ? paperId : undefined;
    const pathKey = normalizePaperPathKey(paperPath);
    const ownerPaperTabs = state.tabs.filter(item => item.kind === 'paper' && item.ownerSessionId === owner);
    const tabTitles = (tab: PaneTab) => [
      tab.paperTitle,
      tab.title,
      tab.paperPath?.replace(/\\/g, '/').split('/').at(-1)
    ];
    const indexOfTab = (tab: PaneTab | undefined) =>
      tab ? state.tabs.findIndex(item => item.id === tab.id) : -1;

    let existingIndex = -1;
    // 1. 已解析的 paperId 优先于标题模糊匹配，避免《MapReduce》在只剩 Revisited 标签时误跳
    if (resolvedPaperId) {
      existingIndex = state.tabs.findIndex(item => item.kind === 'paper' && item.ownerSessionId === owner && item.paperId === resolvedPaperId);
    }
    // 2. 明确路径时按路径精准命中（保留大小写）
    if (existingIndex < 0 && pathKey) {
      existingIndex = state.tabs.findIndex(item => item.kind === 'paper' && item.ownerSessionId === owner && normalizePaperPathKey(item.paperPath) === pathKey);
    }
    // 文库已解析到真实 ID 时，升级同标题的 missing: 占位标签，避免再开一张真文档标签。
    if (existingIndex < 0 && resolvedPaperId) {
      const upgradeTitle = citationTitle?.trim() || paperTitle?.trim();
      if (upgradeTitle) {
        existingIndex = state.tabs.findIndex(item =>
          item.kind === 'paper'
          && item.ownerSessionId === owner
          && isMissingPaperPlaceholder(item.paperId)
          && (
            paperTitleExactMatch(upgradeTitle, item.paperTitle)
            || paperTitleExactMatch(upgradeTitle, item.title)
          )
        );
      }
    }
    // 有 paperId/path 但标签已关时，不要再用标题模糊命中别的打开文档；交给下方重开逻辑。
    const hasExactDocTarget = Boolean(resolvedPaperId || pathKey);
    // 3. 《文档标题》命中已打开标签（精确优先，包含匹配仅在唯一时采用；忽略 missing: 占位）
    if (existingIndex < 0 && !hasExactDocTarget && citationTitle) {
      existingIndex = indexOfTab(pickByPaperTitle(
        citationTitle,
        ownerPaperTabs.filter(tab => !isMissingPaperPlaceholder(tab.paperId)),
        tabTitles,
        tab => tab.paperId
      ));
    }
    // 4. 仅有轮次标题时按标题命中已打开标签
    if (existingIndex < 0 && !hasExactDocTarget && paperTitle) {
      existingIndex = indexOfTab(pickByPaperTitle(
        paperTitle,
        ownerPaperTabs.filter(tab => !isMissingPaperPlaceholder(tab.paperId)),
        tabTitles,
        tab => tab.paperId
      ));
    }
    // 5. 若既没有显式目标，回退到当前激活或最近一个阅读标签
    const hasExplicitTarget = Boolean(citationTitle || resolvedPaperId || pathKey || paperTitle);
    if (existingIndex < 0 && !hasExplicitTarget) {
      const activeId = state.paneViews[key]?.activeTabId;
      existingIndex = state.tabs.findIndex(item => item.kind === 'paper' && item.ownerSessionId === owner && item.id === activeId);
      if (existingIndex < 0) {
        for (let i = state.tabs.length - 1; i >= 0; i--) {
          if (state.tabs[i]!.kind === 'paper' && state.tabs[i]!.ownerSessionId === owner) {
            existingIndex = i;
            break;
          }
        }
      }
    }
    if (existingIndex < 0) {
      // 若指定了 paperId 或 paperPath 但该论文标签已关闭，自动新开标签并跳到目标页与锚点行
      const reopenTitle = citationTitle?.trim() || paperTitle?.trim();
      if (resolvedPaperId || paperPath) {
        const base = `paper:${owner}`;
        let tabId = state.tabs.some(item => item.id === base) ? `${base}:${paperTabSeq++}` : base;
        while (state.tabs.some(item => item.id === tabId)) {
          tabId = `${base}:${paperTabSeq++}`;
        }
        const tabs: PaneTab[] = [...state.tabs, {
          id: tabId,
          kind: 'paper',
          ownerSessionId: owner,
          anchorSessionId: sessionId,
          ...(resolvedPaperId ? { paperId: resolvedPaperId } : {}),
          // 有真实 paperId 时不要锁死可能被替换的工作区路径
          ...(!resolvedPaperId && paperPath ? { paperPath } : {}),
          ...(reopenTitle ? { paperTitle: reopenTitle } : {}),
          paperPage: nextPage,
          ...(cleanAnchor ? { paperAnchorText: cleanAnchor } : {}),
          paperAutoResume: false,
          paperNonce: 1,
          title: reopenTitle || bi('阅读模式', 'Reading Mode')
        }];
        const view: PaneView = { paneOpen: true, activeTabId: tabId };
        saveSessionReadingState(owner, { open: true, ...(resolvedPaperId ? { paperId: resolvedPaperId } : {}), page: nextPage });
        return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
      }
      // 显式指定了标题但既未打开也查不到 paperId/path：复用同标题 missing: 占位，避免连点堆标签
      if (reopenTitle) {
        const missingId = `missing:${reopenTitle}`;
        const missingIndex = state.tabs.findIndex(item =>
          item.kind === 'paper'
          && item.ownerSessionId === owner
          && item.paperId === missingId
        );
        if (missingIndex >= 0) {
          const existing = state.tabs[missingIndex]!;
          const tabs = [...state.tabs];
          tabs[missingIndex] = {
            ...existing,
            paperPage: nextPage,
            paperAnchorText: cleanAnchor,
            paperNonce: (existing.paperNonce ?? 0) + 1
          };
          const view: PaneView = { paneOpen: true, activeTabId: existing.id };
          return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
        }
        const base = `paper:${owner}`;
        let tabId = state.tabs.some(item => item.id === base) ? `${base}:${paperTabSeq++}` : base;
        while (state.tabs.some(item => item.id === tabId)) {
          tabId = `${base}:${paperTabSeq++}`;
        }
        const tabs: PaneTab[] = [...state.tabs, {
          id: tabId,
          kind: 'paper',
          ownerSessionId: owner,
          anchorSessionId: sessionId,
          paperId: missingId,
          paperTitle: reopenTitle,
          paperPage: nextPage,
          ...(cleanAnchor ? { paperAnchorText: cleanAnchor } : {}),
          paperAutoResume: false,
          paperNonce: 1,
          title: reopenTitle
        }];
        const view: PaneView = { paneOpen: true, activeTabId: tabId };
        return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
      }
      return {};
    }
    const existing = state.tabs[existingIndex]!;
    const tabs = [...state.tabs];
    const nextPaperId = resolvedPaperId || (isMissingPaperPlaceholder(existing.paperId) ? undefined : existing.paperId);
    tabs[existingIndex] = {
      ...existing,
      ...(resolvedPaperId ? { paperId: resolvedPaperId } : {}),
      ...(resolvedPaperId ? { paperPath: undefined } : pathKey ? { paperPath } : {}),
      ...(citationTitle || paperTitle ? { paperTitle: citationTitle?.trim() || paperTitle?.trim() || existing.paperTitle } : {}),
      paperPage: nextPage,
      paperAnchorText: cleanAnchor,
      paperNonce: (existing.paperNonce ?? 0) + 1,
      title: citationTitle?.trim() || paperTitle?.trim() || existing.title
    };
    const view: PaneView = { paneOpen: true, activeTabId: existing.id };
    saveSessionReadingState(owner, { open: true, page: nextPage, ...(nextPaperId ? { paperId: nextPaperId } : {}) });
    return { tabs, paneViews: { ...state.paneViews, [key]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  dispatchPaperPrompt: (sessionId, prompt, autoSend = true) => set(state => ({
    paperDispatches: {
      ...state.paperDispatches,
      [sessionId]: { id: Date.now() + Math.random(), prompt, autoSend }
    }
  })),
  dispatchPaperQuote: (sessionId, paperQuote) => set(state => ({
    paperDispatches: {
      ...state.paperDispatches,
      [sessionId]: { id: Date.now() + Math.random(), autoSend: false, paperQuote }
    }
  })),
  clearPaperDispatch: sessionId => set(state => {
    if (!(sessionId in state.paperDispatches)) return {};
    const paperDispatches = { ...state.paperDispatches };
    delete paperDispatches[sessionId];
    return { paperDispatches };
  }),
  closeTab: id => set(state => {
    const tab = state.tabs.find(item => item.id === id);
    if (!tab) return {};
    const owner = tab.ownerSessionId;
    const ownedTabs = state.tabs.filter(item => item.ownerSessionId === owner);
    const index = ownedTabs.findIndex(item => item.id === id);
    const siblings = ownedTabs.filter(item => item.id !== id);
    const tabs = state.tabs.filter(item => item.id !== id);
    const previous = state.paneViews[paneKey(owner)] ?? emptyPane;
    // 关掉活跃标签后接上相邻的一个（优先右边，没有就左边），否则右栏会空着但标签还在。
    const view = { ...previous, activeTabId: previous.activeTabId === id ? (siblings[index] ?? siblings[index - 1])?.id : previous.activeTabId };
    if (tab.kind === 'paper' && owner && !siblings.some(item => item.kind === 'paper')) {
      saveSessionReadingState(owner, { open: false });
    }
    return { tabs, paneViews: { ...state.paneViews, [paneKey(owner)]: view }, ...(owner === state.primarySessionId ? view : {}) };
  }),
  activateTab: id => set(state => {
    if (!state.tabs.some(tab => tab.id === id && tab.ownerSessionId === state.primarySessionId)) return {};
    const view = { ...(state.paneViews[paneKey(state.primarySessionId)] ?? emptyPane), activeTabId: id };
    return { activeTabId: id, paneViews: { ...state.paneViews, [paneKey(state.primarySessionId)]: view } };
  }),
  renameTab: (id, title) => set(state => {
    const index = state.tabs.findIndex(tab => tab.id === id);
    // 同值直接返回空 patch：调用方的 effect 依赖 tabs，无谓的新数组会来回触发。
    if (index < 0 || state.tabs[index]!.title === title) return {};
    const tabs = [...state.tabs];
    tabs[index] = { ...tabs[index]!, title };
    return { tabs };
  }),
  closeAllTabs: () => set(state => {
    const view = emptyPane;
    if (state.primarySessionId) saveSessionReadingState(state.primarySessionId, { open: false });
    return { tabs: state.tabs.filter(tab => tab.ownerSessionId !== state.primarySessionId), ...view, activeTabId: undefined, paneViews: { ...state.paneViews, [paneKey(state.primarySessionId)]: view } };
  }),
  togglePane: () => set(state => {
    const view = { ...(state.paneViews[paneKey(state.primarySessionId)] ?? emptyPane), paneOpen: !state.paneOpen };
    if (state.primarySessionId && view.activeTabId === `paper:${state.primarySessionId}`) {
      saveSessionReadingState(state.primarySessionId, { open: view.paneOpen });
    }
    return { paneOpen: view.paneOpen, paneViews: { ...state.paneViews, [paneKey(state.primarySessionId)]: view } };
  }),
  restoreFromUrl: (id, tab, mode) => set(state => {
    const routeMode: RouteMode = mode ?? (id ? 'session' : 'root');
    if (!id) {
      return { routeMode, primarySessionId: undefined, paneOpen: false, activeTabId: undefined };
    }
    if (!tab) {
      const restored = restorePersistedPaperPane(state, id);
      if (restored) {
        return {
          routeMode,
          primarySessionId: id,
          tabs: restored.tabs,
          paneViews: restored.paneViews,
          paneOpen: restored.view.paneOpen,
          activeTabId: restored.view.activeTabId
        };
      }
    }
    const key = paneKey(id);
    const tabs = tab && !state.tabs.some(item => item.id === tab.id) ? [...state.tabs, { ...tab, ownerSessionId: id }] : state.tabs;
    const view: PaneView = { paneOpen: Boolean(tab), activeTabId: tab?.id ?? state.paneViews[key]?.activeTabId };
    return { routeMode, primarySessionId: id, tabs, paneViews: { ...state.paneViews, [key]: view }, paneOpen: view.paneOpen, activeTabId: view.activeTabId };
  })
}));
