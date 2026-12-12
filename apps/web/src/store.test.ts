import { describe, expect, it, beforeEach } from 'vitest';
import { useDockStore, type PaneTab } from './store.js';
import { sessionPaneTab } from './pane-tab.js';

const tab = (id: string, kind: PaneTab['kind'] = 'session', sessionId = id): PaneTab => ({ id, kind, sessionId });

const state = () => useDockStore.getState();

beforeEach(() => {
  useDockStore.setState({ routeMode: 'session', primarySessionId: 'main', tabs: [], paneViews: {}, activeTabId: undefined, paneOpen: false });
});

describe('openTab', () => {
  it('开新标签并激活它', () => {
    state().openTab(tab('ses_a'));
    expect(state().tabs.map(item => item.id)).toEqual(['ses_a']);
    expect(state().activeTabId).toBe('ses_a');
    expect(state().paneOpen).toBe(true);
  });

  it('同 id 再开只激活，不重复堆标签', () => {
    state().openTab(tab('ses_a'));
    state().openTab(tab('ses_b'));
    state().openTab(tab('ses_a'));
    expect(state().tabs.map(item => item.id)).toEqual(['ses_a', 'ses_b']);
    expect(state().activeTabId).toBe('ses_a');
  });

  it('同一会话可以同时开「会话」和「终端」两个标签——标签身份与会话解耦', () => {
    state().openTab(tab('session:t1', 'session', 'ses_a'));
    state().openTab({ id: 'terminal:t1', kind: 'terminal', anchorSessionId: 'ses_a' });
    expect(state().tabs).toHaveLength(2);
  });
});

describe('closeTab', () => {
  it('关掉活跃标签后接上右边相邻的一个', () => {
    state().openTab(tab('a')); state().openTab(tab('b')); state().openTab(tab('c'));
    state().activateTab('b');
    state().closeTab('b');
    expect(state().tabs.map(item => item.id)).toEqual(['a', 'c']);
    expect(state().activeTabId).toBe('c');
  });

  it('关掉最右的活跃标签就接左边一个', () => {
    state().openTab(tab('a')); state().openTab(tab('b'));
    state().activateTab('b');
    state().closeTab('b');
    expect(state().activeTabId).toBe('a');
  });

  it('关掉非活跃标签不动当前活跃项', () => {
    state().openTab(tab('a')); state().openTab(tab('b'));
    state().activateTab('b');
    state().closeTab('a');
    expect(state().activeTabId).toBe('b');
  });

  it('关掉最后一个标签后保留空副屏，供用户直接选下一种面板', () => {
    state().openTab(tab('a'));
    state().closeTab('a');
    expect(state().tabs).toEqual([]);
    expect(state().activeTabId).toBeUndefined();
    expect(state().paneOpen).toBe(true);
  });

  it('关一个不存在的 id 是空操作', () => {
    state().openTab(tab('a'));
    state().closeTab('nope');
    expect(state().tabs.map(item => item.id)).toEqual(['a']);
    expect(state().activeTabId).toBe('a');
  });
});

describe('activateTab', () => {
  it('只激活存在的标签', () => {
    state().openTab(tab('a'));
    state().activateTab('nope');
    expect(state().activeTabId).toBe('a');
  });
});

describe('closeAllTabs', () => {
  it('清空标签与活跃项', () => {
    state().openTab(tab('a')); state().openTab(tab('b'));
    state().closeAllTabs();
    expect(state().tabs).toEqual([]);
    expect(state().activeTabId).toBeUndefined();
    expect(state().paneOpen).toBe(false);
  });
});

describe('togglePane', () => {
  it('空副屏可直接打开和隐藏', () => {
    state().togglePane();
    expect(state().paneOpen).toBe(true);
    expect(state().tabs).toEqual([]);
    state().togglePane();
    expect(state().paneOpen).toBe(false);
  });

  it('隐藏副屏保留标签，重新显示仍是原标签', () => {
    state().openTab({ id: 'terminal:main', kind: 'terminal', anchorSessionId: 'main' });
    state().togglePane();
    expect(state().paneOpen).toBe(false);
    expect(state().tabs).toHaveLength(1);
    state().togglePane();
    expect(state().activeTabId).toBe('terminal:main');
  });
});

describe('主会话的副屏状态', () => {
  it('切换会话时只显示各自的标签和开关状态，切回来恢复', () => {
    state().openTab({ id: 'files:main', kind: 'files', anchorSessionId: 'main' });
    state().setSession('other');
    expect(state().tabs.filter(item => item.ownerSessionId === 'other')).toEqual([]);
    expect(state().paneOpen).toBe(false);
    expect(state().activeTabId).toBeUndefined();

    state().openTab({ id: 'terminal:other', kind: 'terminal', anchorSessionId: 'other' });
    state().togglePane();
    state().setSession('main');
    expect(state().paneOpen).toBe(true);
    expect(state().activeTabId).toBe('files:main');
    state().setSession('other');
    expect(state().paneOpen).toBe(false);
    expect(state().activeTabId).toBe('terminal:other');
    expect(state().tabs).toHaveLength(2);
  });

  it('异步创建的侧边聊天归原会话，不把当前会话的副屏弹开', () => {
    state().setSession('other');
    state().openTab({ id: 'side-chat:child', kind: 'side-chat', sessionId: 'child' }, 'main');
    expect(state().paneOpen).toBe(false);
    expect(state().tabs[0]?.ownerSessionId).toBe('main');
    state().setSession('main');
    expect(state().activeTabId).toBe('side-chat:child');
    expect(state().paneOpen).toBe(true);
  });

  it('地址栏导航只调整目标会话，保留其他会话已挂载的标签', () => {
    state().openTab({ id: 'files:main', kind: 'files', anchorSessionId: 'main' });
    state().restoreFromUrl('other', { id: 'raw:other', kind: 'raw', anchorSessionId: 'other' });
    expect(state().activeTabId).toBe('raw:other');
    state().restoreFromUrl('main');
    expect(state().paneOpen).toBe(false);
    expect(state().tabs.map(item => item.id)).toEqual(['files:main', 'raw:other']);
    state().setSession('other');
    expect(state().paneOpen).toBe(true);
  });
});

describe('把已有会话拖进副屏', () => {
  it('用会话标签打开，挂在当前主会话下', () => {
    state().openTab(sessionPaneTab('main', 'ses_side', '侧边会话'), 'main');
    expect(state().tabs).toEqual([{ id: 'session:main:ses_side', kind: 'session', sessionId: 'ses_side', title: '侧边会话', ownerSessionId: 'main' }]);
    expect(state().paneOpen).toBe(true);
    expect(state().activeTabId).toBe('session:main:ses_side');
  });

  // 拖拽入口与 URL 还原必须产出同一个 id：否则同一个会话会被开成两个标签，
  // 刷新后还会多出一个。这条是拖拽能安全接上 ?pane= 的全部理由。
  it('与地址栏还原的标签是同一个，不会重复开', () => {
    state().openTab(sessionPaneTab('main', 'ses_side', '侧边会话'), 'main');
    state().restoreFromUrl('main', { id: 'session:main:ses_side', kind: 'session', sessionId: 'ses_side', title: 'ses_side' });
    expect(state().tabs).toHaveLength(1);
  });
});

describe('renameTab', () => {
  it('按 id 回填标题，保留其他字段', () => {
    state().openTab(sessionPaneTab('main', 'ses_side', 'ses_side'), 'main');
    state().renameTab('session:main:ses_side', '侧边会话');
    expect(state().tabs[0]).toEqual({ id: 'session:main:ses_side', kind: 'session', sessionId: 'ses_side', title: '侧边会话', ownerSessionId: 'main' });
  });

  it('未知 id 不动', () => {
    state().openTab(sessionPaneTab('main', 'ses_side', 'a'), 'main');
    const before = state().tabs;
    state().renameTab('nope', 'b');
    expect(state().tabs).toBe(before);
  });

  // 回填的 effect 依赖 tabs；同值时换新数组会让它自己触发自己。
  it('标题没变时保持数组引用不变', () => {
    state().openTab(sessionPaneTab('main', 'ses_side', '侧边会话'), 'main');
    const before = state().tabs;
    state().renameTab('session:main:ses_side', '侧边会话');
    expect(state().tabs).toBe(before);
  });
});

describe('openFilePreview', () => {
  it('reuses a single files tab per primary session and updates path, line range, and nonce', () => {
    state().setSession('main');
    state().openFilePreview({ sessionId: 'main', filePath: 'src/a.ts', startLine: 14, endLine: 16 });
    expect(state().tabs).toHaveLength(1);
    expect(state().tabs[0]).toMatchObject({
      id: 'files:main',
      kind: 'files',
      anchorSessionId: 'main',
      filePath: 'src/a.ts',
      fileLine: 14,
      fileEndLine: 16,
      filePreviewNonce: 1,
      title: 'a.ts'
    });
    expect(state().paneOpen).toBe(true);
    expect(state().activeTabId).toBe('files:main');

    state().openFilePreview({ sessionId: 'main', filePath: 'docs/guide.md', startLine: 5 });
    expect(state().tabs).toHaveLength(1);
    expect(state().tabs[0]).toMatchObject({
      id: 'files:main',
      filePath: 'docs/guide.md',
      fileLine: 5,
      fileEndLine: undefined,
      filePreviewNonce: 2,
      title: 'guide.md'
    });
  });
});

describe('固定主路由与显式会话路由模式切换', () => {
  it('setMainSession 绑定固定主路由并在换代时切换主会话实例，同时保留前任会话的副屏标签状态', () => {
    state().setMainSession('ses_gen1');
    expect(state().routeMode).toBe('main');
    expect(state().primarySessionId).toBe('ses_gen1');
    state().openTab({ id: 'terminal:ses_gen1', kind: 'terminal', anchorSessionId: 'ses_gen1' });
    expect(state().paneOpen).toBe(true);

    // 换代交接：固定主路由自动切到 ses_gen2
    state().setMainSession('ses_gen2');
    expect(state().routeMode).toBe('main');
    expect(state().primarySessionId).toBe('ses_gen2');
    expect(state().paneOpen).toBe(false);

    // 显式切回前任会话查看只读历史，原副屏视图仍保留
    state().setSession('ses_gen1');
    expect(state().routeMode).toBe('session');
    expect(state().primarySessionId).toBe('ses_gen1');
    expect(state().paneOpen).toBe(true);
    expect(state().activeTabId).toBe('terminal:ses_gen1');
  });

  it('promoteCurrentToMain 将当前活跃主会话提升为 /main 并保留已打开的右栏标签', () => {
    state().restoreFromUrl('ses_gen2', { id: 'files:ses_gen2', kind: 'files', anchorSessionId: 'ses_gen2' }, 'session');
    expect(state().routeMode).toBe('session');
    expect(state().paneOpen).toBe(true);
    expect(state().activeTabId).toBe('files:ses_gen2');

    state().promoteCurrentToMain();
    expect(state().routeMode).toBe('main');
    expect(state().primarySessionId).toBe('ses_gen2');
    expect(state().paneOpen).toBe(true);
    expect(state().activeTabId).toBe('files:ses_gen2');
  });

  it('setHome / setRoot / setSession(undefined) / restoreFromUrl 准确维护 routeMode', () => {
    state().setHome();
    expect(state().routeMode).toBe('home');
    expect(state().primarySessionId).toBeUndefined();
    expect(state().paneOpen).toBe(false);

    state().restoreFromUrl(undefined, undefined, 'main');
    expect(state().routeMode).toBe('main');
    expect(state().primarySessionId).toBeUndefined();

    state().restoreFromUrl('ses_gen2', sessionPaneTab('ses_gen2', 'ses_side', 'Side'), 'main');
    expect(state().routeMode).toBe('main');
    expect(state().primarySessionId).toBe('ses_gen2');
    expect(state().paneOpen).toBe(true);
    expect(state().activeTabId).toBe('session:ses_gen2:ses_side');

    state().setSession(undefined);
    expect(state().routeMode).toBe('root');
    expect(state().primarySessionId).toBeUndefined();
  });
});

describe('Paper Reading store actions', () => {
  it('opens and reuses the single paper tab per session and supports citation page jump and prompt dispatch', () => {
    state().setSession('ses-paper');
    state().openPaperReader({ sessionId: 'ses-paper', filePath: '/tmp/mapreduce.pdf', title: 'MapReduce' });
    expect(state().paneOpen).toBe(true);
    expect(state().activeTabId).toBe('paper:ses-paper');
    expect(state().tabs).toHaveLength(1);
    expect(state().tabs[0]).toMatchObject({
      id: 'paper:ses-paper',
      kind: 'paper',
      paperPath: '/tmp/mapreduce.pdf',
      paperTitle: 'MapReduce',
      paperNonce: 1,
      title: 'MapReduce'
    });

    state().jumpPaperPage('ses-paper', 7);
    expect(state().tabs[0]).toMatchObject({
      paperPage: 7,
      paperNonce: 2
    });

    state().dispatchPaperPrompt('ses-paper', 'Translate this', true);
    expect(state().paperDispatches['ses-paper']).toMatchObject({
      prompt: 'Translate this',
      autoSend: true
    });
    state().clearPaperDispatch('ses-paper');
    expect(state().paperDispatches['ses-paper']).toBeUndefined();
  });

  it('persists and restores Reading Mode pane state across reloads via localStorage', () => {
    const storeMap = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => storeMap.get(key) ?? null,
      setItem: (key: string, value: string) => { storeMap.set(key, value); },
      removeItem: (key: string) => { storeMap.delete(key); },
      clear: () => { storeMap.clear(); },
      key: () => null,
      length: 0
    };
    const prevWindow = (globalThis as any).window;
    (globalThis as any).window = { localStorage: fakeStorage };
    try {
      state().setSession('ses-reload');
      state().openPaperReader({ sessionId: 'ses-reload', paperId: 'bdfaa68d8984f0dc02beaca5', filePath: '/secret/home/attention.pdf', title: 'Attention', page: 4 });
      expect(state().paneOpen).toBe(true);
      // Host file path must never be persisted to localStorage
      const rawStored = fakeStorage.getItem('agentdock:paper-reading:sessions:v1') ?? '';
      expect(rawStored).not.toContain('/secret/home/attention.pdf');
      expect(rawStored).toContain('bdfaa68d8984f0dc02beaca5');

      // Simulate full page reload by resetting in-memory Zustand state
      useDockStore.setState({
        routeMode: 'root',
        primarySessionId: undefined,
        tabs: [],
        paneViews: {},
        paneOpen: false,
        activeTabId: undefined
      });

      state().restoreFromUrl('ses-reload', undefined, 'session');
      expect(state().paneOpen).toBe(true);
      expect(state().activeTabId).toBe('paper:ses-reload');
      expect(state().tabs[0]).toMatchObject({
        id: 'paper:ses-reload',
        kind: 'paper',
        paperId: 'bdfaa68d8984f0dc02beaca5',
        paperTitle: 'Attention',
        paperPage: 4
      });

      // Explicitly closing the Reading Mode tab sets open=false so subsequent reloads stay closed
      state().closeTab('paper:ses-reload');
      useDockStore.setState({ tabs: [], paneViews: {}, paneOpen: false, activeTabId: undefined });
      state().restoreFromUrl('ses-reload', undefined, 'session');
      expect(state().paneOpen).toBe(false);
    } finally {
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
  });

  it('keeps case-sensitive PDF paths as distinct tabs and prefers exact title matches over contains matches', () => {
    state().setSession('ses-case');
    state().openPaperReader({
      sessionId: 'ses-case',
      paperId: 'cccccccccccccccccccccccc',
      filePath: '/work/Paper.pdf',
      title: 'MapReduce',
      page: 1
    });
    // 不传 newTab：走路径身份匹配，确认大小写不同不会复用同一标签
    state().openPaperReader({
      sessionId: 'ses-case',
      paperId: 'dddddddddddddddddddddddd',
      filePath: '/work/paper.pdf',
      title: 'MapReduce Revisited',
      page: 1
    });
    expect(state().tabs).toHaveLength(2);
    expect(state().tabs.map(tab => tab.paperPath)).toEqual(['/work/Paper.pdf', '/work/paper.pdf']);

    const [shortTab, longTab] = state().tabs;
    state().jumpPaperPage('ses-case', 2, 'exact long', undefined, undefined, undefined, 'MapReduce Revisited');
    expect(state().activeTabId).toBe(longTab!.id);
    expect(state().tabs.find(tab => tab.id === longTab!.id)).toMatchObject({ paperPage: 2, paperAnchorText: 'exact long' });

    state().jumpPaperPage('ses-case', 5, 'exact short', undefined, undefined, undefined, 'MapReduce');
    expect(state().activeTabId).toBe(shortTab!.id);
    expect(state().tabs.find(tab => tab.id === shortTab!.id)).toMatchObject({ paperPage: 5, paperAnchorText: 'exact short' });

    // 短标题标签已关、只剩长标题时：带着短文 paperId 跳转应重开短文，不能模糊命中 Revisited
    state().closeTab(shortTab!.id);
    expect(state().tabs).toHaveLength(1);
    state().jumpPaperPage(
      'ses-case',
      9,
      'reopen short',
      'cccccccccccccccccccccccc',
      'MapReduce',
      '/work/Paper.pdf',
      'MapReduce'
    );
    const reopened = state().tabs.find(tab => tab.paperId === 'cccccccccccccccccccccccc');
    expect(reopened).toMatchObject({
      paperId: 'cccccccccccccccccccccccc',
      paperPage: 9,
      paperAnchorText: 'reopen short'
    });
    // 有真实 paperId 时不锁死工作区路径，避免同路径文件被替换后打开错文档
    expect(reopened?.paperPath).toBeUndefined();
    expect(state().activeTabId).toBe(reopened!.id);
  });

  it('upgrades missing: placeholder tabs once the library resolves a real paperId', () => {
    state().setSession('ses-miss');
    state().jumpPaperPage('ses-miss', 3, 'quote', undefined, undefined, undefined, 'MapReduce');
    expect(state().tabs).toHaveLength(1);
    expect(state().tabs[0]).toMatchObject({ paperId: 'missing:MapReduce', paperPage: 3 });

    // 文库仍未命中时连点应复用同一占位标签
    state().jumpPaperPage('ses-miss', 4, 'quote-again', undefined, undefined, undefined, 'MapReduce');
    expect(state().tabs).toHaveLength(1);
    expect(state().tabs[0]).toMatchObject({ paperId: 'missing:MapReduce', paperPage: 4 });

    state().jumpPaperPage('ses-miss', 8, 'quote2', 'eeeeeeeeeeeeeeeeeeeeeeee', 'MapReduce', '/stale/MapReduce.pdf', 'MapReduce');
    expect(state().tabs).toHaveLength(1);
    expect(state().tabs[0]).toMatchObject({
      paperId: 'eeeeeeeeeeeeeeeeeeeeeeee',
      paperPage: 8,
      paperAnchorText: 'quote2'
    });
    expect(state().tabs[0]?.paperPath).toBeUndefined();
  });

  it('switches cleanly between two open paper tabs on cross-paper citation jumps and reopens closed papers', () => {
    state().setSession('ses-multi');
    state().openPaperReader({
      sessionId: 'ses-multi',
      paperId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      filePath: '/papers/attention.pdf',
      title: 'Attention Is All You Need',
      page: 1
    });
    state().openPaperReader({
      sessionId: 'ses-multi',
      paperId: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      filePath: '/papers/mapreduce.pdf',
      title: 'MapReduce',
      page: 2,
      newTab: true
    });
    expect(state().tabs).toHaveLength(2);
    const [tabA, tabB] = state().tabs;
    expect(state().activeTabId).toBe(tabB!.id);

    // Clicking a citation belonging to Paper A (by paperId) while Tab B is active switches to Tab A
    state().jumpPaperPage('ses-multi', 4, 'Scaled Dot-Product', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'Attention Is All You Need');
    expect(state().activeTabId).toBe(tabA!.id);
    expect(state().tabs[0]).toMatchObject({ paperPage: 4, paperAnchorText: 'Scaled Dot-Product' });

    // Cross-paper citation in the same reply using explicit 《MapReduce》 title switches back to Tab B
    state().jumpPaperPage('ses-multi', 6, 'Fault Tolerance', undefined, 'MapReduce', undefined, 'MapReduce');
    expect(state().activeTabId).toBe(tabB!.id);
    expect(state().tabs[1]).toMatchObject({ paperPage: 6, paperAnchorText: 'Fault Tolerance' });

    // Closing Tab A and clicking its citation automatically reopens Paper A at target page
    state().closeTab(tabA!.id);
    expect(state().tabs).toHaveLength(1);
    state().jumpPaperPage('ses-multi', 3, 'Multi-Head Attention', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'Attention Is All You Need');
    expect(state().tabs).toHaveLength(2);
    const reopened = state().tabs.find(t => t.paperId === 'aaaaaaaaaaaaaaaaaaaaaaaa');
    expect(reopened).toMatchObject({
      paperId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      paperTitle: 'Attention Is All You Need',
      paperPage: 3,
      paperAnchorText: 'Multi-Head Attention'
    });
    expect(state().activeTabId).toBe(reopened!.id);
  });
});
