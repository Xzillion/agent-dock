/**
 * 稳定本地流程：会话分享令牌关闭阅读模式、拦 /papers、任务 sentPrompt 脱敏。
 * 不碰正式 daemon；临时 HOME，避免扫真实 ~/.agentdock/uploads。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from './app.js';
import { redactEventForShare, redactTaskForShare } from './share-view.js';

vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: vi.fn(() => actual.homedir()) };
});

import { homedir } from 'node:os';

const apps: Array<{ close(): Promise<void> }> = [];
const tempDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()));
  const osActual = await vi.importActual<typeof import('node:os')>('node:os');
  vi.mocked(homedir).mockImplementation(() => osActual.homedir());
  await Promise.all(tempDirectories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

describe('share paper reading gate e2e', () => {
  it('blocks paper APIs for session tokens and redacts host paths in task payloads', async () => {
    const home = await mkdtemp(join(tmpdir(), 'agentdock-share-paper-e2e-'));
    tempDirectories.push(home);
    vi.mocked(homedir).mockReturnValue(home);

    const secret = 'e2e-share-paper-secret-0123456789ab';
    const remote = { remoteAddress: '192.168.1.9', headers: { host: '192.168.1.9:4310' } };
    const shareEvents = [{
      sequence: 1,
      type: 'task',
      data: {
        task: {
          id: 'task_1',
          prompt: '请解释这段',
          sentPrompt: '请解释这段\n[文件] D:\\secret\\papers\\private.pdf\nkeep'
        }
      }
    }];
    const leakTask = {
      id: 'task_1',
      prompt: '请解释这段',
      sentPrompt: '请解释这段\n[文件] D:\\secret\\papers\\private.pdf\n[AgentDock 阅读模式引用规范]\nkeep'
    };
    const runtime = {
      listAgents: vi.fn(async () => []),
      listSessions: vi.fn(async () => []),
      getSession: vi.fn(async (id: string) => (id === 'ses_share' ? { id: 'ses_share', cwd: home, agentId: 'codex' } : undefined)),
      getEventPage: vi.fn(async () => shareEvents),
      maxEventSequence: vi.fn(async () => 1),
      countEvents: vi.fn(async () => 1),
      getTasks: vi.fn(async () => [leakTask]),
      getTurns: vi.fn(async () => []),
      getRecentEvents: vi.fn(async () => shareEvents),
      getCompactedEvents: vi.fn(async () => shareEvents),
      dispatch: vi.fn(async () => leakTask),
      peekRecentSendByClientMessageId: vi.fn(async () => undefined),
      steerQueued: vi.fn(async () => ({ ...leakTask, steerOutcome: 'injected' as const })),
      updateQueued: vi.fn(async () => leakTask)
    } as any;
    // 第二次同 clientMessageId：peek 命中后不得再 dispatch（模拟文献已丢时仍 202 重放）
    let peekCalls = 0;
    runtime.peekRecentSendByClientMessageId = vi.fn(async () => {
      peekCalls += 1;
      return peekCalls > 1 ? leakTask : undefined;
    });

    const app = await buildApp(runtime as any, { webAuth: { enabled: true, secret }, lark: { env: {} } });
    apps.push(app);

    const { issueSessionToken, issueMasterToken } = await import('./web-access.js');
    const sessionToken = issueSessionToken('ses_share', secret);
    const masterToken = issueMasterToken(secret);

    const capsSession = await app.inject({ method: 'GET', url: `/api/system/capabilities?t=${sessionToken}`, ...remote });
    expect(capsSession.statusCode).toBe(200);
    expect(capsSession.json()).toMatchObject({ accessKind: 'session', paperReading: false });

    const capsMaster = await app.inject({ method: 'GET', url: `/api/system/capabilities?t=${masterToken}`, ...remote });
    expect(capsMaster.statusCode).toBe(200);
    expect(capsMaster.json()).toMatchObject({ accessKind: 'master', paperReading: true });

    expect((await app.inject({ method: 'GET', url: `/api/sessions/ses_share/papers?t=${sessionToken}`, ...remote })).statusCode).toBe(403);
    expect((await app.inject({
      method: 'POST',
      url: `/api/sessions/ses_share/papers/open?t=${sessionToken}`,
      payload: { path: join(home, 'a.pdf') },
      ...remote
    })).statusCode).toBe(403);

    const tasks = await app.inject({ method: 'GET', url: `/api/sessions/ses_share/tasks?t=${sessionToken}`, ...remote });
    expect(tasks.statusCode).toBe(200);
    const sentPrompt = tasks.json()[0]?.sentPrompt as string;
    expect(sentPrompt).toContain('[文件] [redacted]');
    expect(sentPrompt).not.toContain('D:\\secret');

    const record = await app.inject({ method: 'GET', url: `/api/sessions/ses_share/record?t=${sessionToken}`, ...remote });
    expect(record.statusCode).toBe(200);
    const recordBody = record.json() as { tasks?: Array<{ sentPrompt?: string }>; events?: unknown[] };
    const recordSent = recordBody.tasks?.[0]?.sentPrompt as string;
    expect(recordSent).toContain('[文件] [redacted]');
    expect(recordSent).not.toContain('private.pdf');
    // 路由必须对 record.events 也走脱敏；只测 tasks 或只测 helper 会漏掉 app.ts 漏接。
    const recordEvents = JSON.stringify(recordBody.events ?? []);
    expect(recordEvents).toContain('[文件] [redacted]');
    expect(recordEvents).not.toContain('private.pdf');
    expect(recordEvents).not.toContain('D:\\\\secret');

    const events = await app.inject({ method: 'GET', url: `/api/sessions/ses_share/events?t=${sessionToken}`, ...remote });
    expect(events.statusCode).toBe(200);
    const eventsBody = JSON.stringify(events.json());
    expect(eventsBody).toContain('[文件] [redacted]');
    expect(eventsBody).not.toContain('private.pdf');

    expect(redactTaskForShare({
      prompt: 'x',
      sentPrompt: 'x\n[文件] /Users/me/private.pdf\ny'
    }).sentPrompt).toBe('x\n[文件] [redacted]\ny');
    expect(redactEventForShare({
      sequence: 1,
      data: { detail: 'see\n[文件] C:\\Users\\me\\a.pdf' }
    }).data).toMatchObject({ detail: 'see\n[文件] [redacted]' });

    // /send 去重回放、steer、updateQueued 响应也必须脱敏（不能只靠 GET /tasks）
    const sendRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/ses_share/send?t=${sessionToken}`,
      payload: { prompt: '请解释这段', clientMessageId: 'msg-1' },
      ...remote
    });
    expect(sendRes.statusCode).toBe(202);
    const sendSent = sendRes.json()?.task?.sentPrompt as string;
    expect(sendSent).toContain('[文件] [redacted]');
    expect(sendSent).not.toContain('private.pdf');
    expect(runtime.dispatch).toHaveBeenCalledTimes(1);

    const replayRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/ses_share/send?t=${sessionToken}`,
      payload: { prompt: '请解释这段', clientMessageId: 'msg-1' },
      ...remote
    });
    expect(replayRes.statusCode).toBe(202);
    expect(runtime.dispatch).toHaveBeenCalledTimes(1);
    expect(replayRes.json()?.task?.sentPrompt).toContain('[文件] [redacted]');

    const steerRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/ses_share/queue/task_1/steer?t=${sessionToken}`,
      ...remote
    });
    expect(steerRes.statusCode).toBe(200);
    const steerSent = steerRes.json()?.sentPrompt as string;
    expect(steerSent).toContain('[文件] [redacted]');
    expect(steerSent).not.toContain('D:\\secret');

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/ses_share/queue/task_1?t=${sessionToken}`,
      payload: { prompt: '改写后的引导' },
      ...remote
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json()?.sentPrompt).toContain('[文件] [redacted]');

    // 分享导出禁止 redact=false 以及关闭/缩窄 redactRules，且默认导出也要裁掉 [文件] 路径
    const rawExport = await app.inject({
      method: 'GET',
      url: `/api/sessions/ses_share/trace/export?format=json&redact=false&t=${sessionToken}`,
      ...remote
    });
    expect(rawExport.statusCode).toBe(403);

    for (const bypass of ['none', '', 'tokens']) {
      const bypassRes = await app.inject({
        method: 'GET',
        url: `/api/sessions/ses_share/trace/export?format=json&redactRules=${bypass}&t=${sessionToken}`,
        ...remote
      });
      expect(bypassRes.statusCode).toBe(403);
    }

    const fullRulesRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/ses_share/trace/export?format=json&redactRules=all&t=${sessionToken}`,
      ...remote
    });
    expect(fullRulesRes.statusCode).toBe(200);
    expect(fullRulesRes.headers['x-agentdock-trace-redacted']).toBe('true');

    const exportRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/ses_share/trace/export?format=json&t=${sessionToken}`,
      ...remote
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.body).toContain('[文件] [redacted]');
    expect(exportRes.body).not.toContain('private.pdf');

    const compact = await app.inject({
      method: 'GET',
      url: `/api/sessions/ses_share/events?compact=thinking&t=${sessionToken}`,
      ...remote
    });
    expect(compact.statusCode).toBe(200);
    const compactBody = JSON.stringify(compact.json());
    expect(compactBody).toContain('[文件] [redacted]');
    expect(compactBody).not.toContain('private.pdf');
  });
});
