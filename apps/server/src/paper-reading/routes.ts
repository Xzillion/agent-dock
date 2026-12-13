import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import { existsSync, realpathSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, sep } from 'node:path';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import {
  allowedReadRoots,
  isRealPathWithinRoots,
  isSensitivePath,
  resolveExistingInside,
  WorkspacePathError
} from '../fs-paths.js';
import {
  annotationInSession,
  MAX_PDF_BYTES,
  normalizePathKey,
  paperAllowsSession,
  paperIdFromPdfBytes,
  PaperReadingStore
} from './store.js';
import { exportAnnotatedPdf } from './pdf-export.js';
import { openSseStream } from '../sse-stream.js';
import type { LlmEndpointService } from '../llm/service.js';
import type {
  CreateAnnotationInput,
  PaperCandidateItem,
  PaperDocumentRecord,
  UpdateAnnotationInput,
  UpdateReadingStateInput
} from './types.js';

export interface PaperReadingRoutesOptions {
  store?: PaperReadingStore;
  homeDir?: string;
  tempDir?: string;
  llmService?: LlmEndpointService;
  streams?: Set<ServerResponse>;
}

const PAPER_ID_TAG_RE = /\[paper:([a-f0-9]{12,64})\]/i;

export function hasPaperReadingTag(prompt: string): boolean {
  return PAPER_ID_TAG_RE.test(prompt);
}

/**
 * 当用户消息包含阅读模式的 `[paper:<paperId>]` 引用时，在服务端内部解析出真实可读的 PDF 路径并
 * 拼成与「先在左侧上传文件」完全一致的 `[文件] <path>` 前缀交给 Agent（作为 agentPrompt），
 * 而展示在聊天气泡里的 prompt 本身保持零绝对路径。
 */
export async function expandPaperReadingAgentPrompt(
  store: PaperReadingStore,
  sessionId: string,
  role: 'master' | 'session',
  prompt: string,
  options?: { sshHost?: string }
): Promise<string | undefined> {
  const match = PAPER_ID_TAG_RE.exec(prompt);
  if (!match) return undefined;
  if (options?.sshHost) {
    throw new RuntimeError('REMOTE_SESSION_UNSUPPORTED', `SSH 远端会话（${options.sshHost}）暂不支持本机文献引用`, 400);
  }
  const paperId = match[1]!;
  const resolved = await store.resolveReadablePdfPath(paperId).catch(() => undefined);
  // 有 [paper:…] 却解析失败时必须 fail-closed：否则 /send 仍 202，气泡带标记、Agent 却没挂上文献。
  if (!resolved) {
    throw new RuntimeError('PAPER_REFERENCE_UNRESOLVED', '无法解析文献引用，请确认文件仍可读', 422);
  }
  if (role === 'session' && !paperAllowsSession(resolved.record, sessionId)) {
    throw new RuntimeError('PAPER_FORBIDDEN', '无权访问该文献', 403);
  }
  let realPath: string;
  try {
    realPath = realpathSync(resolved.path);
  } catch {
    throw new RuntimeError('PAPER_PATH_UNAVAILABLE', '文献文件路径不可用', 422);
  }
  if (isSensitivePath(resolved.path) || isSensitivePath(realPath)) {
    throw new RuntimeError('PAPER_PATH_UNAVAILABLE', '文献路径不可用于 Agent 附件', 422);
  }
  if (/[\r\n]/.test(resolved.path) || /[\r\n]/.test(realPath)) {
    throw new RuntimeError('PAPER_PATH_UNAVAILABLE', '文献路径包含非法换行字符', 422);
  }
  const citationRule = `[AgentDock 阅读模式引用规范] 禁止在句子中间或括号内穿插页码引用；请先把每一段完整说完，仅在关键段落末尾附最多 1 个定位标记（格式：第 N 页「引用该处的完整原文句子」；若同时引用多篇文档，请在页码前加书名号如《${resolved.record.title}》第 N 页「完整原文句子」），非关键段不引用，整条回答不超过 3–5 处。`;
  return `[文件] ${resolved.path}\n${citationRule}\n\n${prompt}`;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.agentdock',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
  'target',
  '__pycache__',
  '.venv',
  'venv'
]);

const MAX_SCAN_DEPTH = 3;
const MAX_WORKSPACE_PDFS = 80;

function badPath(error: unknown): never {
  if (error instanceof RuntimeError) throw error;
  if (error instanceof WorkspacePathError) throw new RuntimeError('INVALID_PATH', error.message, 400);
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new RuntimeError('PATH_NOT_FOUND', 'PDF 文件不存在', 404);
  throw error;
}

function isWithinDirectory(targetRealPath: string, dirPath: string): boolean {
  try {
    const dirReal = realpathSync(dirPath);
    return targetRealPath === dirReal || targetRealPath.startsWith(`${dirReal}${sep}`);
  } catch {
    return false;
  }
}

async function scanWorkspacePdfs(cwd: string): Promise<Array<{ absolute: string; relative: string; name: string; size: number; mtime: string }>> {
  const results: Array<{ absolute: string; relative: string; name: string; size: number; mtime: string }> = [];
  if (!cwd || !existsSync(cwd)) return results;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }];
  while (queue.length > 0 && results.length < MAX_WORKSPACE_PDFS) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= MAX_WORKSPACE_PDFS) break;
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth < MAX_SCAN_DEPTH) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.pdf') {
        try {
          const info = await stat(fullPath);
          const rel = relative(cwd, fullPath).replace(/\\/g, '/');
          results.push({
            absolute: fullPath,
            relative: rel,
            name: entry.name,
            size: info.size,
            mtime: info.mtime.toISOString()
          });
        } catch { /* skip unreadable */ }
      }
    }
  }
  results.sort((left, right) => right.mtime.localeCompare(left.mtime));
  return results;
}

async function readUploadOriginalNames(uploadDir: string): Promise<Record<string, string>> {
  try {
    const raw = await readFile(join(uploadDir, '.upload-names.json'), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

async function listSessionUploadPdfs(uploadDir: string): Promise<Array<{ absolute: string; name: string; originalName?: string; size: number; mtime: string }>> {
  const results: Array<{ absolute: string; name: string; size: number; mtime: string }> = [];
  if (!existsSync(uploadDir)) return results;
  let names: string[];
  try {
    names = await readdir(uploadDir);
  } catch {
    return results;
  }
  for (const name of names) {
    if (extname(name).toLowerCase() !== '.pdf') continue;
    const fullPath = join(uploadDir, name);
    try {
      const info = await stat(fullPath);
      if (!info.isFile()) continue;
      results.push({
        absolute: fullPath,
        name,
        size: info.size,
        mtime: info.mtime.toISOString()
      });
    } catch { /* skip */ }
  }
  results.sort((left, right) => right.mtime.localeCompare(left.mtime));
  return results;
}

function samePathOrInside(target: string, dir: string): string | undefined {
  const rel = relative(dir, target);
  if (rel === '') return '';
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return rel;
}

/**
 * 会话分享令牌看到的路径必须脱敏：工作区内给相对路径，家目录下给 `~/` 形式，其余只给文件名，
 * 绝不下发宿主机绝对路径（用户名、目录结构等）。
 */
export function toClientSafePath(absPath: string | undefined, cwd: string, homeDir: string): string {
  if (!absPath) return '';
  const inCwd = cwd ? samePathOrInside(absPath, cwd) : undefined;
  if (inCwd) return inCwd.replace(/\\/g, '/');
  const inHome = samePathOrInside(absPath, homeDir);
  if (inHome) return `~/${inHome.replace(/\\/g, '/')}`;
  return basename(absPath);
}

/** 按调用方角色裁剪文献记录：分享令牌只拿到本会话作用域的标注，且不含绝对路径与授权会话列表。 */
export function paperForRole(
  record: PaperDocumentRecord,
  role: 'master' | 'session',
  ctx: { sessionId: string; cwd: string; homeDir: string }
): PaperDocumentRecord {
  if (role === 'master') return record;
  const { sessionIds: _sessionIds, lastSessionId: _lastSessionId, pinnedPath: _pinnedPath, ...rest } = record;
  return {
    ...rest,
    lastPath: toClientSafePath(record.lastPath, ctx.cwd, ctx.homeDir),
    annotations: record.annotations.filter(item => annotationInSession(item, ctx.sessionId))
  };
}

export async function registerPaperReadingRoutes(
  app: FastifyInstance,
  runtime: AgentDockRuntime,
  options: PaperReadingRoutesOptions = {}
): Promise<void> {
  const homeDir = options.homeDir ?? homedir();
  const store = options.store ?? new PaperReadingStore(join(homeDir, '.agentdock', 'paper-reading'));
  const uploadsRoot = join(homeDir, '.agentdock', 'uploads');

  const getRole = (request: unknown): 'master' | 'session' => {
    const claim = (request as { webClaim?: { kind: 'master' | 'session' } }).webClaim;
    return claim?.kind === 'session' ? 'session' : 'master';
  };

  const resolveAllowedPdfPath = (input: {
    userPath: string;
    cwd: string;
    sessionId: string;
    role: 'master' | 'session';
  }): { absolute: string; isUpload: boolean } => {
    const raw = input.userPath.trim();
    if (!raw) throw new RuntimeError('INVALID_PATH', '缺少 PDF 文件路径', 400);
    const expanded = raw === '~'
      ? homeDir
      : (raw.startsWith('~/') || raw.startsWith('~\\'))
        ? join(homeDir, raw.slice(2))
        : raw;
    if (isSensitivePath(raw) || isSensitivePath(expanded)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止访问敏感文件', 403);
    }

    const sessionRoots = input.role === 'session'
      ? allowedReadRoots({
          role: 'session',
          cwd: input.cwd,
          sessionId: input.sessionId,
          homeDir,
          ...(options.tempDir ? { tempDir: options.tempDir } : {})
        })
      : undefined;

    let realTarget: string;
    try {
      if (isAbsolute(expanded)) {
        realTarget = realpathSync(expanded);
        if (input.role === 'session' && !isRealPathWithinRoots(realTarget, sessionRoots ?? [])) {
          throw new RuntimeError('FORBIDDEN', '会话分享链接只能打开当前会话工作区或上传目录中的 PDF', 403);
        }
      } else {
        realTarget = resolveExistingInside(input.cwd, expanded).absolute;
      }
    } catch (error) {
      badPath(error);
    }

    if (isSensitivePath(realTarget)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止访问敏感文件', 403);
    }
    if (extname(realTarget).toLowerCase() !== '.pdf') {
      throw new RuntimeError('INVALID_PDF', '仅支持打开 PDF 文件', 400);
    }
    const isUpload = isWithinDirectory(realTarget, uploadsRoot);
    return { absolute: realTarget, isUpload };
  };

  /**
   * 读取 PDF 字节前的最终复验：持久化记录里的路径可能在打开后被替换成指向敏感文件的软链，
   * 因此必须对 realpath 重新做敏感路径校验；分享令牌还要求真实路径仍落在本会话可读根目录或文献副本目录内。
   */
  const assertReadableRealPath = (storedPath: string, ctx: { role: 'master' | 'session'; cwd: string; sessionId: string }): string => {
    let realPath: string;
    try {
      realPath = realpathSync(storedPath);
    } catch (error) {
      badPath(error);
    }
    if (isSensitivePath(storedPath) || isSensitivePath(realPath)) {
      throw new RuntimeError('SENSITIVE_FILE_BLOCKED', '禁止访问敏感文件', 403);
    }
    if (extname(realPath).toLowerCase() !== '.pdf') {
      throw new RuntimeError('INVALID_PDF', '仅支持读取 PDF 文件', 400);
    }
    if (ctx.role === 'session') {
      const roots = allowedReadRoots({
        role: 'session',
        cwd: ctx.cwd,
        sessionId: ctx.sessionId,
        homeDir,
        ...(options.tempDir ? { tempDir: options.tempDir } : {})
      });
      if (!isRealPathWithinRoots(realPath, roots) && !isWithinDirectory(realPath, store.filesDir)) {
        throw new RuntimeError('FORBIDDEN', '会话分享链接只能访问当前会话工作区、上传目录或文献副本中的 PDF', 403);
      }
    }
    return realPath;
  };

  const assertSessionAccess = (record: PaperDocumentRecord, role: 'master' | 'session', sessionId: string, message: string) => {
    if (role === 'session' && !paperAllowsSession(record, sessionId)) {
      throw new RuntimeError('FORBIDDEN', message, 403);
    }
  };

  const fileUrlFor = (sessionId: string, paperId: string) =>
    `/api/sessions/${encodeURIComponent(sessionId)}/papers/${encodeURIComponent(paperId)}/file`;

  /** 列出当前会话可用的 PDF：会话上传、工作区发现、近期标注文献库。 */
  app.get<{ Params: { id: string } }>('/api/sessions/:id/papers', async request => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    if (session.sshHost) {
      throw new RuntimeError('REMOTE_SESSION_UNSUPPORTED', `SSH 远端会话（${session.sshHost}）暂不支持本机 PDF 阅读`, 400);
    }
    const role = getRole(request);
    const index = await store.readIndexSnapshot();
    const seenPaperIds = new Set<string>();
    const seenPaths = new Set<string>();
    const items: PaperCandidateItem[] = [];

    const enrichSummary = async (absPath: string, fileSize: number) => {
      const rawKey = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
      // 先按与 store 一致的真实路径键查索引，再兼容旧索引里未规范化的原始路径键。
      const paperId = index.byPath[normalizePathKey(absPath)] ?? index.byPath[rawKey];
      const summary = paperId ? index.papers[paperId] : undefined;
      if (!summary) return undefined;
      // 先 O(1) 比对字节数，再校验内容哈希：避免原地替换 PDF 后把旧标题与批注错贴到新文件上。
      if (summary.size !== fileSize || fileSize > MAX_PDF_BYTES) return undefined;
      try {
        const bytes = await readFile(absPath);
        return paperIdFromPdfBytes(bytes) === summary.paperId ? summary : undefined;
      } catch {
        return undefined;
      }
    };

    const uploadDir = join(uploadsRoot, session.id);
    const [uploads, uploadNames] = await Promise.all([
      listSessionUploadPdfs(uploadDir),
      readUploadOriginalNames(uploadDir)
    ]);
    for (const file of uploads) {
      const summary = await enrichSummary(file.absolute, file.size);
      if (summary) seenPaperIds.add(summary.paperId);
      seenPaths.add(normalizePathKey(file.absolute));
      const displayName = uploadNames[file.name] || file.name;
      const defaultTitle = displayName.replace(/\.pdf$/i, '');
      const summaryTitleIsHash = summary ? /^\d{10,}-[a-f0-9]{8,}$/i.test(summary.title) : false;
      items.push({
        source: 'upload',
        path: role === 'session' ? toClientSafePath(file.absolute, session.cwd, homeDir) : file.absolute,
        name: displayName,
        title: summary && !summaryTitleIsHash ? summary.title : defaultTitle,
        size: file.size,
        mtime: file.mtime,
        ...(summary ? {
          paperId: summary.paperId,
          annotationCount: summary.annotationCount,
          lastPage: summary.lastPage,
          ...(summary.pageCount !== undefined ? { pageCount: summary.pageCount } : {})
        } : { annotationCount: 0 })
      });
    }

    const workspacePdfs = await scanWorkspacePdfs(session.cwd);
    for (const file of workspacePdfs) {
      const normPath = normalizePathKey(file.absolute);
      if (seenPaths.has(normPath)) continue;
      seenPaths.add(normPath);
      const summary = await enrichSummary(file.absolute, file.size);
      if (summary) seenPaperIds.add(summary.paperId);
      items.push({
        source: 'workspace',
        path: file.relative,
        name: file.name,
        title: summary?.title ?? file.name.replace(/\.pdf$/i, ''),
        size: file.size,
        mtime: file.mtime,
        ...(summary ? {
          paperId: summary.paperId,
          annotationCount: summary.annotationCount,
          lastPage: summary.lastPage,
          ...(summary.pageCount !== undefined ? { pageCount: summary.pageCount } : {})
        } : { annotationCount: 0 })
      });
    }

    const recent = await store.listRecentEntries(40, role === 'session' ? session.id : undefined);
    for (const entry of recent) {
      if (seenPaperIds.has(entry.paperId)) continue;
      const readablePath = (entry.pinnedPath && existsSync(entry.pinnedPath))
        ? entry.pinnedPath
        : (entry.lastPath && existsSync(entry.lastPath) ? entry.lastPath : undefined);
      if (!readablePath) continue;
      seenPaperIds.add(entry.paperId);
      items.push({
        source: 'library',
        path: role === 'session' ? toClientSafePath(entry.lastPath, session.cwd, homeDir) : entry.lastPath,
        name: entry.fileName,
        title: entry.title,
        size: entry.size,
        mtime: entry.updatedAt,
        paperId: entry.paperId,
        annotationCount: entry.annotationCount,
        lastPage: entry.lastPage,
        ...(entry.pageCount !== undefined ? { pageCount: entry.pageCount } : {})
      });
    }

    return { items };
  });

  /** 打开指定路径或 paperId 的 PDF：计算内容哈希、持久化上传副本并返回标注和阅读进度。 */
  app.post<{ Params: { id: string }; Body: { path?: string; paperId?: string; title?: string } }>('/api/sessions/:id/papers/open', async request => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    if (session.sshHost) {
      throw new RuntimeError('REMOTE_SESSION_UNSUPPORTED', `SSH 远端会话（${session.sshHost}）暂不支持本机 PDF 阅读`, 400);
    }
    const role = getRole(request);
    const body = request.body ?? {};

    const requestedPaperId = body.paperId?.trim() || undefined;
    const requestedPath = body.path?.trim() || undefined;

    // 提供 paperId 时始终以 paperId 为身份基准，避免已有标签重挂载时因原路径被新 PDF 占用而静默切换文献。
    if (requestedPaperId) {
      const resolved = await store.resolveReadablePdfPath(requestedPaperId);
      if (resolved) {
        assertSessionAccess(resolved.record, role, session.id, '会话分享链接只能打开本会话的文献');
        return {
          paper: paperForRole(resolved.record, role, { sessionId: session.id, cwd: session.cwd, homeDir }),
          fileUrl: fileUrlFor(session.id, resolved.record.paperId)
        };
      }
      if (requestedPath) {
        let candidate: { absolute: string; isUpload: boolean } | undefined;
        try {
          candidate = resolveAllowedPdfPath({
            userPath: requestedPath,
            cwd: session.cwd,
            sessionId: session.id,
            role
          });
        } catch (error) {
          if (error instanceof RuntimeError && (error.code === 'FORBIDDEN' || error.code === 'SENSITIVE_FILE_BLOCKED')) {
            throw error;
          }
          candidate = undefined;
        }
        if (candidate) {
          const existingRecord = await store.getPaper(requestedPaperId);
          if (existingRecord) {
            assertSessionAccess(existingRecord, role, session.id, '会话分享链接只能打开本会话的文献');
          }
          let uploadOriginalName: string | undefined;
          if (candidate.isUpload) {
            const uploadNames = await readUploadOriginalNames(join(uploadsRoot, session.id));
            uploadOriginalName = uploadNames[basename(candidate.absolute)];
          }
          const paper = await store.openPaper({
            filePath: candidate.absolute,
            ...(uploadOriginalName ? { fileName: uploadOriginalName } : {}),
            ...(body.title ? { title: body.title } : uploadOriginalName ? { title: uploadOriginalName.replace(/\.pdf$/i, '') } : {}),
            sessionId: session.id,
            pinCopy: true,
            expectedPaperId: requestedPaperId
          });
          return {
            paper: paperForRole(paper, role, { sessionId: session.id, cwd: session.cwd, homeDir }),
            fileUrl: fileUrlFor(session.id, paper.paperId)
          };
        }
      }
      throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献或其 PDF 文件已被移走或替换', 404);
    }

    if (!requestedPath) {
      throw new RuntimeError('INVALID_PATH', '缺少 path 或 paperId 参数', 400);
    }

    const resolvedPath = resolveAllowedPdfPath({
      userPath: requestedPath,
      cwd: session.cwd,
      sessionId: session.id,
      role
    });

    let uploadOriginalName: string | undefined;
    if (resolvedPath.isUpload) {
      const uploadNames = await readUploadOriginalNames(join(uploadsRoot, session.id));
      uploadOriginalName = uploadNames[basename(resolvedPath.absolute)];
    }

    const paper = await store.openPaper({
      filePath: resolvedPath.absolute,
      ...(uploadOriginalName ? { fileName: uploadOriginalName } : {}),
      ...(body.title ? { title: body.title } : uploadOriginalName ? { title: uploadOriginalName.replace(/\.pdf$/i, '') } : {}),
      sessionId: session.id,
      // 工作区 PDF 也固定内容副本：否则 lastPath 被同路径替换后，按 paperId 读取会拿到另一份文献。
      pinCopy: true
    });
    return {
      paper: paperForRole(paper, role, { sessionId: session.id, cwd: session.cwd, homeDir }),
      fileUrl: fileUrlFor(session.id, paper.paperId)
    };
  });

  /** 仅会话所有者可清理当前工作区内的可安全释放 PDF 固定副本（原件仍在工作区且未被排队/运行中任务引用）。 */
  app.post<{ Params: { id: string } }>('/api/sessions/:id/papers/cache/prune', async request => {
    const role = getRole(request);
    if (role !== 'master') {
      throw new RuntimeError('PAPER_CACHE_PRUNE_FORBIDDEN', '仅会话所有者可清理文献固定副本缓存', 403);
    }
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);

    const protectedPaperIds = new Set<string>();
    const protectedPaths = new Set<string>();
    const maybeRuntime = runtime as unknown as {
      listSessions?: () => Promise<Array<{ id: string }>>;
      getTasks?: (sessionId: string) => Promise<Array<{ status?: string; prompt?: string; sentPrompt?: string }>>;
    };
    if (typeof maybeRuntime.listSessions === 'function' && typeof maybeRuntime.getTasks === 'function') {
      try {
        const allSessions = await maybeRuntime.listSessions();
        for (const item of allSessions) {
          const tasks = await maybeRuntime.getTasks(item.id);
          for (const task of tasks) {
            if (task.status !== 'queued' && task.status !== 'running') continue;
            const combined = `${task.prompt ?? ''}\n${task.sentPrompt ?? ''}`;
            for (const match of combined.matchAll(/\[paper:([a-f0-9]{16,64})(?:[^\]\r\n]*)\]/gi)) {
              if (match[1]) protectedPaperIds.add(match[1].toLowerCase());
            }
            for (const match of combined.matchAll(/([a-f0-9]{16,64})\.pdf/gi)) {
              if (match[1]) protectedPaperIds.add(match[1].toLowerCase());
            }
            for (const match of combined.matchAll(/\[文件\]\s+([^\r\n]+)/g)) {
              const p = match[1]?.trim();
              if (p) protectedPaths.add(p);
            }
          }
        }
      } catch {
        // 无法枚举任务时继续执行当前工作区原件存在性校验
      }
    }

    return store.pruneWorkspacePinnedCopies({
      cwd: session.cwd,
      protectedPaperIds,
      protectedPaths
    });
  });

  app.get<{ Params: { id: string; paperId: string } }>('/api/sessions/:id/papers/:paperId', async request => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const role = getRole(request);
    const paper = await store.getPaper(request.params.paperId);
    if (!paper) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
    assertSessionAccess(paper, role, session.id, '会话分享链接只能访问本会话文献');
    return {
      paper: paperForRole(paper, role, { sessionId: session.id, cwd: session.cwd, homeDir }),
      fileUrl: fileUrlFor(session.id, paper.paperId)
    };
  });

  /** 返回已校验内容哈希的 PDF 二进制（带 ETag / 304，pdf.js 加载不重复下载）。 */
  app.get<{ Params: { id: string; paperId: string } }>('/api/sessions/:id/papers/:paperId/file', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const role = getRole(request);
    const verified = await store.readVerifiedPdfBytes(request.params.paperId);
    if (!verified) throw new RuntimeError('PAPER_NOT_FOUND', 'PDF 文件不存在或已被移除', 404);
    assertSessionAccess(verified.record, role, session.id, '会话分享链接只能访问本会话文献');
    assertReadableRealPath(verified.path, { role, cwd: session.cwd, sessionId: session.id });
    const etag = `"paper-${verified.record.paperId}-${verified.bytes.length}"`;
    reply.header('ETag', etag);
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    if (request.headers['if-none-match'] === etag) {
      return reply.code(304).send();
    }
    const safeName = basename(verified.record.fileName || `${verified.record.paperId}.pdf`).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Length', String(verified.bytes.length));
    reply.header('Content-Disposition', `inline; filename="${safeName}"`);
    // 直接发送已校验字节，避免校验后再次打开路径时被同路径替换。
    return reply.send(verified.bytes);
  });

  /** 导出写入标准 PDF /Annot 层的带批注 PDF（兼容 Zotero 6/7 原生导入与主流阅读器）。 */
  app.get<{ Params: { id: string; paperId: string } }>('/api/sessions/:id/papers/:paperId/export-pdf', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const role = getRole(request);
    const verified = await store.readVerifiedPdfBytes(request.params.paperId);
    if (!verified) throw new RuntimeError('PAPER_NOT_FOUND', 'PDF 文件不存在或已被移除', 404);
    assertSessionAccess(verified.record, role, session.id, '会话分享链接只能导出本会话文献');
    assertReadableRealPath(verified.path, { role, cwd: session.cwd, sessionId: session.id });
    const rawBytes = verified.bytes;
    const annotations = role === 'session'
      ? verified.record.annotations.filter(item => annotationInSession(item, session.id))
      : verified.record.annotations;
    let exported: Uint8Array;
    try {
      exported = await exportAnnotatedPdf(rawBytes, annotations);
    } catch (error) {
      throw new RuntimeError(
        'PDF_EXPORT_FAILED',
        `无法导出带批注的 PDF（文件可能已加密或损坏）：${error instanceof Error ? error.message : String(error)}`,
        422
      );
    }
    const baseTitle = (verified.record.title || verified.record.paperId).replace(/[\\/:*?"<>|]/g, '_').trim() || verified.record.paperId;
    const downloadName = `${baseTitle}-annotated.pdf`;
    const safeAscii = downloadName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Length', String(exported.byteLength));
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Disposition', `attachment; filename="${safeAscii}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
    return reply.send(Buffer.from(exported));
  });

  app.patch<{ Params: { id: string; paperId: string }; Body: UpdateReadingStateInput }>(
    '/api/sessions/:id/papers/:paperId/state',
    async request => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      const role = getRole(request);
      const existing = await store.getPaper(request.params.paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      assertSessionAccess(existing, role, session.id, '无权修改该文献状态');
      const patch: UpdateReadingStateInput = { ...(request.body ?? {}) };
      // 文献标题属于主人全局数据，分享令牌不能改写。
      if (role === 'session') delete patch.title;
      const paper = await store.updateReadingState(request.params.paperId, patch);
      return { paper: paperForRole(paper, role, { sessionId: session.id, cwd: session.cwd, homeDir }) };
    }
  );

  app.post<{ Params: { id: string; paperId: string }; Body: CreateAnnotationInput }>(
    '/api/sessions/:id/papers/:paperId/annotations',
    async (request, reply) => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      const role = getRole(request);
      const existing = await store.getPaper(request.params.paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      assertSessionAccess(existing, role, session.id, '无权为该文献添加标注');
      const result = await store.createAnnotation(
        request.params.paperId,
        request.body ?? ({} as CreateAnnotationInput),
        { sessionId: session.id }
      );
      return reply.code(201).send({
        annotation: result.annotation,
        paper: paperForRole(result.paper, role, { sessionId: session.id, cwd: session.cwd, homeDir })
      });
    }
  );

  app.patch<{ Params: { id: string; paperId: string; annotationId: string }; Body: UpdateAnnotationInput }>(
    '/api/sessions/:id/papers/:paperId/annotations/:annotationId',
    async request => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      const role = getRole(request);
      const existing = await store.getPaper(request.params.paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      assertSessionAccess(existing, role, session.id, '无权修改该标注');
      const result = await store.updateAnnotation(
        request.params.paperId,
        request.params.annotationId,
        request.body ?? {},
        role === 'session' ? { scopeSessionId: session.id } : {}
      );
      return {
        annotation: result.annotation,
        paper: paperForRole(result.paper, role, { sessionId: session.id, cwd: session.cwd, homeDir })
      };
    }
  );

  app.delete<{ Params: { id: string; paperId: string; annotationId: string } }>(
    '/api/sessions/:id/papers/:paperId/annotations/:annotationId',
    async request => {
      const session = await runtime.getSession(request.params.id);
      if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
      const role = getRole(request);
      const existing = await store.getPaper(request.params.paperId);
      if (!existing) throw new RuntimeError('PAPER_NOT_FOUND', '未找到对应文献记录', 404);
      assertSessionAccess(existing, role, session.id, '无权删除该标注');
      const result = await store.deleteAnnotation(
        request.params.paperId,
        request.params.annotationId,
        role === 'session' ? { scopeSessionId: session.id } : {}
      );
      return {
        deleted: result.deleted,
        paper: paperForRole(result.paper, role, { sessionId: session.id, cwd: session.cwd, homeDir })
      };
    }
  );

  /** 原地划词流式翻译（直连平台模型端点，不污染左侧对话历史，也不落盘）。 */
  app.post<{
    Params: { id: string };
    Body: { text?: string; title?: string; page?: number };
  }>('/api/sessions/:id/papers/translate/stream', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    // 与 /api/llm/* 一致：会话分享令牌不得借主人的模型端点密钥对外发起 LLM 请求。
    if (getRole(request) !== 'master') {
      throw new RuntimeError('FORBIDDEN', '会话分享链接不支持划词翻译', 403);
    }
    const text = (request.body?.text ?? '').trim();
    if (!text) throw new RuntimeError('INVALID_TEXT', '翻译文本不能为空', 400);
    if (text.length > 8000) throw new RuntimeError('INVALID_TEXT', '选段过长（最多 8000 字符）', 400);

    const stream = openSseStream({
      request,
      reply,
      streams: options?.streams,
      closeOnRequestClose: false,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      initialPayload: false,
      heartbeatMs: 0
    });
    if (stream.isClosed()) return;

    // 客户端关闭翻译气泡 / 断开连接时立刻取消上游 LLM 调用，避免继续跑满超时并计费。
    const upstreamAbort = new AbortController();
    stream.onClose(() => upstreamAbort.abort());

    const send = (event: string, data: unknown) => {
      stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const llmService = options?.llmService;
    if (!llmService) {
      send('failed', { code: 'LLM_NOT_CONFIGURED', message: '尚未配置模型端点，请先在「设置 → 模型端点」配置。' });
      stream.end();
      return;
    }

    const contextLine = request.body?.title
      ? `文献：《${request.body.title}》${request.body.page ? `（第 ${request.body.page} 页）` : ''}\n\n`
      : '';

    try {
      const result = await llmService.run({
        systemPrompt:
          '你是精准的学术与技术文献翻译助手。请将用户提供的选段直接翻译为自然、准确的简体中文（若原文以中文为主则译为地道英文）。保留专业术语（关键术语可括号附英文原词）与数学符号/变量，不要输出开场白、说明或多余符号，只输出译文。',
        prompt: `${contextLine}${text}`,
        temperature: 0.2,
        timeoutMs: 30_000,
        signal: upstreamAbort.signal,
        onDelta: delta => send('delta', { text: delta })
      });
      send('done', { text: result.text, model: result.model });
    } catch (error) {
      if (upstreamAbort.signal.aborted) return;
      const runtimeError = error as { code?: string; message?: string };
      send('failed', {
        code: runtimeError?.code ?? 'LLM_ERROR',
        message: runtimeError?.message ?? String(error)
      });
    } finally {
      stream.end();
    }
  });
}
