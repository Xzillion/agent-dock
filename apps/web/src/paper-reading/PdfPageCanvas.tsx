import { memo, useEffect, useRef, useState } from 'react';
import { setLayerDimensions, TextLayer, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist';
import { MessageSquareText } from 'lucide-react';
import { HoverTooltip } from '../HoverTooltip';
import {
  convertPdfJsAnnotationsToNative,
  PAPER_COLOR_META,
  pdfRectToViewportRect,
  type NativePdfAnnotation,
  type PaperAnnotation,
  type PaperNormalizedRect
} from './paper-utils';

export interface PageSearchHit {
  index: number;
  rect?: PaperNormalizedRect;
  isCurrent: boolean;
}

interface PdfPageLink {
  id: string;
  rect: PaperNormalizedRect;
  url?: string;
  dest?: unknown;
}

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  baseWidth: number;
  baseHeight: number;
  annotations: PaperAnnotation[];
  activeAnnotationId?: string;
  pulsingAnnotationId?: string;
  flashing: boolean;
  searchQuery?: string;
  activeSearchMatchOnPage?: number;
  jumpAnchor?: { text: string; nonce: number };
  registerPageEl(pageNumber: number, el: HTMLDivElement | null): void;
  onSelectAnnotation(annotation: PaperAnnotation, anchorRect: DOMRect): void;
  onContextMenuAnnotation(annotation: PaperAnnotation, x: number, y: number): void;
  onNavigatePage?(targetPage: number, fromPage: number): void;
}

function hitTestAnnotation(
  annotations: PaperAnnotation[],
  nx: number,
  ny: number
): PaperAnnotation | undefined {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const ann = annotations[i]!;
    for (const r of ann.rects) {
      if (nx >= r.x - 0.004 && nx <= r.x + r.w + 0.004 && ny >= r.y - 0.004 && ny <= r.y + r.h + 0.004) {
        return ann;
      }
    }
  }
  return undefined;
}

export const PdfPageCanvas = memo(function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  scale,
  baseWidth,
  baseHeight,
  annotations,
  activeAnnotationId,
  pulsingAnnotationId,
  flashing,
  searchQuery,
  activeSearchMatchOnPage,
  jumpAnchor,
  registerPageEl,
  onSelectAnnotation,
  onContextMenuAnnotation,
  onNavigatePage
}: PdfPageCanvasProps) {
  const shellRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(pageNumber <= 3);
  const [renderedSize, setRenderedSize] = useState<{ width: number; height: number }>({
    width: Math.round(baseWidth * scale),
    height: Math.round(baseHeight * scale)
  });
  const [findRects, setFindRects] = useState<Array<{ rect: PaperNormalizedRect; current: boolean }>>([]);
  const [jumpHighlight, setJumpHighlight] = useState<{ nonce: number; rects: PaperNormalizedRect[] } | null>(null);
  const [textLayerReady, setTextLayerReady] = useState(0);
  const lastJumpAnchorNonceRef = useRef<number | undefined>(undefined);
  const jumpTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (jumpTimerRef.current !== undefined) window.clearTimeout(jumpTimerRef.current);
  }, []);
  const [nativeAnnotations, setNativeAnnotations] = useState<NativePdfAnnotation[]>([]);
  const [pdfLinks, setPdfLinks] = useState<PdfPageLink[]>([]);

  useEffect(() => {
    setRenderedSize({
      width: Math.max(120, Math.round(baseWidth * scale)),
      height: Math.max(160, Math.round(baseHeight * scale))
    });
  }, [baseWidth, baseHeight, scale]);

  useEffect(() => {
    const el = shellRef.current;
    registerPageEl(pageNumber, el);
    return () => registerPageEl(pageNumber, null);
  }, [pageNumber, registerPageEl]);

  useEffect(() => {
    const el = shellRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setVisible(true);
          } else if (pdfDoc.numPages > 14) {
            setVisible(false);
          }
        }
      },
      { rootMargin: '550px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [pdfDoc.numPages]);

  useEffect(() => {
    if (!visible) {
      const textContainer = textLayerRef.current;
      if (textContainer) textContainer.innerHTML = '';
      setTextLayerReady(0);
      setFindRects([]);
      setNativeAnnotations([]);
      setPdfLinks([]);
      const canvas = canvasRef.current;
      if (canvas) {
        try {
          const ctx = canvas.getContext('2d');
          ctx?.clearRect(0, 0, canvas.width, canvas.height);
        } catch { /* ignore */ }
        canvas.width = 0;
        canvas.height = 0;
      }
      return;
    }
    let cancelled = false;
    let renderTask: ReturnType<PDFPageProxy['render']> | undefined;
    let textLayer: TextLayer | undefined;
    let page: PDFPageProxy | undefined;

    const renderPage = async () => {
      try {
        page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        const cssWidth = Math.round(viewport.width);
        const cssHeight = Math.round(viewport.height);
        setRenderedSize({ width: cssWidth, height: cssHeight });

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${cssWidth}px`;
        canvas.style.height = `${cssHeight}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx || cancelled) return;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
        });
        await renderTask.promise;
        if (cancelled) return;

        // 读取原生 PDF 标注（兼容 Zotero / Acrobat / 预览 导出的高亮、下划线与批注）及内部/外部链接（引用、图表、目录、URL）
        try {
          const rawAnnots = await page.getAnnotations();
          if (!cancelled) {
            setNativeAnnotations(convertPdfJsAnnotationsToNative(rawAnnots, pageNumber, viewport));
            const links: PdfPageLink[] = [];
            for (let i = 0; i < rawAnnots.length; i++) {
              const a = rawAnnots[i] as {
                id?: string;
                subtype?: string;
                rect?: number[];
                url?: string;
                unsafeUrl?: string;
                dest?: unknown;
              };
              if (a?.subtype !== 'Link' || !Array.isArray(a.rect) || a.rect.length < 4) continue;
              const url = typeof a.url === 'string' && /^(https?:|mailto:)/i.test(a.url) ? a.url : undefined;
              const hasDest = a.dest !== undefined && a.dest !== null;
              if (!url && !hasDest) continue;
              const [vx1, vy1, vx2, vy2] = pdfRectToViewportRect(viewport, a.rect);
              const left = Math.min(vx1, vx2) / viewport.width;
              const top = Math.min(vy1, vy2) / viewport.height;
              const w = Math.abs(vx2 - vx1) / viewport.width;
              const h = Math.abs(vy2 - vy1) / viewport.height;
              if (w <= 0.001 || h <= 0.001) continue;
              links.push({
                id: a.id || `link-${pageNumber}-${i}`,
                rect: {
                  x: Math.max(0, Math.min(1, left)),
                  y: Math.max(0, Math.min(1, top)),
                  w: Math.min(1, w),
                  h: Math.min(1, h)
                },
                ...(url ? { url } : {}),
                ...(hasDest ? { dest: a.dest } : {})
              });
            }
            setPdfLinks(links);
          }
        } catch {
          if (!cancelled) {
            setNativeAnnotations([]);
            setPdfLinks([]);
          }
        }

        const textContainer = textLayerRef.current;
        if (textContainer && !cancelled) {
          setTextLayerReady(0);
          textContainer.innerHTML = '';
          textContainer.style.setProperty('--scale-factor', String(viewport.scale));
          textContainer.style.setProperty('--total-scale-factor', String(viewport.scale));
          setLayerDimensions(textContainer, viewport);
          const textContent = await page.getTextContent();
          if (cancelled) return;
          textLayer = new TextLayer({
            textContentSource: textContent,
            container: textContainer,
            viewport
          });
          await textLayer.render();
          if (!cancelled) {
            setTextLayerReady(v => v + 1);
          }
        }
      } catch (error) {
        if (cancelled) return;
        const name = (error as { name?: string })?.name;
        if (name === 'RenderingCancelledException') return;
        console.warn(`[PaperReader] Page ${pageNumber} render failed`, error);
      }
    };

    void renderPage();
    return () => {
      cancelled = true;
      try { renderTask?.cancel(); } catch { /* ignore */ }
      try { textLayer?.cancel(); } catch { /* ignore */ }
      try { page?.cleanup(); } catch { /* ignore */ }
    };
  }, [pdfDoc, pageNumber, scale, visible]);

  // 跨 span 逐字符拼接后再匹配；词间空格由构造 parts 时写入，与搜索栏归一化一致
  useEffect(() => {
    const query = searchQuery?.trim().toLowerCase();
    const textContainer = textLayerRef.current;
    const shell = shellRef.current;
    if (!query || !visible || !textContainer || !shell) {
      setFindRects([]);
      return;
    }

    const raf = window.requestAnimationFrame(() => {
      const pageRect = shell.getBoundingClientRect();
      if (pageRect.width <= 0 || pageRect.height <= 0) return;
      const spans = Array.from(textContainer.querySelectorAll('span'));
      const parts: string[] = [];
      const charMap: Array<{ node: Text; offset: number }> = [];
      let prevWasSpace = true;

      for (const span of spans) {
        const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode() as Text | null;
        while (node) {
          const raw = node.data;
          for (let i = 0; i < raw.length; i++) {
            const ch = raw[i]!;
            if (ch === '\u00ad' || ch === '\u200b') continue;
            if (/\s/.test(ch)) {
              if (!prevWasSpace) {
                parts.push(' ');
                charMap.push({ node, offset: i });
                prevWasSpace = true;
              }
            } else {
              // İ → "i̇"（多 code unit）：haystack 与 charMap 必须同长度，否则搜索高亮错位。
              const lowered = ch.toLowerCase();
              for (let j = 0; j < lowered.length; j++) {
                parts.push(lowered[j]!);
                charMap.push({ node, offset: i });
              }
              prevWasSpace = false;
            }
          }
          node = walker.nextNode() as Text | null;
        }
        if (!prevWasSpace && charMap.length > 0) {
          parts.push(' ');
          charMap.push(charMap[charMap.length - 1]!);
          prevWasSpace = true;
        }
      }

      // parts 已是逐字符（词间空格单独占一项），不能再用 joinPdfTextForSearch（会在字符间插空格）。
      const haystack = parts.join('').replace(/\s+/g, ' ').trim().toLowerCase();
      let mapStart = 0;
      while (mapStart < parts.length && parts[mapStart] === ' ') mapStart++;
      let mapEnd = parts.length;
      while (mapEnd > mapStart && parts[mapEnd - 1] === ' ') mapEnd--;
      const trimmedMap = charMap.slice(mapStart, mapEnd);

      const hits: Array<{ rect: PaperNormalizedRect; current: boolean }> = [];
      let matchIdx = 0;
      let from = 0;
      while (from < haystack.length && hits.length < 200) {
        const idx = haystack.indexOf(query, from);
        if (idx < 0) break;
        const startEntry = trimmedMap[idx];
        const endEntry = trimmedMap[Math.min(trimmedMap.length - 1, idx + query.length - 1)];
        if (startEntry && endEntry) {
          try {
            const range = document.createRange();
            range.setStart(startEntry.node, startEntry.offset);
            range.setEnd(endEntry.node, Math.min(endEntry.node.data.length, endEntry.offset + 1));
            for (const r of Array.from(range.getClientRects())) {
              if (r.width <= 0 || r.height <= 0) continue;
              hits.push({
                rect: {
                  x: Math.max(0, (r.left - pageRect.left) / pageRect.width),
                  y: Math.max(0, (r.top - pageRect.top) / pageRect.height),
                  w: Math.min(1, r.width / pageRect.width),
                  h: Math.min(1, r.height / pageRect.height)
                },
                current: activeSearchMatchOnPage === matchIdx
              });
            }
          } catch { /* ignore invalid range */ }
        }
        matchIdx++;
        from = idx + query.length;
      }
      setFindRects(hits);
    });

    return () => window.cancelAnimationFrame(raf);
  }, [searchQuery, activeSearchMatchOnPage, visible, scale, renderedSize.width, textLayerReady]);

  // Precision line-level jump & warm pulse highlight when an anchor phrase targets this page
  useEffect(() => {
    if (!jumpAnchor?.text || !visible || textLayerReady === 0) return;
    if (lastJumpAnchorNonceRef.current === jumpAnchor.nonce) return;
    const textContainer = textLayerRef.current;
    const shell = shellRef.current;
    if (!textContainer || !shell) return;

    const spans = Array.from(textContainer.querySelectorAll('span'));
    if (spans.length === 0) return;

    const expandChar = (ch: string): string => {
      switch (ch) {
        case '\ufb00': return 'ff';
        case '\ufb01': return 'fi';
        case '\ufb02': return 'fl';
        case '\ufb03': return 'ffi';
        case '\ufb04': return 'ffl';
        case '\ufb05': return 'ft';
        case '\ufb06': return 'st';
        case '\u2018':
        case '\u2019': return "'";
        case '\u201c':
        case '\u201d': return '"';
        case '\u2010':
        case '\u2011':
        case '\u2012':
        case '\u2013':
        case '\u2014':
        case '\u2212': return '-';
        default: return ch.toLowerCase();
      }
    };

    const normalizeNeedle = (s: string) => {
      let out = '';
      for (const ch of s) {
        if (ch === '\u00ad' || ch === '\u200b') continue;
        out += expandChar(ch);
      }
      return out
        .replace(/([a-z])-\s+([a-z])/g, '$1$2')
        .replace(/\s+/g, ' ')
        .trim();
    };

    const toCompact = (s: string) => s.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');

    const needleFull = normalizeNeedle(jumpAnchor.text);
    const needleCompact = toCompact(needleFull);
    if (needleFull.length < 2 && needleCompact.length < 2) return;

    // Build BOTH normalized text and compact (alphanumeric/CJK-only) text with exact (TextNode, offset) back-pointers
    const chars: string[] = [];
    const charMap: Array<{ node: Text; offset: number }> = [];
    const compactChars: string[] = [];
    const compactMap: Array<{ node: Text; offset: number }> = [];
    let prevWasSpace = true;

    for (const span of spans) {
      const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode() as Text | null;
      while (node) {
        const raw = node.data;
        for (let i = 0; i < raw.length; i++) {
          const ch = raw[i]!;
          if (ch === '\u00ad' || ch === '\u200b') continue;
          if (/\s/.test(ch)) {
            if (!prevWasSpace) {
              chars.push(' ');
              charMap.push({ node, offset: i });
              prevWasSpace = true;
            }
          } else {
            const expanded = expandChar(ch);
            for (const ec of expanded) {
              chars.push(ec);
              charMap.push({ node, offset: i });
              if (/[a-z0-9\u4e00-\u9fff]/.test(ec)) {
                compactChars.push(ec);
                compactMap.push({ node, offset: i });
              }
            }
            prevWasSpace = false;
          }
        }
        node = walker.nextNode() as Text | null;
      }
      if (!prevWasSpace && charMap.length > 0) {
        chars.push(' ');
        charMap.push(charMap[charMap.length - 1]!);
        prevWasSpace = true;
      }
    }

    const haystack = chars.join('');
    const compactHaystack = compactChars.join('');

    // Split sentence into punctuation-free clauses so matching never trips over parentheses, math, or citations
    const clauses = needleFull
      .split(/[,.;:!?()[\]{}，。；：！？（）【】]+/)
      .map(part => part.trim())
      .filter(part => part.length >= 4);

    // 1. Try clean punctuation-free clauses first (longest distinctive clauses first, then sliding word windows)
    const candidates: string[] = [];
    const seenCand = new Set<string>();
    const addCand = (c: string) => {
      const trimmed = c.trim();
      if (trimmed.length >= 3 && !seenCand.has(trimmed)) {
        seenCand.add(trimmed);
        candidates.push(trimmed);
      }
    };

    const sortedClauses = [...clauses].sort((a, b) => b.length - a.length);
    for (const clause of sortedClauses) {
      addCand(clause);
      const cw = clause.split(' ').filter(Boolean);
      if (cw.length > 6) {
        addCand(cw.slice(0, 6).join(' '));
        addCand(cw.slice(-6).join(' '));
      }
      if (cw.length > 4) {
        addCand(cw.slice(0, 4).join(' '));
        addCand(cw.slice(-4).join(' '));
      }
      if (cw.length > 3) {
        addCand(cw.slice(0, 3).join(' '));
      }
    }
    addCand(needleFull);

    let startEntry: { node: Text; offset: number } | undefined;
    let endEntry: { node: Text; offset: number } | undefined;

    for (const cand of candidates) {
      const idx = haystack.indexOf(cand);
      if (idx >= 0) {
        startEntry = charMap[idx];
        endEntry = charMap[Math.min(charMap.length - 1, idx + cand.length - 1)];
        break;
      }
    }

    // 2. Fallback: compact alphanumeric/CJK-only match per clause (defeats hyphenated line-breaks & PDF kerning spaces)
    if (!startEntry) {
      const compactCandidates: string[] = [];
      for (const clause of sortedClauses) {
        const cc = toCompact(clause);
        if (cc.length >= 4) compactCandidates.push(cc);
        if (cc.length > 24) {
          compactCandidates.push(cc.slice(0, 24));
          compactCandidates.push(cc.slice(-24));
        }
        if (cc.length > 12) {
          compactCandidates.push(cc.slice(0, 12));
        }
      }
      if (needleCompact.length >= 4) {
        compactCandidates.push(needleCompact);
        if (needleCompact.length > 24) compactCandidates.push(needleCompact.slice(0, 24));
      }
      for (const cand of compactCandidates) {
        if (cand.length < 4) continue;
        const idx = compactHaystack.indexOf(cand);
        if (idx >= 0) {
          startEntry = compactMap[idx];
          endEntry = compactMap[Math.min(compactMap.length - 1, idx + cand.length - 1)];
          break;
        }
      }
    }

    if (!startEntry || !endEntry) {
      lastJumpAnchorNonceRef.current = jumpAnchor.nonce;
      return;
    }

    try {
      const range = document.createRange();
      range.setStart(startEntry.node, startEntry.offset);
      range.setEnd(endEntry.node, Math.min(endEntry.node.data.length, endEntry.offset + 1));
      const pageRect = shell.getBoundingClientRect();
      if (pageRect.width <= 0 || pageRect.height <= 0) return;
      const rects: PaperNormalizedRect[] = [];
      for (const r of Array.from(range.getClientRects())) {
        if (r.width <= 0 || r.height <= 0) continue;
        rects.push({
          x: Math.max(0, (r.left - pageRect.left) / pageRect.width),
          y: Math.max(0, (r.top - pageRect.top) / pageRect.height),
          w: Math.min(1, r.width / pageRect.width),
          h: Math.min(1, r.height / pageRect.height)
        });
      }
      if (rects.length > 0) {
        lastJumpAnchorNonceRef.current = jumpAnchor.nonce;
        if (jumpTimerRef.current !== undefined) window.clearTimeout(jumpTimerRef.current);
        setJumpHighlight({ nonce: jumpAnchor.nonce, rects });
        startEntry.node.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        jumpTimerRef.current = window.setTimeout(() => {
          jumpTimerRef.current = undefined;
          setJumpHighlight(prev => (prev?.nonce === jumpAnchor.nonce ? null : prev));
        }, 2800);
      }
    } catch {
      /* ignore invalid range */
    }
  }, [jumpAnchor?.nonce, jumpAnchor?.text, textLayerReady, visible]);

  return (
    <div
      ref={shellRef}
      data-paper-page={pageNumber}
      style={{ width: renderedSize.width, height: renderedSize.height }}
      className={`pr-page-shell shrink-0 ${flashing ? 'pr-page-flash' : ''}`}
      onClick={event => {
        const selection = window.getSelection()?.toString().trim();
        if (selection) return;
        const shell = shellRef.current;
        if (!shell) return;
        const rect = shell.getBoundingClientRect();
        const nx = (event.clientX - rect.left) / rect.width;
        const ny = (event.clientY - rect.top) / rect.height;
        const hit = hitTestAnnotation(annotations, nx, ny);
        if (hit) {
          event.stopPropagation();
          const first = hit.rects[0];
          const anchorRect = first
            ? new DOMRect(
                rect.left + first.x * rect.width,
                rect.top + first.y * rect.height,
                Math.max(16, first.w * rect.width),
                Math.max(16, first.h * rect.height)
              )
            : new DOMRect(event.clientX, event.clientY, 1, 1);
          onSelectAnnotation(hit, anchorRect);
        }
      }}
      onContextMenu={event => {
        const selection = window.getSelection()?.toString().trim();
        if (selection) return;
        const shell = shellRef.current;
        if (!shell) return;
        const rect = shell.getBoundingClientRect();
        const nx = (event.clientX - rect.left) / rect.width;
        const ny = (event.clientY - rect.top) / rect.height;
        const hit = hitTestAnnotation(annotations, nx, ny);
        if (hit) {
          event.preventDefault();
          event.stopPropagation();
          onContextMenuAnnotation(hit, event.clientX, event.clientY);
        }
      }}
    >
      <div className="pr-page-canvas-wrap h-full w-full">
        {visible ? (
          <canvas ref={canvasRef} className="block" />
        ) : (
          <div className="grid h-full w-full place-items-center text-[12px] text-zinc-400">
            Page {pageNumber}
          </div>
        )}
      </div>

      {/* Native PDF Annotations (from Zotero / Acrobat / Preview) + Sidecar Zotero Highlights */}
      {(annotations.length > 0 || nativeAnnotations.length > 0) && (
        <div className="pr-ann-layer" aria-hidden="true">
          {nativeAnnotations.map(ann => {
            const meta = PAPER_COLOR_META[ann.color] ?? PAPER_COLOR_META.yellow;
            const styleClass = ann.kind === 'underline' ? meta.underlineClass : meta.highlightClass;
            return ann.rects.map((r, idx) => (
              <div
                key={`native:${ann.id}:${idx}`}
                data-native-annotation-id={ann.id}
                className={`pr-ann-rect ${styleClass}`}
                style={{
                  left: `${r.x * 100}%`,
                  top: `${r.y * 100}%`,
                  width: `${r.w * 100}%`,
                  height: `${r.h * 100}%`
                }}
              />
            ));
          })}
          {annotations.map(ann => {
            const meta = PAPER_COLOR_META[ann.color] ?? PAPER_COLOR_META.yellow;
            const styleClass = ann.kind === 'underline' ? meta.underlineClass : meta.highlightClass;
            const isActive = ann.id === activeAnnotationId;
            const isPulsing = ann.id === pulsingAnnotationId;
            return ann.rects.map((r, idx) => (
              <div
                key={`${ann.id}:${idx}`}
                data-annotation-id={ann.id}
                className={`pr-ann-rect ${styleClass} ${isActive ? 'pr-ann-active' : ''} ${isPulsing ? 'pr-ann-pulse' : ''}`}
                style={{
                  left: `${r.x * 100}%`,
                  top: `${r.y * 100}%`,
                  width: `${r.w * 100}%`,
                  height: `${r.h * 100}%`
                }}
              />
            ));
          })}
        </div>
      )}

      {/* Search Matches Layer */}
      {findRects.length > 0 && (
        <div className="pr-find-layer" aria-hidden="true">
          {findRects.map((hit, idx) => (
            <div
              key={idx}
              className={`pr-find-box ${hit.current ? 'pr-find-box-cur' : ''}`}
              style={{
                left: `${hit.rect.x * 100}%`,
                top: `${hit.rect.y * 100}%`,
                width: `${hit.rect.w * 100}%`,
                height: `${hit.rect.h * 100}%`
              }}
            />
          ))}
        </div>
      )}

      {/* Precision citation line-jump pulse highlight */}
      {jumpHighlight && jumpHighlight.rects.length > 0 && (
        <div className="pr-find-layer" aria-hidden="true">
          {jumpHighlight.rects.map((rect, idx) => (
            <div
              key={`${jumpHighlight.nonce}:${idx}`}
              data-testid="paper-jump-anchor-box"
              className="pr-jump-flash"
              style={{
                left: `${rect.x * 100}%`,
                top: `${rect.y * 100}%`,
                width: `${rect.w * 100}%`,
                height: `${rect.h * 100}%`
              }}
            />
          ))}
        </div>
      )}

      {/* Selectable pdf.js TextLayer */}
      <div ref={textLayerRef} className="pr-text-layer" />

      {/* Clickable PDF internal citation / figure / TOC links & external URLs */}
      {pdfLinks.length > 0 && (
        <div className="pr-link-layer">
          {pdfLinks.map(link => (
            <button
              key={link.id}
              type="button"
              aria-label={link.url ? `Open link ${link.url}` : 'Jump to PDF reference'}
              className="pr-pdf-link"
              style={{
                left: `${link.rect.x * 100}%`,
                top: `${link.rect.y * 100}%`,
                width: `${link.rect.w * 100}%`,
                height: `${link.rect.h * 100}%`
              }}
              onClick={async event => {
                if (window.getSelection()?.toString().trim()) return;
                event.stopPropagation();
                if (link.url) {
                  window.open(link.url, '_blank', 'noopener,noreferrer');
                  return;
                }
                if (link.dest && onNavigatePage) {
                  try {
                    const resolved = typeof link.dest === 'string'
                      ? await pdfDoc.getDestination(link.dest)
                      : link.dest;
                    if (Array.isArray(resolved) && resolved.length > 0) {
                      const pageRef = resolved[0];
                      const pageIdx = typeof pageRef === 'number'
                        ? pageRef
                        : await pdfDoc.getPageIndex(pageRef);
                      if (Number.isFinite(pageIdx) && pageIdx >= 0) {
                        onNavigatePage(pageIdx + 1, pageNumber);
                      }
                    }
                  } catch { /* ignore unresolvable PDF destination */ }
                }
              }}
            />
          ))}
        </div>
      )}

      {/* Interactive comment pins for annotations (both sidecar & native PDF notes) */}
      {(annotations.some(ann => ann.comment.trim() && ann.rects.length > 0) || nativeAnnotations.some(ann => ann.comment.trim() && ann.rects.length > 0)) && (
        <div className="pr-ann-hit-layer">
          {nativeAnnotations.map(ann => {
            if (!ann.comment.trim() || !ann.rects.length) return null;
            const first = ann.rects[0]!;
            const meta = PAPER_COLOR_META[ann.color] ?? PAPER_COLOR_META.yellow;
            const label = ann.author ? `[${ann.author}] ${ann.comment}` : `[PDF] ${ann.comment}`;
            return (
              <HoverTooltip key={`native-pin:${ann.id}`} content={label} side="top">
                <span
                  aria-label={label.slice(0, 40)}
                  className={`pr-ann-pin ${meta.swatchClass}`}
                  style={{
                    left: `${Math.min(0.95, first.x + first.w) * 100}%`,
                    top: `${(first.y + first.h / 2) * 100}%`
                  }}
                >
                  <MessageSquareText size={10} />
                </span>
              </HoverTooltip>
            );
          })}
          {annotations.map(ann => {
            if (!ann.comment.trim() || !ann.rects.length) return null;
            const first = ann.rects[0]!;
            const meta = PAPER_COLOR_META[ann.color] ?? PAPER_COLOR_META.yellow;
            return (
              <HoverTooltip key={`pin:${ann.id}`} content={ann.comment} side="top">
                <button
                  type="button"
                  aria-label={`查看批注：${ann.comment.slice(0, 30)}`}
                  data-testid={`annotation-pin-${ann.id}`}
                  onClick={event => {
                    event.stopPropagation();
                    onSelectAnnotation(ann, event.currentTarget.getBoundingClientRect());
                  }}
                  className={`pr-ann-pin ${meta.swatchClass}`}
                  style={{
                    left: `${Math.min(0.95, first.x + first.w) * 100}%`,
                    top: `${(first.y + first.h / 2) * 100}%`
                  }}
                >
                  <MessageSquareText size={10} />
                </button>
              </HoverTooltip>
            );
          })}
        </div>
      )}
    </div>
  );
});
