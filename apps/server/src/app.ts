import Fastify from 'fastify';
import cors from '@fastify/cors';
import { readFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { extname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { INSTANCE_HEADER } from './port-ownership.js';
import { isExecutionEngineId, resolveEffectiveEngine, RuntimeError, steerQueuedModes, type AgentConfig, type ConfigRepository, type ExecutionEngineId, type Session, type SteerQueuedMode, type SteerQueuedOptions } from '@agent-dock/agent-dock-shared';
import type { AgentDockRuntime } from '@agent-dock/agent-dock-runtime';
import { builtinAgents } from '@agent-dock/agent-dock-config';
import { getActiveServerLocale } from './locale-service.js';
import {
  TRACE_REDACTION_RULE_IDS,
  createRuntimeTraceDataSource,
  normalizeTraceExportFormat,
  normalizeTraceExportLang,
  normalizeTraceExportRedact,
  normalizeTraceExportRedactRules,
  normalizeTraceExportScope,
  prepareTraceExport,
  type TraceRedactionRuleId
} from './trace-export/index.js';
import { registerExecutionEngineRoutes, type ExecutionEngineService } from './execution-engine-service.js';
import { registerLarkRoutes, type LarkRoutesOptions } from './lark/routes.js';
import { larkKittenAvatarPath } from './lark/kitten-handover.js';
import { registerLarkAvatarRoutes } from './lark-avatar/routes.js';
import type { LarkAvatarService } from './lark-avatar/service.js';
import { discoverAgentModels, invalidateAgentModelsCache, seedAgentModelsCache } from './agent-models.js';
import { computeAgentExternalConfigFingerprint, describeAcpError, listExternalSessions, loadExternalSessionTranscript, supportsSshAgent, wrapAgentForSsh } from '@agent-dock/agent-dock-acp-client';
import { listSshHosts, probeSshHost, isValidSshHost } from './ssh/hosts.js';
import { collectAgentDockOwnedSessionIds } from './agent-owned-sessions.js';
import { resolveAgentUsage, type UsageSourcePreference } from './magpie-usage.js';
import { createUsageBackfiller } from './usage-backfill.js';
import { registerSystemRoutes, type SystemRoutesOptions } from './system-routes.js';
import { registerShareLinkRoutes, type ShareLinkService } from './share-link.js';
import { registerSelfUpdateRoutes, type SelfUpdateService } from './self-update.js';
import { registerScheduleRoutes } from './schedules/routes.js';
import type { ScheduleService } from './schedules/service.js';
import { registerAssistantRoutes } from './assistant/routes.js';
import { expandHomePath } from './assistant/cwd.js';
import type { AssistantService } from './assistant/service.js';
import { isSourceIngressRequest } from './sources-router/constants.js';
import { registerSourceRouterRoutes } from './sources-router/routes.js';
import type { SourceRouterService } from './sources-router/service.js';
import { registerTerminalWebSockets } from './terminal-ws.js';
import { registerFsRoutes } from './fs-routes.js';
import { expandPaperReadingAgentPrompt, hasPaperReadingTag, registerPaperReadingRoutes } from './paper-reading/routes.js';
import { isSessionShareRequest, redactEventForShare, redactTaskForShare } from './share-view.js';
import { PaperReadingStore, writeJsonAtomic } from './paper-reading/store.js';
import { registerLlmRoutes, type LlmRoutesOptions } from './llm/service.js';
import { registerSideChatConfigRoutes, type SideChatConfigService } from './side-chat-config.js';
import { registerAskUserQuestionRoutes, type AskUserQuestionService } from './ask-user-question.js';
import { registerOutputPluginRoutes, type OutputPluginService } from './output-plugins/index.js';
import { registerNotificationRoutes } from './notifications/routes.js';
import type { NotificationService } from './notifications/service.js';
import { registerBoardRoutes } from './boards/routes.js';
import type { BoardService } from './boards/service.js';
import { registerThemeRoutes } from './themes/routes.js';
import type { ThemeService } from './themes/service.js';
import { registerGlobalEventsStreamRoute } from './events-stream.js';
import { closeAllSseStreams, openSseStream } from './sse-stream.js';
import { registerTaskRecoveryRoutes } from './task-recovery/routes.js';
import type { TaskRecoveryService } from './task-recovery/service.js';
import { registerJsonCompression } from './json-compression.js';
import { LoginRateLimiter, readWebPasswordHash, verifyWebPassword, webPasswordPath } from './web-password.js';
import { isLocalOwnerRequest, issueMasterToken, sessionTokenAllows, verifyWebToken, verifyWebTokenFromCookies, webAccessCookieNameFor, type VerifiedWebToken } from './web-access.js';

const contentTypes: Record<string, string> = {
  '.bmp': 'image/bmp',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonc': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.svg': 'image/svg+xml',
  '.tar': 'application/x-tar',
  '.txt': 'text/plain; charset=utf-8',
  '.ttf': 'font/ttf',
  '.vsix': 'application/vsix',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.avi': 'video/x-msvideo',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.zip': 'application/zip'
};

/**
 * Resolve a discovered SSH alias into a wrapped agent. The alias must come from
 * the user's ssh config: accepting an arbitrary string here would let any API
 * caller make the daemon ssh anywhere (and would also risk flag injection).
 */
function remoteAgentFor(agent: AgentConfig, host: string, cwd?: string): AgentConfig {
  if (!isValidSshHost(host)) throw new RuntimeError('INVALID_SSH_HOST', 'SSH 主机别名不合法', 400);
  const config = listSshHosts();
  if (!config.hosts.some(item => item.alias === host)) {
    throw new RuntimeError('SSH_HOST_NOT_FOUND', `未在 ${config.configPath} 中找到 SSH 主机：${host}`, 404);
  }
  if (!supportsSshAgent(agent)) throw new RuntimeError('SSH_AGENT_UNSUPPORTED', `远端暂不支持 ${agent.name}（仅 Claude Code / Codex）`, 400);
  return wrapAgentForSsh(agent, host, cwd, { localCwd: process.cwd() });
}

function localAgentFor(agent: AgentConfig): AgentConfig {
  return agent.cwd?.trim() ? { ...agent, cwd: expandHomePath(agent.cwd) } : agent;
}

const sshProbeCache = new Map<string, { at: number; value: Awaited<ReturnType<typeof probeSshHost>> }>();

export interface BuildAppOptions {
  webRoot?: string;
  lark?: LarkRoutesOptions;
  system?: SystemRoutesOptions;
  /** 模型端点（平台拿模型能力的唯一来源）；不传表示这套路由不挂。 */
  llm?: LlmRoutesOptions;
  /** 侧边对话与 /btw 共享配置；不传表示这套路由不挂。 */
  sideChatConfig?: SideChatConfigService;
  /** 纯 XML 协议版 AskUserQuestion 兼容路由；不传表示不挂。 */
  askUserQuestion?: AskUserQuestionService;
  /** 纯 XML 交互插件注册中心与统一交互路由；不传表示不挂。 */
  outputPlugins?: OutputPluginService;
  /** 多通道通知设置与全局轻量通知 SSE；不传表示这套路由不挂。 */
  notifications?: NotificationService;
  /** 自由拖拽看板模式与全局多路复用看板 SSE；不传表示这套路由不挂。 */
  boards?: BoardService;
  /** 自定义主题配色与 VS Code 主题导入（含 SSE 实时推送）；不传表示不挂。 */
  themes?: ThemeService;
  /** 本地 Web 访问凭证防护；不传（或 enabled=false）时不挂防护中间件。 */
  webAuth?: { enabled?: boolean; secret?: string; /** 访问密码哈希文件；默认 ~/.agentdock/web-password，文件不存在即未启用密码。 */ passwordFile?: string; /** 会话分享令牌寿命；与启动时的 AGENTDOCK_WEB_TOKEN_TTL_DAYS 对齐。 */ sessionTokenTtlMs?: number };
  /** 扫码链接；不传表示这套路由不挂。 */
  shareLinks?: ShareLinkService;
  /** 界面上的检查更新 / 一键升级；不传表示不挂。 */
  selfUpdate?: SelfUpdateService;
  /** 定时任务；不传表示这套路由不挂。 */
  schedules?: ScheduleService;
  /** 主会话、事项、watch、草稿与督办；不传表示这套路由不挂。 */
  assistant?: AssistantService;
  /** 消息源与 Router；M0 起不再传入，保留类型到 M2 删除。 */
  sourcesRouter?: SourceRouterService;
  /** AI 飞书替身；不传表示这套路由不挂。 */
  larkAvatar?: LarkAvatarService;
  /** 普通会话任务中断自动恢复；不传表示这套路由不挂。 */
  taskRecovery?: TaskRecoveryService;
  /** 双执行引擎（ACPX / Herdr）配置与状态探测服务。 */
  executionEngine?: ExecutionEngineService;
  /** 本次启动生成的唯一实例标识，用于 /health 回环归属自检（非敏感凭证）。 */
  instanceId?: string;
  /** 共享配置仓库（可选，用于 Trace 导出时补全已知配置密钥的兜底脱敏）。 */
  config?: ConfigRepository;
  /** 热重扫内置 CLI Agent 的发现回调；不传则按当前进程 cwd 与 PATH 现场扫描。 */
  discoverBuiltinAgents?: () => AgentConfig[] | Promise<AgentConfig[]>;
}

// 上传路由接受任意 content-type（浏览器会为 .md/.heic/.zip 等发出五花八门的类型），
// 因此 body parser 不做类型白名单——白名单会以一个无法读懂的 415
// FST_ERR_CTP_INVALID_MEDIA_TYPE 拒绝合法文件。类型校验放在路由内部，见 uploads 路由。
const isUploadRequest = (request: { method: string; url: string }) =>
  request.method === 'POST' && /^\/api\/sessions\/[^/]+\/uploads\/?(?:\?|$)/.test(request.url);

/** `/record` 最多回多少条事件。它要的是「看这一次请求发了什么」，不需要整个会话的历史。 */
export const RECORD_EVENT_LIMIT = 200;

/**
 * 单轮事件最多回多少**原始行**与多少**原始字节**。事件是分片推的，几万行合并后可能只剩几百段，
 * 所以行数上限要比「想看到几段」大得多。字节上限才是真正管住响应大小的那一个：一轮若塞满
 * 整页 HTML 的 tool_result，光是几百段就能有 9.5 MB（实测），行数限不住。
 * 被截到时一定告诉调用方还有更多（`truncated` + `nextAfter`），不用猜。
 */
export const TURN_EVENT_ROW_LIMIT = 20_000;
export const TURN_EVENT_BYTE_LIMIT = 1_048_576;

/** 回放分页大小：一次同步读这么多行并立刻 finalize 迭代器。 */
export const REPLAY_PAGE_SIZE = 1_000;

/**
 * 把「全量回放」拆成有界分页。每页同步读完（statement 立刻 finalize），只在页与页之间 await。
 *
 * 不能改成 `events.iterate` 那样让 statement 挂着跨 await：daemon 只有一条 SQLite 连接，
 * 只要还有一个未结束的迭代器，同连接上任何 events.append / saveState 都会抛
 * "This database connection is busy executing a query"，能把正在跑的轮次判失败。
 * 分页读的内存占用同样与历史长度解耦，代价只是多几次查询。
 */
async function* pagedEvents(
  fetchPage: (after: number, limit: number) => Promise<Array<{ sequence: number }>>,
  after: number,
  /** 快照上界（含）。不传表示「一直追到没有为止」——只适合无限流（SSE）。 */
  through = Number.POSITIVE_INFINITY
): AsyncGenerator<{ sequence: number }> {
  let cursor = after;
  while (true) {
    const page = await fetchPage(cursor, REPLAY_PAGE_SIZE);
    if (!page.length) return;
    for (const event of page) {
      // 分页查询每次都是新的，会看到查询期间新写入的行；超上界的直接收尾，
      // 保证「有界回放」是固定快照（改动前 .all() / iterate() 的语义）。
      if (event.sequence > through) return;
      yield event;
    }
    cursor = page.at(-1)!.sequence;
    if (page.length < REPLAY_PAGE_SIZE || cursor >= through) return;
  }
}

/**
 * 把事件流写成 JSON 数组响应体。响应字节与 `reply.send(events)` 完全一致（同一个数组、
 * 同一批字段），只是服务端不再先把整段历史物化——145 万行 / 235 MB 的会话实测能把 daemon 拖到 OOM。
 * 交给 Fastify pipe 流：背压、断开、错误处理都由它管，这里不抢 socket。
 * 不带 content-length（流式无法预知），所以浏览器按 chunked 收。
 */
async function* redactShareEvents(events: AsyncIterable<{ sequence: number }>, share: boolean): AsyncGenerator<{ sequence: number }> {
  for await (const event of events) {
    yield share ? redactEventForShare(event as { sequence: number; data?: unknown }) : event;
  }
}

function jsonArrayStream(events: AsyncIterable<unknown>): Readable {
  return Readable.from((async function* () {
    yield '[';
    let first = true;
    for await (const event of events) {
      yield `${first ? '' : ','}${JSON.stringify(event)}`;
      first = false;
    }
    yield ']';
  }()));
}

export async function buildApp(runtime: AgentDockRuntime, options: BuildAppOptions = {}) {
  const app = Fastify({ logger: process.env.NODE_ENV !== 'test', bodyLimit: 52 * 1024 * 1024 });
  const streams = new Set<import('node:http').ServerResponse>();
  const paperReadingStore = new PaperReadingStore(join(homedir(), '.agentdock', 'paper-reading'));
  const startedAtMs = Date.now();
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  await app.register(cors, { origin: true });
  // 大 JSON（重会话的整段时间线）按 Accept-Encoding 压缩，远程经隧道打开时差的全是传输。
  registerJsonCompression(app);
  // 可交互终端走 WebSocket（upgrade 不经 Fastify onRequest，鉴权在 registerTerminalWebSockets 内手工完成）。
  const terminalManager = registerTerminalWebSockets(app.server, runtime, { webAuth: options.webAuth });
  // 兜底 parser：任何未显式注册的类型都按原始 Buffer 交给路由。
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  // Fastify 内置的 text/plain parser 默认会解析成 string；上传路由必须拿到原始 Buffer，
  // 否则浏览器以 text/plain 上传 .txt / .jsonc 等主题或文本文件会触发 415 报错。
  app.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (request, body, done) => {
    const buffer = body as Buffer;
    if (isUploadRequest(request)) return done(null, buffer);
    return done(null, buffer.toString('utf8'));
  });
  // application/json 仍需为其余路由解析成对象，但上传路由要拿到原始 Buffer——
  // 否则上传 .json 文件时 writeFile 会收到已解析对象并抛 ERR_INVALID_ARG_TYPE。
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const buffer = body as Buffer;
    if (isUploadRequest(request)) return done(null, buffer);
    if (!buffer.length) return done(null, undefined);
    try { done(null, JSON.parse(buffer.toString('utf8'))); }
    catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      (failure as Error & { statusCode?: number }).statusCode = 400;
      done(failure);
    }
  });
  app.addHook('preClose', async () => { loopDelay.disable(); closeAllSseStreams(streams); terminalManager.closeAll(); });

  const webAuthEnabled = options.webAuth?.enabled === true && Boolean(options.webAuth.secret);
  if (webAuthEnabled) {
    const secret = options.webAuth!.secret!;
    // 全局访问门：
    // - 卡片链接 /sessions/:id?t=<token> 首访（GET 非 /api）：验通过后种 cookie 并 302 去掉 query
    // - /api/* 全部需要有效凭证；会话 token 只能碰本会话资源，管理面仅 master token 可访问
    // - SPA 壳与静态资源公开（不含数据，数据全走 /api）
    app.addHook('onRequest', async (request, reply) => {
      (request as unknown as { webClaim?: VerifiedWebToken | null }).webClaim = null;
      const url = new URL(request.url, 'http://agent-dock.local');
      const queryToken = url.searchParams.get('t') ?? undefined;
      // cookie 必须带 Max-Age：否则它是浏览器会话 cookie，关浏览器/重启就被清，
      // 即便 token 本身 30 天（session）/365 天（master）有效也白搭。过期时间
      // 与 token 的 exp 对齐，不引入第二套寿命。master/session 各写各的 cookie 名，
      // 打开一张卡片链接不会把控制台的全权凭证覆盖掉。
      // 反代（Cloudflare Tunnel 等）转发来的 https 请求要带 Secure：同一个 cookie
      // 在公网必须是加密信道专用，局域网 http 又不能带，否则手机根本收不到。
      const forwardedHttps = request.headers['x-forwarded-proto'] === 'https';
      const setCredentialCookie = (token: string, value: VerifiedWebToken) => {
        const maxAge = Math.max(0, Math.floor((value.expiresAt - Date.now()) / 1000));
        reply.header('set-cookie', `${webAccessCookieNameFor(value.kind, secret)}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${forwardedHttps ? '; Secure' : ''}`);
      };
      let claim: VerifiedWebToken | null = null;
      // 显式点开的带凭证链接优先级最高：用户点链接的意图就是「用这个凭证」，其作用域
      // （会话链接只见本会话）也按链接自己算，本机直连的补发不覆盖它。
      let explicitCredential = false;
      if (queryToken) {
        claim = verifyWebToken(queryToken, secret);
        if (claim) {
          explicitCredential = true;
          setCredentialCookie(queryToken, claim);
          if ((request.method === 'GET' || request.method === 'HEAD') && !url.pathname.startsWith('/api/')) {
            url.searchParams.delete('t');
            return reply.redirect(`${url.pathname}${url.search}`, 302);
          }
        }
      }
      if (!url.pathname.startsWith('/api/')) return;
      // 密码登录本身就是拿凭证的入口，不能被访问门拦住；两个接口都不返回任何业务数据。
      if (url.pathname === '/api/auth/status' || url.pathname === '/api/auth/login') return;
      // 外部 Source 只有自己的 HMAC 凭证，不能携带 Web cookie；精确豁免两个 Ingress POST，
      // 业务路由仍会验签、校验 Source 启停和 body 大小。其余管理接口保持全局访问门。
      if (isSourceIngressRequest(request.method, url.pathname)) return;
      // 群协作工具是给会话内 agent 调的机器接口，走独立的每会话 HMAC Bearer
      // 鉴权（agent-tools 内部 fail-closed 401），agent 进程没有浏览器 cookie，
      // 不能被 Web 访问门拦掉。
      if (url.pathname.startsWith('/api/lark/agent-tools/')) return;
      // 小猫头像是公开静态图（不含业务数据）：前端 <img> 和飞书拉图都可能没有 cookie。
      if (url.pathname === larkKittenAvatarPath) return;
      claim ??= verifyWebTokenFromCookies(request.headers.cookie, secret);
      // 本机直连（回环源地址 + 回环 Host 头 + 非跨站发起，见 isLocalOwnerRequest）视为机器
      // 所有者，直接补发全权凭证并种下 cookie。凭证是 cookie、cookie 按源隔离，而启动时只
      // 打印其中一个主机名的带凭证链接——用户换 localhost / 127.0.0.1 / [::1] 里的任意一个
      // 打开、或那个链接已过期，就永远 401，观感正是「cookie 有效期非常短」。
      // 显式携带且验签通过的链接不在此列（见 explicitCredential），作用域按链接自己算；
      // 局域网来源的源地址不是回环，转发出去的卡片链接照旧收窄到本会话。
      // 带 X-Forwarded-For 的请求一定经过反代/隧道，绝不能吃本机直连的补发。
      const forwardedFor = request.headers['x-forwarded-for'];
      if (!explicitCredential && claim?.kind !== 'master' && isLocalOwnerRequest({ address: request.ip, host: request.headers.host, fetchSite: request.headers['sec-fetch-site'] as string | undefined, forwardedFor: Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor })) {
        const token = issueMasterToken(secret);
        const localClaim = verifyWebToken(token, secret);
        if (localClaim) {
          claim = localClaim;
          setCredentialCookie(token, localClaim);
        }
      }
      if (!claim) {
        return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: '访问凭证缺失或已过期，请从飞书卡片链接或 agent-dock 启动输出的带凭证地址重新打开。' } });
      }
      (request as unknown as { webClaim?: VerifiedWebToken | null }).webClaim = claim;
      if (claim.kind === 'session' && !sessionTokenAllows(request.method, url.pathname, claim.sessionId!, url.searchParams)) {
        return reply.code(403).send({ error: { code: 'FORBIDDEN', message: '该链接仅可访问对应会话的资源。' } });
      }
    });
  }

  if (webAuthEnabled) {
    const secret = options.webAuth!.secret!;
    const passwordFile = options.webAuth!.passwordFile ?? webPasswordPath();
    const limiter = new LoginRateLimiter();
    // 登录页用它决定显不显示密码框；只暴露「有没有密码」这一位。
    app.get('/api/auth/status', async () => ({ passwordEnabled: Boolean(readWebPasswordHash(passwordFile)) }));
    // 密码正确即发 master 凭证，与启动输出的带凭证链接等价。哈希每次现读：CLI 改密码立即生效。
    app.post<{ Body: { password?: unknown } }>('/api/auth/login', async (request, reply) => {
      const stored = readWebPasswordHash(passwordFile);
      if (!stored) return reply.code(404).send({ error: { code: 'PASSWORD_NOT_SET', message: '尚未设置访问密码。可在本机终端运行 agent-dock password set 设置。' } });
      const key = request.ip || 'unknown';
      if (limiter.blocked(key)) return reply.code(429).send({ error: { code: 'TOO_MANY_ATTEMPTS', message: '密码错误次数过多，请 10 分钟后再试。' } });
      const password = typeof request.body?.password === 'string' ? request.body.password : '';
      if (!password || !verifyWebPassword(password, stored)) {
        limiter.recordFailure(key);
        return reply.code(400).send({ error: { code: 'INVALID_PASSWORD', message: '密码不正确。' } });
      }
      limiter.reset(key);
      const token = issueMasterToken(secret);
      const claim = verifyWebToken(token, secret)!;
      const maxAge = Math.max(0, Math.floor((claim.expiresAt - Date.now()) / 1000));
      const secure = request.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      reply.header('set-cookie', `${webAccessCookieNameFor('master', secret)}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`);
      return { ok: true };
    });
  }

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof RuntimeError) return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
    reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) } });
  });

  const instanceId = options.instanceId?.trim() || randomUUID();
  app.get('/health', { logLevel: 'silent' }, async (_request, reply) => {
    reply.header(INSTANCE_HEADER, instanceId);
    reply.header('cache-control', 'no-store');
    const meanNs = Number.isFinite(loopDelay.mean) ? Math.max(0, loopDelay.mean) : 0;
    const runtimeDiag = typeof (runtime as { getDiagnostics?: () => { activeDrivers: number; activeTurns: number } }).getDiagnostics === 'function'
      ? (runtime as { getDiagnostics: () => { activeDrivers: number; activeTurns: number } }).getDiagnostics()
      : { activeDrivers: 0, activeTurns: 0 };
    return {
      ok: true,
      uptimeSec: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      eventLoopLagMs: Number((meanNs / 1e6).toFixed(2)),
      openSseStreams: streams.size,
      activeDrivers: runtimeDiag.activeDrivers,
      activeTurns: runtimeDiag.activeTurns
    };
  });
  // Desktop shell ownership probe. A loopback port can already have a listener
  // (another AgentDock daemon on *:4310 accepts 127.0.0.1 too), so "GET /health
  // succeeded" does not prove the process we just spawned owns the port. The
  // shell passes a per-launch nonce and only loads the UI after this returns it.
  app.get('/api/desktop/instance', async (_request, reply) => {
    const token = process.env.AGENTDOCK_DESKTOP_INSTANCE?.trim();
    if (!token) return reply.code(404).send({ error: { code: 'NOT_DESKTOP', message: 'Not running under the desktop shell' } });
    return { token, pid: process.pid };
  });
  // Auto-discovers hosts from ~/.ssh/config (including Include files). Returns
  // aliases/options only; key material never leaves its files.
  app.get('/api/ssh/hosts', async () => listSshHosts());
  // Fixed read-only capability probe, cached briefly: the import panel probes
  // on every host switch and SSH through an IAP tunnel is not cheap.
  app.post<{ Body: { host?: string } }>('/api/ssh/probe', async request => {
    const host = request.body?.host?.trim();
    if (!host || !isValidSshHost(host)) throw new RuntimeError('INVALID_SSH_HOST', 'SSH 主机别名不合法', 400);
    const config = listSshHosts();
    if (!config.hosts.some(item => item.alias === host)) {
      throw new RuntimeError('SSH_HOST_NOT_FOUND', `未在 ${config.configPath} 中找到 SSH 主机：${host}`, 404);
    }
    const cached = sshProbeCache.get(host);
    if (cached && Date.now() - cached.at < 30_000) return cached.value;
    const value = await probeSshHost(host);
    sshProbeCache.set(host, { at: Date.now(), value });
    return value;
  });
  await registerSystemRoutes(app, options.system, streams);
  registerExecutionEngineRoutes(app, options.executionEngine, runtime);
  if (options.shareLinks) registerShareLinkRoutes(app, options.shareLinks, runtime);
  if (options.selfUpdate) registerSelfUpdateRoutes(app, options.selfUpdate);
  if (options.schedules) registerScheduleRoutes(app, options.schedules);
  if (options.assistant) registerAssistantRoutes(app, options.assistant);
  if (options.taskRecovery) registerTaskRecoveryRoutes(app, options.taskRecovery);
  if (options.sourcesRouter) registerSourceRouterRoutes(app, options.sourcesRouter);
  if (options.larkAvatar) {
    registerLarkAvatarRoutes(app, options.larkAvatar, {
      // fake reaction 注入口只给隔离沙箱（dev up 会同时设置 SANDBOX + ALLOW_REACTION_TEST）。
      // 只认 ALLOW_REACTION_TEST 会让正式实例在外层环境意外带上变量时暴露伪造触发入口。
      allowReactionTest: process.env.AGENTDOCK_DEV_SANDBOX === 'true'
        && process.env.AGENTDOCK_ALLOW_REACTION_TEST === 'true',
      // message-test 用 mock 客户端注入模拟推送，同样只认沙箱硬前置 + 独立开关。
      allowMessageTest: process.env.AGENTDOCK_DEV_SANDBOX === 'true'
        && process.env.AGENTDOCK_ALLOW_MESSAGE_TEST === 'true'
    });
  }
  await registerLarkRoutes(app, { ...options.lark, allowReactionTest: options.lark?.allowReactionTest ?? (process.env.AGENTDOCK_DEV_SANDBOX === 'true' && process.env.AGENTDOCK_ALLOW_REACTION_TEST === 'true'), streams, assistant: options.lark?.assistant ?? options.assistant, runtime: options.lark?.runtime ?? runtime, ...(options.outputPlugins ? { outputPlugins: options.lark?.outputPlugins ?? options.outputPlugins } : {}), ...(options.askUserQuestion ? { askUserQuestion: options.lark?.askUserQuestion ?? options.askUserQuestion } : {}), ...(options.larkAvatar ? { larkAvatar: options.larkAvatar } : {}), ...(options.taskRecovery ? { taskRecovery: options.lark?.taskRecovery ?? options.taskRecovery } : {}) });
  app.get('/api/agents', async request => {
    // 停用的内置 agent 与环境变量仅在管理面板展示，仅 master token / 本机所有者可见；
    // 会话分享令牌拿到的列表不含停用项，且剥离 env（可能包含 API Key / 代理凭据等敏感值）。
    const url = new URL(request.url, 'http://agent-dock.local');
    const isMaster = !webAuthEnabled || (request as unknown as { webClaim?: VerifiedWebToken | null }).webClaim?.kind === 'master';
    const includeDisabled = url.searchParams.get('includeDisabled') === '1' && isMaster;
    const agents = await runtime.listAgents(includeDisabled);
    if (isMaster) return agents;
    return agents.map(({ defaultEnv: _defaultEnv, userEnv: _userEnv, ...agent }) => ({ ...agent, env: {} }));
  });
  // 账号额度属于本机控制台所有者，不放在 /api/agents 下（会话分享令牌可读该前缀）。
  type UsageQuotaQuery = { agentId?: string; model?: string; sessionId?: string; source?: string; refresh?: string };
  const resolveQuotaFor = async (agentId: string, query: UsageQuotaQuery) => {
    const normalizedId = agentId.trim().toLowerCase();
    const refresh = query.refresh === '1' || query.refresh === 'true';
    const rawSource = query.source?.trim().toLowerCase();
    const source: UsageSourcePreference = rawSource === 'magpie' || rawSource === 'official' ? rawSource : 'auto';
    const sessionId = query.sessionId?.trim() || undefined;
    const session = sessionId && typeof runtime.getSession === 'function'
      ? await runtime.getSession(sessionId).catch(() => undefined)
      : undefined;
    const agents = typeof runtime.listAgents === 'function'
      ? await runtime.listAgents(true).catch(() => [])
      : [];
    const configuredAgent = agents.find(item => item.id === normalizedId);
    const model = query.model?.trim() || session?.model || configuredAgent?.model || undefined;
    return resolveAgentUsage({
      agentId: normalizedId,
      model,
      sessionId,
      sessionCwd: session?.cwd ?? configuredAgent?.cwd,
      source,
      refresh,
      agentEnv: configuredAgent?.env
    });
  };
  app.get<{ Querystring: UsageQuotaQuery }>('/api/codex/usage', async request => resolveQuotaFor('codex', request.query));
  app.get<{ Querystring: UsageQuotaQuery }>('/api/claude/usage', async request => resolveQuotaFor('claude', request.query));
  app.get<{ Querystring: UsageQuotaQuery }>('/api/cursor/usage', async request => resolveQuotaFor('cursor', request.query));
  app.get<{ Querystring: UsageQuotaQuery }>('/api/antigravity/usage', async request => resolveQuotaFor('antigravity', request.query));
  // 统一单 Agent 额度入口（支持顶栏小面板按 agentId/model/sessionId/source 精准识别 Magpie 供应商或官方直连）。
  app.get<{ Querystring: UsageQuotaQuery }>('/api/usage/quota', async request => {
    const agentId = request.query.agentId?.trim();
    if (!agentId) {
      throw new RuntimeError('INVALID_AGENT_ID', 'agentId 必填', 400);
    }
    return resolveQuotaFor(agentId, request.query);
  });
  // 统一聚合账号额度接口：给 CLI `agent-dock usage quota` 与未来新 Provider（如 Magpie）提供一致契约。
  app.get<{ Querystring: { refresh?: string; agent?: string; source?: string } }>('/api/usage/quotas', async request => {
    const rawAgent = request.query.agent?.trim().toLowerCase();
    const sharedQuery: UsageQuotaQuery = { refresh: request.query.refresh, source: request.query.source };
    const providers = [
      { id: 'codex', name: 'Codex', fetch: () => resolveQuotaFor('codex', sharedQuery) },
      { id: 'claude', name: 'Claude Code', fetch: () => resolveQuotaFor('claude', sharedQuery) },
      { id: 'cursor', name: 'Cursor', fetch: () => resolveQuotaFor('cursor', sharedQuery) },
      { id: 'antigravity', name: 'Antigravity', fetch: () => resolveQuotaFor('antigravity', sharedQuery) }
    ] as const;
    if (rawAgent && rawAgent !== 'all') {
      const target = providers.find(p => p.id === rawAgent);
      if (!target) {
        throw new RuntimeError('UNSUPPORTED_QUOTA_PROVIDER', `暂不支持查询 ${rawAgent} 的账号额度（当前支持：${providers.map(p => p.id).join(' / ')}）`, 400);
      }
      const usage = await target.fetch();
      return {
        checkedAt: Date.now(),
        providers: [{ id: target.id, name: target.name, usage }]
      };
    }
    const results = await Promise.all(
      providers.map(async provider => ({
        id: provider.id,
        name: provider.name,
        usage: await provider.fetch().catch(error => ({
          status: 'unavailable' as const,
          reason: error instanceof Error ? error.message : String(error),
          windows: [],
          checkedAt: Date.now()
        }))
      }))
    );
    return { checkedAt: Date.now(), providers: results };
  });

  const usageBackfiller = createUsageBackfiller(runtime);
  const parseUsageFilter = (query: { from?: string; to?: string; agentId?: string; project?: string; sessionId?: string; model?: string }) => ({
    ...(query.from?.trim() ? { from: query.from.trim() } : {}),
    ...(query.to?.trim() ? { to: query.to.trim() } : {}),
    ...(query.agentId?.trim() ? { agentId: query.agentId.trim() } : {}),
    ...(query.project?.trim() ? { project: query.project.trim() } : {}),
    ...(query.sessionId?.trim() ? { sessionId: query.sessionId.trim() } : {}),
    ...(query.model?.trim() ? { model: query.model.trim() } : {})
  });
  // 多维消耗看板汇总与分组接口（全库维度，仅 master token 可访问）。
  app.get<{ Querystring: { from?: string; to?: string; agentId?: string; project?: string; sessionId?: string; model?: string } }>('/api/usage/summary', async request => {
    await usageBackfiller.sync();
    return runtime.getUsageSummary(parseUsageFilter(request.query));
  });
  app.get<{ Querystring: { groupBy?: string; from?: string; to?: string; agentId?: string; project?: string; sessionId?: string; model?: string; limit?: string } }>('/api/usage/breakdown', async request => {
    const rawGroup = (request.query.groupBy?.trim() || 'project') as 'project' | 'agent' | 'session' | 'model';
    if (!['project', 'agent', 'session', 'model'].includes(rawGroup)) {
      throw new RuntimeError('INVALID_GROUP_BY', 'groupBy 必须是 project、agent、session 或 model', 400);
    }
    const rawLimit = request.query.limit ? Number(request.query.limit) : undefined;
    const limit = rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.round(rawLimit)) : 50;
    await usageBackfiller.sync();
    return runtime.getUsageBreakdown(rawGroup, parseUsageFilter(request.query), limit);
  });
  // 单会话真实消耗与 TPS（挂在 /api/sessions/:id 下，会话级令牌可读本会话数据）。
  app.get<{ Params: { id: string } }>('/api/sessions/:id/usage', async request => {
    await usageBackfiller.sync();
    return runtime.getSessionUsage(request.params.id);
  });
  app.post('/api/agents/rescan', async () => {
    const discovered = options.discoverBuiltinAgents
      ? await options.discoverBuiltinAgents()
      : builtinAgents(process.cwd(), { refresh: true });
    return runtime.rescanBuiltinAgents(discovered);
  });
  app.post('/api/agents', async request => runtime.createAgent((request as { body: unknown }).body));
  app.put<{ Params: { id: string } }>('/api/agents/:id', async request => {
    const updated = await runtime.updateAgent(request.params.id, request.body);
    invalidateAgentModelsCache(request.params.id);
    return updated;
  });
  app.post<{ Params: { id: string }; Body: { model?: string } }>('/api/agents/:id/extra-models', async request => {
    const model = typeof request.body?.model === 'string' ? request.body.model : '';
    const updated = await runtime.addAgentExtraModel(request.params.id, model);
    invalidateAgentModelsCache(request.params.id);
    return updated;
  });
  app.delete<{ Params: { id: string } }>('/api/agents/:id', async request => runtime.deleteAgent(request.params.id));
  // 单独一个启用/停用入口：PUT /api/agents/:id 是「表单全量更新」，它有意忽略提交体里的
  // disabled（防止表单把人锁在外面），所以停用后没法靠它启回来。
  app.post<{ Params: { id: string }; Body: { disabled?: boolean } }>('/api/agents/:id/disabled', async request => {
    if (typeof request.body?.disabled !== 'boolean') throw new RuntimeError('INVALID_DISABLED', 'disabled 必须是布尔值', 400);
    return runtime.setAgentDisabled(request.params.id, request.body.disabled);
  });
  app.get<{ Params: { id: string }; Querystring: { model?: string; refresh?: string; sshHost?: string; engine?: string } }>('/api/agents/:id/models', async request => {
    const configured = (await runtime.listAgents()).find(item => item.id === request.params.id);
    if (!configured) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${request.params.id}`, 404);
    const agent = request.query.sshHost?.trim() ? remoteAgentFor(configured, request.query.sshHost.trim()) : configured;
    const rawEngine = request.query.engine?.trim().toLowerCase();
    const globalSettings = options.executionEngine ? await options.executionEngine.getSettings() : undefined;
    const effectiveEngine: ExecutionEngineId = request.query.sshHost?.trim()
      ? 'acpx'
      : resolveEffectiveEngine({
          sessionEngine: isExecutionEngineId(rawEngine) ? rawEngine : undefined,
          agentEngine: configured.engine,
          defaultEngine: globalSettings?.defaultEngine
        });
    const requestedModel = request.query.model?.trim() || undefined;
    const forceRefresh = request.query.refresh === '1' || request.query.refresh === 'true';
    const isRemote = Boolean(request.query.sshHost?.trim());
    const getActiveOptions = !isRemote && effectiveEngine !== 'herder'
      && typeof (runtime as { getActiveSessionConfigOptions?: (agentId: string, model?: string) => Promise<Array<Record<string, any>> | undefined> }).getActiveSessionConfigOptions === 'function'
      ? () => (runtime as { getActiveSessionConfigOptions: (agentId: string, model?: string) => Promise<Array<Record<string, any>> | undefined> }).getActiveSessionConfigOptions(agent.id, requestedModel)
      : undefined;
    return discoverAgentModels(
      agent,
      requestedModel,
      forceRefresh,
      effectiveEngine,
      getActiveOptions ? { getActiveConfigOptions: getActiveOptions } : undefined
    );
  });
  // 只读列举某个 Agent 自己记录的会话（ACP session/list），供导入面板选择；不落库、不建会话。
  app.get<{ Params: { id: string }; Querystring: { cursor?: string; cwd?: string; sshHost?: string } }>('/api/agents/:id/external-sessions', async request => {
    const configured = (await runtime.listAgents()).find(item => item.id === request.params.id);
    if (!configured) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${request.params.id}`, 404);
    const sshHost = request.query.sshHost?.trim();
    const agent = sshHost ? remoteAgentFor(configured, sshHost, request.query.cwd) : configured;
    const result = await listExternalSessions(agent, {
      ...(request.query.cursor ? { cursor: request.query.cursor } : {}),
      ...(request.query.cwd ? { filterCwd: request.query.cwd } : {}),
      excludeSessionIds: await collectAgentDockOwnedSessionIds(runtime),
      timeoutMs: 30_000
    });
    return { agentId: agent.id, agentName: agent.name, ...result };
  });
  app.get('/api/sessions', async () => runtime.listSessions());
  /**
   * 项目视图的持久化列表。`exists` 是展示层信息：导入过的目录可能被删除或移动，
   * 置顶项仍然留在列表里并带警告，而不是静默消失。会话启动时也会 ensure，
   * 所以历史工作目录即使没导入过也在这里。
   */
  app.get('/api/projects', async () => Promise.all((await runtime.listProjects()).map(async project => ({
    ...project,
    exists: await stat(project.cwd).then(info => info.isDirectory()).catch(() => false)
  }))));
  // 只登记项目路径，不执行命令；路径校验（绝对路径 / 存在 / 是目录 / 读写权限）在 runtime 内。
  app.post<{ Body: { path?: string } }>('/api/projects', async request => runtime.registerProject(request.body?.path));
  // 项目 id 含绝对路径，不适合放在 URL 里，统一用 body 传 cwd。
  app.patch<{ Body: { cwd?: string; pinned?: boolean } }>('/api/projects/pin', async request => {
    const cwd = typeof request.body?.cwd === 'string' ? request.body.cwd.trim() : '';
    if (!cwd) throw new RuntimeError('PROJECT_PATH_REQUIRED', '缺少项目路径', 400);
    if (typeof request.body?.pinned !== 'boolean') throw new RuntimeError('INVALID_PIN', 'pinned 必须是布尔值', 400);
    return runtime.setProjectPinned(cwd, request.body.pinned);
  });
  // 会话置顶只影响「时间」视图；项目置顶只影响「项目」视图，两套互不干扰。
  app.post<{ Params: { id: string }; Body: { pinned?: boolean } }>('/api/sessions/:id/pin', async request => {
    if (typeof request.body?.pinned !== 'boolean') throw new RuntimeError('INVALID_PIN', 'pinned 必须是布尔值', 400);
    return runtime.setSessionPinned(request.params.id, request.body.pinned);
  });
  // 只透传白名单字段：resumeSessionId / importTurns 只能由 /api/sessions/import 生成，
  // import、lark 来源由各自入口建会话，不能被普通建会话请求冒充。
  app.post<{ Body: { agentId: string; cwd?: string; engine?: string; model?: string; reasoningEffort?: string; systemPrompt?: string; source?: string; sourceId?: string; askUserQuestionEnabled?: boolean | null; outputPlugins?: Record<string, boolean | null>; deferStart?: boolean; initialPrompt?: string; clientMessageId?: string } }>('/api/sessions', async request => {
    const { agentId, cwd, engine, model, reasoningEffort, systemPrompt, source, sourceId, askUserQuestionEnabled, outputPlugins, deferStart, initialPrompt, clientMessageId: rawClientMessageId } = request.body ?? {};
    if (source === 'import' || source === 'lark') throw new RuntimeError('INVALID_SOURCE', `source=${source} 只能由对应入口创建`, 400);
    if (engine !== undefined && !isExecutionEngineId(engine)) {
      throw new RuntimeError('INVALID_EXECUTION_ENGINE', `不支持的执行引擎：${String(engine)}（仅支持 acpx 或 herder）`, 400);
    }
    if (askUserQuestionEnabled !== undefined && askUserQuestionEnabled !== null && typeof askUserQuestionEnabled !== 'boolean') {
      throw new RuntimeError('INVALID_ASK_USER_QUESTION_ENABLED', 'askUserQuestionEnabled 必须是布尔值或 null', 400);
    }
    if (deferStart !== undefined && typeof deferStart !== 'boolean') {
      throw new RuntimeError('INVALID_DEFER_START', 'deferStart 必须是布尔值', 400);
    }
    if (initialPrompt !== undefined && typeof initialPrompt !== 'string') {
      throw new RuntimeError('INVALID_PROMPT', 'initialPrompt 必须是字符串', 400);
    }
    if (outputPlugins !== undefined) {
      if (!outputPlugins || typeof outputPlugins !== 'object' || Array.isArray(outputPlugins)) {
        throw new RuntimeError('INVALID_OUTPUT_PLUGINS', 'outputPlugins 必须是插件 ID 到布尔值/null 的映射对象', 400);
      }
      for (const [key, value] of Object.entries(outputPlugins)) {
        if (!key.trim() || (value !== null && typeof value !== 'boolean')) {
          throw new RuntimeError('INVALID_OUTPUT_PLUGINS', `outputPlugins["${key}"] 必须是布尔值或 null`, 400);
        }
      }
    }
    const trimmedInitialPrompt = initialPrompt?.trim();
    const clientMessageId = typeof rawClientMessageId === 'string' && rawClientMessageId.trim().length > 0 && rawClientMessageId.trim().length <= 200
      ? rawClientMessageId.trim()
      : undefined;
    const createClaim = (request as { webClaim?: { kind: 'master' | 'session' } }).webClaim;
    const createRole: 'master' | 'session' = createClaim?.kind === 'session' ? 'session' : 'master';
    // 先展开文献（master 预检），避免 start 后因 422 留下孤儿会话；master 直接复用该结果。
    let expandedInitial: string | undefined;
    if (trimmedInitialPrompt) {
      expandedInitial = await expandPaperReadingAgentPrompt(paperReadingStore, 'preflight', 'master', trimmedInitialPrompt);
    }
    const session = await runtime.start({
      agentId,
      cwd,
      ...(engine !== undefined ? { engine } : {}),
      model,
      reasoningEffort,
      systemPrompt,
      source,
      sourceId,
      ...(askUserQuestionEnabled !== undefined ? { askUserQuestionEnabled } : {}),
      ...(outputPlugins !== undefined ? { outputPlugins } : {}),
      ...(deferStart !== undefined ? { deferStart } : {})
    });
    if (!trimmedInitialPrompt) return session;
    try {
      if (session.sshHost && hasPaperReadingTag(trimmedInitialPrompt)) {
        throw new RuntimeError('REMOTE_SESSION_UNSUPPORTED', `SSH 远端会话（${session.sshHost}）暂不支持本机文献引用`, 400);
      }
      // 分享角色需按真实 sessionId 再校验归属；master 复用预检展开，避免二次展开窗口丢文献。
      if (createRole === 'session') {
        expandedInitial = await expandPaperReadingAgentPrompt(paperReadingStore, session.id, 'session', trimmedInitialPrompt);
      }
    } catch (error) {
      await runtime.stop(session.id).catch(() => undefined);
      throw error;
    }
    const initialTask = clientMessageId || expandedInitial
      ? await runtime.dispatch(session.id, trimmedInitialPrompt, 'queue', expandedInitial ?? trimmedInitialPrompt, undefined, undefined, clientMessageId)
      : await runtime.dispatch(session.id, trimmedInitialPrompt, 'queue');
    const titled = typeof runtime.getSessionWithTitle === 'function'
      ? ((await runtime.getSessionWithTitle(session.id).catch(() => undefined)) ?? session)
      : session;
    const shareCreate = isSessionShareRequest(request as { webClaim?: { kind?: string } | null });
    return {
      ...titled,
      initialTask: shareCreate ? redactTaskForShare(initialTask) : initialTask
    };
  });
  // 导入一个外部 ACP 会话：接管上下文 +（可选）把外部历史回填成 AgentDock 轮次。
  // 与 /api/sessions 分开，是因为 full 模式要先读一次外部转录再建会话，失败要做成明确的导入错误。
  app.post<{ Body: { agentId: string; externalSessionId: string; cwd?: string; mode?: 'full' | 'session'; model?: string; reasoningEffort?: string; sshHost?: string } }>('/api/sessions/import', async request => {
    try {
      const agentId = request.body?.agentId?.trim();
      const externalSessionId = request.body?.externalSessionId?.trim();
      if (!agentId || !externalSessionId) throw new RuntimeError('INVALID_IMPORT', 'agentId 与 externalSessionId 必填', 400);
      const configuredAgent = (await runtime.listAgents()).find(item => item.id === agentId);
      if (!configuredAgent) throw new RuntimeError('AGENT_NOT_FOUND', `Unknown agent: ${agentId}`, 404);
      const sshHost = request.body.sshHost?.trim() || undefined;
      const requestedCwd = request.body.cwd?.trim() || configuredAgent.cwd;
      // Only a local import can expand `~` against this daemon's home directory.
      const cwd = requestedCwd && !sshHost ? expandHomePath(requestedCwd) : requestedCwd;
      // SSH commands run in a POSIX shell; local paths follow the daemon's OS.
      if (!cwd || !(sshHost ? posix.isAbsolute(cwd) : isAbsolute(cwd))) {
        throw new RuntimeError('INVALID_IMPORT', '导入需要绝对路径的工作目录', 400);
      }
      const agent = sshHost ? remoteAgentFor(configuredAgent, sshHost, cwd) : localAgentFor(configuredAgent);
      const mode = request.body.mode === 'session' ? 'session' : 'full';
      let importTurns: Awaited<ReturnType<typeof loadExternalSessionTranscript>>['turns'] | undefined;
      if (mode === 'full') {
        const transcript = await loadExternalSessionTranscript(agent, externalSessionId, cwd, { timeoutMs: 60_000 });
        if (!transcript.replayed) throw new RuntimeError('IMPORT_UNSUPPORTED', `Agent ${agent.name} 不支持读取历史（ACP session/load），无法完整导入`, 422);
        importTurns = transcript.turns;
      }
      const startInput = {
        agentId,
        cwd,
        ...(sshHost ? { sshHost } : {}),
        ...(request.body.model?.trim() ? { model: request.body.model.trim() } : {}),
        ...(request.body.reasoningEffort?.trim() ? { reasoningEffort: request.body.reasoningEffort.trim() } : {}),
        resumeSessionId: externalSessionId,
        source: 'import',
        sourceId: externalSessionId,
        ...(importTurns?.length ? { importTurns } : {})
      };
      // 读历史的临时连接释放 writer 锁可能有延迟（尤其 Codex）：只要报 active writer，
      // 短暂退避重试几次，避免把「几秒后就能成功」的情况直接判成失败。
      for (let attempt = 1; ; attempt++) {
        try {
          return await runtime.start(startInput);
        } catch (error) {
          const detail = describeAcpError(error);
          if (attempt < 3 && /active writer/i.test(detail)) { await new Promise(resolve => setTimeout(resolve, 1_200)); continue; }
          throw error;
        }
      }
    } catch (error) {
      // 4xx 的显式错误（缺参、Agent 不存在、不支持）原样抛出；其余（ACP/JSON-RPC 报错）翻成人话，
      // 否则前端只能看到 JSON-RPC 顶层的 "Internal error"，真正的原因在 error.data.details 里。
      if (error instanceof RuntimeError && error.statusCode < 500) throw error;
      const detail = describeAcpError(error);
      const friendly = /already has an active writer/i.test(detail)
        ? '该会话正在被其他客户端或进程使用（active writer），请先关闭占用它的 Codex/Agent 窗口或进程，再重试导入。'
        : detail;
      throw new RuntimeError('IMPORT_FAILED', friendly, 422);
    }
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => (await runtime.getSessionWithTitle(request.params.id)) ?? reply.code(404).send({ error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' } }));
  app.get<{ Params: { id: string } }>('/api/sessions/:id/record', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) return reply.code(404).send({ error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' } });
    // events 必须有界：这里是「完整记录」档，但历史会话事件可达百万行、几百 MB，全量读会
    // 把 daemon 拖进 OOM（.all() 物化 + 逐行 JSON.parse）。只回最近一页，并用 eventTotal
    // 明说总数——静默截断会让用户拿这份记录去对账时得出错误结论。
    const [tasks, events, eventTotal] = await Promise.all([
      runtime.getTasks(session.id),
      runtime.getRecentEvents(session.id, RECORD_EVENT_LIMIT),
      runtime.countEvents(session.id)
    ]);
    const share = isSessionShareRequest(request as { webClaim?: { kind?: string } | null });
    return {
      session,
      tasks: share ? tasks.map(redactTaskForShare) : tasks,
      events: share ? events.map(event => redactEventForShare(event)) : events,
      eventTotal,
      eventsTruncated: eventTotal > events.length
    };
  });
  app.post<{ Params: { id: string }; Body: { prompt: string; mode?: 'queue' | 'interrupt'; origin?: string; clientMessageId?: string } }>('/api/sessions/:id/send', async (request, reply) => {
    const prompt = request.body?.prompt?.trim();
    const mode = request.body?.mode ?? 'queue';
    if (!prompt) throw new RuntimeError('INVALID_PROMPT', 'Prompt must not be empty', 400);
    if (mode !== 'queue' && mode !== 'interrupt') throw new RuntimeError('INVALID_SEND_MODE', `Unknown send mode: ${String(mode)}`, 400);
    const origin = typeof request.body?.origin === 'string' && request.body.origin.trim() ? request.body.origin.trim() : undefined;
    const assistantSendGuard = options.assistant
      ? await options.assistant.prepareAssistantSessionSend(request.params.id, prompt, origin)
      : undefined;
    // 客户端每次「用户按下发送」生成一次，网络重放/超时重试会原样带回：服务端据此返回同一个 task。
    const rawClientMessageId = request.body?.clientMessageId;
    const clientMessageId = typeof rawClientMessageId === 'string' && rawClientMessageId.trim().length > 0 && rawClientMessageId.trim().length <= 200 ? rawClientMessageId.trim() : undefined;
    const claim = (request as { webClaim?: { kind: 'master' | 'session' } }).webClaim;
    const role: 'master' | 'session' = claim?.kind === 'session' ? 'session' : 'master';
    const share = isSessionShareRequest(request as { webClaim?: { kind?: string } | null });
    // 幂等重放：先返回已入队任务，避免文献副本已丢时 expand 422 挡住重放。
    if (clientMessageId && typeof runtime.peekRecentSendByClientMessageId === 'function') {
      const replay = await runtime.peekRecentSendByClientMessageId(request.params.id, clientMessageId);
      if (replay) {
        assistantSendGuard?.onDispatched?.();
        return reply.code(202).send({ accepted: true, task: share ? redactTaskForShare(replay) : replay });
      }
    }
    let targetSshHost: string | undefined;
    if (hasPaperReadingTag(prompt) && typeof runtime.getSession === 'function') {
      targetSshHost = (await runtime.getSession(request.params.id))?.sshHost;
    }
    const expandedAgentPrompt = await expandPaperReadingAgentPrompt(
      paperReadingStore,
      request.params.id,
      role,
      prompt,
      targetSshHost ? { sshHost: targetSshHost } : undefined
    );
    // 不带 origin / clientMessageId / paperId 展开时保持原来的三参调用：既避免无谓地把 prompt 复制成
    // agentPrompt，也让既有调用方/测试看到的 dispatch 形态不变。
    const task = origin || clientMessageId || expandedAgentPrompt
      ? await runtime.dispatch(request.params.id, prompt, mode, expandedAgentPrompt ?? prompt, undefined, origin, clientMessageId)
      : await runtime.dispatch(request.params.id, prompt, mode);
    assistantSendGuard?.onDispatched?.();
    return reply.code(202).send({ accepted: true, task: share ? redactTaskForShare(task) : task });
  });
  // 会话名单独一条路由，不并进 /config：那个的语义是「真的去调 agent 切运行时配置」，
  // 改名字是纯本地元数据，混在一起会让「切模型失败」和「改名失败」共用同一套错误路径。
  // 空串/null = 恢复自动命名（回落到 Agent 名 / 首条 prompt 摘要），不是存一个空标题。
  app.patch<{ Params: { id: string }; Body: { title?: string | null } }>('/api/sessions/:id/title', async request => runtime.setSessionTitle(request.params.id, request.body?.title ?? null));
  app.get<{ Params: { id: string }; Querystring: { probe?: string } }>('/api/sessions/:id/fast-mode', async request => {
    const probe = request.query?.probe === '1' || request.query?.probe === 'true';
    return runtime.getFastModeStatus(request.params.id, { probe });
  });
  app.patch<{ Params: { id: string }; Body: { model?: string; reasoningEffort?: string; fastMode?: boolean; askUserQuestionEnabled?: boolean | null; outputPlugins?: Record<string, boolean | null> } }>('/api/sessions/:id/config', async (request, reply) => {
    const model = request.body?.model?.trim();
    const reasoningEffort = request.body?.reasoningEffort?.trim();
    const hasFastMode = request.body !== undefined
      && Object.prototype.hasOwnProperty.call(request.body, 'fastMode')
      && request.body.fastMode !== undefined;
    if (hasFastMode && typeof request.body.fastMode !== 'boolean') {
      throw new RuntimeError('INVALID_SESSION_CONFIG', 'fastMode must be a boolean', 400);
    }
    const hasAskOverride = request.body !== undefined
      && Object.prototype.hasOwnProperty.call(request.body, 'askUserQuestionEnabled')
      && request.body.askUserQuestionEnabled !== undefined;
    const hasOutputPluginsOverride = request.body !== undefined
      && Object.prototype.hasOwnProperty.call(request.body, 'outputPlugins')
      && request.body.outputPlugins !== undefined;
    if (hasAskOverride && request.body.askUserQuestionEnabled !== null && typeof request.body.askUserQuestionEnabled !== 'boolean') {
      throw new RuntimeError('INVALID_SESSION_CONFIG', 'askUserQuestionEnabled must be boolean or null', 400);
    }
    if (hasOutputPluginsOverride) {
      const patch = request.body.outputPlugins;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length === 0) {
        throw new RuntimeError('INVALID_SESSION_CONFIG', 'outputPlugins must be a non-empty object mapping pluginId to boolean or null', 400);
      }
      for (const [key, value] of Object.entries(patch)) {
        if (!key.trim() || (value !== null && typeof value !== 'boolean')) {
          throw new RuntimeError('INVALID_SESSION_CONFIG', `outputPlugins["${key}"] must be boolean or null`, 400);
        }
      }
    }
    if (!model && !reasoningEffort && !hasFastMode && !hasAskOverride && !hasOutputPluginsOverride) {
      throw new RuntimeError('INVALID_SESSION_CONFIG', 'Model, reasoning effort, fastMode, outputPlugins, or askUserQuestionEnabled is required', 400);
    }
    let updated: Awaited<ReturnType<AgentDockRuntime['setModel']>> | undefined;
    let sessionRebuilt = false;
    if (model) {
      try {
        updated = await runtime.setModel(request.params.id, model);
        sessionRebuilt = typeof (runtime as { consumeLastModelSwitchRebuilt?: (id: string) => boolean }).consumeLastModelSwitchRebuilt === 'function'
          ? (runtime as { consumeLastModelSwitchRebuilt: (id: string) => boolean }).consumeLastModelSwitchRebuilt(request.params.id)
          : false;
      } catch (error) {
        const enriched = error as RuntimeError & { configOptions?: Array<Record<string, any>> };
        if (error instanceof RuntimeError && Array.isArray(enriched.configOptions) && enriched.configOptions.length) {
          let discoveredModels: ReturnType<typeof seedAgentModelsCache>;
          const currentSession = typeof runtime.getSession === 'function'
            ? await runtime.getSession(request.params.id).catch(() => undefined)
            : undefined;
          if (currentSession && !currentSession.sshHost && typeof runtime.listAgents === 'function') {
            const agents = await runtime.listAgents(true).catch(() => []);
            const agent = agents.find(item => item.id === currentSession.agentId);
            if (agent) {
              const extFp = await computeAgentExternalConfigFingerprint(agent).catch(() => undefined);
              discoveredModels = seedAgentModelsCache(agent, currentSession.model, enriched.configOptions, Date.now(), extFp);
            }
          }
          return reply.code(error.statusCode).send({
            error: { code: error.code, message: error.message },
            ...(discoveredModels ? { discoveredModels } : {})
          });
        }
        throw error;
      }
    }
    if (reasoningEffort) {
      updated = await runtime.setReasoningEffort(request.params.id, reasoningEffort);
    }
    if (hasFastMode) {
      updated = await runtime.setFastMode(request.params.id, request.body.fastMode!);
    }
    if (hasOutputPluginsOverride) {
      updated = await runtime.setOutputPlugins(request.params.id, request.body.outputPlugins!);
    }
    if (hasAskOverride) {
      updated = await runtime.setAskUserQuestionEnabled(request.params.id, request.body.askUserQuestionEnabled ?? null);
    }
    // 活跃 ACP 连接切完模型/思考深度后，直接用适配器内存里的最新 configOptions 回填服务端缓存
    // 并随响应带回，省去前端二次往返触发慢速 oneshot 模型探测。
    // 仅切换 askUserQuestionEnabled 时跳过，绝不触碰模型探测或 CLI 进程。
    if ((model || reasoningEffort) && updated && !updated.sshHost) {
      const configOptions = typeof (runtime as { getSessionConfigOptions?: (id: string) => Array<Record<string, any>> | undefined }).getSessionConfigOptions === 'function'
        ? (runtime as { getSessionConfigOptions: (id: string) => Array<Record<string, any>> | undefined }).getSessionConfigOptions(request.params.id)
        : undefined;
      if (configOptions?.length && typeof runtime.listAgents === 'function') {
        const agents = await runtime.listAgents(true).catch(() => []);
        const agent = agents.find(item => item.id === updated.agentId);
        const extFp = agent ? await computeAgentExternalConfigFingerprint(agent).catch(() => undefined) : undefined;
        const discoveredModels = agent ? seedAgentModelsCache(agent, updated.model, configOptions, Date.now(), extFp) : undefined;
        if (discoveredModels || sessionRebuilt) {
          return {
            ...updated,
            ...(discoveredModels ? { discoveredModels } : {}),
            ...(sessionRebuilt ? { sessionRebuilt: true } : {})
          };
        }
      }
    }
    if (sessionRebuilt && updated) return { ...updated, sessionRebuilt: true };
    return updated;
  });
  app.delete<{ Params: { id: string; taskId: string } }>('/api/sessions/:id/queue/:taskId', async request => {
    const cancelled = await runtime.cancelQueued(request.params.id, request.params.taskId);
    if (cancelled && options.outputPlugins) {
      await options.outputPlugins.revokeSubmittedInteractionByTask(request.params.id, cancelled).catch(() => undefined);
    }
    if (!cancelled) return cancelled;
    return isSessionShareRequest(request as { webClaim?: { kind?: string } | null })
      ? redactTaskForShare(cancelled)
      : cancelled;
  });
  app.patch<{ Params: { id: string; taskId: string }; Body: { prompt: string } }>('/api/sessions/:id/queue/:taskId', async request => {
    const prompt = request.body?.prompt?.trim();
    if (!prompt) throw new RuntimeError('INVALID_PROMPT', 'Prompt must not be empty', 400);
    const task = await runtime.updateQueued(request.params.id, request.params.taskId, prompt);
    return isSessionShareRequest(request as { webClaim?: { kind?: string } | null })
      ? redactTaskForShare(task)
      : task;
  });
  app.post<{ Params: { id: string; taskId: string }; Body?: { mode?: SteerQueuedMode; fallbackToInterrupt?: boolean } }>('/api/sessions/:id/queue/:taskId/steer', async request => {
    const body = request.body;
    const share = isSessionShareRequest(request as { webClaim?: { kind?: string } | null });
    if (body && typeof body === 'object' && (body.mode !== undefined || body.fallbackToInterrupt !== undefined)) {
      if (body.mode !== undefined && !(steerQueuedModes as readonly string[]).includes(body.mode)) {
        throw new RuntimeError('INVALID_STEER_MODE', `Invalid steer mode: ${String(body.mode)}`, 400);
      }
      const steerOptions: SteerQueuedOptions = {
        ...(body.mode ? { mode: body.mode } : {}),
        ...(typeof body.fallbackToInterrupt === 'boolean' ? { fallbackToInterrupt: body.fallbackToInterrupt } : {})
      };
      const steered = await runtime.steerQueued(request.params.id, request.params.taskId, steerOptions);
      return share ? redactTaskForShare(steered) : steered;
    }
    const steered = await runtime.steerQueued(request.params.id, request.params.taskId);
    return share ? redactTaskForShare(steered) : steered;
  });
  for (const action of ['interrupt', 'pause', 'resume', 'stop', 'restart'] as const) {
    app.post<{ Params: { id: string } }>(`/api/sessions/:id/${action}`, async request => { const result = await runtime[action](request.params.id); return result ?? { ok: true }; });
  }
  // 当前主会话不允许直接归档：只打 archivedAt 会让主会话指针停在只读会话上，
  // 之后既不能对话也不能交接。判定在 AssistantService，前端另有引导提示。
  app.post<{ Params: { id: string } }>('/api/sessions/:id/archive', async request => {
    await options.assistant?.assertSessionArchivable(request.params.id);
    return runtime.archive(request.params.id);
  });
  app.post<{ Params: { id: string; permissionId: string }; Body: { approved: boolean } }>('/api/sessions/:id/permissions/:permissionId', async request => runtime.resolvePermission(request.params.id, request.params.permissionId, request.body.approved));
  app.get<{ Params: { id: string }; Querystring: { after?: string; before?: string; compact?: string; limit?: string } }>('/api/sessions/:id/events', async (request, reply) => {
    if (request.query.limit !== undefined) {
      const limit = Number(request.query.limit);
      const before = request.query.before === undefined ? undefined : Number(request.query.before);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500 || (before !== undefined && (!Number.isInteger(before) || before < 1))) {
        throw new RuntimeError('INVALID_EVENT_PAGE', 'Invalid event page', 400);
      }
      const recent = await runtime.getRecentEvents(request.params.id, limit, before);
      return isSessionShareRequest(request as { webClaim?: { kind?: string } | null })
        ? recent.map(event => redactEventForShare(event))
        : recent;
    }
    if (request.query.compact === 'thinking') {
      const compacted = await runtime.getCompactedEvents(request.params.id, Number(request.query.after ?? 0));
      return isSessionShareRequest(request as { webClaim?: { kind?: string } | null })
        ? compacted.map(event => redactEventForShare(event))
        : compacted;
    }
    // 原始事件回放不给 limit：调用方要的就是完整历史，截断即功能回归，所以改成流式写出
    // （响应体与原来逐字节相同，服务端不再持有整份）。合并分支仍走内存——合并结果小一个量级
    // （实测最重会话 235 MB → 29.8 MB），且它的体积由主时间线首屏决定，属于另一件事。
    reply.type('application/json');
    const after = Number(request.query.after ?? 0);
    // 有界返回：先钉住快照上界。这是有限 JSON 响应，不能像 SSE 那样一直追新事件，
    // 否则活跃会话上新行不断，响应永远写不完。
    const through = await runtime.maxEventSequence(request.params.id);
    const share = isSessionShareRequest(request as { webClaim?: { kind?: string } | null });
    return jsonArrayStream(redactShareEvents(pagedEvents((cursor, limit) => runtime.getEventPage(request.params.id, cursor, limit), after, through), share));
  });
  // 导入会话从外部 Agent 同步新轮次。Codex 桌面端等仍开着该线程时会报 active writer，翻成可操作的提示。
  app.post<{ Params: { id: string } }>('/api/sessions/:id/sync-external', async request => {
    try {
      // 上一次读历史的临时连接释放 writer 锁约需 1 秒：连点两次时短暂退避重试，而不是报「外部占用」。
      const load = async (agent: AgentConfig, session: Session) => {
        const effective = session.sshHost ? remoteAgentFor(agent, session.sshHost, session.cwd) : localAgentFor(agent);
        for (let attempt = 1; ; attempt++) {
          try { return await loadExternalSessionTranscript(effective, session.sourceId!, session.cwd, { timeoutMs: 60_000 }); }
          catch (error) {
            if (attempt < 3 && /active writer/i.test(describeAcpError(error))) { await new Promise(resolve => setTimeout(resolve, 1_200)); continue; }
            throw error;
          }
        }
      };
      return await runtime.syncImportedSession(request.params.id, load);
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      const detail = describeAcpError(error);
      if (/active writer/i.test(detail)) throw new RuntimeError('EXTERNAL_SESSION_LOCKED', '外部 Agent 正占用该会话（如 Codex 桌面端还开着这个线程），关掉后再同步', 409);
      throw new RuntimeError('SYNC_FAILED', `同步外部会话失败：${detail}`, 502);
    }
  });
  app.get<{ Params: { id: string } }>('/api/sessions/:id/tasks', async request => {
    const tasks = await runtime.getTasks(request.params.id);
    return isSessionShareRequest(request as { webClaim?: { kind?: string } | null })
      ? tasks.map(redactTaskForShare)
      : tasks;
  });
  // 轮次锚点图：只回每轮的边界与过程条数，不回事件体。轨迹面板整个生命周期只请求一次——
  // 锚点扫描要读该会话的全部 text 事件，重会话实测 184 ms，不能按轮算。
  app.get<{ Params: { id: string } }>('/api/sessions/:id/turns', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) return reply.code(404).send({ error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' } });
    return { turns: await runtime.getTurns(session.id) };
  });
  // 单轮事件体：有界 + 已合并分片（含正文），给面板「按需拉思考与工具调用」用。
  // 客户端已经握着 /turns 的边界时会带上 after/before，从而跳过一次锚点扫描；
  // 不带也能用，服务端自己算边界。
  app.get<{ Params: { id: string; taskId: string }; Querystring: { after?: string; before?: string; limit?: string } }>('/api/sessions/:id/turns/:taskId/events', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) return reply.code(404).send({ error: { code: 'SESSION_NOT_FOUND', message: 'Session not found' } });
    const limit = request.query.limit === undefined ? TURN_EVENT_ROW_LIMIT : Number(request.query.limit);
    const givenAfter = request.query.after === undefined ? undefined : Number(request.query.after);
    const givenBefore = request.query.before === undefined ? undefined : Number(request.query.before);
    const badNumber = (value: number | undefined) => value !== undefined && (!Number.isInteger(value) || value < 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > TURN_EVENT_ROW_LIMIT || badNumber(givenAfter) || badNumber(givenBefore)) {
      throw new RuntimeError('INVALID_TURN_EVENT_PAGE', 'Invalid turn event page', 400);
    }
    let after = givenAfter;
    let before = givenBefore;
    if (after === undefined || before === undefined || before <= after) {
      const turn = (await runtime.getTurns(session.id)).find(item => item.taskId === request.params.taskId);
      if (!turn) return reply.code(404).send({ error: { code: 'TURN_NOT_FOUND', message: 'Turn not found' } });
      after = turn.startSequence;
      before = turn.endSequence;
    }
    const events = await runtime.getTurnEvents(session.id, { after, before, limit, maxBytes: TURN_EVENT_BYTE_LIMIT });
    const visibleEvents = isSessionShareRequest(request as { webClaim?: { kind?: string } | null })
      ? events.map(event => redactEventForShare(event))
      : events;
    // 序号在窗口内唯一，所以「最后一条的序号 < before - 1」就说明后面还有行没取。
    // 事件是分片推的，LIMIT 截在原始行上，这里必须把「只给了这一段」说出来。
    const lastSequence = events.at(-1)?.sequence;
    return { taskId: request.params.taskId, after, before, events: visibleEvents, nextAfter: lastSequence ?? after, truncated: lastSequence !== undefined && lastSequence < before - 1 };
  });
  app.get<{
    Params: { id: string };
    Querystring: { format?: string; scope?: string; taskId?: string; lang?: string; download?: string; redact?: string; redactRules?: string };
  }>('/api/sessions/:id/trace/export', async (request, reply) => {
    const rawFormat = request.query.format;
    const format = rawFormat === undefined || rawFormat === ''
      ? 'md'
      : normalizeTraceExportFormat(rawFormat);
    if (!format) {
      throw new RuntimeError('INVALID_EXPORT_FORMAT', `Unsupported export format: ${String(rawFormat)} (expected md or json)`, 400);
    }
    const rawScope = request.query.scope;
    const taskId = request.query.taskId?.trim() || undefined;
    const scope = rawScope === undefined || rawScope === ''
      ? (taskId ? 'task' : 'session')
      : normalizeTraceExportScope(rawScope);
    if (!scope) {
      throw new RuntimeError('INVALID_EXPORT_SCOPE', `Unsupported export scope: ${String(rawScope)} (expected session or task)`, 400);
    }
    if (scope === 'task' && !taskId) {
      throw new RuntimeError('TASK_ID_REQUIRED', 'taskId is required when scope=task', 400);
    }
    const rawLang = request.query.lang;
    const lang = rawLang === undefined || rawLang === ''
      ? (normalizeTraceExportLang(getActiveServerLocale()) ?? 'zh')
      : normalizeTraceExportLang(rawLang);
    if (!lang) {
      throw new RuntimeError('INVALID_EXPORT_LANG', `Unsupported export language: ${String(rawLang)} (expected zh or en)`, 400);
    }
    const share = isSessionShareRequest(request as { webClaim?: { kind?: string } | null });
    const rawRedact = request.query.redact;
    let redact: boolean | undefined;
    if (rawRedact !== undefined && rawRedact !== '') {
      redact = normalizeTraceExportRedact(rawRedact);
      if (redact === undefined) {
        throw new RuntimeError('INVALID_EXPORT_REDACT', `Unsupported redact value: ${String(rawRedact)} (expected true or false)`, 400);
      }
    }
    // 分享令牌不得关掉脱敏或缩窄脱敏规则：必须始终使用完整脱敏策略。
    if (share && redact === false) {
      throw new RuntimeError('SHARE_REDACT_REQUIRED', '分享链接导出必须启用完整脱敏规则', 403);
    }
    const rawRedactRules = request.query.redactRules;
    let redactRules: TraceRedactionRuleId[] | undefined;
    if (rawRedactRules !== undefined) {
      redactRules = normalizeTraceExportRedactRules(rawRedactRules);
      if (redactRules === undefined) {
        throw new RuntimeError(
          'INVALID_REDACT_RULES',
          `Unsupported redactRules value: ${String(rawRedactRules)} (expected comma-separated list of tokens, headers, urls, fields, all, or none)`,
          400
        );
      }
      if (share && redactRules.length < TRACE_REDACTION_RULE_IDS.length) {
        throw new RuntimeError('SHARE_REDACT_REQUIRED', '分享链接导出必须启用完整脱敏规则', 403);
      }
    }
    const effectiveRedact = share ? true : redact;
    const effectiveRedactRules = share ? [...TRACE_REDACTION_RULE_IDS] : redactRules;
    const baseDataSource = createRuntimeTraceDataSource(runtime, {
      config: options.config ?? options.lark?.config
    });
    // 分享投影与 token 脱敏正交：即便默认 redact=true，trace redactor 也不会裁掉 [文件] 绝对路径。
    const dataSource = share
      ? {
          ...baseDataSource,
          getTasks: async (sessionId: string) => (await baseDataSource.getTasks(sessionId)).map(redactTaskForShare),
          getEventPage: async (sessionId: string, after: number, limit: number) =>
            (await baseDataSource.getEventPage(sessionId, after, limit)).map(event => redactEventForShare(event))
        }
      : baseDataSource;
    const prepared = await prepareTraceExport(dataSource, {
      sessionId: request.params.id,
      scope,
      ...(scope === 'task' && taskId ? { taskId } : {}),
      format,
      lang,
      ...(effectiveRedact !== undefined ? { redact: effectiveRedact } : {}),
      ...(effectiveRedactRules !== undefined ? { redactRules: effectiveRedactRules } : {})
    });
    const inline = request.query.download === '0' || request.query.download === 'false';
    reply.header('Content-Type', prepared.contentType);
    reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${prepared.filename}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'no-store');
    reply.header('X-AgentDock-Trace-Schema', prepared.schemaVersion);
    reply.header('X-AgentDock-Trace-Redacted', String(prepared.metadata.redacted));
    return reply.send(Readable.from(prepared.stream()));
  });
  await registerFsRoutes(app, runtime);
  await registerPaperReadingRoutes(app, runtime, { store: paperReadingStore, llmService: options.llm?.service, streams });
  await registerLlmRoutes(app, options.llm, streams);
  if (options.sideChatConfig) registerSideChatConfigRoutes(app, options.sideChatConfig);
  if (options.outputPlugins) registerOutputPluginRoutes(app, options.outputPlugins);
  if (options.askUserQuestion) registerAskUserQuestionRoutes(app, options.askUserQuestion);
  if (options.notifications) registerNotificationRoutes(app, options.notifications, streams);
  if (options.boards) registerBoardRoutes(app, options.boards, streams);
  if (options.themes) registerThemeRoutes(app, options.themes, streams);
  registerGlobalEventsStreamRoute(app, {
    notifications: options.notifications,
    themes: options.themes,
    locale: options.system?.locale
  }, streams);

  const mimeToExt: Record<string, string> = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
    'image/bmp': '.bmp', 'image/svg+xml': '.svg',
    'application/pdf': '.pdf', 'text/plain': '.txt', 'text/csv': '.csv',
    'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.ms-excel': '.xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'application/vnd.ms-powerpoint': '.ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
    'application/zip': '.zip', 'application/x-tar': '.tar', 'application/gzip': '.gz',
    'application/json': '.json', 'application/javascript': '.js', 'text/html': '.html', 'text/css': '.css',
    'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-msvideo': '.avi',
    'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg', 'audio/flac': '.flac',
    'application/octet-stream': ''
  };
  const globalUploadRoot = join(homedir(), '.agentdock', 'uploads');
  // 上传文件此前只写不删，随使用无上限增长（尤其是粘贴截图、拖入视频）。
  // Agent 只在收到消息的那一轮需要读它，因此按 mtime 做 TTL 回收即可；
  // 保留 7 天足以覆盖「回看历史会话里的图片」，同时避免磁盘被无声占满。
  const uploadTtlMs = 7 * 24 * 60 * 60_000;
  const collectExpiredUploads = async (now = Date.now()) => {
    let removedFiles = 0;
    let sessionDirs: string[];
    try { sessionDirs = await readdir(globalUploadRoot); }
    catch { return { removedFiles }; }
    for (const sessionDir of sessionDirs) {
      const directory = join(globalUploadRoot, sessionDir);
      let names: string[];
      try { names = await readdir(directory); }
      catch { continue; }
      for (const name of names) {
        const filePath = join(directory, name);
        try {
          const info = await stat(filePath);
          if (!info.isFile() || now - info.mtimeMs <= uploadTtlMs) continue;
          await rm(filePath, { force: true });
          removedFiles++;
        } catch { /* 文件可能已被并发删除或不可读，跳过即可。 */ }
      }
      // 目录空了顺手删掉，避免留下大量空会话目录。
      try { if (!(await readdir(directory)).length) await rm(directory, { recursive: true, force: true }); }
      catch { /* best-effort */ }
    }
    return { removedFiles };
  };
  // 启动时清一次 + 每天一次；unref 避免拖住进程退出。
  void collectExpiredUploads().catch(() => undefined);
  const uploadGcTimer = setInterval(() => void collectExpiredUploads().catch(() => undefined), 24 * 60 * 60_000);
  uploadGcTimer.unref();
  app.addHook('onClose', async () => clearInterval(uploadGcTimer));
  // 未知 content-type 或通用二进制流（application/octet-stream）按原始文件名扩展名兜底；
  // 浏览器上传 .vsix / .jsonc 时常报 application/octet-stream、application/zip 或 text/plain，
  // 优先保留 .vsix / .jsonc 扩展名，确保会话中传给 Agent 的本地文件路径可直接被 `agent-dock theme import-vscode` 识别。
  const preservedUploadExts = new Set(['.vsix', '.jsonc']);
  const extFromContentType = (contentType: string, fallbackName?: string) => {
    const suffix = fallbackName ? extname(fallbackName).toLowerCase() : '';
    const safeSuffix = /^\.[a-z0-9]{1,8}$/.test(suffix) ? suffix : '';
    if (safeSuffix && preservedUploadExts.has(safeSuffix)) return safeSuffix;
    if (contentType === 'application/octet-stream' && safeSuffix) return safeSuffix;
    const known = mimeToExt[contentType];
    if (known !== undefined) return known;
    return safeSuffix;
  };

  const uploadNamesLocks = new Map<string, Promise<unknown>>();
  const withUploadNamesLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const previous = uploadNamesLocks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    const tracked = next.finally(() => {
      if (uploadNamesLocks.get(key) === tracked) uploadNamesLocks.delete(key);
    });
    tracked.catch(() => undefined);
    uploadNamesLocks.set(key, tracked);
    return next;
  };

  app.post<{ Params: { id: string } }>('/api/sessions/:id/uploads', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const contentType = (request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (!contentType) throw new RuntimeError('INVALID_UPLOAD', '缺少 Content-Type，无法识别上传文件类型', 400);
    const buffer = request.body;
    // parser 已放开为任意类型，因此这里必须自己确认拿到的是原始字节。
    if (!Buffer.isBuffer(buffer)) {
      throw new RuntimeError('INVALID_UPLOAD', `无法读取 ${contentType} 的原始内容，请以二进制方式上传`, 415);
    }
    if (buffer.length === 0) throw new RuntimeError('INVALID_UPLOAD', '上传内容为空', 400);
    if (buffer.length > 50 * 1024 * 1024) throw new RuntimeError('INVALID_UPLOAD', '文件过大（最大 50MB）', 400);
    const headerName = request.headers['x-upload-filename'];
    const rawName = Array.isArray(headerName) ? headerName[0] : headerName;
    // 客户端以 encodeURIComponent 发送（头部不能携带非 ASCII）；解码失败时忽略该提示。
    let originalName: string | undefined;
    try { originalName = rawName ? decodeURIComponent(rawName) : undefined; } catch { originalName = rawName; }
    const ext = extFromContentType(contentType, originalName);
    const uploadDir = join(globalUploadRoot, session.id);
    await mkdir(uploadDir, { recursive: true });
    const filename = `${Date.now()}-${randomBytes(6).toString('hex')}${ext}`;
    const filePath = join(uploadDir, filename);
    await writeFile(filePath, buffer);
    if (originalName) {
      const namesPath = join(uploadDir, '.upload-names.json');
      const displayName = originalName;
      // 同一会话并发上传多个文件时按 uploadDir 串行 read-modify-write，并以临时文件 rename 原子替换，
      // 避免互相覆盖丢失文件名或写出半截 JSON。
      try {
        await withUploadNamesLock(uploadDir, async () => {
          let map: Record<string, string> = {};
          try {
            const parsed = JSON.parse(await readFile(namesPath, 'utf8')) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) map = parsed as Record<string, string>;
          } catch { /* 文件不存在或已损坏：从空表重建 */ }
          map[filename] = displayName;
          await writeJsonAtomic(namesPath, map);
        });
      } catch { /* non-fatal: upload itself already succeeded */ }
    }
    return reply.code(201).send({
      path: filePath,
      url: `/api/sessions/${session.id}/uploads/${filename}`,
      filename,
      ...(originalName ? { originalName } : {})
    });
  });
  app.get<{ Params: { id: string; filename: string } }>('/api/sessions/:id/uploads/:filename', async (request, reply) => {
    const session = await runtime.getSession(request.params.id);
    if (!session) throw new RuntimeError('SESSION_NOT_FOUND', 'Session not found', 404);
    const filename = request.params.filename;
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      throw new RuntimeError('INVALID_UPLOAD', 'Invalid filename', 400);
    }
    const filePath = join(globalUploadRoot, session.id, filename);
    const ext = extname(filename).toLowerCase();
    let data: Buffer;
    try {
      data = await readFile(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new RuntimeError('UPLOAD_NOT_FOUND', 'Upload not found', 404);
      }
      throw error;
    }
    reply.header('Content-Type', contentTypes[ext] ?? 'application/octet-stream');
    reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    // 上传内容来自外部（用户粘贴/拖拽的任意文件），不能让浏览器直接执行：
    // attachment 让直接导航变成下载；nosniff 阻止 MIME 嗅探。<img> 等子资源预览不受影响。
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    if (ext === '.svg') reply.header('Content-Security-Policy', 'sandbox');
    return reply.send(data);
  });

  app.get<{ Params: { id: string }; Querystring: { after?: string } }>('/api/sessions/:id/stream', async (request, reply) => {
    const fromHeader = request.headers['last-event-id'];
    const queryAfter = Number(request.query.after ?? 0);
    const headerAfter = Number((Array.isArray(fromHeader) ? fromHeader[0] : fromHeader) ?? 0);
    const after = Math.max(queryAfter, headerAfter);
    const stream = openSseStream({ request, reply, streams });
    if (stream.isClosed()) return;
    let lastSequence = after;
    const share = isSessionShareRequest(request as { webClaim?: { kind?: string } | null });
    const write = (event: any) => {
      const payload = share ? redactEventForShare(event) : event;
      if (typeof payload?.sequence === 'number') {
        if (payload.sequence <= lastSequence) return true;
        lastSequence = payload.sequence;
      }
      return stream.write(`id: ${payload.sequence}\nevent: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    // 回放历史：逐行迭代 + 尊重背压。以前是 getEvents 先把整段历史物化成对象再逐条 write，
    // 实测 145 万行 / 235 MB 的会话能直接把 daemon 拖到 OOM；写不动 socket 还继续全速生产，
    // 内存只是从「解析后的对象」挪到「待发送的字符串」，一样会炸。
    // 先订阅再回放，回放期间实时事件先暂存，回放完按 sequence 去重补发：
    // 消除「最后一页回放结束 → subscribe」间隙漏掉 task/status 事件的窗口，同时在回放期间断连也能立即清理。
    let replaying = true;
    const buffered: any[] = [];
    const unsubscribe = runtime.subscribe(request.params.id, event => {
      if (stream.isClosed()) return;
      if (replaying) {
        buffered.push(event);
        return;
      }
      write(event);
    });
    const unsubscribeRecovery = options.taskRecovery?.onChange(record => {
      if (record.sessionId !== request.params.id || stream.isClosed()) return;
      stream.write(`event: recovery\ndata: ${JSON.stringify(record)}\n\n`);
    });
    const outputPluginEvents = options.outputPlugins ?? options.askUserQuestion?.outputPlugins;
    const unsubscribeOutputPlugin = outputPluginEvents?.onInteraction(event => {
      if (event.sessionId !== request.params.id || stream.isClosed()) return;
      stream.write(`event: output_plugin_interaction\ndata: ${JSON.stringify(event)}\n\n`);
    });
    stream.onClose(() => {
      buffered.length = 0;
      unsubscribe();
      unsubscribeRecovery?.();
      unsubscribeOutputPlugin?.();
    });
    try {
      for await (const event of pagedEvents((cursor, limit) => runtime.getEventPage(request.params.id, cursor, limit), after)) {
        if (stream.isClosed()) break;
        if (!write(event)) await stream.drain();
      }
      replaying = false;
      for (const event of buffered.splice(0)) {
        if (stream.isClosed()) break;
        if (!write(event)) await stream.drain();
      }
    } catch {
      stream.end();
    }
  });

  if (options.webRoot) {
    const webRoot = resolve(options.webRoot);
    const indexFile = resolve(webRoot, 'index.html');
    app.setNotFoundHandler(async (request, reply) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
      const pathname = new URL(request.url, 'http://agent-dock.local').pathname;
      if (pathname.startsWith('/api/') || pathname === '/api') return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'API route not found' } });

      let requestedFile: string;
      try { requestedFile = resolve(webRoot, decodeURIComponent(pathname).replace(/^\/+/, '')); }
      catch { return reply.code(400).send({ error: { code: 'INVALID_PATH', message: 'Invalid URL path' } }); }
      if (requestedFile !== webRoot && !requestedFile.startsWith(`${webRoot}${sep}`)) return reply.code(404).send();

      let file = requestedFile;
      let body: Buffer;
      try { body = await readFile(file); }
      catch {
        if (extname(pathname)) return reply.code(404).send();
        file = indexFile;
        try { body = await readFile(file); }
        catch { return reply.code(404).send({ error: { code: 'WEB_UI_NOT_FOUND', message: 'Web UI is not installed' } }); }
      }
      const type = contentTypes[extname(file).toLowerCase()] ?? 'application/octet-stream';
      if (pathname.startsWith('/assets/')) reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      else if (file === indexFile || pathname === '/sw.js' || pathname === '/manifest.webmanifest') reply.header('Cache-Control', 'no-cache, must-revalidate');
      return reply.type(type).send(request.method === 'HEAD' ? undefined : body);
    });
  }
  return app;
}
