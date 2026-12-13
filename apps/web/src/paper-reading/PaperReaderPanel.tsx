import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent
} from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  FileText,
  Highlighter,
  Languages,
  Library,
  Maximize2,
  Moon,
  Search,
  Send,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import { api } from '../api';
import { uploadSessionFile } from '../composer-utils';
import { HoverTooltip } from '../HoverTooltip';
import { useBi } from '../i18n';
import { useDockStore } from '../store';
import { Spinner } from '../Loaders';
import { loadSessionReadingState, saveSessionReadingState } from './paper-session-memory';
import { PdfPageCanvas } from './PdfPageCanvas';
import {
  buildNotesSummaryPrompt,
  buildPaperActionPrompt,
  cleanSelectedPdfText,
  computeAnnotationRectsFromRange,
  exportAnnotationsMarkdown,
  joinPdfTextForSearch,
  PAPER_ANNOTATION_COLORS,
  PAPER_COLOR_META,
  type PaperAnnotation,
  type PaperAnnotationColor,
  type PaperCandidateItem,
  type PaperDocumentRecord,
  type PaperNormalizedRect,
  type PaperQuickAction
} from './paper-utils';
import './paper-reader.css';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

interface SelectionSnapshot {
  page: number;
  text: string;
  rects: PaperNormalizedRect[];
  anchorRect: DOMRect;
}

interface ContextMenuState {
  x: number;
  y: number;
  selection?: SelectionSnapshot;
  annotation?: PaperAnnotation;
}

interface SearchMatchEntry {
  page: number;
  matchIndexOnPage: number;
}

interface InlineTranslationState {
  page: number;
  sourceText: string;
  translatedText: string;
  status: 'loading' | 'streaming' | 'done' | 'error';
  errorCode?: string;
  errorMessage?: string;
  anchorRect: DOMRect;
}

function clampPopover(x: number, y: number, width: number, height: number): { left: number; top: number } {
  const pad = 10;
  const maxLeft = Math.max(pad, window.innerWidth - width - pad);
  const maxTop = Math.max(pad, window.innerHeight - height - pad);
  return {
    left: Math.min(maxLeft, Math.max(pad, x)),
    top: Math.min(maxTop, Math.max(pad, y))
  };
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function PaperReaderPanel({
  tabId,
  sessionId,
  initialPath,
  initialPaperId,
  initialTitle,
  targetPage,
  targetAnchorText,
  openNonce,
  autoResume = true,
  disabledReason,
  onClose
}: {
  tabId?: string;
  sessionId: string;
  initialPath?: string;
  initialPaperId?: string;
  initialTitle?: string;
  targetPage?: number;
  targetAnchorText?: string;
  openNonce?: number;
  autoResume?: boolean;
  disabledReason?: string;
  onClose?: () => void;
}) {
  const L = useBi();
  const qc = useQueryClient();
  const dispatchPaperPrompt = useDockStore(state => state.dispatchPaperPrompt);
  const dispatchPaperQuote = useDockStore(state => state.dispatchPaperQuote);
  const syncPaperTab = useDockStore(state => state.syncPaperTab);

  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pageElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const pageTextsCacheRef = useRef<Map<number, string>>(new Map());
  const lastOpenedKeyRef = useRef<string | undefined>(undefined);
  const lastJumpKeyRef = useRef<string | undefined>(undefined);
  const stateSaveTimerRef = useRef<number | undefined>(undefined);
  /** 递增的打开请求序号：只有最后一次 openDocument 的响应能落地，防止慢响应覆盖后选文档。 */
  const openSeqRef = useRef(0);
  /** 恢复滚动位置时已消费的引文跳转 key：未消费的显式跳转优先于 localStorage 里的旧 scrollTop。 */
  const restoreJumpKeyRef = useRef<string | undefined>(undefined);

  const [paper, setPaper] = useState<PaperDocumentRecord | undefined>(undefined);
  const [fileUrl, setFileUrl] = useState<string | undefined>(undefined);
  const [openingPaper, setOpeningPaper] = useState(false);
  const [openError, setOpenError] = useState<string | undefined>(undefined);
  const [uploading, setUploading] = useState(false);
  const [pruningCache, setPruningCache] = useState(false);
  const [dragActive, setDragActive] = useState(false);

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | undefined>(undefined);
  const [numPages, setNumPages] = useState(0);
  const [basePageSize, setBasePageSize] = useState<{ width: number; height: number }>({ width: 612, height: 792 });
  const [scale, setScale] = useState(1.1);
  const [autoFitPending, setAutoFitPending] = useState(true);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [pdfDarkMode, setPdfDarkMode] = useState(false);
  const [autoSendQuickActions, setAutoSendQuickActions] = useState(true);

  const [libraryOpen, setLibraryOpen] = useState(!initialPath && !initialPaperId);
  const [notesOpen, setNotesOpen] = useState(false);
  const [notesColorFilter, setNotesColorFilter] = useState<PaperAnnotationColor | 'all'>('all');
  const [notesQuery, setNotesQuery] = useState('');

  const [selection, setSelection] = useState<SelectionSnapshot | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [editingAnnotation, setEditingAnnotation] = useState<{
    annotation: PaperAnnotation;
    anchorRect: DOMRect;
  } | null>(null);
  const [inlineTranslation, setInlineTranslation] = useState<InlineTranslationState | null>(null);
  const translateAbortRef = useRef<(() => void) | null>(null);
  const [savingAnnotation, setSavingAnnotation] = useState(false);

  const [flashingPage, setFlashingPage] = useState<number | undefined>(undefined);
  const [pulsingAnnotationId, setPulsingAnnotationId] = useState<string | undefined>(undefined);
  const [activeJumpAnchor, setActiveJumpAnchor] = useState<{ page: number; text: string; nonce: number } | undefined>(undefined);
  const [jumpBackStack, setJumpBackStack] = useState<number[]>([]);
  const [notice, setNotice] = useState<string | undefined>(undefined);

  // In-PDF search state
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findMatches, setFindMatches] = useState<SearchMatchEntry[]>([]);
  const [findIndex, setFindIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
  }, []);

  const handlePruneWorkspaceCache = useCallback(async () => {
    if (pruningCache) return;
    setPruningCache(true);
    try {
      const res = await api.paperPruneCache(sessionId);
      if (res.removedCount > 0) {
        const freedMb = (res.freedBytes / (1024 * 1024)).toFixed(1);
        setOpenError(undefined);
        void qc.invalidateQueries({ queryKey: ['session-papers', sessionId] });
        showNotice(
          L(
            `已清理 ${res.removedCount} 份工作区 PDF 缓存（释放 ${freedMb} MB）`,
            `Pruned ${res.removedCount} workspace PDF cache copy(ies) (${freedMb} MB freed)`
          )
        );
      } else {
        showNotice(
          L(
            '当前工作区没有可安全释放的 PDF 缓存',
            'No safely removable PDF cache copies in this workspace'
          )
        );
      }
    } catch (error) {
      showNotice(
        error instanceof Error
          ? error.message
          : L('清理 PDF 缓存失败', 'Failed to prune PDF cache')
      );
    } finally {
      setPruningCache(false);
    }
  }, [L, pruningCache, sessionId, qc, showNotice]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(undefined), 2200);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const papersQuery = useQuery({
    queryKey: ['session-papers', sessionId],
    queryFn: () => api.papers(sessionId),
    enabled: !disabledReason,
    staleTime: 10_000,
    refetchOnWindowFocus: false
  });

  const registerPageEl = useCallback((pageNumber: number, el: HTMLDivElement | null) => {
    if (el) pageElsRef.current.set(pageNumber, el);
    else pageElsRef.current.delete(pageNumber);
  }, []);

  const scrollToPage = useCallback((page: number, flash = false) => {
    const clamped = Math.max(1, Math.min(numPages || 1, Math.trunc(page)));
    const el = pageElsRef.current.get(clamped);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    setCurrentPage(clamped);
    setPageInput(String(clamped));
    if (flash) {
      setFlashingPage(clamped);
      window.setTimeout(() => {
        setFlashingPage(prev => (prev === clamped ? undefined : prev));
      }, 1400);
    }
  }, [numPages]);

  const scheduleSaveReadingState = useCallback((
    paperId: string,
    patch: { lastPage?: number; zoom?: number; darkMode?: boolean; pageCount?: number }
  ) => {
    if (stateSaveTimerRef.current !== undefined) {
      window.clearTimeout(stateSaveTimerRef.current);
    }
    stateSaveTimerRef.current = window.setTimeout(() => {
      stateSaveTimerRef.current = undefined;
      void api.paperUpdateState(sessionId, paperId, patch).catch(() => undefined);
    }, 650);
  }, [sessionId]);

  useEffect(() => () => {
    if (stateSaveTimerRef.current !== undefined) {
      window.clearTimeout(stateSaveTimerRef.current);
    }
  }, []);

  const openDocument = useCallback(async (input: { path?: string; paperId?: string; title?: string; jumpToPage?: number }) => {
    if (disabledReason) return;
    const seq = ++openSeqRef.current;
    const isStale = () => seq !== openSeqRef.current;
    setOpeningPaper(true);
    setOpenError(undefined);
    setSelection(null);
    setContextMenu(null);
    setEditingAnnotation(null);
    try {
      const response = await api.paperOpen(sessionId, {
        ...(input.path ? { path: input.path } : {}),
        ...(input.paperId ? { paperId: input.paperId } : {}),
        ...(input.title ? { title: input.title } : {})
      });
      // 期间用户已切到别的文档（或连续点了跨文档引文）：丢弃这次过期响应。
      if (isStale()) return;
      setPaper(response.paper);
      setFileUrl(response.fileUrl);
      lastOpenedKeyRef.current = response.paper.lastPath
        ? `path:${response.paper.lastPath}`
        : `id:${response.paper.paperId}`;
      setLibraryOpen(false);
      setPdfDarkMode(Boolean(response.paper.readingState.darkMode));
      if (response.paper.readingState.zoom) {
        setScale(response.paper.readingState.zoom);
        setAutoFitPending(false);
      } else {
        setAutoFitPending(true);
      }
      const nextPage = input.jumpToPage ?? response.paper.readingState.lastPage ?? 1;
      setCurrentPage(nextPage);
      setPageInput(String(nextPage));
      syncPaperTab(tabId ?? `paper:${sessionId}`, {
        paperId: response.paper.paperId,
        paperPath: response.paper.lastPath,
        title: response.paper.title
      });
      saveSessionReadingState(sessionId, {
        open: true,
        paperId: response.paper.paperId,
        paperTitle: response.paper.title,
        page: nextPage
      });
      void qc.invalidateQueries({ queryKey: ['session-papers', sessionId] });
    } catch (error) {
      if (isStale()) return;
      const msg = error instanceof Error ? error.message : '';
      const notFound = /not found|不存在|未找到|移走|404/i.test(msg);
      if (notFound && input.title?.trim()) {
        setOpenError(L(
          `《${input.title.trim()}》已关闭且找不到原文件（可能已被移动或删除）。`,
          `"${input.title.trim()}" was closed and its file could not be found (it may have been moved or deleted).`
        ));
      } else {
        setOpenError(msg || L('打开 PDF 失败', 'Failed to open PDF'));
      }
      setLibraryOpen(false);
    } finally {
      if (!isStale()) setOpeningPaper(false);
    }
  }, [L, disabledReason, qc, sessionId, syncPaperTab, tabId]);

  // React to external openPaperReader / jumpPaperPage calls from chat links or citations,
  // or auto-resume the session's last opened PDF when reopening Reading Mode.
  useEffect(() => {
    if (disabledReason) return;
    // missing: 占位只做本地提示，不要发仅含 title 的 /papers/open（服务端会 400）。
    const isMissingPlaceholder = Boolean(initialPaperId?.startsWith('missing:'));
    const resolvedPaperId = initialPaperId && !isMissingPlaceholder ? initialPaperId : undefined;
    const targetKey = initialPath
      ? `path:${initialPath}`
      : resolvedPaperId
        ? `id:${resolvedPaperId}`
        : isMissingPlaceholder
          ? `missing:${initialPaperId}`
          : undefined;
    const normPath = (p?: string) => p?.replace(/\\/g, '/').replace(/\/+$/, '');
    const alreadyLoaded = Boolean(
      paper
      && (
        (resolvedPaperId && paper.paperId === resolvedPaperId)
        || (initialPath && normPath(paper.lastPath) === normPath(initialPath))
      )
    );
    if (targetKey && targetKey !== lastOpenedKeyRef.current) {
      lastOpenedKeyRef.current = targetKey;
      if (isMissingPlaceholder && initialTitle?.trim()) {
        // 使在途 openDocument 失效，避免稍后返回覆盖占位标签状态。
        openSeqRef.current += 1;
        setOpeningPaper(false);
        setOpenError(L(
          `《${initialTitle.trim()}》已关闭且找不到原文件（可能已被移动或删除）。`,
          `"${initialTitle.trim()}" was closed and its file could not be found (it may have been moved or deleted).`
        ));
        setLibraryOpen(false);
        return;
      }
      if (!alreadyLoaded) {
        void openDocument({
          ...(initialPath ? { path: initialPath } : {}),
          ...(resolvedPaperId ? { paperId: resolvedPaperId } : {}),
          ...(initialTitle ? { title: initialTitle } : {}),
          ...(targetPage !== undefined ? { jumpToPage: targetPage } : {})
        });
        return;
      }
    }
    if (autoResume && !targetKey && !paper && !lastOpenedKeyRef.current) {
      const saved = loadSessionReadingState(sessionId);
      if (saved?.paperId) {
        lastOpenedKeyRef.current = `id:${saved.paperId}`;
        void openDocument({
          paperId: saved.paperId,
          ...(saved.paperTitle ? { title: saved.paperTitle } : {}),
          ...(saved.page !== undefined ? { jumpToPage: saved.page } : {})
        });
        return;
      }
    }
    const jumpKey = targetPage !== undefined ? `${openNonce ?? 0}:${targetPage}:${targetAnchorText ?? ''}` : undefined;
    // 等缩放自适应完成后再跳，否则跳转后缩放变化会把滚动位置带偏。
    if (jumpKey && targetPage !== undefined && paper?.paperId && numPages > 0 && !autoFitPending && jumpKey !== lastJumpKeyRef.current) {
      // 跨标签跳转时，目标标签刚从 display:none 切回可见，等两帧布局稳定后再滚动，避免 scrollIntoView 失效；
      // 且仅在真正执行跳转后才写入 lastJumpKeyRef，防止中途重渲染清理 rAF 导致跳转被吞。
      let raf2: number | undefined;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          lastJumpKeyRef.current = jumpKey;
          restoreJumpKeyRef.current = jumpKey;
          scrollToPage(targetPage, !targetAnchorText);
          if (targetAnchorText) {
            setActiveJumpAnchor({ page: targetPage, text: targetAnchorText, nonce: openNonce ?? Date.now() });
          }
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2 !== undefined) window.cancelAnimationFrame(raf2);
      };
    }
  }, [autoFitPending, autoResume, disabledReason, initialPaperId, initialPath, initialTitle, numPages, openDocument, openNonce, paper?.lastPath, paper?.paperId, scrollToPage, sessionId, targetAnchorText, targetPage]);

  // Load PDF document via pdf.js whenever fileUrl changes
  useEffect(() => {
    if (!fileUrl || !paper) {
      setPdfDoc(undefined);
      setNumPages(0);
      return;
    }
    let cancelled = false;
    pageTextsCacheRef.current.clear();
    const loadingTask = pdfjsLib.getDocument({
      url: fileUrl,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      // pdfjs-dist 6.x 解码 JPEG2000 / JBIG2 等需要 wasm；与 vite 插件提供的 /pdfjs/wasm/ 对齐。
      wasmUrl: '/pdfjs/wasm/',
      withCredentials: true
    });

    void loadingTask.promise.then(async doc => {
      if (cancelled) {
        void doc.cleanup().catch(() => undefined);
        return;
      }
      setPdfDoc(doc);
      setNumPages(doc.numPages);
      const firstPage = await doc.getPage(1);
      if (cancelled) return;
      const vp = firstPage.getViewport({ scale: 1 });
      setBasePageSize({ width: vp.width, height: vp.height });

      if (paper.pageCount !== doc.numPages) {
        void api.paperUpdateState(sessionId, paper.paperId, { pageCount: doc.numPages }).catch(() => undefined);
      }
    }).catch(error => {
      if (cancelled) return;
      setOpenError(error instanceof Error ? error.message : L('PDF 解析失败', 'Failed to load PDF'));
    });

    return () => {
      cancelled = true;
      void loadingTask.destroy().catch(() => undefined);
    };
  }, [L, fileUrl, paper?.paperId, sessionId]);

  // Auto-fit width once PDF page size & viewport are known
  useEffect(() => {
    if (!autoFitPending || !pdfDoc || !viewportRef.current || basePageSize.width <= 0) return;
    const available = Math.max(260, viewportRef.current.clientWidth - 40);
    const fitScale = Math.min(2.2, Math.max(0.55, Math.round((available / basePageSize.width) * 100) / 100));
    setScale(fitScale);
    setAutoFitPending(false);
  }, [autoFitPending, basePageSize.width, pdfDoc]);

  // Jump to remembered scroll position / page once pages mount & scale settles
  useEffect(() => {
    if (!pdfDoc || numPages <= 0 || autoFitPending || !paper) return;
    const saved = loadSessionReadingState(sessionId);
    const samePaper = Boolean(saved && saved.paperId === paper.paperId);
    // 显式跳转（引文点击 / jumpPaperPage）尚未在本次加载中消费时，无论目标是否为第 1 页、
    // 也无论 localStorage 是否记着旧 scrollTop，都以目标页为准，避免引文跳转被旧滚动位置吞掉。
    const jumpKey = targetPage !== undefined ? `${openNonce ?? 0}:${targetPage}:${targetAnchorText ?? ''}` : undefined;
    if (jumpKey && targetPage !== undefined && jumpKey !== restoreJumpKeyRef.current) {
      const raf = window.requestAnimationFrame(() => {
        restoreJumpKeyRef.current = jumpKey;
        scrollToPage(targetPage, !targetAnchorText);
      });
      return () => window.cancelAnimationFrame(raf);
    }
    if (samePaper && typeof saved?.scrollTop === 'number' && saved.scrollTop > 0 && viewportRef.current) {
      const targetScroll = saved.scrollTop;
      const raf = window.requestAnimationFrame(() => {
        if (viewportRef.current) viewportRef.current.scrollTop = targetScroll;
      });
      return () => window.cancelAnimationFrame(raf);
    }
    const goal = targetPage ?? paper.readingState.lastPage ?? 1;
    if (goal <= 1) return;
    const raf = window.requestAnimationFrame(() => {
      scrollToPage(goal, Boolean(targetPage));
    });
    return () => window.cancelAnimationFrame(raf);
  }, [pdfDoc, numPages, autoFitPending, paper?.paperId]);

  // Track current visible page on scroll
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const paperId = paper?.paperId;
  const paperTitle = paper?.title;
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !pdfDoc || !paperId) return;
    let rafId: number | undefined;
    let persistTimer: number | undefined;
    let pendingPersist: { page: number; scrollTop: number } | undefined;
    // localStorage 读写是同步的 JSON 序列化：滚动期间只记下最新位置，停顿后再统一落盘。
    const flushPersist = () => {
      if (persistTimer !== undefined) {
        window.clearTimeout(persistTimer);
        persistTimer = undefined;
      }
      if (!pendingPersist) return;
      const snapshot = pendingPersist;
      pendingPersist = undefined;
      saveSessionReadingState(sessionId, {
        open: true,
        paperId,
        ...(paperTitle ? { paperTitle } : {}),
        page: snapshot.page,
        scrollTop: snapshot.scrollTop
      });
    };
    const onScroll = () => {
      setSelection(null);
      setContextMenu(null);
      if (rafId !== undefined) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = undefined;
        const vpRect = viewport.getBoundingClientRect();
        const midY = vpRect.top + vpRect.height * 0.35;
        let bestPage = currentPageRef.current;
        let bestDist = Infinity;
        for (const [pageNum, el] of pageElsRef.current.entries()) {
          const r = el.getBoundingClientRect();
          const dist = midY >= r.top && midY <= r.bottom ? 0 : Math.min(Math.abs(midY - r.top), Math.abs(midY - r.bottom));
          if (dist < bestDist) {
            bestDist = dist;
            bestPage = pageNum;
          }
        }
        if (bestPage !== currentPageRef.current) {
          currentPageRef.current = bestPage;
          setCurrentPage(bestPage);
          setPageInput(String(bestPage));
          scheduleSaveReadingState(paperId, { lastPage: bestPage });
        }
        pendingPersist = { page: bestPage, scrollTop: Math.round(viewport.scrollTop) };
        if (persistTimer !== undefined) window.clearTimeout(persistTimer);
        persistTimer = window.setTimeout(flushPersist, 400);
      });
    };
    viewport.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      if (rafId !== undefined) window.cancelAnimationFrame(rafId);
      viewport.removeEventListener('scroll', onScroll);
      // 卸载 / 切换文档前把最后的位置落盘，避免丢失停顿前最后 400ms 的滚动。
      flushPersist();
    };
  }, [paperId, paperTitle, pdfDoc, scheduleSaveReadingState, sessionId]);

  // Resolve current text selection inside the PDF viewport
  const captureSelectionSnapshot = useCallback((): SelectionSnapshot | null => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const text = cleanSelectedPdfText(sel.toString());
    if (!text) return null;
    const range = sel.getRangeAt(0);
    const startEl = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
    const pageEl = startEl?.closest<HTMLElement>('[data-paper-page]');
    if (!pageEl || !viewportRef.current?.contains(pageEl)) return null;
    const pageNum = Number(pageEl.dataset.paperPage);
    if (!Number.isFinite(pageNum) || pageNum < 1) return null;
    const pageRect = pageEl.getBoundingClientRect();
    const rects = computeAnnotationRectsFromRange(range, pageRect);
    const clientRects = Array.from(range.getClientRects()).filter(r => r.width > 0 && r.height > 0);
    const anchorRect = clientRects[clientRects.length - 1] ?? range.getBoundingClientRect();
    if (anchorRect.width === 0 && anchorRect.height === 0) return null;
    return {
      page: pageNum,
      text,
      rects,
      anchorRect
    };
  }, []);

  const handleViewportMouseUp = useCallback((event: React.MouseEvent) => {
    if (event.button !== 0) return;
    window.requestAnimationFrame(() => {
      const snap = captureSelectionSnapshot();
      setSelection(snap);
    });
  }, [captureSelectionSnapshot]);

  const handleViewportContextMenu = useCallback((event: React.MouseEvent) => {
    const snap = captureSelectionSnapshot();
    if (!snap) return;
    event.preventDefault();
    setSelection(snap);
    setContextMenu({
      x: event.clientX,
      y: event.clientY,
      selection: snap
    });
  }, [captureSelectionSnapshot]);

  const dismissInlineTranslation = useCallback(() => {
    translateAbortRef.current?.();
    translateAbortRef.current = null;
    setInlineTranslation(null);
  }, []);

  useEffect(() => () => {
    translateAbortRef.current?.();
    translateAbortRef.current = null;
  }, []);

  // Dismiss popovers on outside click / Escape
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-paper-floating]')) return;
      setContextMenu(null);
      dismissInlineTranslation();
      if (!target?.closest('[data-paper-page]')) {
        setSelection(null);
      }
      if (!target?.closest('[data-paper-annotation-popover]')) {
        setEditingAnnotation(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setContextMenu(null);
        setSelection(null);
        setEditingAnnotation(null);
        dismissInlineTranslation();
        if (findOpen) setFindOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [dismissInlineTranslation, findOpen]);

  // Inline streaming translation directly via platform LLM API (no chat clutter, no disk persistence)
  const startInlineTranslate = useCallback((
    payload: { page: number; text: string },
    anchorRect: DOMRect
  ) => {
    if (!paper) return;
    const cleaned = cleanSelectedPdfText(payload.text);
    if (!cleaned) return;
    translateAbortRef.current?.();
    setSelection(null);
    setContextMenu(null);
    setEditingAnnotation(null);
    window.getSelection()?.removeAllRanges();

    setInlineTranslation({
      page: payload.page,
      sourceText: cleaned,
      translatedText: '',
      status: 'loading',
      anchorRect
    });

    translateAbortRef.current = api.paperTranslateStream(
      sessionId,
      { text: cleaned, title: paper.title, page: payload.page },
      {
        onDelta: chunk => {
          setInlineTranslation(prev =>
            prev
              ? { ...prev, status: 'streaming', translatedText: prev.translatedText + chunk }
              : null
          );
        },
        onDone: result => {
          translateAbortRef.current = null;
          setInlineTranslation(prev =>
            prev
              ? { ...prev, status: 'done', translatedText: result.text || prev.translatedText }
              : null
          );
        },
        onFailed: error => {
          translateAbortRef.current = null;
          setInlineTranslation(prev =>
            prev
              ? { ...prev, status: 'error', errorCode: error.code, errorMessage: error.message }
              : null
          );
        }
      }
    );
  }, [paper, sessionId]);

  // Quote passage into Left Chat Composer (does not auto-send; user can type a question, use AI ✨, or press Enter for default translate+explain)
  const quoteToLeftChat = useCallback((payload: { page: number; text: string }) => {
    if (!paper) return;
    const cleaned = cleanSelectedPdfText(payload.text);
    if (!cleaned) return;
    dispatchPaperQuote(sessionId, {
      paperId: paper.paperId,
      title: paper.title,
      page: payload.page,
      quote: cleaned
    });
    setSelection(null);
    setContextMenu(null);
    setEditingAnnotation(null);
    window.getSelection()?.removeAllRanges();
    showNotice(L('已引用到左侧输入框', 'Quoted into chat input'));
  }, [L, dispatchPaperQuote, paper, sessionId, showNotice]);

  // Quick dispatch action -> Left Chat Session
  const runQuickChatAction = useCallback((
    action: PaperQuickAction,
    payload: { page: number; text: string },
    overrideAutoSend?: boolean
  ) => {
    if (!paper) return;
    const prompt = buildPaperActionPrompt({
      action,
      title: paper.title,
      paperId: paper.paperId,
      page: payload.page,
      quote: payload.text
    });
    const shouldAutoSend = overrideAutoSend ?? (action === 'ask' ? false : autoSendQuickActions);
    dispatchPaperPrompt(sessionId, prompt, shouldAutoSend);
    setSelection(null);
    setContextMenu(null);
    window.getSelection()?.removeAllRanges();
    showNotice(
      shouldAutoSend
        ? L('已发送到左侧对话', 'Sent to chat')
        : L('已填入左侧输入框', 'Inserted into chat composer')
    );
  }, [L, autoSendQuickActions, dispatchPaperPrompt, paper, sessionId, showNotice]);

  // Create Zotero-style highlight annotation and auto-save
  const createHighlight = useCallback(async (
    snap: SelectionSnapshot,
    options: { color: PaperAnnotationColor }
  ) => {
    if (!paper) return;
    setSavingAnnotation(true);
    try {
      const result = await api.paperCreateAnnotation(sessionId, paper.paperId, {
        kind: 'highlight',
        color: options.color,
        page: snap.page,
        quote: snap.text,
        comment: '',
        tags: [],
        rects: snap.rects
      });
      setPaper(result.paper);
      setSelection(null);
      setContextMenu(null);
      window.getSelection()?.removeAllRanges();
      void qc.invalidateQueries({ queryKey: ['session-papers', sessionId] });
      showNotice(L('已自动保存高亮', 'Highlight saved'));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : L('保存高亮失败', 'Failed to save highlight'));
    } finally {
      setSavingAnnotation(false);
    }
  }, [L, paper, qc, sessionId, showNotice]);

  const updateAnnotationColor = useCallback(async (
    annotationId: string,
    color: PaperAnnotationColor
  ) => {
    if (!paper) return;
    setSavingAnnotation(true);
    try {
      const result = await api.paperUpdateAnnotation(sessionId, paper.paperId, annotationId, { color });
      setPaper(result.paper);
      setEditingAnnotation(prev =>
        prev && prev.annotation.id === annotationId
          ? { ...prev, annotation: result.annotation }
          : prev
      );
      void qc.invalidateQueries({ queryKey: ['session-papers', sessionId] });
    } catch (error) {
      showNotice(error instanceof Error ? error.message : L('更新高亮颜色失败', 'Failed to update highlight color'));
    } finally {
      setSavingAnnotation(false);
    }
  }, [L, paper, qc, sessionId, showNotice]);

  const removeAnnotation = useCallback(async (annotationId: string) => {
    if (!paper) return;
    setSavingAnnotation(true);
    try {
      const result = await api.paperDeleteAnnotation(sessionId, paper.paperId, annotationId);
      setPaper(result.paper);
      setEditingAnnotation(prev => (prev?.annotation.id === annotationId ? null : prev));
      setContextMenu(null);
      void qc.invalidateQueries({ queryKey: ['session-papers', sessionId] });
      showNotice(L('已删除标记', 'Annotation deleted'));
    } catch (error) {
      showNotice(error instanceof Error ? error.message : L('删除失败', 'Delete failed'));
    } finally {
      setSavingAnnotation(false);
    }
  }, [L, paper, qc, sessionId, showNotice]);

  const copyText = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(cleanSelectedPdfText(text));
      showNotice(L('已复制选中文本', 'Copied text'));
    } catch {
      showNotice(L('复制失败', 'Copy failed'));
    }
    setContextMenu(null);
  }, [L, showNotice]);

  // Full-text search across all PDF pages
  useEffect(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q || !pdfDoc || !findOpen) {
      setFindMatches([]);
      setFindIndex(0);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const matches: SearchMatchEntry[] = [];
      for (let p = 1; p <= pdfDoc.numPages; p++) {
        if (cancelled) return;
        let text = pageTextsCacheRef.current.get(p);
        if (text === undefined) {
          try {
            const page = await pdfDoc.getPage(p);
            const content = await page.getTextContent();
            text = joinPdfTextForSearch(
              content.items.map(item => ('str' in item ? String(item.str ?? '') : ''))
            );
            pageTextsCacheRef.current.set(p, text);
          } catch {
            text = '';
          }
        }
        let from = 0;
        let matchOnPage = 0;
        while (from < text.length && matches.length < 500) {
          const idx = text.indexOf(q, from);
          if (idx < 0) break;
          matches.push({ page: p, matchIndexOnPage: matchOnPage });
          matchOnPage++;
          from = idx + q.length;
        }
      }
      if (!cancelled) {
        setFindMatches(matches);
        setFindIndex(0);
        if (matches.length > 0) {
          scrollToPage(matches[0]!.page, false);
        }
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [findOpen, findQuery, pdfDoc, scrollToPage]);

  const stepFindMatch = (delta: number) => {
    if (!findMatches.length) return;
    const next = (findIndex + delta + findMatches.length) % findMatches.length;
    setFindIndex(next);
    scrollToPage(findMatches[next]!.page, false);
  };

  const handleUploadPdf = async (file: File) => {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      showNotice(L('请选择 PDF 文件', 'Please select a PDF file'));
      return;
    }
    setUploading(true);
    setOpenError(undefined);
    try {
      const uploaded = await uploadSessionFile(sessionId, file);
      lastOpenedKeyRef.current = `path:${uploaded.path}`;
      await openDocument({
        path: uploaded.path,
        title: (uploaded.originalName || file.name).replace(/\.pdf$/i, '')
      });
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : L('上传 PDF 失败', 'PDF upload failed'));
    } finally {
      setUploading(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const file = Array.from(event.dataTransfer.files).find(f => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
    if (file) void handleUploadPdf(file);
  };

  const adjustZoom = (nextScale: number) => {
    const clamped = Math.min(2.6, Math.max(0.5, Math.round(nextScale * 100) / 100));
    setScale(clamped);
    if (paper) scheduleSaveReadingState(paper.paperId, { zoom: clamped });
  };

  const fitWidth = () => {
    if (!viewportRef.current || basePageSize.width <= 0) return;
    const available = Math.max(260, viewportRef.current.clientWidth - 40);
    adjustZoom(available / basePageSize.width);
  };

  const toggleDarkPdf = () => {
    const next = !pdfDarkMode;
    setPdfDarkMode(next);
    if (paper) scheduleSaveReadingState(paper.paperId, { darkMode: next });
  };

  const jumpToAnnotation = (ann: PaperAnnotation) => {
    scrollToPage(ann.page, false);
    setPulsingAnnotationId(ann.id);
    window.setTimeout(() => {
      setPulsingAnnotationId(prev => (prev === ann.id ? undefined : prev));
    }, 1400);
  };

  const exportNotes = () => {
    if (!paper) return;
    const md = exportAnnotationsMarkdown(paper);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${paper.title.replace(/[\\/:*?"<>|]/g, '_')}-notes.md`;
    a.click();
    URL.revokeObjectURL(url);
    showNotice(L('已导出 Markdown 笔记', 'Exported Markdown notes'));
  };

  const sendNotesSummaryToChat = () => {
    if (!paper || paper.annotations.length === 0) return;
    dispatchPaperPrompt(sessionId, buildNotesSummaryPrompt(paper), true);
    showNotice(L('已发送全部批注给左侧 AI 总结', 'Sent all annotations to AI'));
  };

  const annotationsByPage = useMemo(() => {
    const map = new Map<number, PaperAnnotation[]>();
    for (const ann of paper?.annotations ?? []) {
      const list = map.get(ann.page) ?? [];
      list.push(ann);
      map.set(ann.page, list);
    }
    return map;
  }, [paper?.annotations]);

  const filteredAnnotations = useMemo(() => {
    const list = [...(paper?.annotations ?? [])];
    list.sort((a, b) => (a.page !== b.page ? a.page - b.page : (a.rects[0]?.y ?? 0) - (b.rects[0]?.y ?? 0)));
    const q = notesQuery.trim().toLowerCase();
    return list.filter(ann => {
      if (notesColorFilter !== 'all' && ann.color !== notesColorFilter) return false;
      if (!q) return true;
      return (
        ann.quote.toLowerCase().includes(q)
        || ann.comment.toLowerCase().includes(q)
        || ann.tags.some(tag => tag.toLowerCase().includes(q))
      );
    });
  }, [notesColorFilter, notesQuery, paper?.annotations]);

  const groupedCandidates = useMemo(() => {
    const items = papersQuery.data?.items ?? [];
    return {
      uploads: items.filter(i => i.source === 'upload'),
      workspace: items.filter(i => i.source === 'workspace'),
      library: items.filter(i => i.source === 'library')
    };
  }, [papersQuery.data?.items]);

  const activeFindMatch = findMatches[findIndex];

  const renderCandidateRow = (item: PaperCandidateItem) => {
    const isCurrent = Boolean(paper && ((item.paperId && item.paperId === paper.paperId) || item.path === paper.lastPath));
    return (
      <button
        key={`${item.source}:${item.path}:${item.paperId ?? ''}`}
        type="button"
        onClick={() => {
          lastOpenedKeyRef.current = item.paperId ? `id:${item.paperId}` : `path:${item.path}`;
          void openDocument({
            ...(item.source === 'library' && item.paperId ? { paperId: item.paperId } : { path: item.path }),
            ...(item.source === 'workspace' ? {} : { title: item.title })
          });
        }}
        className={`group flex w-full items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors ${
          isCurrent
            ? 'border-blue-300 bg-blue-50/70 text-zinc-900'
            : 'border-zinc-200/80 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
        }`}
      >
        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-red-200/70 bg-red-50 text-red-600">
          <FileText size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12.5px] font-medium text-zinc-900">{item.title}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-zinc-400">
            <span className="truncate font-mono">{item.source === 'workspace' ? item.path : item.name}</span>
            <span>{formatFileSize(item.size)}</span>
            {item.lastPage && item.pageCount && (
              <span className="tabular-nums text-blue-600">
                {L(`第 ${item.lastPage}/${item.pageCount} 页`, `p.${item.lastPage}/${item.pageCount}`)}
              </span>
            )}
            {item.annotationCount > 0 && (
              <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100/80 px-1.5 py-px text-[10px] font-medium text-amber-800">
                <Highlighter size={9} />
                {item.annotationCount}
              </span>
            )}
          </div>
        </div>
        <ChevronRight size={13} className="shrink-0 text-zinc-300 group-hover:text-zinc-500" />
      </button>
    );
  };

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      data-testid="paper-reader-panel"
      onDragOver={event => {
        event.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={event => {
        if (event.currentTarget === event.target) setDragActive(false);
      }}
      onDrop={handleDrop}
      className="relative flex h-full min-h-0 flex-col bg-white outline-none"
    >
      {/* Hidden PDF upload input */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,application/pdf"
        className="hidden"
        onChange={event => {
          const file = event.target.files?.[0];
          if (file) void handleUploadPdf(file);
          event.target.value = '';
        }}
      />

      {/* Top Toolbar */}
      <div className="flex h-10 shrink-0 items-center gap-1 border-b border-zinc-200 bg-white px-2 text-[12px]">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-[12px] font-medium text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900 lg:hidden"
          >
            <ArrowLeft size={14} />
            <span>{L('返回', 'Back')}</span>
          </button>
        )}

        <HoverTooltip content={libraryOpen ? L('回到阅读视图', 'Back to reader') : L('切换文档 / 上传 PDF', 'Documents / Upload PDF')}>
          <button
            type="button"
            data-testid="paper-library-toggle"
            disabled={Boolean(disabledReason)}
            onClick={() => setLibraryOpen(open => !open)}
            aria-label={L('文档列表', 'Documents')}
            aria-pressed={libraryOpen}
            className={`grid h-7 w-7 shrink-0 place-items-center rounded-md transition-colors disabled:opacity-40 ${
              libraryOpen ? 'bg-zinc-900 text-white' : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900'
            }`}
          >
            <Library size={14} />
          </button>
        </HoverTooltip>

        <div className="flex min-w-0 flex-1 items-center gap-1.5 px-1">
          <BookOpen size={13} className="shrink-0 text-blue-600" />
          <span className="min-w-0 truncate font-medium text-zinc-800" title={paper?.title}>
            {paper ? paper.title : L('阅读模式', 'Reading Mode')}
          </span>
          {numPages > 0 && (
            <span className="shrink-0 rounded bg-zinc-100 px-1.5 py-0.5 text-[10.5px] tabular-nums text-zinc-500">
              {L(`${numPages} 页`, `${numPages}p`)}
            </span>
          )}
        </div>

        {paper && !libraryOpen && (
          <div className="flex shrink-0 items-center gap-0.5">
            <HoverTooltip content={L('缩小', 'Zoom out')}>
              <button
                type="button"
                aria-label={L('缩小', 'Zoom out')}
                onClick={() => adjustZoom(scale - 0.15)}
                className="grid h-7 w-7 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
              >
                <ZoomOut size={13} />
              </button>
            </HoverTooltip>
            <HoverTooltip content={L('适应宽度', 'Fit width')}>
              <button
                type="button"
                aria-label={L('适应宽度', 'Fit width')}
                onClick={fitWidth}
                className="h-7 rounded-md px-1.5 text-[11px] font-medium tabular-nums text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900"
              >
                {Math.round(scale * 100)}%
              </button>
            </HoverTooltip>
            <HoverTooltip content={L('放大', 'Zoom in')}>
              <button
                type="button"
                aria-label={L('放大', 'Zoom in')}
                onClick={() => adjustZoom(scale + 0.15)}
                className="grid h-7 w-7 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900"
              >
                <ZoomIn size={13} />
              </button>
            </HoverTooltip>
            <HoverTooltip content={L('适应宽度', 'Fit width')}>
              <button
                type="button"
                aria-label={L('适应宽度', 'Fit width')}
                onClick={fitWidth}
                className="hidden h-7 w-7 place-items-center rounded-md text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 sm:grid"
              >
                <Maximize2 size={12} />
              </button>
            </HoverTooltip>

            <span className="mx-0.5 h-4 w-px bg-zinc-200" />

            <HoverTooltip content={L('在文中查找', 'Find in PDF')}>
              <button
                type="button"
                data-testid="paper-find-toggle"
                aria-label={L('在文中查找', 'Find in PDF')}
                aria-pressed={findOpen}
                onClick={() => {
                  setFindOpen(v => {
                    const next = !v;
                    if (next) window.requestAnimationFrame(() => findInputRef.current?.focus());
                    return next;
                  });
                }}
                className={`grid h-7 w-7 place-items-center rounded-md transition-colors ${
                  findOpen ? 'bg-blue-50 text-blue-600' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'
                }`}
              >
                <Search size={13} />
              </button>
            </HoverTooltip>

            <HoverTooltip content={L('高亮列表（支持导出到 Zotero）', 'Highlights (Zotero exportable)')}>
              <button
                type="button"
                data-testid="paper-notes-toggle"
                aria-label={L('高亮列表', 'Highlights')}
                aria-pressed={notesOpen}
                onClick={() => setNotesOpen(v => !v)}
                className={`inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium transition-colors ${
                  notesOpen ? 'bg-amber-100 text-amber-900' : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900'
                }`}
              >
                <Highlighter size={13} />
                <span className="tabular-nums">{paper.annotations.length}</span>
              </button>
            </HoverTooltip>

            <HoverTooltip content={pdfDarkMode ? L('关闭 PDF 深色护眼', 'Disable PDF dark mode') : L('开启 PDF 深色护眼', 'Enable PDF dark mode')}>
              <button
                type="button"
                data-testid="paper-dark-toggle"
                aria-label={L('切换 PDF 深色模式', 'Toggle PDF dark mode')}
                aria-pressed={pdfDarkMode}
                onClick={toggleDarkPdf}
                className={`grid h-7 w-7 place-items-center rounded-md transition-colors ${
                  pdfDarkMode ? 'bg-zinc-900 text-white' : 'text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900'
                }`}
              >
                {pdfDarkMode ? <Sun size={13} /> : <Moon size={13} />}
              </button>
            </HoverTooltip>
          </div>
        )}
      </div>

      {/* Main Content Body */}
      {disabledReason ? (
        <div className="grid flex-1 place-items-center p-6 text-center text-[12.5px] leading-6 text-zinc-500">
          {disabledReason}
        </div>
      ) : libraryOpen || !paper ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto bg-zinc-50/50 p-4">
          {/* Upload Dropzone */}
          <div
            data-testid="paper-upload-dropzone"
            onClick={() => fileInputRef.current?.click()}
            className={`mb-4 flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-4 py-6 text-center transition-colors ${
              dragActive
                ? 'border-blue-500 bg-blue-50/70'
                : 'border-zinc-300 bg-white hover:border-blue-400 hover:bg-blue-50/30'
            }`}
          >
            <span className="mb-2 grid h-10 w-10 place-items-center rounded-xl border border-blue-200/80 bg-blue-50 text-blue-600">
              {uploading ? <Spinner size={16} /> : <Upload size={17} />}
            </span>
            <p className="text-[13px] font-medium text-zinc-800">
              {uploading ? L('正在上传并解析 PDF…', 'Uploading & opening PDF…') : L('上传或拖入 PDF 开始阅读', 'Upload or drop a PDF to start reading')}
            </p>
            <p className="mt-1 text-[11.5px] text-zinc-400">
              {L('支持划词翻译/解释直发左侧对话、右键快捷菜单、Zotero 风格五色高亮与批注自动保存', 'Highlight in 5 Zotero colors, auto-save notes, right-click or hover to translate/explain in chat')}
            </p>
          </div>

          {openError && (
            <div className="mb-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700">
              {openError}
            </div>
          )}

          {openingPaper && (
            <div className="mb-3 flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-[12px] text-zinc-500">
              <Spinner size={12} />
              <span>{L('正在打开 PDF 文献…', 'Opening PDF…')}</span>
            </div>
          )}

          {papersQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-[12px] text-zinc-400">
              <Spinner size={12} />
              <span>{L('正在扫描当前会话与工作区 PDF…', 'Scanning session & workspace PDFs…')}</span>
            </div>
          ) : (
            <div className="space-y-4">
              {groupedCandidates.uploads.length > 0 && (
                <section>
                  <h3 className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    {L('本会话上传的 PDF', 'Uploaded in This Session')}
                  </h3>
                  <div className="space-y-1.5">{groupedCandidates.uploads.map(renderCandidateRow)}</div>
                </section>
              )}

              {groupedCandidates.workspace.length > 0 && (
                <section>
                  <h3 className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    {L('工作区中的 PDF', 'Workspace PDFs')}
                  </h3>
                  <div className="space-y-1.5">{groupedCandidates.workspace.map(renderCandidateRow)}</div>
                </section>
              )}

              {groupedCandidates.library.length > 0 && (
                <section>
                  <h3 className="mb-1.5 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                    {L('近期阅读与已标注文档', 'Recent Annotated Documents')}
                  </h3>
                  <div className="space-y-1.5">{groupedCandidates.library.map(renderCandidateRow)}</div>
                </section>
              )}

              {!groupedCandidates.uploads.length && !groupedCandidates.workspace.length && !groupedCandidates.library.length && (
                <div className="rounded-xl border border-zinc-200/80 bg-white p-5 text-center text-[12px] leading-5 text-zinc-500">
                  {L('当前会话和工作区还没有发现 PDF。你可以在上方直接上传 PDF，或在左侧对话中发送 PDF 后点击打开。', 'No PDFs found yet. Upload one above or click any PDF sent in the chat.')}
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {/* In-PDF Find Bar */}
          {findOpen && (
            <div
              data-paper-floating=""
              data-testid="paper-find-bar"
              className="absolute right-3 top-2.5 z-20 flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-white/95 px-2 py-1.5 shadow-lg backdrop-blur"
            >
              <Search size={13} className="shrink-0 text-zinc-400" />
              <input
                ref={findInputRef}
                type="text"
                value={findQuery}
                onChange={e => setFindQuery(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    stepFindMatch(e.shiftKey ? -1 : 1);
                  }
                }}
                placeholder={L('在 PDF 中查找…', 'Find in PDF…')}
                className="w-40 bg-transparent text-[12px] text-zinc-800 outline-none placeholder:text-zinc-400"
              />
              <span className="min-w-[36px] text-center text-[11px] tabular-nums text-zinc-400">
                {findMatches.length > 0 ? `${findIndex + 1}/${findMatches.length}` : findQuery.trim() ? '0/0' : ''}
              </span>
              <HoverTooltip content={L('上一处（Shift+Enter）', 'Previous (Shift+Enter)')}>
                <button
                  type="button"
                  aria-label={L('上一处', 'Previous match')}
                  disabled={!findMatches.length}
                  onClick={() => stepFindMatch(-1)}
                  className="grid h-6 w-6 place-items-center rounded text-zinc-500 hover:bg-zinc-100 disabled:opacity-35"
                >
                  <ChevronUp size={13} />
                </button>
              </HoverTooltip>
              <HoverTooltip content={L('下一处（Enter）', 'Next (Enter)')}>
                <button
                  type="button"
                  aria-label={L('下一处', 'Next match')}
                  disabled={!findMatches.length}
                  onClick={() => stepFindMatch(1)}
                  className="grid h-6 w-6 place-items-center rounded text-zinc-500 hover:bg-zinc-100 disabled:opacity-35"
                >
                  <ChevronDown size={13} />
                </button>
              </HoverTooltip>
              <HoverTooltip content={L('关闭查找', 'Close find')}>
                <button
                  type="button"
                  aria-label={L('关闭查找', 'Close find')}
                  onClick={() => {
                    setFindOpen(false);
                    setFindQuery('');
                  }}
                  className="grid h-6 w-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                >
                  <X size={13} />
                </button>
              </HoverTooltip>
            </div>
          )}

          {/* PDF Scrollable Viewport */}
          <div
            ref={viewportRef}
            onMouseUp={handleViewportMouseUp}
            onContextMenu={handleViewportContextMenu}
            className={`pr-viewport relative min-h-0 flex-1 overflow-auto p-4 ${pdfDarkMode ? 'pr-dark-pdf' : ''}`}
          >
            {openError ? (
              <div className="mx-auto mt-10 max-w-md rounded-xl border border-red-200 bg-red-50 p-4 text-[12.5px] text-red-700">
                {openError}
              </div>
            ) : !pdfDoc ? (
              <div className="flex h-full items-center justify-center gap-2 text-[12.5px] text-zinc-500">
                <Spinner size={14} />
                <span>{L('正在渲染 PDF 页面…', 'Rendering PDF pages…')}</span>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3.5 pb-14">
                {Array.from({ length: numPages }, (_, index) => {
                  const pageNum = index + 1;
                  return (
                    <PdfPageCanvas
                      key={`${paper.paperId}:${pageNum}`}
                      pdfDoc={pdfDoc}
                      pageNumber={pageNum}
                      scale={scale}
                      baseWidth={basePageSize.width}
                      baseHeight={basePageSize.height}
                      annotations={annotationsByPage.get(pageNum) ?? []}
                      activeAnnotationId={editingAnnotation?.annotation.id}
                      pulsingAnnotationId={pulsingAnnotationId}
                      flashing={flashingPage === pageNum}
                      searchQuery={findOpen ? findQuery : undefined}
                      activeSearchMatchOnPage={
                        activeFindMatch?.page === pageNum ? activeFindMatch.matchIndexOnPage : undefined
                      }
                      jumpAnchor={
                        activeJumpAnchor && activeJumpAnchor.page === pageNum
                          ? activeJumpAnchor
                          : undefined
                      }
                      registerPageEl={registerPageEl}
                      onSelectAnnotation={(annotation, anchorRect) => {
                        setContextMenu(null);
                        setSelection(null);
                        setEditingAnnotation({ annotation, anchorRect });
                      }}
                      onContextMenuAnnotation={(annotation, x, y) => {
                        setSelection(null);
                        setEditingAnnotation(null);
                        setContextMenu({ x, y, annotation });
                      }}
                      onNavigatePage={(destPage, fromPage) => {
                        if (destPage !== fromPage) {
                          setJumpBackStack(prev => [...prev.slice(-9), fromPage]);
                        }
                        scrollToPage(destPage, true);
                      }}
                    />
                  );
                })}
              </div>
            )}
          </div>

          {/* Floating Bottom Pager Pill */}
          {pdfDoc && numPages > 0 && (
            <div
              data-paper-floating=""
              className="pointer-events-auto absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 rounded-full border border-zinc-200 bg-white/92 px-2 py-1 text-[11.5px] shadow-md backdrop-blur"
            >
              {jumpBackStack.length > 0 && (
                <>
                  <button
                    type="button"
                    data-testid="paper-jump-back"
                    onClick={() => {
                      const prevPage = jumpBackStack[jumpBackStack.length - 1];
                      setJumpBackStack(stack => stack.slice(0, -1));
                      if (prevPage !== undefined) scrollToPage(prevPage, true);
                    }}
                    className="inline-flex h-6 items-center gap-1 rounded-full bg-blue-50 px-2 text-[11px] font-medium text-blue-700 hover:bg-blue-100"
                  >
                    <ArrowLeft size={11} />
                    <span>{L(`返回第 ${jumpBackStack[jumpBackStack.length - 1]} 页`, `Back p.${jumpBackStack[jumpBackStack.length - 1]}`)}</span>
                  </button>
                  <span className="h-3.5 w-px bg-zinc-200" />
                </>
              )}
              <HoverTooltip content={L('上一页', 'Previous page')}>
                <button
                  type="button"
                  aria-label={L('上一页', 'Previous page')}
                  disabled={currentPage <= 1}
                  onClick={() => scrollToPage(currentPage - 1)}
                  className="grid h-6 w-6 place-items-center rounded-full text-zinc-600 hover:bg-zinc-100 disabled:opacity-35"
                >
                  <ChevronLeft size={13} />
                </button>
              </HoverTooltip>
              <input
                type="text"
                inputMode="numeric"
                aria-label={L('当前页码', 'Current page')}
                value={pageInput}
                onChange={e => setPageInput(e.target.value)}
                onBlur={() => {
                  const n = Number(pageInput);
                  if (Number.isFinite(n) && n >= 1) scrollToPage(n);
                  else setPageInput(String(currentPage));
                }}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    const n = Number(pageInput);
                    if (Number.isFinite(n) && n >= 1) scrollToPage(n);
                    else setPageInput(String(currentPage));
                  }
                }}
                className="w-9 rounded border border-zinc-200 bg-zinc-50 py-0.5 text-center text-[11.5px] tabular-nums text-zinc-800 outline-none focus:border-blue-400"
              />
              <span className="pr-1 tabular-nums text-zinc-400">/ {numPages}</span>
              <HoverTooltip content={L('下一页', 'Next page')}>
                <button
                  type="button"
                  aria-label={L('下一页', 'Next page')}
                  disabled={currentPage >= numPages}
                  onClick={() => scrollToPage(currentPage + 1)}
                  className="grid h-6 w-6 place-items-center rounded-full text-zinc-600 hover:bg-zinc-100 disabled:opacity-35"
                >
                  <ChevronRight size={13} />
                </button>
              </HoverTooltip>
            </div>
          )}

          {/* Zotero-Style Annotations & Notes Drawer：窄屏覆盖层，宽屏侧栏 */}
          {notesOpen && (
            <button
              type="button"
              aria-label={L('关闭高亮栏', 'Close highlights')}
              className="absolute inset-0 z-20 bg-zinc-950/35 lg:hidden"
              onClick={() => setNotesOpen(false)}
            />
          )}
          {notesOpen && (
            <aside
              data-testid="paper-notes-drawer"
              className="absolute inset-y-0 right-0 z-30 flex w-[min(276px,92vw)] flex-col border-l border-zinc-200 bg-white shadow-[-8px_0_24px_rgba(24,24,27,.12)] lg:static lg:z-auto lg:w-[276px] lg:shrink-0 lg:shadow-[-8px_0_24px_rgba(24,24,27,.06)]"
            >
              <div className="flex items-center justify-between border-b border-zinc-200 px-3 py-2">
                <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-zinc-800">
                  <Highlighter size={13} className="text-amber-600" />
                  <span>{L('高亮列表', 'Highlights')}</span>
                  <span className="rounded-full bg-zinc-100 px-1.5 py-px text-[10.5px] font-normal tabular-nums text-zinc-500">
                    {paper.annotations.length}
                  </span>
                </div>
                <HoverTooltip content={L('关闭高亮栏', 'Close highlights')}>
                  <button
                    type="button"
                    aria-label={L('关闭高亮栏', 'Close highlights')}
                    onClick={() => setNotesOpen(false)}
                    className="grid h-6 w-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
                  >
                    <X size={13} />
                  </button>
                </HoverTooltip>
              </div>

              {/* Color Filter Strip + Search */}
              <div className="space-y-2 border-b border-zinc-100 p-2.5">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setNotesColorFilter('all')}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      notesColorFilter === 'all' ? 'bg-zinc-900 text-white' : 'bg-zinc-100 text-zinc-600 hover:bg-zinc-200'
                    }`}
                  >
                    {L('全部', 'All')}
                  </button>
                  {PAPER_ANNOTATION_COLORS.map(color => {
                    const meta = PAPER_COLOR_META[color];
                    const active = notesColorFilter === color;
                    return (
                      <HoverTooltip key={color} content={meta.label()} side="top">
                        <button
                          type="button"
                          aria-label={meta.label()}
                          onClick={() => setNotesColorFilter(active ? 'all' : color)}
                          className={`grid h-6 w-6 place-items-center rounded-md border transition-all ${
                            active ? 'border-zinc-900 bg-zinc-100 scale-105' : 'border-transparent hover:bg-zinc-100'
                          }`}
                        >
                          <span className={`h-3.5 w-3.5 rounded-full ${meta.swatchClass}`} />
                        </button>
                      </HoverTooltip>
                    );
                  })}
                </div>
                <input
                  type="text"
                  value={notesQuery}
                  onChange={e => setNotesQuery(e.target.value)}
                  placeholder={L('筛选高亮内容…', 'Filter highlights…')}
                  className="w-full rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-[11.5px] text-zinc-800 outline-none focus:border-blue-400 focus:bg-white"
                />
              </div>

              {/* Annotation Cards */}
              <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
                {filteredAnnotations.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-zinc-200 p-4 text-center text-[11.5px] leading-5 text-zinc-400">
                    {paper.annotations.length === 0
                      ? L('在左侧 PDF 上划词后点击色点即可自动保存 Zotero 风格高亮。', 'Select text on the PDF and pick a color dot to auto-save Zotero-style highlights.')
                      : L('没有符合筛选条件的高亮。', 'No matching highlights.')}
                  </div>
                ) : (
                  filteredAnnotations.map(ann => {
                    const meta = PAPER_COLOR_META[ann.color] ?? PAPER_COLOR_META.yellow;
                    return (
                      <div
                        key={ann.id}
                        data-testid={`annotation-card-${ann.id}`}
                        onClick={() => jumpToAnnotation(ann)}
                        className="group relative cursor-pointer overflow-hidden rounded-lg border border-zinc-200/90 bg-white p-2.5 pl-3.5 transition-colors hover:border-blue-300 hover:bg-blue-50/20"
                      >
                        <span className={`absolute inset-y-0 left-0 w-1 ${meta.barClass}`} />
                        <div className="flex items-center justify-between gap-1 text-[10.5px]">
                          <span className={`rounded border px-1.5 py-px font-medium ${meta.chipClass}`}>
                            {meta.label()}
                          </span>
                          <span className="tabular-nums text-zinc-400">
                            {L(`第 ${ann.page} 页`, `p.${ann.page}`)}
                          </span>
                        </div>
                        {ann.quote && (
                          <p className="mt-1.5 line-clamp-3 text-[11.5px] leading-4.5 text-zinc-700">
                            “{ann.quote}”
                          </p>
                        )}
                        <div className="mt-2 flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                          <HoverTooltip content={L('引用到左侧提问', 'Ask in chat')}>
                            <button
                              type="button"
                              aria-label={L('引用到左侧提问', 'Ask in chat')}
                              onClick={e => {
                                e.stopPropagation();
                                quoteToLeftChat({ page: ann.page, text: ann.quote || ann.comment });
                              }}
                              className="grid h-6 w-6 place-items-center rounded text-zinc-500 hover:bg-zinc-100 hover:text-blue-600"
                            >
                              <Sparkles size={12} />
                            </button>
                          </HoverTooltip>
                          <HoverTooltip content={L('删除高亮', 'Delete highlight')}>
                            <button
                              type="button"
                              aria-label={L('删除高亮', 'Delete highlight')}
                              onClick={e => {
                                e.stopPropagation();
                                void removeAnnotation(ann.id);
                              }}
                              className="grid h-6 w-6 place-items-center rounded text-zinc-400 hover:bg-red-50 hover:text-red-600"
                            >
                              <Trash2 size={12} />
                            </button>
                          </HoverTooltip>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Drawer Footer: Export Zotero-compatible PDF, Export MD & Send All Notes to AI */}
              <div className="space-y-1.5 border-t border-zinc-200 p-2">
                <div className="flex items-center gap-1.5">
                  <HoverTooltip content={L('导出标准带批注 PDF（拖进 Zotero 6/7 可原生识别并导入）', 'Export standard annotated PDF (Zotero 6/7 compatible)')} side="top">
                    <a
                      href={paper.annotations.length > 0 ? api.paperExportPdfUrl(sessionId, paper.paperId) : undefined}
                      download={`${paper.title.replace(/[\\/:*?"<>|]/g, '_')}-annotated.pdf`}
                      data-testid="paper-export-pdf"
                      aria-disabled={paper.annotations.length === 0}
                      onClick={e => {
                        if (paper.annotations.length === 0) e.preventDefault();
                        else showNotice(L('正在导出 Zotero 兼容带批注 PDF…', 'Exporting Zotero-compatible PDF…'));
                      }}
                      className={`inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 ${paper.annotations.length === 0 ? 'pointer-events-none opacity-40' : ''}`}
                    >
                      <FileText size={12} />
                      <span>{L('导出 PDF', 'Export PDF')}</span>
                    </a>
                  </HoverTooltip>
                  <button
                    type="button"
                    disabled={paper.annotations.length === 0}
                    onClick={exportNotes}
                    className="inline-flex h-7 flex-1 items-center justify-center gap-1 rounded-md border border-zinc-200 bg-white px-2 text-[11px] font-medium text-zinc-700 hover:bg-zinc-50 disabled:opacity-40"
                  >
                    <Download size={12} />
                    <span>{L('导出 MD', 'Export MD')}</span>
                  </button>
                </div>
                <button
                  type="button"
                  disabled={paper.annotations.length === 0}
                  onClick={sendNotesSummaryToChat}
                  className="inline-flex h-7 w-full items-center justify-center gap-1 rounded-md bg-blue-600 px-2 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-40"
                >
                  <Send size={11} />
                  <span>{L('AI 总结全部高亮', 'AI Summary')}</span>
                </button>
              </div>
            </aside>
          )}
        </div>
      )}

      {/* Minimal Reading Mode Footer: Workspace-scoped PDF cache cleanup */}
      {!disabledReason && (
        <div className="flex shrink-0 items-center justify-end border-t border-zinc-200/80 bg-zinc-50/70 px-3 py-1">
          <HoverTooltip
            content={L(
              '仅清理当前工作区原件仍完好且未被任务占用的 PDF 固定副本，不影响原文件与批注',
              'Prune pinned PDF copies whose workspace originals remain intact and unused by active tasks'
            )}
            side="top"
          >
            <button
              type="button"
              data-testid="paper-prune-workspace-cache"
              disabled={pruningCache}
              onClick={() => void handlePruneWorkspaceCache()}
              className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-zinc-800 disabled:opacity-50"
            >
              {pruningCache ? <Spinner size={11} /> : <Trash2 size={11} />}
              <span>{L('清理工作区 PDF 缓存', 'Prune workspace PDF cache')}</span>
            </button>
          </HoverTooltip>
        </div>
      )}

      {/* Drag-and-drop overlay when dragging a PDF over an already-open document */}
      {dragActive && paper && !libraryOpen && (
        <div className="pointer-events-none absolute inset-0 z-30 grid place-items-center border-2 border-dashed border-blue-500 bg-blue-50/75 backdrop-blur-[1px]">
          <div className="rounded-xl bg-white px-4 py-3 text-[13px] font-medium text-blue-700 shadow-lg">
            {L('松手以上传并打开此 PDF 文献', 'Drop PDF to upload and open')}
          </div>
        </div>
      )}

      {/* Subtle Toast Notice */}
      {notice && (
        <div className="pointer-events-none absolute bottom-14 left-1/2 z-30 -translate-x-1/2 rounded-full bg-zinc-900/90 px-3 py-1 text-[11.5px] font-medium text-white shadow-lg">
          {notice}
        </div>
      )}

      {/* Floating Selection Hover Toolbar (Portal) — 锚定在划线文字末尾并向下展开 */}
      {selection && !contextMenu && paper && createPortal(
        (() => {
          const width = 356;
          const height = 42;
          const belowTop = selection.anchorRect.bottom + 8;
          const hasRoomBelow = belowTop + height <= window.innerHeight - 10;
          const pos = clampPopover(
            selection.anchorRect.right - 36,
            hasRoomBelow ? belowTop : selection.anchorRect.top - height - 8,
            width,
            height
          );
          return (
            <div
              data-paper-floating=""
              data-testid="paper-selection-toolbar"
              style={{ left: pos.left, top: pos.top }}
              onMouseDown={e => e.preventDefault()}
              className="fixed z-50 flex items-center gap-1 rounded-xl border border-zinc-200 bg-white px-2 py-1.5 shadow-[0_10px_28px_rgba(24,24,27,.16)]"
            >
              {/* Zotero 5-Color Highlight Dots */}
              <div className="flex items-center gap-1 pr-1">
                {PAPER_ANNOTATION_COLORS.map(color => {
                  const meta = PAPER_COLOR_META[color];
                  return (
                    <HoverTooltip key={color} content={L(`高亮：${meta.label()}`, `Highlight: ${meta.label()}`)} side="top">
                      <button
                        type="button"
                        data-testid={`paper-hl-${color}`}
                        aria-label={L(`高亮：${meta.label()}`, `Highlight: ${meta.label()}`)}
                        disabled={savingAnnotation}
                        onClick={() => void createHighlight(selection, { color })}
                        className="grid h-6 w-6 place-items-center rounded-full transition-transform hover:scale-115"
                      >
                        <span className={`h-4 w-4 rounded-full border border-black/10 ${meta.swatchClass}`} />
                      </button>
                    </HoverTooltip>
                  );
                })}
              </div>

              <span className="h-4 w-px bg-zinc-200" />

              <HoverTooltip content={L('原地快速翻译', 'Quick inline translate')} side="top">
                <button
                  type="button"
                  data-testid="paper-action-translate"
                  onClick={() => startInlineTranslate(selection, selection.anchorRect)}
                  className="pr-btn-translate inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11.5px] font-medium"
                >
                  <Languages size={12} />
                  <span>{L('翻译', 'Translate')}</span>
                </button>
              </HoverTooltip>

              <HoverTooltip content={L('引用到左侧输入框提问（直接按 Enter 可翻译并解释）', 'Quote to chat input (press Enter to translate & explain)')} side="top">
                <button
                  type="button"
                  data-testid="paper-action-explain"
                  onClick={() => quoteToLeftChat(selection)}
                  className="pr-btn-explain inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[11.5px] font-medium"
                >
                  <Sparkles size={12} />
                  <span>Ask</span>
                </button>
              </HoverTooltip>

              <HoverTooltip content={L('复制清理后的文本', 'Copy cleaned text')} side="top">
                <button
                  type="button"
                  aria-label={L('复制文本', 'Copy text')}
                  onClick={() => void copyText(selection.text)}
                  className="pr-btn-ghost inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium"
                >
                  <Copy size={12} />
                  <span>{L('复制', 'Copy')}</span>
                </button>
              </HoverTooltip>
            </div>
          );
        })(),
        document.body
      )}

      {/* Right-Click Context Menu (Portal) */}
      {contextMenu && paper && createPortal(
        (() => {
          const width = 224;
          const height = contextMenu.annotation ? 182 : 204;
          const pos = clampPopover(contextMenu.x, contextMenu.y, width, height);
          const sel = contextMenu.selection;
          const ann = contextMenu.annotation;
          return (
            <div
              data-paper-floating=""
              data-testid="paper-context-menu"
              role="menu"
              style={{ left: pos.left, top: pos.top, width }}
              className="fixed z-50 rounded-xl border border-zinc-200 bg-white p-1.5 text-[12px] shadow-[0_14px_36px_rgba(24,24,27,.18)]"
            >
              {/* Color Strip */}
              <div className="mb-1 flex items-center justify-between rounded-lg bg-zinc-50 px-2 py-1.5">
                <span className="text-[11px] font-medium text-zinc-500">
                  {ann ? L('更换高亮颜色', 'Change color') : L('快速高亮', 'Highlight')}
                </span>
                <div className="flex items-center gap-1.5">
                  {PAPER_ANNOTATION_COLORS.map(color => {
                    const meta = PAPER_COLOR_META[color];
                    return (
                      <button
                        key={color}
                        type="button"
                        aria-label={meta.label()}
                        onClick={() => {
                          if (ann) {
                            void updateAnnotationColor(ann.id, color);
                            setContextMenu(null);
                          } else if (sel) {
                            void createHighlight(sel, { color });
                          }
                        }}
                        className={`h-4 w-4 rounded-full border border-black/15 transition-transform hover:scale-125 ${meta.swatchClass}`}
                      />
                    );
                  })}
                </div>
              </div>

              {sel && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => startInlineTranslate(sel, sel.anchorRect)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-700 hover:bg-blue-50 hover:text-blue-700"
                  >
                    <Languages size={13} className="shrink-0" />
                    <span className="flex-1">{L('原地翻译', 'Quick Translate')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => quoteToLeftChat(sel)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-700 hover:bg-blue-50 hover:text-blue-700"
                  >
                    <Sparkles size={13} className="shrink-0" />
                    <span className="flex-1">{L('引用到左侧提问（Ask）', 'Ask in Chat')}</span>
                  </button>
                  <div className="my-1 h-px bg-zinc-100" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void copyText(sel.text)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-700 hover:bg-zinc-100"
                  >
                    <Copy size={13} className="shrink-0" />
                    <span className="flex-1">{L('复制文本', 'Copy Text')}</span>
                  </button>
                </>
              )}

              {ann && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      startInlineTranslate(
                        { page: ann.page, text: ann.quote || ann.comment },
                        new DOMRect(contextMenu.x, contextMenu.y, 1, 1)
                      )
                    }
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-700 hover:bg-blue-50 hover:text-blue-700"
                  >
                    <Languages size={13} className="shrink-0" />
                    <span className="flex-1">{L('原地翻译', 'Quick Translate')}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => quoteToLeftChat({ page: ann.page, text: ann.quote || ann.comment })}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-zinc-700 hover:bg-blue-50 hover:text-blue-700"
                  >
                    <Sparkles size={13} className="shrink-0" />
                    <span className="flex-1">{L('引用到左侧提问（Ask）', 'Ask in Chat')}</span>
                  </button>
                  <div className="my-1 h-px bg-zinc-100" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void removeAnnotation(ann.id)}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-red-600 hover:bg-red-50"
                  >
                    <Trash2 size={13} className="shrink-0" />
                    <span className="flex-1">{L('删除这条高亮', 'Delete Highlight')}</span>
                  </button>
                </>
              )}
            </div>
          );
        })(),
        document.body
      )}

      {/* Compact Highlight Quick Popover (Portal) */}
      {editingAnnotation && paper && createPortal(
        (() => {
          const width = 212;
          const height = 84;
          const pos = clampPopover(
            editingAnnotation.anchorRect.left,
            editingAnnotation.anchorRect.bottom + 8,
            width,
            height
          );
          const ann = editingAnnotation.annotation;

          return (
            <div
              data-paper-floating=""
              data-paper-annotation-popover=""
              data-testid="paper-annotation-editor"
              style={{ left: pos.left, top: pos.top, width }}
              className="fixed z-50 rounded-xl border border-zinc-200 bg-white p-2 text-[12px] shadow-[0_14px_38px_rgba(24,24,27,.18)]"
            >
              <div className="flex items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  {PAPER_ANNOTATION_COLORS.map(color => {
                    const meta = PAPER_COLOR_META[color];
                    const selected = ann.color === color;
                    return (
                      <button
                        key={color}
                        type="button"
                        aria-label={meta.label()}
                        disabled={savingAnnotation}
                        onClick={() => void updateAnnotationColor(ann.id, color)}
                        className={`grid h-5 w-5 place-items-center rounded-full border ${
                          selected ? 'border-zinc-900 scale-110' : 'border-transparent'
                        }`}
                      >
                        <span className={`h-3.5 w-3.5 rounded-full ${meta.swatchClass}`} />
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center gap-0.5">
                  <HoverTooltip content={L('删除高亮', 'Delete highlight')}>
                    <button
                      type="button"
                      aria-label={L('删除高亮', 'Delete highlight')}
                      disabled={savingAnnotation}
                      onClick={() => void removeAnnotation(ann.id)}
                      className="grid h-6 w-6 place-items-center rounded text-zinc-400 hover:bg-red-50 hover:text-red-600"
                    >
                      <Trash2 size={12} />
                    </button>
                  </HoverTooltip>
                  <HoverTooltip content={L('关闭', 'Close')}>
                    <button
                      type="button"
                      aria-label={L('关闭', 'Close')}
                      onClick={() => setEditingAnnotation(null)}
                      className="grid h-6 w-6 place-items-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"
                    >
                      <X size={12} />
                    </button>
                  </HoverTooltip>
                </div>
              </div>

              <div className="mt-2 flex items-center gap-1.5 border-t border-zinc-100 pt-2">
                <button
                  type="button"
                  onClick={() =>
                    startInlineTranslate(
                      { page: ann.page, text: ann.quote || ann.comment },
                      editingAnnotation.anchorRect
                    )
                  }
                  className="pr-btn-translate inline-flex h-6 flex-1 items-center justify-center gap-1 rounded-md px-2 text-[11px] font-medium"
                >
                  <Languages size={11} />
                  <span>{L('翻译', 'Translate')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => quoteToLeftChat({ page: ann.page, text: ann.quote || ann.comment })}
                  className="pr-btn-explain inline-flex h-6 flex-1 items-center justify-center gap-1 rounded-md px-2 text-[11px] font-medium"
                >
                  <Sparkles size={11} />
                  <span>Ask</span>
                </button>
              </div>
            </div>
          );
        })(),
        document.body
      )}

      {/* Sleek Inline Streaming Translation Bubble (Portal) */}
      {inlineTranslation && paper && createPortal(
        (() => {
          const width = 356;
          const estHeight = 148;
          const belowTop = inlineTranslation.anchorRect.bottom + 10;
          const hasRoomBelow = belowTop + estHeight <= window.innerHeight - 12;
          const pos = clampPopover(
            inlineTranslation.anchorRect.left,
            hasRoomBelow ? belowTop : inlineTranslation.anchorRect.top - estHeight - 10,
            width,
            estHeight
          );
          const isBusy = inlineTranslation.status === 'loading' || inlineTranslation.status === 'streaming';

          return (
            <div
              data-paper-floating=""
              data-testid="paper-inline-translation"
              style={{ left: pos.left, top: pos.top, width }}
              className="pr-tr-card text-[12.5px]"
            >
              {isBusy && <div className="pr-tr-glow-bar" />}

              <div className="max-h-[210px] overflow-y-auto px-3.5 pt-3 pb-2 leading-relaxed text-zinc-800">
                {inlineTranslation.status === 'loading' && !inlineTranslation.translatedText ? (
                  <div className="space-y-2 py-1">
                    <div className="pr-tr-skeleton w-[92%]" />
                    <div className="pr-tr-skeleton w-[68%]" />
                  </div>
                ) : inlineTranslation.status === 'error' ? (
                  <div className="space-y-2">
                    <p className="text-[12px] leading-5 text-red-600">
                      {inlineTranslation.errorMessage || L('翻译失败', 'Translation failed')}
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        const { page, sourceText } = inlineTranslation;
                        dismissInlineTranslation();
                        runQuickChatAction('explain', { page, text: sourceText }, autoSendQuickActions);
                      }}
                      className="inline-flex h-6 items-center gap-1 rounded-md bg-zinc-900 px-2.5 text-[11px] font-medium text-white hover:bg-zinc-700"
                    >
                      <Sparkles size={11} />
                      <span>{L('改用左侧 AI 解释', 'Explain in Left Chat')}</span>
                    </button>
                  </div>
                ) : (
                  <p className="whitespace-pre-wrap break-words text-[12.5px] leading-[1.65] text-zinc-800">
                    {inlineTranslation.translatedText}
                    {isBusy && <span className="pr-tr-caret" />}
                  </p>
                )}
              </div>

              <div className="flex items-center justify-between border-t border-zinc-100/80 px-2.5 py-1.5">
                <span className="inline-flex items-center gap-1.5 text-[10.5px] text-zinc-400">
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      isBusy ? 'bg-blue-500 animate-pulse' : inlineTranslation.status === 'error' ? 'bg-red-500' : 'bg-emerald-500'
                    }`}
                  />
                  <span>
                    {isBusy
                      ? L('翻译中', 'Translating')
                      : inlineTranslation.status === 'error'
                        ? L('未完成', 'Error')
                        : L('译文', 'Translation')}
                  </span>
                </span>

                <div className="flex items-center gap-0.5">
                  {inlineTranslation.translatedText && (
                    <HoverTooltip content={L('复制译文', 'Copy translation')} side="top">
                      <button
                        type="button"
                        aria-label={L('复制译文', 'Copy translation')}
                        onClick={() => void copyText(inlineTranslation.translatedText)}
                        className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"
                      >
                        <Copy size={11} />
                      </button>
                    </HoverTooltip>
                  )}
                  <HoverTooltip content={L('引用到左侧提问（Ask）', 'Ask in left chat')} side="top">
                    <button
                      type="button"
                      aria-label={L('引用到左侧提问', 'Ask in left chat')}
                      onClick={() => {
                        const { page, sourceText } = inlineTranslation;
                        dismissInlineTranslation();
                        quoteToLeftChat({ page, text: sourceText });
                      }}
                      className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 hover:bg-blue-50 hover:text-blue-600"
                    >
                      <Sparkles size={11} />
                    </button>
                  </HoverTooltip>
                  <HoverTooltip content={L('关闭', 'Close')} side="top">
                    <button
                      type="button"
                      aria-label={L('关闭译文', 'Close translation')}
                      onClick={dismissInlineTranslation}
                      className="grid h-6 w-6 place-items-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-800"
                    >
                      <X size={11} />
                    </button>
                  </HoverTooltip>
                </div>
              </div>
            </div>
          );
        })(),
        document.body
      )}
    </div>
  );
}
export default PaperReaderPanel;
