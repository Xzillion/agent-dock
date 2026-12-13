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
    expect(fileRes.headers['cache-control']).toBe('no-store');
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

    // 无 pin、仅 lastPath 指向敏感软链时：内容不同直接哈希失配；内容碰巧相同时路由层仍须 403
    const unpinnedDir = makeTempDir('paper-toctou-unpin-');
    const unpinnedStore = new PaperReadingStore(join(unpinnedDir, 'store'));
    const only = join(unpinnedDir, 'only.pdf');
    writeFileSync(only, MINIMAL_PDF);
    const rec = await unpinnedStore.openPaper({ filePath: only, sessionId: 'ses-1', pinCopy: false });
    rmSync(only);
    symlinkSync(join(sshDir, 'id_rsa.pdf'), only);
    const resolved = await unpinnedStore.resolveReadablePdfPath(rec.paperId);
    expect(resolved).toBeUndefined();

    // 同字节 PDF 放在 .ssh 下：store 哈希校验通过，但 /file 与 /export-pdf 仍被 assertReadableRealPath 403 拦截
    const sameBytesSshPdf = join(sshDir, 'same-bytes.pdf');
    writeFileSync(sameBytesSshPdf, MINIMAL_PDF);
    rmSync(only);
    symlinkSync(sameBytesSshPdf, only);
    const resolvedSameBytes = await unpinnedStore.resolveReadablePdfPath(rec.paperId);
    expect(resolvedSameBytes).toBeDefined();
    const { app: unpinnedApp, runtime: unpinnedRuntime } = createFakeApp(unpinnedDir, homeDir);
    await registerPaperReadingRoutes(unpinnedApp, unpinnedRuntime, { store: unpinnedStore, homeDir });
    const blockedFileRes = await unpinnedApp.inject({
      method: 'GET',
      url: `/api/sessions/ses-1/papers/${rec.paperId}/file`
    });
    expect(blockedFileRes.statusCode).toBe(403);
    const blockedExportRes = await unpinnedApp.inject({
      method: 'GET',
      url: `/api/sessions/ses-1/papers/${rec.paperId}/export-pdf`
    });
    expect(blockedExportRes.statusCode).toBe(403);
    await unpinnedApp.close();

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

  it('enforces a hard pin quota with 507 without evicting existing pinned copies', async () => {
    const dir = makeTempDir('paper-pin-quota-');
    const store = new PaperReadingStore(join(dir, 'store'), { maxPinnedFilesBytes: MINIMAL_PDF.length + 10 });
    const pdfA = join(dir, 'a.pdf');
    const pdfB = join(dir, 'b.pdf');
    const otherPdf = Buffer.from('%PDF-1.4\nsecond-paper-content\n%%EOF\n', 'latin1');
    writeFileSync(pdfA, MINIMAL_PDF);
    writeFileSync(pdfB, otherPdf);

    const paperA = await store.openPaper({ filePath: pdfA, sessionId: 'ses-1', pinCopy: true });
    expect(existsSync(store.pinnedPdfPath(paperA.paperId))).toBe(true);

    // 超出硬上限直接 507，且已固定的 paperA 副本不被后台静默淘汰
    await expect(store.openPaper({ filePath: pdfB, sessionId: 'ses-1', pinCopy: true }))
      .rejects.toMatchObject({ code: 'PAPER_STORAGE_FULL', statusCode: 507 });
    expect(existsSync(store.pinnedPdfPath(paperA.paperId))).toBe(true);
  });

  it('rebuilds corrupt or structurally invalid index.json from papers/*.json without failing commits', async () => {
    const dir = makeTempDir('paper-index-rebuild-');
    const store = new PaperReadingStore(join(dir, 'store'));
    const pdfA = join(dir, 'a.pdf');
    const pdfB = join(dir, 'b.pdf');
    const pdfBBytes = Buffer.from('%PDF-1.4\npaper-b-unique\n%%EOF\n', 'latin1');
    writeFileSync(pdfA, MINIMAL_PDF);
    writeFileSync(pdfB, pdfBBytes);

    const paperA = await store.openPaper({ filePath: pdfA, sessionId: 'ses-1', pinCopy: true });
    const paperB = await store.openPaper({ filePath: pdfB, sessionId: 'ses-1', pinCopy: true });

    // 1) index.json 语法损坏时，新建批注正常落盘并自动从 papers/*.json 完整重建索引（不返回半提交 503）
    writeFileSync(store.indexPath, '{not-json');
    const created = await store.createAnnotation(paperA.paperId, {
      page: 1,
      quote: 'survivor',
      rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.02 }]
    });
    expect(created.paper.annotations).toHaveLength(1);
    const rebuiltAfterSyntax = await store.readIndexSnapshot();
    expect(rebuiltAfterSyntax.papers[paperA.paperId]?.annotationCount).toBe(1);
    expect(rebuiltAfterSyntax.papers[paperB.paperId]).toBeDefined();

    // 2) index.json 结构字段损坏（如 papers: null）时同样触发全量重建，不会覆盖抹掉其他文献
    writeFileSync(store.indexPath, JSON.stringify({ version: 1, byPath: {}, papers: null }));
    const rebuiltAfterShape = await store.readIndexSnapshot();
    expect(rebuiltAfterShape.papers[paperA.paperId]?.annotationCount).toBe(1);
    expect(rebuiltAfterShape.papers[paperB.paperId]).toBeDefined();

    // 3) 单篇真相源 papers/<id>.json 损坏时拒绝覆盖（fail-closed 503）
    writeFileSync(join(store.papersDir, `${paperA.paperId}.json`), '{broken-record');
    await expect(store.openPaper({ filePath: pdfA, sessionId: 'ses-1', pinCopy: true }))
      .rejects.toMatchObject({ code: 'PAPER_RECORD_CORRUPT', statusCode: 503 });
  });

  it('matches index entries for symlinked workspaces (e.g. macOS /var -> /private/var) without duplicating library items', async () => {
    const homeDir = makeTempDir('paper-link-home-');
    const realWs = makeTempDir('paper-link-real-');
    const linkParent = makeTempDir('paper-link-parent-');
    const linkedWs = join(linkParent, 'ws-link');
    symlinkSync(realWs, linkedWs, 'dir');
    writeFileSync(join(realWs, 'linked.pdf'), MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(linkedWs, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });
    const openRes = await app.inject({ method: 'POST', url: '/api/sessions/ses-1/papers/open', payload: { path: 'linked.pdf' } });
    expect(openRes.statusCode).toBe(200);
    const paperId = openRes.json().paper.paperId as string;
    await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paperId}/annotations`,
      payload: { page: 1, quote: 'q', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.02 }] }
    });

    const listRes = await app.inject({ method: 'GET', url: '/api/sessions/ses-1/papers' });
    const items = listRes.json().items as Array<{ source: string; paperId?: string; annotationCount: number }>;
    const matching = items.filter(item => item.paperId === paperId);
    expect(matching).toHaveLength(1);
    expect(matching[0]!.source).toBe('workspace');
    expect(matching[0]!.annotationCount).toBe(1);

    await app.close();
  });

  it('verifies content hash before enriching workspace list items and prefers paperId over replaced path on open', async () => {
    const homeDir = makeTempDir('paper-replace-home-');
    const ws = makeTempDir('paper-replace-ws-');
    const pdfPath = join(ws, 'draft.pdf');
    writeFileSync(pdfPath, MINIMAL_PDF);

    const { app, runtime, store } = createFakeApp(ws, homeDir);
    await registerPaperReadingRoutes(app, runtime, { store, homeDir });
    const openA = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { path: 'draft.pdf', title: 'Original Paper A' }
    });
    expect(openA.statusCode).toBe(200);
    const paperAId = openA.json().paper.paperId as string;
    await app.inject({
      method: 'POST',
      url: `/api/sessions/ses-1/papers/${paperAId}/annotations`,
      payload: { page: 1, quote: 'A quote', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.02 }] }
    });

    // 原地替换 draft.pdf 为同长度不同内容的新 PDF B（覆盖 size 相同但哈希不同的边界）
    const replacedSameSize = Buffer.from(MINIMAL_PDF.toString('latin1').replace('Count 0', 'Count 1'), 'latin1');
    expect(replacedSameSize.length).toBe(MINIMAL_PDF.length);
    writeFileSync(pdfPath, replacedSameSize);

    // 列表不得把 A 的标题与批注贴到 B 上，且必须保留 A 的独立 library 行
    const listRes = await app.inject({ method: 'GET', url: '/api/sessions/ses-1/papers' });
    const items = listRes.json().items as Array<{ source: string; path: string; title: string; paperId?: string; annotationCount: number }>;
    const wsRow = items.find(i => i.source === 'workspace' && i.path === 'draft.pdf');
    const libRow = items.find(i => i.source === 'library' && i.paperId === paperAId);
    expect(wsRow).toBeDefined();
    expect(wsRow!.title).toBe('draft');
    expect(wsRow!.paperId).toBeUndefined();
    expect(wsRow!.annotationCount).toBe(0);
    expect(libRow).toBeDefined();
    expect(libRow!.title).toBe('Original Paper A');
    expect(libRow!.annotationCount).toBe(1);

    // 恢复已有标签同时传 paperId + path 时，以 paperId 为准，不会静默切到新 PDF B
    const reopenByIdAndPath = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { paperId: paperAId, path: 'draft.pdf' }
    });
    expect(reopenByIdAndPath.statusCode).toBe(200);
    expect(reopenByIdAndPath.json().paper.paperId).toBe(paperAId);
    expect(reopenByIdAndPath.json().paper.title).toBe('Original Paper A');

    // 即使副本丢失，带 paperId 的打开请求也不能把被替换的 draft.pdf 当成 paperA
    rmSync(store.pinnedPdfPath(paperAId), { force: true });
    const missingById = await app.inject({
      method: 'POST',
      url: '/api/sessions/ses-1/papers/open',
      payload: { paperId: paperAId, path: 'draft.pdf' }
    });
    expect(missingById.statusCode).toBe(404);

    await app.close();
  });

  it('rejects paper prompt expansion for SSH remote sessions and newline paths', async () => {
    const dir = makeTempDir('paper-expand-guards-');
    const store = new PaperReadingStore(join(dir, 'store'));
    const pdfPath = join(dir, 'ok.pdf');
    writeFileSync(pdfPath, MINIMAL_PDF);
    const paper = await store.openPaper({ filePath: pdfPath, sessionId: 'ses-1', pinCopy: true });

    await expect(
      expandPaperReadingAgentPrompt(store, 'ses-ssh', 'master', `解释 [paper:${paper.paperId}]`, { sshHost: 'gpu-host' })
    ).rejects.toMatchObject({ code: 'REMOTE_SESSION_UNSUPPORTED', statusCode: 400 });

    // POSIX 合法多行文件名（未 pin 时）不得原样拼进 [文件] 提示行
    if (process.platform !== 'win32') {
      const nlPath = join(dir, 'line1\nline2.pdf');
      writeFileSync(nlPath, Buffer.from('%PDF-1.4\nnewline-path-doc\n%%EOF\n', 'latin1'));
      const nlPaper = await store.openPaper({ filePath: nlPath, sessionId: 'ses-1', pinCopy: false });
      await expect(
        expandPaperReadingAgentPrompt(store, 'ses-1', 'master', `解释 [paper:${nlPaper.paperId}]`)
      ).rejects.toMatchObject({ code: 'PAPER_PATH_UNAVAILABLE', statusCode: 422 });
    }
  });

  it('prunes only safe pinned copies inside the current workspace and skips protected/other-workspace copies', async () => {
    const homeDir = makeTempDir('paper-prune-home-');
    const ws1 = makeTempDir('paper-prune-ws1-');
    const ws2 = makeTempDir('paper-prune-ws2-');
    const pdf1 = join(ws1, 'safe.pdf');
    const pdf2 = join(ws1, 'missing-orig.pdf');
    const pdf3 = join(ws1, 'queued.pdf');
    const pdfOther = join(ws2, 'other-ws.pdf');
    writeFileSync(pdf1, Buffer.from('%PDF-1.4\nws1-safe\n%%EOF\n', 'latin1'));
    writeFileSync(pdf2, Buffer.from('%PDF-1.4\nws1-missing\n%%EOF\n', 'latin1'));
    writeFileSync(pdf3, Buffer.from('%PDF-1.4\nws1-queued\n%%EOF\n', 'latin1'));
    writeFileSync(pdfOther, Buffer.from('%PDF-1.4\nws2-other\n%%EOF\n', 'latin1'));

    const { app, runtime, store } = createFakeApp(ws1, homeDir);
    const p1 = await store.openPaper({ filePath: pdf1, sessionId: 'ses-1', pinCopy: true });
    const p2 = await store.openPaper({ filePath: pdf2, sessionId: 'ses-1', pinCopy: true });
    const p3 = await store.openPaper({ filePath: pdf3, sessionId: 'ses-1', pinCopy: true });
    const pOther = await store.openPaper({ filePath: pdfOther, sessionId: 'ses-2', pinCopy: true });

    // 删除 pdf2 原件，使其固定副本成为唯一可读副本
    rmSync(pdf2);

    // 模拟排队任务正在引用 p3
    const fakeRt = runtime as unknown as {
      listSessions: () => Promise<Array<{ id: string }>>;
      getTasks: (id: string) => Promise<Array<{ status: string; prompt: string }>>;
    };
    fakeRt.listSessions = async () => [{ id: 'ses-1' }];
    fakeRt.getTasks = async () => [{ status: 'queued', prompt: `总结 [paper:${p3.paperId}]` }];

    await registerPaperReadingRoutes(app, runtime, { store, homeDir });

    const pruneRes = await app.inject({ method: 'POST', url: '/api/sessions/ses-1/papers/cache/prune' });
    expect(pruneRes.statusCode).toBe(200);
    const body = pruneRes.json();
    expect(body.removedCount).toBe(1);
    expect(body.freedBytes).toBeGreaterThan(0);
    expect(body.skippedCount).toBe(2);

    // p1 固定副本已释放，但通过工作区原件仍可正常读取
    expect(existsSync(store.pinnedPdfPath(p1.paperId))).toBe(false);
    expect(await store.readVerifiedPdfBytes(p1.paperId)).toBeTruthy();
    // p2（唯一副本）、p3（排队任务引用）、pOther（其他工作区）均被保留
    expect(existsSync(store.pinnedPdfPath(p2.paperId))).toBe(true);
    expect(existsSync(store.pinnedPdfPath(p3.paperId))).toBe(true);
    expect(existsSync(store.pinnedPdfPath(pOther.paperId))).toBe(true);

    await app.close();
  });
});
