import { createHash, randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import {
  ANNOTATION_COLORS,
  ANNOTATION_KINDS,
  type AnnotationColor,
  type AnnotationKind,
  type CreateAnnotationInput,
  type NormalizedRect,
  type PaperAnnotation,
  type PaperDocumentRecord,
  type UpdateAnnotationInput,
  type UpdateReadingStateInput
} from './types.js';

const MAX_QUOTE_CHARS = 4000;
const MAX_COMMENT_CHARS = 20000;
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 48;
const MAX_RECTS = 120;
const MAX_ANNOTATIONS_PER_PAPER = 2000;
export const MAX_PDF_BYTES = 80 * 1024 * 1024;
/** 文献不可变副本目录硬上限（2 GiB）：达到上限直接 507 拒绝写入，不做后台静默淘汰。 */
export const MAX_PINNED_FILES_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_SESSION_IDS = 200;

interface PaperIndexEntry {
  paperId: string;
  title: string;
  fileName: string;
  size: number;
  pageCount?: number;
  lastPath: string;
  lastSessionId?: string;
  sessionIds?: string[];
  pinnedPath?: string;
  annotationCount: number;
  lastPage: number;
  updatedAt: string;
}

interface PaperIndexFile {
  version: 1;
  byPath: Record<string, string>;
  papers: Record<string, PaperIndexEntry>;
}

const colorSet = new Set<string>(ANNOTATION_COLORS);
const kindSet = new Set<string>(ANNOTATION_KINDS);

function emptyIndex(): PaperIndexFile {
  return { version: 1, byPath: {}, papers: {} };
}

/**
 * 统一路径索引键：优先经 realpathSync 消除软链别名（如 macOS `/var` → `/private/var`），
 * 文件不存在或不可达时回退为 `resolve(filePath)`；Windows 下统一小写。
 */
export function normalizePathKey(filePath: string): string {
  let canonical = resolve(filePath);
  try {
    canonical = realpathSync(canonical);
  } catch { /* 目标已删或不可达时回退 resolve 结果 */ }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isValidIndexEntry(value: unknown, expectedPaperId: string): value is PaperIndexEntry {
  if (!isPlainRecord(value)) return false;
  return value.paperId === expectedPaperId
    && typeof value.title === 'string'
    && typeof value.fileName === 'string'
    && typeof value.size === 'number'
    && Number.isFinite(value.size)
    && typeof value.lastPath === 'string'
    && typeof value.annotationCount === 'number'
    && Number.isFinite(value.annotationCount)
    && typeof value.lastPage === 'number'
    && Number.isFinite(value.lastPage)
    && typeof value.updatedAt === 'string';
}

function parseValidIndex(raw: string): PaperIndexFile | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1 || parsed.corrupt === true) return undefined;
  if (!isPlainRecord(parsed.byPath) || !isPlainRecord(parsed.papers)) return undefined;
  for (const value of Object.values(parsed.byPath)) {
    if (typeof value !== 'string') return undefined;
  }
  for (const [id, entry] of Object.entries(parsed.papers)) {
    if (!isValidIndexEntry(entry, id)) return undefined;
  }
  return {
    version: 1,
    byPath: parsed.byPath as Record<string, string>,
    papers: parsed.papers as Record<string, PaperIndexEntry>
  };
}

function indexEntryFromRecord(record: PaperDocumentRecord): PaperIndexEntry {
  return {
    paperId: record.paperId,
    title: record.title,
    fileName: record.fileName,
    size: record.size,
    ...(record.pageCount !== undefined ? { pageCount: record.pageCount } : {}),
    lastPath: record.lastPath,
    ...(record.lastSessionId ? { lastSessionId: record.lastSessionId } : {}),
    ...(record.sessionIds?.length ? { sessionIds: record.sessionIds } : {}),
    ...(record.pinnedPath ? { pinnedPath: record.pinnedPath } : {}),
    annotationCount: record.annotations.length,
    lastPage: record.readingState.lastPage,
    updatedAt: record.updatedAt
  };
}

function isGeneratedUploadFilename(name: string): boolean {
  return /^\d{10,}-[a-f0-9]{8,}\.pdf$/i.test(name);
}

function defaultTitleFromName(name: string): string {
  return name.replace(/\.pdf$/i, '').trim() || name || 'Untitled PDF';
}

function clampUnit(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, Math.round(n * 10000) / 10000));
}

function normalizeRects(raw: unknown): NormalizedRect[] {
  if (!Array.isArray(raw)) return [];
  const rects: NormalizedRect[] = [];
  for (const item of raw) {
    if (rects.length >= MAX_RECTS) break;
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const x = clampUnit(o.x);
    const y = clampUnit(o.y);
    const w = clampUnit(o.w);
    const h = clampUnit(o.h);
    if (x === null || y === null || w === null || h === null) continue;
    if (w <= 0 || h <= 0) continue;
    rects.push({ x, y, w, h });
  }
  return rects;
}

function normalizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const item of raw) {
    if (tags.length >= MAX_TAGS) break;
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().slice(0, MAX_TAG_LENGTH);
    if (!cleaned || seen.has(cleaned.toLowerCase())) continue;
    seen.add(cleaned.toLowerCase());
    tags.push(cleaned);
  }
  return tags;
}

function normalizeColor(raw: unknown, fallback: AnnotationColor = 'yellow'): AnnotationColor {
  return typeof raw === 'string' && colorSet.has(raw) ? (raw as AnnotationColor) : fallback;
}

function normalizeKind(raw: unknown, fallback: AnnotationKind = 'highlight'): AnnotationKind {
  return typeof raw === 'string' && kindSet.has(raw) ? (raw as AnnotationKind) : fallback;
}

function normalizeTextOffset(raw: unknown): { start: number; end: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const start = Math.trunc(Number(o.start));
  const end = Math.trunc(Number(o.end));
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) return undefined;
  return { start, end };
}

function normalizePageNumber(raw: unknown, fallback = 1): number {
  const n = Math.trunc(Number(raw));
  if (!Number.isFinite(n) || n < 1 || n > 100000) return fallback;
  return n;
}

export async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await rename(tmpPath, filePath);
}

function isValidPaperId(paperId: string): boolean {
  return /^[a-f0-9]{16,64}$/.test(paperId);
}

export function paperIdFromPdfBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 24);
}

function mergeSessionIds(existing: { sessionIds?: string[]; lastSessionId?: string } | undefined, sessionId?: string): string[] {
  const ids = [...(existing?.sessionIds ?? [])];
  if (existing?.lastSessionId && !ids.includes(existing.lastSessionId)) ids.push(existing.lastSessionId);
  if (sessionId) {
    const at = ids.indexOf(sessionId);
    if (at >= 0) ids.splice(at, 1);
    ids.push(sessionId);
  }
  return ids.slice(-MAX_SESSION_IDS);
}

/** 会话是否被授权访问该文献（兼容只有 lastSessionId 的旧记录）。 */
export function paperAllowsSession(record: { sessionIds?: string[]; lastSessionId?: string }, sessionId: string): boolean {
  return Boolean(record.sessionIds?.includes(sessionId) || record.lastSessionId === sessionId);
}

/** 标注是否属于指定会话作用域；未带 sessionId 的旧标注视为主人全局标注，不对分享令牌开放。 */
export function annotationInSession(annotation: PaperAnnotation, sessionId: string): boolean {
  return annotation.sessionId === sessionId;
}

export class PaperReadingStore {
  readonly rootDir: string;
  readonly papersDir: string;
  readonly filesDir: string;
  readonly indexPath: string;
  private readonly maxPinnedFilesBytes: number;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(rootDir?: string, options?: { maxPinnedFilesBytes?: number }) {
    this.rootDir = rootDir ?? join(homedir(), '.agentdock', 'paper-reading');
    this.papersDir = join(this.rootDir, 'papers');
    this.filesDir = join(this.rootDir, 'files');
    this.indexPath = join(this.rootDir, 'index.json');
    this.maxPinnedFilesBytes = options?.maxPinnedFilesBytes ?? MAX_PINNED_FILES_BYTES;
  }

  private withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    const tracked = next.finally(() => {
      if (this.locks.get(key) === tracked) this.locks.delete(key);
    });
    tracked.catch(() => undefined);
    this.locks.set(key, tracked);
    return next;
  }

  private paperFilePath(paperId: string): string {
    if (!isValidPaperId(paperId)) {
      throw new RuntimeError('INVALID_PAPER_ID', '无效的文献标识', 400);
    }
    return join(this.papersDir, `${paperId}.json`);
  }

  pinnedPdfPath(paperId: string): string {
    if (!isValidPaperId(paperId)) {
      throw new RuntimeError('INVALID_PAPER_ID', '无效的文献标识', 400);
    }
    return join(this.filesDir, `${paperId}.pdf`);
  }

  private async measurePinnedFiles(): Promise<Array<{ path: string; size: number; mtimeMs: number; paperId: string }>> {
    let names: string[];
    try {
      names = await readdir(this.filesDir);
    } catch {
      return [];
    }
    const entries: Array<{ path: string; size: number; mtimeMs: number; paperId: string }> = [];
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.pdf')) continue;
      const filePath = join(this.filesDir, name);
      try {
        const info = await stat(filePath);
        if (!info.isFile()) continue;
        entries.push({ path: filePath, size: info.size, mtimeMs: info.mtimeMs, paperId: name.slice(0, -4) });
      } catch { /* skip unreadable */ }
    }
    return entries;
  }

  /** 写入新 pin 前校验硬配额：超限时直接 507，不做后台静默淘汰以免破坏已入队任务或唯一副本。 */
  private async ensurePinnedQuotaForNewFile(newBytes: number): Promise<void> {
    const entries = await this.measurePinnedFiles();
    const total = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (total + newBytes > this.maxPinnedFilesBytes) {
      throw new RuntimeError('PAPER_STORAGE_FULL', '文献固定副本目录已满，请清理后再打开', 507);
    }
  }

  private parsePaperRecord(raw: string, expectedPaperId: string): PaperDocumentRecord {
    const parsed = JSON.parse(raw) as PaperDocumentRecord;
    if (!isPlainRecord(parsed) || parsed.paperId !== expectedPaperId) {
      throw new Error('invalid paper record');
    }
    return {
      ...parsed,
      annotations: Array.isArray(parsed.annotations) ? parsed.annotations : [],
      readingState: parsed.readingState && typeof parsed.readingState === 'object'
        ? {
            lastPage: normalizePageNumber(parsed.readingState.lastPage, 1),
            ...(typeof parsed.readingState.zoom === 'number' && Number.isFinite(parsed.readingState.zoom) ? { zoom: parsed.readingState.zoom } : {}),
            ...(typeof parsed.readingState.darkMode === 'boolean' ? { darkMode: parsed.readingState.darkMode } : {}),
            updatedAt: typeof parsed.readingState.updatedAt === 'string' ? parsed.readingState.updatedAt : parsed.updatedAt
          }
        : { lastPage: 1, updatedAt: parsed.updatedAt }
    };
  }

  /**
   * 从唯一真相源 `papers/*.json` 全量重建 `index.json` 派生缓存。
   * 仅在 `__index__` 锁内调用；单篇损坏记录跳过而不阻塞其余健康文献。
   */
  private async rebuildIndexLocked(): Promise<PaperIndexFile> {
    const index = emptyIndex();
    let names: string[];
    try {
      names = await readdir(this.papersDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        await writeJsonAtomic(this.indexPath, index).catch(() => undefined);
        return index;
      }
      throw error;
    }
    const records: PaperDocumentRecord[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const paperId = name.slice(0, -5);
      if (!isValidPaperId(paperId)) continue;
      try {
        const raw = await readFile(join(this.papersDir, name), 'utf8');
        records.push(this.parsePaperRecord(raw, paperId));
      } catch { /* 单篇损坏不阻断全库索引重建 */ }
    }
    // 按 updatedAt 升序写入 byPath，同路径发生替换时以最新记录为准。
    records.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    for (const record of records) {
      index.papers[record.paperId] = indexEntryFromRecord(record);
      if (record.lastPath) {
        index.byPath[normalizePathKey(record.lastPath)] = record.paperId;
      }
      if (record.pinnedPath) {
        index.byPath[normalizePathKey(record.pinnedPath)] = record.paperId;
      }
    }
    await writeJsonAtomic(this.indexPath, index).catch(() => undefined);
    return index;
  }

  private async readIndex(): Promise<PaperIndexFile> {
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      const valid = parseValidIndex(raw);
      if (valid) return valid;
    } catch {
      /* 缺失或不可读，进入锁内重建 */
    }
    return this.withLock('__index__', async () => {
      try {
        const raw = await readFile(this.indexPath, 'utf8');
        const valid = parseValidIndex(raw);
        if (valid) return valid;
      } catch {
        /* 仍无效，重建 */
      }
      return this.rebuildIndexLocked();
    });
  }

  /**
   * 同步派生缓存 `index.json`：主数据 `papers/<id>.json` 已原子落盘，
   * 若索引损坏则全量重建；若缓存落盘本身遇到瞬时 I/O 错误则尽力移除旧缓存，绝不对已提交写入抛 503。
   */
  private async syncIndexBestEffort(record: PaperDocumentRecord): Promise<void> {
    try {
      await this.withLock('__index__', async () => {
        let index: PaperIndexFile | undefined;
        try {
          const raw = await readFile(this.indexPath, 'utf8');
          index = parseValidIndex(raw);
        } catch {
          index = undefined;
        }
        if (!index) {
          await this.rebuildIndexLocked();
          return;
        }
        index.byPath[normalizePathKey(record.lastPath)] = record.paperId;
        if (record.pinnedPath) {
          index.byPath[normalizePathKey(record.pinnedPath)] = record.paperId;
        }
        index.papers[record.paperId] = indexEntryFromRecord(record);
        await writeJsonAtomic(this.indexPath, index);
      });
    } catch {
      await rm(this.indexPath, { force: true }).catch(() => undefined);
    }
  }

  async readIndexSnapshot(): Promise<PaperIndexFile> {
    return this.readIndex();
  }

  async lookupSummaryByPath(filePath: string): Promise<PaperIndexEntry | undefined> {
    const index = await this.readIndex();
    const paperId = index.byPath[normalizePathKey(filePath)];
    return paperId ? index.papers[paperId] : undefined;
  }

  async listRecentEntries(limit = 30, sessionId?: string): Promise<PaperIndexEntry[]> {
    const index = await this.readIndex();
    const entries = Object.values(index.papers).filter(entry =>
      !sessionId || paperAllowsSession(entry, sessionId)
    );
    entries.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return entries.slice(0, Math.max(1, limit));
  }

  async getPaper(paperId: string): Promise<PaperDocumentRecord | undefined> {
    if (!isValidPaperId(paperId)) return undefined;
    let raw: string;
    try {
      raw = await readFile(this.paperFilePath(paperId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined;
      throw new RuntimeError('PAPER_RECORD_UNAVAILABLE', '文献记录暂时不可读', 503);
    }
    try {
      return this.parsePaperRecord(raw, paperId);
    } catch {
      throw new RuntimeError('PAPER_RECORD_CORRUPT', '文献记录已损坏，拒绝覆盖', 503);
    }
  }

  async openPaper(input: {
    filePath: string;
    title?: string;
    fileName?: string;
    sessionId?: string;
    pinCopy?: boolean;
    expectedPaperId?: string;
  }): Promise<PaperDocumentRecord> {
    const info = await stat(input.filePath);
    if (!info.isFile()) {
      throw new RuntimeError('NOT_A_FILE', '目标不是 PDF 文件', 400);
    }
    if (info.size === 0) {
      throw new RuntimeError('INVALID_PDF', 'PDF 文件为空', 400);
    }
    if (info.size > MAX_PDF_BYTES) {
      throw new RuntimeError('PDF_TOO_LARGE', 'PDF 文件超过 80MB 上限', 413);
    }
    const bytes = await readFile(input.filePath);
    const header = bytes.subarray(0, 1024).toString('latin1');
    if (!header.includes('%PDF-')) {
      throw new RuntimeError('INVALID_PDF', '文件不是有效的 PDF 文档', 400);
    }
    const paperId = paperIdFromPdfBytes(bytes);
    if (input.expectedPaperId && paperId !== input.expectedPaperId) {
      throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献或其 PDF 文件已被替换', 404);
    }
    const diskFileName = basename(input.filePath);
    const preferredFileName = input.fileName?.trim() || diskFileName;
    const rawRequestedTitle = input.title?.trim();
    const requestedTitle = rawRequestedTitle && !isGeneratedUploadFilename(`${rawRequestedTitle}.pdf`)
      ? rawRequestedTitle
      : (!isGeneratedUploadFilename(preferredFileName) ? defaultTitleFromName(preferredFileName) : undefined);

    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      const now = new Date().toISOString();
      let pinnedPath: string | undefined;
      const targetPinned = this.pinnedPdfPath(paperId);
      if (input.pinCopy || existsSync(targetPinned)) {
        await this.withLock('__pins__', async () => {
          if (existsSync(targetPinned)) return;
          await this.ensurePinnedQuotaForNewFile(bytes.length);
          await mkdir(this.filesDir, { recursive: true });
          const tmpPdf = `${targetPinned}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
          // 写入已哈希的同一份 bytes，避免等锁期间源路径被替换后 pin 到错误内容。
          await writeFile(tmpPdf, bytes);
          await rename(tmpPdf, targetPinned);
        });
        pinnedPath = targetPinned;
      }

      let next: PaperDocumentRecord;
      if (existing) {
        const existingHasGeneratedTitle = isGeneratedUploadFilename(existing.fileName)
          || isGeneratedUploadFilename(`${existing.title}.pdf`)
          || existing.title === defaultTitleFromName(existing.fileName);
        const shouldUpgradeTitle = Boolean(requestedTitle && existingHasGeneratedTitle);
        const nextFileName = !isGeneratedUploadFilename(preferredFileName)
          ? preferredFileName
          : existing.fileName;
        next = {
          ...existing,
          title: shouldUpgradeTitle ? requestedTitle! : existing.title,
          fileName: nextFileName,
          size: bytes.length,
          lastPath: input.filePath,
          ...(input.sessionId ? { lastSessionId: input.sessionId } : {}),
          sessionIds: mergeSessionIds(existing, input.sessionId),
          ...(pinnedPath ? { pinnedPath } : {}),
          updatedAt: now
        };
      } else {
        const initialTitle = requestedTitle || defaultTitleFromName(preferredFileName);
        next = {
          paperId,
          title: initialTitle,
          fileName: preferredFileName,
          size: bytes.length,
          lastPath: input.filePath,
          ...(input.sessionId ? { lastSessionId: input.sessionId, sessionIds: [input.sessionId] } : {}),
          ...(pinnedPath ? { pinnedPath } : {}),
          readingState: {
            lastPage: 1,
            updatedAt: now
          },
          annotations: [],
          createdAt: now,
          updatedAt: now
        };
      }

      await writeJsonAtomic(this.paperFilePath(paperId), next);
      await this.syncIndexBestEffort(next);
      return next;
    });
  }

  /**
   * 读取并返回内容哈希仍等于 paperId 的 PDF 字节。
   * 调用方应直接使用返回的 bytes 响应，避免「校验路径 → 再打开」之间被覆盖的竞态。
   */
  async readVerifiedPdfBytes(paperId: string): Promise<{ bytes: Buffer; path: string; record: PaperDocumentRecord } | undefined> {
    const record = await this.getPaper(paperId);
    if (!record) return undefined;

    const tryRead = async (filePath: string): Promise<{ bytes: Buffer; path: string; record: PaperDocumentRecord } | undefined> => {
      if (!existsSync(filePath)) return undefined;
      try {
        const bytes = await readFile(filePath);
        if (paperIdFromPdfBytes(bytes) !== paperId) return undefined;
        return { bytes, path: filePath, record };
      } catch {
        return undefined;
      }
    };

    if (record.pinnedPath) {
      const pinned = await tryRead(record.pinnedPath);
      if (pinned) return pinned;
    }

    const candidates: string[] = [];
    if (record.lastPath) candidates.push(record.lastPath);
    try {
      const index = await this.readIndex();
      for (const [pathKey, id] of Object.entries(index.byPath)) {
        if (id !== paperId) continue;
        if (record.pinnedPath && normalizePathKey(record.pinnedPath) === pathKey) continue;
        if (record.lastPath && normalizePathKey(record.lastPath) === pathKey) continue;
        candidates.push(pathKey);
      }
    } catch {
      /* 索引不可用时仍尝试 lastPath */
    }

    for (const candidate of candidates) {
      const hit = await tryRead(candidate);
      if (hit) return hit;
    }
    return undefined;
  }

  /**
   * 仅清理当前工作区内的可安全释放固定副本：
   * 1) 原文件必须仍在 cwd 内且内容哈希仍等于 paperId（绝不删除唯一可读副本）；
   * 2) 跳过正被排队/运行中任务引用的文献或固定路径；
   * 3) 按 paperId -> __pins__ 与 openPaper 一致的锁顺序执行，避免死锁。
   */
  async pruneWorkspacePinnedCopies(options: {
    cwd: string;
    protectedPaperIds?: ReadonlySet<string>;
    protectedPaths?: ReadonlySet<string>;
  }): Promise<{
    removedCount: number;
    freedBytes: number;
    skippedCount: number;
    remainingBytes: number;
    maxBytes: number;
  }> {
    const resolvedCwd = (() => {
      try {
        return realpathSync(resolve(options.cwd));
      } catch {
        return resolve(options.cwd);
      }
    })();
    const resolvedFilesDir = (() => {
      try {
        return realpathSync(resolve(this.filesDir));
      } catch {
        return resolve(this.filesDir);
      }
    })();
    const isInside = (target: string, root: string): boolean => {
      const rel = relative(root, target);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    };

    const entries = await this.measurePinnedFiles();
    let removedCount = 0;
    let freedBytes = 0;
    let skippedCount = 0;

    for (const entry of entries) {
      const record = await this.getPaper(entry.paperId);
      if (!record?.lastPath) continue;
      let realOriginal: string;
      try {
        realOriginal = realpathSync(record.lastPath);
      } catch {
        // 原文件已不存在（如已清理的上传副本）或不可读，不属于可安全释放的工作区副本
        if (isInside(resolve(record.lastPath), resolvedCwd)) {
          skippedCount += 1;
        }
        continue;
      }
      if (!isInside(realOriginal, resolvedCwd) || isInside(realOriginal, resolvedFilesDir)) {
        continue;
      }

      const realPinned = (() => {
        try {
          return realpathSync(entry.path);
        } catch {
          return resolve(entry.path);
        }
      })();
      if (
        options.protectedPaperIds?.has(entry.paperId)
        || options.protectedPaths?.has(entry.path)
        || options.protectedPaths?.has(realPinned)
      ) {
        skippedCount += 1;
        continue;
      }

      const outcome = await this.withLock(entry.paperId, async () =>
        this.withLock('__pins__', async () => {
          if (!existsSync(entry.path)) return 'gone' as const;
          let currentOriginal: string;
          try {
            currentOriginal = realpathSync(record.lastPath);
          } catch {
            return 'skipped' as const;
          }
          if (!isInside(currentOriginal, resolvedCwd) || isInside(currentOriginal, resolvedFilesDir)) {
            return 'outside' as const;
          }
          try {
            const origBytes = await readFile(currentOriginal);
            if (paperIdFromPdfBytes(origBytes) !== entry.paperId) return 'skipped' as const;
          } catch {
            return 'skipped' as const;
          }
          await rm(entry.path, { force: true });
          const latest = await this.getPaper(entry.paperId);
          if (latest?.pinnedPath) {
            const { pinnedPath: _removed, ...rest } = latest;
            const updated: PaperDocumentRecord = { ...rest, updatedAt: new Date().toISOString() };
            await writeJsonAtomic(this.paperFilePath(entry.paperId), updated);
            await this.syncIndexBestEffort(updated);
          }
          return 'removed' as const;
        })
      );

      if (outcome === 'removed') {
        removedCount += 1;
        freedBytes += entry.size;
      } else if (outcome === 'skipped') {
        skippedCount += 1;
      }
    }

    const remainingEntries = await this.measurePinnedFiles();
    const remainingBytes = remainingEntries.reduce((sum, item) => sum + item.size, 0);
    return {
      removedCount,
      freedBytes,
      skippedCount,
      remainingBytes,
      maxBytes: this.maxPinnedFilesBytes
    };
  }

  /**
   * 解析 paperId 对应的可读 PDF 路径（会校验内容哈希）。
   * 需要提供文件字节时请用 readVerifiedPdfBytes，以免二次打开路径时被覆盖。
   */
  async resolveReadablePdfPath(paperId: string): Promise<{ path: string; record: PaperDocumentRecord } | undefined> {
    const verified = await this.readVerifiedPdfBytes(paperId);
    return verified ? { path: verified.path, record: verified.record } : undefined;
  }

  async updateReadingState(paperId: string, patch: UpdateReadingStateInput): Promise<PaperDocumentRecord> {
    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      const now = new Date().toISOString();
      const nextZoom = typeof patch.zoom === 'number' && Number.isFinite(patch.zoom)
        ? Math.min(4, Math.max(0.4, Math.round(patch.zoom * 100) / 100))
        : existing.readingState.zoom;
      const nextPageCount = patch.pageCount !== undefined
        ? normalizePageNumber(patch.pageCount, existing.pageCount ?? 1)
        : existing.pageCount;
      const nextTitle = typeof patch.title === 'string' && patch.title.trim()
        ? patch.title.trim().slice(0, 200)
        : existing.title;
      const next: PaperDocumentRecord = {
        ...existing,
        title: nextTitle,
        ...(nextPageCount !== undefined ? { pageCount: nextPageCount } : {}),
        readingState: {
          ...existing.readingState,
          ...(patch.lastPage !== undefined ? { lastPage: normalizePageNumber(patch.lastPage, existing.readingState.lastPage) } : {}),
          ...(nextZoom !== undefined ? { zoom: nextZoom } : {}),
          ...(typeof patch.darkMode === 'boolean' ? { darkMode: patch.darkMode } : {}),
          updatedAt: now
        },
        updatedAt: now
      };
      await writeJsonAtomic(this.paperFilePath(paperId), next);
      await this.syncIndexBestEffort(next);
      return next;
    });
  }

  async createAnnotation(paperId: string, input: CreateAnnotationInput, options: { sessionId?: string } = {}): Promise<{ annotation: PaperAnnotation; paper: PaperDocumentRecord }> {
    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      if (existing.annotations.length >= MAX_ANNOTATIONS_PER_PAPER) {
        throw new RuntimeError('TOO_MANY_ANNOTATIONS', `单篇文献标注数量已达上限（${MAX_ANNOTATIONS_PER_PAPER}）`, 400);
      }
      const quote = typeof input.quote === 'string' ? input.quote.trim().slice(0, MAX_QUOTE_CHARS) : '';
      const comment = typeof input.comment === 'string' ? input.comment.trim().slice(0, MAX_COMMENT_CHARS) : '';
      const rects = normalizeRects(input.rects);
      if (!quote && !comment && rects.length === 0) {
        throw new RuntimeError('INVALID_ANNOTATION', '标注至少需要选中文本、批注内容或位置区域', 400);
      }
      const now = new Date().toISOString();
      const textOffset = normalizeTextOffset(input.textOffset);
      const annotation: PaperAnnotation = {
        id: `ann-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
        kind: normalizeKind(input.kind, comment && !rects.length ? 'note' : 'highlight'),
        color: normalizeColor(input.color, 'yellow'),
        page: normalizePageNumber(input.page, 1),
        quote,
        comment,
        tags: normalizeTags(input.tags),
        rects,
        ...(textOffset ? { textOffset } : {}),
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        createdAt: now,
        updatedAt: now
      };
      const next: PaperDocumentRecord = {
        ...existing,
        annotations: [...existing.annotations, annotation],
        updatedAt: now
      };
      await writeJsonAtomic(this.paperFilePath(paperId), next);
      await this.syncIndexBestEffort(next);
      return { annotation, paper: next };
    });
  }

  async updateAnnotation(
    paperId: string,
    annotationId: string,
    patch: UpdateAnnotationInput,
    options: { scopeSessionId?: string } = {}
  ): Promise<{ annotation: PaperAnnotation; paper: PaperDocumentRecord }> {
    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      const index = existing.annotations.findIndex(item =>
        item.id === annotationId && (!options.scopeSessionId || annotationInSession(item, options.scopeSessionId))
      );
      if (index < 0) throw new RuntimeError('ANNOTATION_NOT_FOUND', '未找到对应标注', 404);
      const prev = existing.annotations[index]!;
      const now = new Date().toISOString();
      const updated: PaperAnnotation = {
        ...prev,
        ...(patch.kind !== undefined ? { kind: normalizeKind(patch.kind, prev.kind) } : {}),
        ...(patch.color !== undefined ? { color: normalizeColor(patch.color, prev.color) } : {}),
        ...(patch.comment !== undefined ? { comment: String(patch.comment).trim().slice(0, MAX_COMMENT_CHARS) } : {}),
        ...(patch.tags !== undefined ? { tags: normalizeTags(patch.tags) } : {}),
        ...(patch.rects !== undefined ? { rects: normalizeRects(patch.rects) } : {}),
        updatedAt: now
      };
      const annotations = [...existing.annotations];
      annotations[index] = updated;
      const next: PaperDocumentRecord = {
        ...existing,
        annotations,
        updatedAt: now
      };
      await writeJsonAtomic(this.paperFilePath(paperId), next);
      await this.syncIndexBestEffort(next);
      return { annotation: updated, paper: next };
    });
  }

  async deleteAnnotation(
    paperId: string,
    annotationId: string,
    options: { scopeSessionId?: string } = {}
  ): Promise<{ deleted: boolean; paper: PaperDocumentRecord }> {
    return this.withLock(paperId, async () => {
      const existing = await this.getPaper(paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      const filtered = existing.annotations.filter(item =>
        item.id !== annotationId || (options.scopeSessionId !== undefined && !annotationInSession(item, options.scopeSessionId))
      );
      const deleted = filtered.length !== existing.annotations.length;
      if (!deleted) return { deleted: false, paper: existing };
      const now = new Date().toISOString();
      const next: PaperDocumentRecord = {
        ...existing,
        annotations: filtered,
        updatedAt: now
      };
      await writeJsonAtomic(this.paperFilePath(paperId), next);
      await this.syncIndexBestEffort(next);
      return { deleted: true, paper: next };
    });
  }
}
