/**
 * Email channel plugin for DeepSeek Harness.
 *
 * Host half: owns the bridge lifecycle (start when a config exists, restart
 * when the panel saves a new one) and the settings-page HTTP API
 * (/email/api/*) on the GUI webserver.
 */
import { EmailBridge } from './lib/bridge.js';
import {
  loadConfig, saveConfig, loadState, saveState, hasConfig,
} from './lib/store.js';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';

/** Try one IMAP login and one SMTP verify with the given config. */
async function testConnections(cfg) {
  const imap = { ok: false, message: '' };
  let client;
  try {
    client = new ImapFlow({
      host: cfg.imap.host,
      port: Number(cfg.imap.port) || 993,
      auth: { user: cfg.imap.user, pass: cfg.imap.password },
      secure: cfg.imap.tls !== false,
      logger: false,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 60000,
    });
    client.on('error', err => { imap.message = String(err.message ?? err); });
    await client.connect();
    await client.logout();
    imap.ok = true;
  } catch (err) {
    imap.message = String(err?.message ?? err);
  } finally {
    client?.close();
  }
  const smtp = { ok: false, message: '' };
  try {
    const transporter = nodemailer.createTransport({
      host: cfg.smtp.host,
      port: Number(cfg.smtp.port) || 465,
      secure: cfg.smtp.tls !== false,
      auth: { user: cfg.smtp.user, pass: cfg.smtp.password },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 60000,
    });
    await transporter.verify();
    smtp.ok = true;
  } catch (err) {
    smtp.message = String(err?.message ?? err);
  }
  return { imap, smtp };
}

export const name = 'im-email';
export const inject = ['agents'];

let bridge = null;
let currentConfig = null;
let state = null;
let mutations = Promise.resolve();

function mutate(operation) {
  const result = mutations.then(operation);
  mutations = result.catch(() => {});
  return result;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function safeConfig(config) {
  // Credentials never leave the host for the panel's status view.
  const mask = (box) => (box ? { ...box, password: box.password ? '••••••' : '' } : box);
  return {
    imap: mask(config.imap),
    smtp: mask(config.smtp),
    pollIntervalMs: config.pollIntervalMs,
    defaultCwd: config.defaultCwd,
    allowedSenders: config.allowedSenders,
    replySubjectPrefix: config.replySubjectPrefix,
  };
}

async function startBridge(ctx) {
  const config = await loadConfig();
  currentConfig = config;
  if (bridge) await bridge.stop();
  state ??= await loadState();
  bridge = new EmailBridge(ctx, config, state);
  const bridgeState = state;
  bridge.onPersist = () => saveState(bridgeState);
  await bridge.start();
}

/** Restart after a config save (also picks up a first-time config). */
async function restartBridge(ctx) {
  try {
    await startBridge(ctx);
    const running = bridge?.running === true;
    return { ok: running && !bridge.lastError, running, message: bridge.lastError || (running ? '' : '桥接未启动，请检查配置') };
  } catch (err) {
    return { ok: false, message: String(err) };
  }
}

export async function apply(ctx, _config) {
  const logger = ctx.logger ?? console;
  let disposed = false;
  ctx.effect(() => async () => {
    disposed = true;
    await mutations;
    await bridge?.stop();
    bridge = null;
    state = null;
    currentConfig = null;
  }, 'im-email: bridge stop');

  // ── Settings-page API ──
  ctx.inject(['webServer'], (httpCtx) => {
    const webServer = httpCtx.get('webServer');
    if (!webServer) return;
    const register = (route) => httpCtx.effect(() => webServer.register({
      ...route,
      handler: async (req, res) => {
        const address = req.socket.remoteAddress;
        const local = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
        const origin = new URL(webServer.getOrigin());
        const expectedHost = origin.host;
        if (!local || req.headers.host !== expectedHost ||
            (req.headers.origin && req.headers.origin !== origin.origin) ||
            req.headers['sec-fetch-site'] === 'cross-site') {
          sendJson(res, 403, { ok: false, message: '邮箱管理接口仅允许本机同源访问' });
          return;
        }
        const method = ['/email/api/status', '/email/api/workspaces'].includes(route.path) ? 'GET' : 'POST';
        if (req.method !== method) {
          res.setHeader('Allow', method);
          sendJson(res, 405, { ok: false, message: '请求方法不支持' });
          return;
        }
        if (method === 'POST' && !req.headers['content-type']?.startsWith('application/json')) {
          sendJson(res, 415, { ok: false, message: '需要 application/json' });
          return;
        }
        await route.handler(req, res);
      },
    }), 'im-email: ' + route.path);

    register({
      kind: 'exact',
      path: '/email/api/status',
      handler: async (_req, res) => {
        await mutations;
        const workspaces = bridge ? await bridge.listWorkspacesWithSessions() : [];
        const titles = new Map(workspaces.flatMap(workspace => workspace.sessions.map(session => [session.id, session.title])));
        sendJson(res, 200, {
          running: bridge?.running === true,
          configured: hasConfig(),
          lastError: bridge?.lastError ?? '',
          config: currentConfig ? safeConfig(currentConfig) : null,
          outboxPending: state?.outbox?.length ?? 0,
          mailKinds: ['PROGRESS', 'ACTION_REQUIRED', 'COMPLETED', 'FAILED'],
          senders: Object.values(state?.senders ?? {}).map((s) => ({
            addr: s.addr,
            sessionId: s.sessionId,
            sessionTitle: titles.get(s.sessionId) ?? '会话当前不可用',
            cwd: s.cwd,
            lastSubject: s.lastSubject,
          })),
        });
      },
    });

    register({
      kind: 'exact',
      path: '/email/api/config',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req);
          const { saved, result } = await mutate(async () => {
            if (disposed) throw new Error('插件已停止');
            const saved = await saveConfig(body);
            return { saved, result: await restartBridge(ctx) };
          });
          sendJson(res, result.ok ? 200 : 400, { ok: result.ok, ...result, config: safeConfig(saved) });
        } catch (err) {
          sendJson(res, 400, { ok: false, message: String(err) });
        }
      },
    });

    register({
      kind: 'exact',
      path: '/email/api/test',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req);
          // Form values win; blank fields fall back to the saved config so the
          // button always tests what is actually in effect.
          const saved = await loadConfig();
          const pick = (formVal, savedVal) => {
            const v = String(formVal ?? '').trim();
            return v || String(savedVal ?? '').trim();
          };
          const result = await testConnections({
            imap: {
              host: pick(body.imap?.host, saved.imap.host),
              port: Number(body.imap?.port) || saved.imap.port || 993,
              user: pick(body.imap?.user, saved.imap.user),
              password: String(body.imap?.password ?? '') || saved.imap.password,
              tls: body.imap?.tls !== false,
            },
            smtp: {
              host: pick(body.smtp?.host, saved.smtp.host),
              port: Number(body.smtp?.port) || saved.smtp.port || 465,
              user: pick(body.smtp?.user, saved.smtp.user),
              password: String(body.smtp?.password ?? '') || saved.smtp.password,
              tls: body.smtp?.tls !== false,
            },
          });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendJson(res, 400, { ok: false, message: String(err) });
        }
      },
    });

    register({
      kind: 'exact',
      path: '/email/api/workspaces',
      handler: async (_req, res) => {
        try {
          const reader = bridge ?? new EmailBridge(ctx, {}, { senders: {} });
          const workspaces = await reader.listWorkspacesWithSessions();
          sendJson(res, 200, { ok: true, workspaces });
        } catch (err) {
          sendJson(res, 400, { ok: false, message: String(err) });
        }
      },
    });

    register({
      kind: 'exact',
      path: '/email/api/bind',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req);
          if (!bridge) {
            sendJson(res, 400, { ok: false, message: '桥接未启动' });
            return;
          }
          const result = await mutate(() => bridge.bindSender(String(body.addr ?? ''), {
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
            workspacePath: typeof body.workspacePath === 'string' ? body.workspacePath : undefined,
          }));
          sendJson(res, result.ok ? 200 : 400, result);
        } catch (err) {
          sendJson(res, 400, { ok: false, message: String(err) });
        }
      },
    });
  });

  // ── Start when a config exists; pick one up if the panel saves later ──
  // 启动必须非阻塞：首轮 IMAP 收信可能要几十秒（甚至整箱扫描），
  // 阻塞 apply() 会让桌面端一直等不到 ready，表现为只剩托盘图标。
  if (hasConfig()) {
    void mutate(() => disposed ? undefined : restartBridge(ctx));
    return;
  }
  logger?.info?.('[im-email] 尚未配置：打开 设置 → Email，填好 IMAP/SMTP 后保存即自动启动');
  const waitTimer = setInterval(() => {
    if (hasConfig()) {
      clearInterval(waitTimer);
      if (!bridge && !disposed) mutate(() => restartBridge(ctx)).catch((err) => logger?.warn?.(`[im-email] 启动失败：${String(err)}`));
    }
  }, 10000);
  ctx.effect(() => () => clearInterval(waitTimer), 'im-email: config wait timer');
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    const body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('请求体必须是对象');
    return body;
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}
