import Fastify from 'fastify';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName } from 'pdf-lib';
import { existsSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RuntimeError } from '@agent-dock/agent-dock-shared';
import { expandPaperReadingAgentPrompt, registerPaperReadingRoutes } from './routes.js';
import { PaperReadingStore } from './store.js';

const MINIMAL_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\nxref\n0 3\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \ntrailer << /Size 3 /Root 1 0 R >>\nstartxref\n109\n%%EOF\n',
  'latin1'
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeApp(
  sessionCwd: string,
  homeDir: string,
  role: 'master' | 'session' = 'master',
  extraSessions: Record<string, string> = {}
) {
  const app = Fastify();
  app.addHook('onRequest', async request => {
    // 测试可通过 x-test-role 头按请求切换主人 / 会话分享令牌身份。
    const override = request.headers['x-test-role'];
    const kind = override === 'session' || override === 'master' ? override : role;
    (request as unknown as { webClaim?: { kind: 'master' | 'session' } }).webClaim = { kind };
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof RuntimeError) {
      return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    }
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: String(error) } });
  });
  const runtime = {
    async getSession(id: string) {
      if (id === 'ses-1') return { id: 'ses-1', cwd: sessionCwd };
      if (extraSessions[id]) return { id, cwd: extraSessions[id] };
      return undefined;
    }
  } as any;
  const store = new PaperReadingStore(join(homeDir, '.agentdock', 'paper-reading'));
  return { app, runtime, store };
}

describe('PaperReadingStore & routes', () => {
  it('deduplicates identical PDFs by content hash and preserves annotations across paths', async () => {
    const homeDir = makeTempDir('paper-home-');
    const ws = makeTempDir('paper-ws-');
    const pdfA = join(ws, 'paper-a.pdf');
    const pdfB = join(ws, 'paper-b.pdf');
    writeFileSync(pdfA, MINIMAL_PDF);
    writeFileSync(pdfB, MINIMAL_PDF);

    const store = new PaperReadingStore(join(homeDir, '.agentdock', 'paper-reading'));
    const openedA = await store.openPaper({ filePath: pdfA, title: 'MapReduce (2004)', sessionId: 'ses-1' });
    const created = await store.createAnnotation(openedA.paperId, {
      kind: 'highlight',
      color: 'yellow',
      page: 1,
      quote: 'MapReduce is a programming model',
      comment: 'Core definition',
      tags: ['distributed', 'core'],
      rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.04 }]
    });
    expect(created.annotation.color).toBe('yellow');
    expect(created.paper.annotations).toHaveLength(1);

    // Opening the exact same PDF from a different path retains all annotations
    const openedB = await store.openPaper({ filePath: pdfB, sessionId: 'ses-2' });
    expect(openedB.paperId).toBe(openedA.paperId);
    expect(openedB.annotations).toHaveLength(1);
    expect(openedB.annotations[0]!.quote).toBe('MapReduce is a programming model');
  });

  it('serializes concurrent annotation writes without losing updates', async () => {
    const homeDir = makeTempDir('paper-lock-home-');
    const ws = makeTempDir('paper-lock-ws-');
    const pdfPath = join(ws, 'concurrent.pdf');
    writeFileSync(pdfPath, MINIMAL_PDF);

    const store = new PaperReadingStore(join(homeDir, '.agentdock', 'paper-reading'));
    const opened = await store.openPaper({ filePath: pdfPath, sessionId: 'ses-1' });

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.createAnnotation(opened.paperId, {
          kind: 'highlight',
          color: idx % 2 === 0 ? 'yellow' : 'blue',
          page: idx + 1,
          quote: `Highlight ${idx}`,
          comment: `Note ${idx}`,
          rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.03 }]
        })
      )
    );

    const reloaded = await store.getPaper(opened.paperId);
    expect(reloaded?.annotations).toHaveLength(12);
  });

  it('pins uploaded PDFs so they remain readable even if the temporary upload is deleted', async () => {
    const homeDir = makeTempDir('paper-pin-home-');
    const ws = makeTempDir('paper-pin-ws-');
    const uploadDir = join(homeDir, '.agentdock', 'uploads', 'ses-1');
    mkdirSync(uploadDir, { recursive: true });
    const uploadedPdf = join(uploadDir, '1796472865855-abcdef123456.pdf');
    writeFileSync(uploadedPdf, MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(ws, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    const openRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: uploadedPdf, title: 'Attention Is All You Need.pdf' }
    });
    expect(openRes.statusCode).toBe(200);
    const { paper, fileUrl } = openRes.json();
    expect(paper.title).toBe('Attention Is All You Need.pdf');
    expect(paper.pinnedPath).toBeTruthy();

    // Remove the original temporary upload (simulating 7-day upload GC)
    rmSync(uploadedPdf);

    // Streaming the PDF still works from the pinned durable copy
    const fileRes = await app.inject({ method: 'GET', url: fileUrl });
    expect(fileRes.statusCode).toBe(200);
    expect(fileRes.headers['content-type']).toBe('application/pdf');
    expect(fileRes.rawPayload.equals(MINIMAL_PDF)).toBe(true);

    // ETag conditional request returns 304
    const etag = fileRes.headers.etag;
    const cachedRes = await app.inject({
      method: 'GET',
      url: fileUrl,
      headers: { 'if-none-match': String(etag) }
    });
    expect(cachedRes.statusCode).toBe(304);

    await app.close();
  });

  it('supports full annotation CRUD, reading state persistence, and session PDF discovery', async () => {
    const homeDir = makeTempDir('paper-crud-home-');
    const ws = makeTempDir('paper-crud-ws-');
    mkdirSync(join(ws, 'papers'), { recursive: true });
    writeFileSync(join(ws, 'papers', 'transformer.pdf'), MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(ws, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    // Discover workspace PDF
    const listRes = await app.inject({ method: 'GET', url: '/api/sessions/ses-1/papers' });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json();
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0].source).toBe('workspace');
    expect(listBody.items[0].path).toBe('papers/transformer.pdf');

    // Open PDF
    const openRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: 'papers/transformer.pdf' }
    });
    expect(openRes.statusCode).toBe(200);
    const { paper } = openRes.json();

    // Create annotation
    const createRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations`,
      payload: {
        kind: 'highlight',
        color: 'green',
        page: 2,
        quote: 'Scaled Dot-Product Attention',
        comment: 'Key formula',
        tags: ['attention'],
        rects: [{ x: 0.12, y: 0.3, w: 0.4, h: 0.03 }]
      }
    });
    expect(createRes.statusCode).toBe(201);
    const annId = createRes.json().annotation.id;

    // Update annotation
    const updateRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations/${annId}`,
      payload: { color: 'purple', comment: 'Updated insight', tags: ['attention', 'key'] }
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().annotation.color).toBe('purple');
    expect(updateRes.json().annotation.comment).toBe('Updated insight');
    expect(updateRes.json().annotation.tags).toEqual(['attention', 'key']);

    // Update reading state
    const stateRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/state`,
      payload: { lastPage: 5, pageCount: 15, zoom: 1.25, darkMode: true }
    });
    expect(stateRes.statusCode).toBe(200);
    expect(stateRes.json().paper.readingState.lastPage).toBe(5);
    expect(stateRes.json().paper.readingState.darkMode).toBe(true);
    expect(stateRes.json().paper.pageCount).toBe(15);

    // List again shows enriched annotation count and progress
    const listRes2 = await app.inject({ method: 'GET', url: '/api/sessions/ses-1/papers' });
    expect(listRes2.json().items[0].annotationCount).toBe(1);
    expect(listRes2.json().items[0].lastPage).toBe(5);
    expect(listRes2.json().items[0].pageCount).toBe(15);

    // Delete annotation
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations/${annId}`
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);
    expect(delRes.json().paper.annotations).toHaveLength(0);

    await app.close();
  });

  it('rejects non-PDF files, path traversal, and unauthorized session paths', async () => {
    const homeDir = makeTempDir('paper-sec-home-');
    const ws = makeTempDir('paper-sec-ws-');
    const outside = makeTempDir('paper-sec-outside-');
    writeFileSync(join(ws, 'notes.txt'), 'not a pdf');
    writeFileSync(join(outside, 'secret.pdf'), MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(ws, homeDir, 'session');
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    const nonPdfRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: 'notes.txt' }
    });
    expect(nonPdfRes.statusCode).toBe(400);

    const traversalRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: '../secret.pdf' }
    });
    expect(traversalRes.statusCode).toBe(400);

    const outsideRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: join(outside, 'secret.pdf') }
    });
    expect(outsideRes.statusCode).toBe(403);

    await app.close();
  });

  it('exports Zotero-compatible standard PDF /Highlight and /Underline annotations with UTF-16 Chinese comments', async () => {
    const homeDir = makeTempDir('paper-exp-home-');
    const ws = makeTempDir('paper-exp-ws-');
    const doc = await PDFDocument.create();
    doc.addPage([612, 792]);
    const pdfPath = join(ws, 'sample-export.pdf');
    writeFileSync(pdfPath, await doc.save());

    const { app, runtime, store } = createFakeApp(ws, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    const openRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: 'sample-export.pdf', title: 'Transformer 论文' }
    });
    const { paper } = openRes.json();

    await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations`,
      payload: {
        kind: 'highlight',
        color: 'green',
        page: 1,
        quote: 'Attention Is All You Need',
        comment: '仅靠注意力机制建模全局依赖',
        tags: ['Transformer'],
        rects: [{ x: 0.1, y: 0.2, w: 0.5, h: 0.03 }]
      }
    });
    await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/annotations`,
      payload: {
        kind: 'underline',
        color: 'blue',
        page: 1,
        quote: '28.4 BLEU',
        comment: '',
        rects: [{ x: 0.15, y: 0.4, w: 0.25, h: 0.025 }]
      }
    });

    const expRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/ses-1/papers/${paper.paperId}/export-pdf`
    });
    expect(expRes.statusCode).toBe(200);
    expect(expRes.headers['content-type']).toBe('application/pdf');
    expect(expRes.headers['content-disposition']).toContain('annotated.pdf');

    const reloaded = await PDFDocument.load(expRes.rawPayload);
    const page0 = reloaded.getPages()[0]!;
    const annots = page0.node.lookup(PDFName.of('Annots'), PDFArray);
    expect(annots.size()).toBe(2);

    const a0 = reloaded.context.lookup(annots.get(0), PDFDict);
    expect(a0.get(PDFName.of('Subtype'))).toBe(PDFName.of('Highlight'));
    const contents0 = a0.get(PDFName.of('Contents')) as PDFHexString;
    expect(contents0.decodeText()).toContain('仅靠注意力机制建模全局依赖');
    expect(contents0.decodeText()).toContain('#Transformer');
    const quads0 = a0.lookup(PDFName.of('QuadPoints'), PDFArray);
    expect(quads0.size()).toBe(8);

    const a1 = reloaded.context.lookup(annots.get(1), PDFDict);
    expect(a1.get(PDFName.of('Subtype'))).toBe(PDFName.of('Underline'));

    await app.close();
  });

  it('expands [paper:<paperId>] into [文件] <path> for agentPrompt while enforcing session ownership', async () => {
    const dir = makeTempDir('paper-expand-');
    const store = new PaperReadingStore(join(dir, 'store'));
    const pdfPath = join(dir, 'attention.pdf');
    writeFileSync(pdfPath, MINIMAL_PDF);
    const paper = await store.openPaper({ filePath: pdfPath, sessionId: 'ses-1', pinCopy: true });

    const userPrompt = `[阅读模式] 文档：Attention（第 3 页） [paper:${paper.paperId}]\n\n> quoted\n\n请解释`;
    const expanded = await expandPaperReadingAgentPrompt(store, 'ses-1', 'master', userPrompt);
    expect(expanded).toBeDefined();
    expect(expanded!.startsWith('[文件] ')).toBe(true);
    expect(expanded).toContain(userPrompt);

    // Session token for another session must not expand another session's paper
    await expect(expandPaperReadingAgentPrompt(store, 'ses-other', 'session', userPrompt))
      .rejects.toMatchObject({ code: 'PAPER_FORBIDDEN', statusCode: 403 });

    // 有 [paper:…] 但文件已不可读：fail-closed，不能静默退回原文
    rmSync(store.pinnedPdfPath(paper.paperId), { force: true });
    if (existsSync(pdfPath)) unlinkSync(pdfPath);
    await expect(expandPaperReadingAgentPrompt(store, 'ses-1', 'master', userPrompt))
      .rejects.toMatchObject({ code: 'PAPER_REFERENCE_UNRESOLVED', statusCode: 422 });

    // Normal prompt without [paper:...] stays untouched
    const normal = await expandPaperReadingAgentPrompt(store, 'ses-1', 'master', 'hello world');
    expect(normal).toBeUndefined();
  });

  it('isolates annotations per session for share tokens and keeps every opener session authorized', async () => {
    const homeDir = makeTempDir('paper-iso-home-');
    const wsA = makeTempDir('paper-iso-a-');
    const wsB = makeTempDir('paper-iso-b-');
    writeFileSync(join(wsA, 'same.pdf'), MINIMAL_PDF);
    writeFileSync(join(wsB, 'same.pdf'), MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(wsA, homeDir, 'master', { 'ses-2': wsB });
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    // 主人在会话 A 打开并写下私密批注
    const openA = await app.inject({ method: 'POST', url: '/api/sessions/ses-1/papers/open', payload: { path: 'same.pdf' } });
    const paperId = openA.json().paper.paperId as string;
    const privateNote = await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paperId}/annotations`,
      payload: { page: 1, quote: 'private', comment: 'master only', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.02 }] }
    });
    const privateId = privateNote.json().annotation.id as string;

    // 会话 B 的分享令牌访客打开同一份 PDF：看不到会话 A 的批注
    const asGuest = { 'x-test-role': 'session' };
    const openB = await app.inject({ method: 'POST', url: '/api/sessions/ses-2/papers/open', headers: asGuest, payload: { path: 'same.pdf' } });
    expect(openB.statusCode).toBe(200);
    expect(openB.json().paper.paperId).toBe(paperId);
    expect(openB.json().paper.annotations).toHaveLength(0);

    // 也无法改写 / 删除会话 A 的批注
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/ses-2/papers/${paperId}/annotations/${privateId}`,
      headers: asGuest,
      payload: { comment: 'hacked' }
    });
    expect(patchRes.statusCode).toBe(404);
    const deleteRes = await app.inject({ method: 'DELETE', url: `/api/sessions/ses-2/papers/${paperId}/annotations/${privateId}`, headers: asGuest });
    expect(deleteRes.statusCode).toBe(200);
    expect(deleteRes.json().deleted).toBe(false);

    // 访客自己的批注只在会话 B 作用域内可见
    await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-2/papers/${paperId}/annotations`,
      headers: asGuest,
      payload: { page: 1, quote: 'guest', rects: [{ x: 0.3, y: 0.3, w: 0.2, h: 0.02 }] }
    });
    const guestView = await app.inject({ method: 'GET', url: `/api/sessions/ses-2/papers/${paperId}`, headers: asGuest });
    expect(guestView.json().paper.annotations.map((item: { quote: string }) => item.quote)).toEqual(['guest']);

    // 会话 A 的分享链接在会话 B 打开同一 PDF 后依然可用，主人仍看到全部批注且私密批注未被改动
    const shareA = await app.inject({ method: 'GET', url: `/api/sessions/ses-1/papers/${paperId}`, headers: asGuest });
    expect(shareA.statusCode).toBe(200);
    expect(shareA.json().paper.annotations.map((item: { quote: string }) => item.quote)).toEqual(['private']);
    const masterView = await app.inject({ method: 'GET', url: `/api/sessions/ses-1/papers/${paperId}` });
    const masterAnnotations = masterView.json().paper.annotations as Array<{ id: string; comment: string }>;
    expect(masterAnnotations).toHaveLength(2);
    expect(masterAnnotations.find(item => item.id === privateId)?.comment).toBe('master only');

    await app.close();
  });

  it('never leaks host absolute paths to session share tokens', async () => {
    const homeDir = makeTempDir('paper-redact-home-');
    const ws = makeTempDir('paper-redact-ws-');
    const uploadDir = join(homeDir, '.agentdock', 'uploads', 'ses-1');
    mkdirSync(uploadDir, { recursive: true });
    const uploaded = join(uploadDir, '1796472865855-abcdef123456.pdf');
    writeFileSync(uploaded, MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(ws, homeDir, 'session');
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    const listRes = await app.inject({ method: 'GET', url: '/api/sessions/ses-1/papers' });
    const items = listRes.json().items as Array<{ path: string }>;
    expect(items).toHaveLength(1);
    expect(items[0]!.path).toBe('~/.agentdock/uploads/ses-1/1796472865855-abcdef123456.pdf');

    // 脱敏后的 `~/` 路径仍可直接回传打开
    const openRes = await app.inject({ method: 'POST', url: '/api/sessions/ses-1/papers/open', payload: { path: items[0]!.path } });
    expect(openRes.statusCode).toBe(200);
    const body = JSON.stringify(openRes.json());
    expect(body).not.toContain(homeDir);
    expect(openRes.json().paper.pinnedPath).toBeUndefined();
    expect(openRes.json().paper.sessionIds).toBeUndefined();

    const getRes = await app.inject({ method: 'GET', url: `/api/sessions/ses-1/papers/${openRes.json().paper.paperId}` });
    expect(JSON.stringify(getRes.json())).not.toContain(homeDir);

    await app.close();
  });

  it('serves the pinned copy so swapping the workspace path to a sensitive symlink cannot leak', async () => {
    const homeDir = makeTempDir('paper-toctou-home-');
    const ws = makeTempDir('paper-toctou-ws-');
    const pdfPath = join(ws, 'swap.pdf');
    writeFileSync(pdfPath, MINIMAL_PDF);
    const sshDir = join(homeDir, '.ssh');
    mkdirSync(sshDir, { recursive: true });
    writeFileSync(join(sshDir, 'id_rsa.pdf'), Buffer.from('%PDF-1.4\nsensitive-secret\n%%EOF\n', 'latin1'));

    const { app, runtime, store } = createFakeApp(ws, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });
    const openRes = await app.inject({ method: 'POST', url: '/api/sessions/ses-1/papers/open', payload: { path: 'swap.pdf' } });
    const { paper, fileUrl } = openRes.json();
    expect(paper.pinnedPath || openRes.json().paper).toBeTruthy();

    rmSync(pdfPath);
    symlinkSync(join(sshDir, 'id_rsa.pdf'), pdfPath);

    // 打开时已 pin：工作区换成敏感软链后仍提供原 PDF 字节，不会跟到 .ssh
    const fileRes = await app.inject({ method: 'GET', url: fileUrl });
    expect(fileRes.statusCode).toBe(200);
    expect(Buffer.from(fileRes.rawPayload).includes(Buffer.from('sensitive-secret'))).toBe(false);
    const exportRes = await app.inject({ method: 'GET', url: `/api/sessions/ses-1/papers/${paper.paperId}/export-pdf` });
    expect(exportRes.statusCode).toBe(200);

    // 无 pin、仅 lastPath 指向敏感软链时，读取前 realpath 复验仍应 403
    const unpinnedDir = makeTempDir('paper-toctou-unpin-');
    const unpinnedStore = new PaperReadingStore(join(unpinnedDir, 'store'));
    const only = join(unpinnedDir, 'only.pdf');
    writeFileSync(only, MINIMAL_PDF);
    const rec = await unpinnedStore.openPaper({ filePath: only, sessionId: 'ses-1', pinCopy: false });
    rmSync(only);
    symlinkSync(join(sshDir, 'id_rsa.pdf'), only);
    // 内容已变（敏感文件字节不同）→ resolve 找不到匹配；若内容碰巧相同也会被路由层敏感路径拦住
    const resolved = await unpinnedStore.resolveReadablePdfPath(rec.paperId);
    expect(resolved).toBeUndefined();

    await app.close();
  });

  it('refuses inline translation for session share tokens', async () => {
    const homeDir = makeTempDir('paper-tr-home-');
    const ws = makeTempDir('paper-tr-ws-');
    const { app, runtime, store } = createFakeApp(ws, homeDir, 'session');
    let called = false;
    const llmService = { run: async () => { called = true; return { text: 'x', model: 'm' }; } } as any;
    await registerPaperReadingRoutes(app, runtime, { store, homeDir, llmService });
    const res = await app.inject({ method: 'POST', url: '/api/sessions/ses-1/papers/translate/stream', payload: { text: 'hello' } });
    expect(res.statusCode).toBe(403);
    expect(called).toBe(false);
    await app.close();
  });

  it('resolves paperId to content-matching bytes after lastPath is overwritten', async () => {
    const dir = makeTempDir('paper-stale-path-');
    const store = new PaperReadingStore(join(dir, 'store'));
    const pdfA = join(dir, 'A.pdf');
    const pdfB = join(dir, 'B.pdf');
    writeFileSync(pdfA, MINIMAL_PDF);
    writeFileSync(pdfB, MINIMAL_PDF);

    // 不 pin：模拟旧记录只靠 lastPath；先开 A 再开 B，lastPath 落在 B
    const paper = await store.openPaper({ filePath: pdfA, sessionId: 'ses-1', pinCopy: false });
    await store.openPaper({ filePath: pdfB, sessionId: 'ses-1', pinCopy: false });
    expect((await store.getPaper(paper.paperId))?.lastPath).toBe(pdfB);

    // 覆盖 B 为另一份 PDF：内容哈希不再等于原 paperId
    const otherPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\nstartxref\n0\n%%EOF\nother-content\n',
      'latin1'
    );
    writeFileSync(pdfB, otherPdf);

    const resolved = await store.resolveReadablePdfPath(paper.paperId);
    expect(resolved).toBeDefined();
    // Windows 索引键可能是小写路径；比较时归一化
    expect(resolved!.path.replace(/\\/g, '/').toLowerCase()).toBe(pdfA.replace(/\\/g, '/').toLowerCase());

    // 唯一路径也被覆盖且无其它候选、无 pin：必须 fail-closed
    writeFileSync(pdfA, otherPdf);
    await expect(store.resolveReadablePdfPath(paper.paperId)).resolves.toBeUndefined();

    // 打开时 pin 后，即使 lastPath 被换，仍读得到原内容副本
    writeFileSync(pdfA, MINIMAL_PDF);
    const pinned = await store.openPaper({ filePath: pdfA, sessionId: 'ses-1', pinCopy: true });
    writeFileSync(pdfA, otherPdf);
    const viaPin = await store.resolveReadablePdfPath(pinned.paperId);
    expect(viaPin?.path).toBe(store.pinnedPdfPath(pinned.paperId));
  });

  it('returns verified bytes so a path overwritten after resolve cannot be served', async () => {
    const dir = makeTempDir('paper-verify-bytes-');
    const store = new PaperReadingStore(join(dir, 'store'));
    const pdfA = join(dir, 'A.pdf');
    const pdfB = join(dir, 'B.pdf');
    writeFileSync(pdfA, MINIMAL_PDF);
    writeFileSync(pdfB, MINIMAL_PDF);
    const paper = await store.openPaper({ filePath: pdfA, sessionId: 'ses-1', pinCopy: false });
    await store.openPaper({ filePath: pdfB, sessionId: 'ses-1', pinCopy: false });

    const otherPdf = Buffer.from('%PDF-1.4\noverwritten\n%%EOF\n', 'latin1');
    writeFileSync(pdfB, otherPdf);
    const verified = await store.readVerifiedPdfBytes(paper.paperId);
    expect(verified).toBeDefined();
    expect(Buffer.compare(verified!.bytes, MINIMAL_PDF)).toBe(0);
    expect(verified!.bytes.includes(Buffer.from('overwritten'))).toBe(false);

    writeFileSync(pdfA, otherPdf);
    await expect(store.readVerifiedPdfBytes(paper.paperId)).resolves.toBeUndefined();
  });

  it('does not treat upload lastPath as a durable alternate when evicting pins', async () => {
    const dir = makeTempDir('paper-pin-upload-');
    const store = new PaperReadingStore(join(dir, 'store'));
    const uploadPath = join(dir, '.agentdock', 'uploads', 'ses-1', 'tmp.pdf');
    mkdirSync(join(dir, '.agentdock', 'uploads', 'ses-1'), { recursive: true });
    writeFileSync(uploadPath, MINIMAL_PDF);
    const paper = await store.openPaper({ filePath: uploadPath, sessionId: 'ses-1', pinCopy: true });
    expect(existsSync(store.pinnedPdfPath(paper.paperId))).toBe(true);
    // 模拟上传 GC：删掉原件后，配额淘汰不得拿掉唯一 pin
    rmSync(uploadPath, { force: true });
    const before = await store.resolveReadablePdfPath(paper.paperId);
    expect(before?.path).toBe(store.pinnedPdfPath(paper.paperId));
    await store.enforcePinnedFilesQuota('other-keep');
    expect(existsSync(store.pinnedPdfPath(paper.paperId))).toBe(true);
  });

  it('does not clobber the paper index when index.json is corrupt', async () => {
    const dir = makeTempDir('paper-index-corrupt-');
    const store = new PaperReadingStore(join(dir, 'store'));
    const pdfA = join(dir, 'a.pdf');
    const pdfB = join(dir, 'b.pdf');
    writeFileSync(pdfA, MINIMAL_PDF);
    writeFileSync(pdfB, MINIMAL_PDF);
    const paperA = await store.openPaper({ filePath: pdfA, sessionId: 'ses-1', pinCopy: true });
    const before = await store.readIndexSnapshot();
    expect(before.papers[paperA.paperId]).toBeDefined();

    writeFileSync(store.indexPath, '{not-json');
    await expect(store.openPaper({ filePath: pdfB, sessionId: 'ses-1', pinCopy: true }))
      .rejects.toMatchObject({ code: 'PAPER_INDEX_CORRUPT', statusCode: 503 });

    // 哨兵 index 保留 corrupt 状态；下一次打开仍 503，不会当成空库覆盖
    expect(existsSync(store.indexPath)).toBe(true);
    await expect(store.openPaper({ filePath: pdfB, sessionId: 'ses-1', pinCopy: true }))
      .rejects.toMatchObject({ code: 'PAPER_INDEX_CORRUPT', statusCode: 503 });
    const stillReadable = await store.getPaper(paperA.paperId);
    expect(stillReadable?.paperId).toBe(paperA.paperId);
  });
});
