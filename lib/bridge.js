/**
 * Email channel bridge: polls an IMAP mailbox for inbound mail, delivers
 * each message as a user turn to the sender's bound DSH session, and emails
 * assistant replies back through SMTP. Structural service access only (no
 * @deepseek-ai runtime imports), mirroring the dsh-wechat contract.
 */
import { randomUUID, createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';

export class EmailBridge {
  /**
   * @param ctx - Cordis context (agents / workspaceRegistry / sessionQuery / logger).
   * @param config - merged bridge config.
   * @param state - mutable binding state; persisted by the caller after changes.
   */
  constructor(ctx, config, state) {
    this.ctx = ctx;
    this.config = config;
    this.state = state;
    this.logger = ctx.logger ?? console;
    this.running = false;
    this.pollTimer = null;
    this.imap = null;
    this.pollTask = null;
    this.removeSessionListener = null;
    this.operations = Promise.resolve();
    this.lastError = ''; //最近一次轮询/收信错误，展示给设置页
  }

  // ─── lifecycle ─────────────────────────────────────────────────────────

  async start() {
    if (!this.config.imap?.host || !this.config.imap?.user) {
      this.logger?.info?.('[im-email] 未配置 IMAP，桥接未启动（在设置页配置后保存即生效）');
      return false;
    }
    if (this.running) return true;
    this.running = true;
    this.wireSessionEvents();
    // 首轮收信放到后台：IMAP 连接/整箱扫描可能很慢，不能拖住宿主启动。
    this.pollOnce().catch((err) => {
      this.logger?.warn?.(`[im-email] 首次收信失败：${String(err)}`);
    });
    if (!this.running) return false;
    this.pollTimer = setInterval(
      () => { this.pollOnce().catch((err) => this.logger?.warn?.(`[im-email] 轮询出错：${String(err)}`)); },
      Math.min(2147483647, Math.max(5000, Number(this.config.pollIntervalMs) || 30000)),
    );
    this.logger?.info?.(`[im-email] 已启动：轮询 ${this.config.imap.host}:${this.config.imap.port}，间隔 ${Math.max(5000, this.config.pollIntervalMs ?? 30000)}ms`);
    return true;
  }

  async stop() {
    this.running = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.removeSessionListener?.();
    this.removeSessionListener = null;
    if (this.imap) this.imap.close();
    await this.pollTask;
    await this.operations;
    await this.replyTask;
  }

  // ─── inbound ──────────────────────────────────────────────────────────

  /** One poll cycle: connect, fetch UIDs after the last seen, deliver. */
  pollOnce() {
    if (this.pollTask) return this.pollTask;
    this.pollTask = this.pollMailbox().finally(() => { this.pollTask = null; });
    return this.pollTask;
  }

  async pollMailbox() {
    const { host, port, user, password, tls } = this.config.imap;
    const client = new ImapFlow({
      host, port: Number(port) || 993,
      auth: { user, pass: password },
      secure: tls !== false,
      logger: false,
      // 网络不可达时不要把连接/握手挂死，避免后台轮询长期占着 socket。
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 60000,
    });
    client.on('error', (err) => { this.lastError = String(err.message ?? err); });
    this.imap = client;
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      try {
        if (!this.running) return;
        const account = JSON.stringify([host.toLowerCase(), Number(port) || 993, user.toLowerCase()]);
        const validity = String(client.mailbox.uidValidity);
        const highest = Number(client.mailbox.uidNext) - 1;
        let cursor = this.state.mailbox;
        if (!cursor || cursor.account !== account || cursor.validity !== validity) {
          // Existing installations have no cursor. Preserve already-read history.
          const unread = await client.search({ seen: false }, { uid: true });
          cursor = {
            account,
            validity,
            lastUid: unread.length ? Math.min(...unread) - 1 : highest,
            skipReadThrough: highest,
          };
          this.state.mailbox = cursor;
          await this.onPersist?.();
        }
        if (highest > cursor.lastUid) {
          const fetched = [];
          for await (const entry of client.fetch(`${cursor.lastUid + 1}:${highest}`, { source: true, flags: true }, { uid: true })) {
            fetched.push(entry);
          }
          fetched.sort((a, b) => a.uid - b.uid);
          for (const entry of fetched) {
            if (!this.running) return;
            if (entry.uid <= cursor.lastUid) continue;
            if (entry.uid > (cursor.skipReadThrough ?? 0) || !entry.flags?.has('\\Seen')) {
              await this.handleInbound(entry.source, entry.uid);
            }
            const previous = cursor.lastUid;
            cursor.lastUid = entry.uid;
            try { await this.onPersist?.(); }
            catch (err) { cursor.lastUid = previous; throw err; }
            await client.messageFlagsAdd(entry.uid, ['\\Seen'], { uid: true });
          }
        }
        await this.flushReplies();
        this.lastError = '';
      } finally {
        try { lock.release(); } catch { /* gone */ }
      }
    } catch (err) {
      this.lastError = String(err?.message ?? err);
      this.logger?.warn?.(`[im-email] 轮询失败：${this.lastError}`);
    } finally {
      try { await client.logout(); } catch { /* gone */ }
      if (this.imap === client) this.imap = null;
      try { await this.flushReplies(); }
      catch (err) { this.lastError = String(err.message ?? err); }
    }
  }

  /** Parse one raw message and deliver its text to the bound session. */
  async handleInbound(source, uid) {
    return this.serialize(() => this.deliverInbound(source, uid));
  }

  serialize(operation) {
    const result = this.operations.then(operation);
    this.operations = result.catch(() => {});
    return result;
  }

  async deliverInbound(source, uid) {
    const parsed = await simpleParser(source);
    const addr = parsed.from?.value?.[0]?.address?.trim().toLowerCase();
    if (!addr) return;
    if (this.config.allowedSenders.length &&
        !this.config.allowedSenders.some((s) => s.toLowerCase() === addr.toLowerCase())) {
      this.logger?.info?.(`[im-email] 发件人 ${addr} 不在白名单，忽略`);
      return;
    }
    const text = String(parsed.text ?? '').trim();
    if (!text) return;
    const subject = String(parsed.subject ?? '(无主题)');

    let entry = this.state.senders[addr];
    if (!entry) {
      entry = {
        addr,
        sessionId: null,
        cwd: '',
        lastSubject: subject,
      };
      this.state.senders[addr] = entry;
      await this.onPersist?.();
    }
    entry.lastSubject = subject;

    const agent = await this.ensureAgent(entry);
    if (!agent) {
      throw new Error(`无法为 ${addr} 建立会话`);
    }
    if (Object.values(this.state.senders).some(s => s !== entry && s.sessionId === entry.sessionId)) {
      throw new Error('多个邮箱绑定同一会话，请在设置页重新绑定');
    }
    const mailboxId = createHash('sha256').update(this.state.mailbox?.account ?? 'legacy').digest('hex').slice(0, 16);
    await agent.followup({
      id: `email-${mailboxId}-${this.state.mailbox?.validity ?? 'legacy'}-${uid}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    });
    await this.onPersist?.();
    this.logger?.info?.(`[im-email] 已投递 ${addr} → ${entry.sessionId}（${subject}）`);
  }

  /** Resolve the deployment model fallback for existing sessions. */
  defaultModel() {
    try {
      const svc = this.ctx.get('agentDefaultModel');
      const sel = svc?.currentSelection?.();
      if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model, ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}) };
    } catch { /* fall through */ }
    return undefined;
  }

  /** Reuse a running agent or resume the exact selected session. */
  async ensureAgent(entry) {
    if (!entry.sessionId) throw new Error('请先在邮箱绑定中选择已有会话');
    if (await this.isArchived(entry.sessionId)) throw new Error('所选会话已归档，请重新选择已有会话');
    const registry = this.ctx.get('workspaceRegistry');
    if (registry?.resolveByPath && entry.cwd) {
      const workspace = await registry.resolveByPath(entry.cwd);
      if (!workspace?.sessionIds?.includes(entry.sessionId)) throw new Error('所选会话已移出工作区，请重新绑定');
    }
    if (this.ctx.get('sessionQuery')?.listSessions) {
      const records = await this.listSessionRecords();
      if (!records.some(record => record.header.id === entry.sessionId)) {
        throw new Error('所选会话当前不可用，请重新绑定');
      }
    }
    const agents = this.ctx.get('agents');
    if (!agents?.get || !agents?.resume) throw new Error('会话服务尚未就绪');
    const agentOptions = this.defaultModel();
    const live = agents.get(entry.sessionId);
    if (live) {
      if (!live.model.current()) {
        if (!agentOptions) throw new Error('请先在 Harness 设置默认模型');
        live.model.select(agentOptions);
      }
      return live;
    }
    const handle = await agents.resume({
      resumeSessionId: entry.sessionId,
      ...(agentOptions ? { agentOptions } : {}),
    });
    return handle.agent;
  }

  async isArchived(sessionId) {
    const registry = this.ctx.get('workspaceRegistry');
    const ids = registry?.archivedSessionIds;
    return Array.isArray(ids) && ids.includes(sessionId);
  }

  // ─── outbound ────────────────────────────────────────────────────────

  /** Subscribe to session events; email assistant text of bound sessions. */
  wireSessionEvents() {
    this.removeSessionListener = this.ctx.on('session/event', (session, event) => {
      if (!this.running || !event || event.type !== 'assistant/message') return;
      const sessionId = session?.id ?? session?.header?.id;
      if (!sessionId) return;
      const entries = Object.values(this.state.senders).filter(s => s.sessionId === sessionId);
      if (entries.length !== 1) return;
      const entry = entries[0];
      const blocks = event.data?.message?.content ?? [];
      const text = blocks
        .filter((b) => b?.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n\n')
        .trim();
      if (text) this.queueReply(entry, text).catch((err) =>
        this.logger?.warn?.(`[im-email] 回复 ${entry.addr} 失败：${String(err)}`));
    });
  }

  /** Send one email: the reply subject threads onto the inbound subject. */
  queueReply(entry, text) {
    const operation = (this.replyTask ?? Promise.resolve()).then(async () => {
      this.state.outbox ??= [];
      this.state.outbox.push({ id: randomUUID(), entry: { ...entry }, text });
      await this.onPersist?.();
      await this.flushReplies();
    });
    this.replyTask = operation.catch(() => {});
    return operation;
  }

  flushReplies() {
    if (this.flushingReplies) return this.flushingReplies;
    this.flushingReplies = this.deliverReplies().finally(() => { this.flushingReplies = null; });
    return this.flushingReplies;
  }

  async deliverReplies() {
    // A retry also confirms pending replies reached disk before attempting SMTP.
    if (this.state.outbox?.length) await this.onPersist?.();
    while (this.running && this.state.outbox?.length) {
      const reply = this.state.outbox[0];
      await this.sendReply(reply.entry, reply.text, reply.id);
      this.state.outbox.shift();
      try { await this.onPersist?.(); }
      catch (err) { this.state.outbox.unshift(reply); throw err; }
    }
  }

  async sendReply(entry, text, id) {
    const { host, port, user, password, tls } = this.config.smtp;
    if (!host || !user) {
      throw new Error('未配置 SMTP，回复等待发送');
    }
    const transporter = nodemailer.createTransport({
      host,
      port: Number(port) || 465,
      secure: tls !== false,
      auth: { user, pass: password },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 60000,
    });
    await transporter.sendMail({
      messageId: `<${id}@dsh-email.local>`,
      from: user,
      to: entry.addr,
      subject: `${this.config.replySubjectPrefix ?? 'Re: '}${entry.lastSubject || ''}`,
      text,
    });
  }

  // ─── binding management (settings panel) ─────────────────────────────

  /** Bind an address to an explicitly selected existing session. */
  async bindSender(addr, target) {
    return this.serialize(async () => {
      const key = addr.trim().toLowerCase();
      const entry = this.state.senders[key];
      const previous = entry && { ...entry };
      try { return await this.updateBinding(addr, target); }
      catch (err) {
        if (entry) Object.assign(entry, previous);
        else delete this.state.senders[key];
        throw err;
      }
    });
  }

  async updateBinding(addr, target) {
    addr = addr.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(addr)) return { ok: false, message: '请输入有效邮箱地址' };
    if (!target?.sessionId) return { ok: false, message: '请选择工作区下的已有会话' };
    const records = await this.listSessionRecords();
    const record = records.find(r => r.header.id === target.sessionId);
    if (!record) return { ok: false, message: '会话不存在或已归档，请刷新列表' };
    const registry = this.ctx.get('workspaceRegistry');
    const workspaces = await registry?.list?.() ?? [];
    const workspace = workspaces.find(ws => (!target.workspacePath || ws.path === target.workspacePath) &&
      ws.sessionIds?.includes(target.sessionId));
    if (!workspace) {
      return { ok: false, message: '所选会话不属于当前工作区，请刷新列表' };
    }
    if (Object.values(this.state.senders).some(s => s.addr !== addr && s.sessionId === target.sessionId)) {
      return { ok: false, message: '该会话已绑定其他邮箱' };
    }
    const entry = this.state.senders[addr] ?? { addr, lastSubject: '' };
    entry.sessionId = record.header.id;
    entry.cwd = workspace.path;
    this.state.senders[addr] = entry;
    await this.onPersist?.();
    return { ok: true, sessionId: entry.sessionId };
  }

  archivedIds() {
    // `archivedSessionIds` is a property (array) on the registry, not a method.
    const ids = this.ctx.get('workspaceRegistry')?.archivedSessionIds;
    return Array.isArray(ids) ? ids : [];
  }

  /** Session records for the binding UI (id + cwd, archived filtered). */
  async listSessionRecords() {
    const query = this.ctx.get('sessionQuery');
    if (!query?.listSessions) return [];
    try {
      const all = await query.listSessions();
      const archived = new Set(this.archivedIds());
      return all.filter(r => r.header.origin !== 'subagent' && !archived.has(r.header.id) &&
        r.formatStatus !== 'migration-required' && !(r.live === false && r.persisted === false));
    } catch {
      return [];
    }
  }

  async sessionDisplayTitle(record) {
    const { header } = record;
    const session = this.ctx.get('sessions')?.get(header.id);
    const projections = this.ctx.get('sessionProjections');
    const cache = this.ctx.get('sessionProjectionCache');
    const snapshot = session && projections
      ? projections.snapshot(session, ['title'])
      : cache?.cachedSnapshot?.(header, ['title']) ?? cache?.cachedPredecessorTitle?.(header);
    let title = snapshot?.values?.title;
    if (typeof title !== 'string' && session) title = this.ctx.get('sessionTitle')?.get(session)?.title;
    if (typeof title !== 'string' && !snapshot) {
      const query = this.ctx.get('sessionQuery');
      const log = await query?.readSession?.(header.id);
      title = log?.events?.findLast(event => event.type === 'session/title')?.data?.title;
    }
    return typeof title === 'string' && title.trim() ? title.trim() : '未命名会话';
  }

  /** Workspaces with their visible sessions, for the settings picker. */
  async listWorkspacesWithSessions() {
    const registry = this.ctx.get('workspaceRegistry');
    if (!registry?.list) return [];
    let workspaces;
    try {
      const listed = registry.list();
      workspaces = Array.isArray(listed) ? listed : await Promise.resolve(listed).catch(() => []);
    } catch {
      return [];
    }
    if (!Array.isArray(workspaces)) return [];
    const records = await this.listSessionRecords();
    const members = new Set(workspaces.flatMap(ws => ws.sessionIds ?? []));
    const byId = new Map();
    for (const record of records) {
      if (!members.has(record.header.id)) continue;
      byId.set(record.header.id, {
        ...record.header,
        title: await this.sessionDisplayTitle(record),
      });
    }
    const archived = new Set(this.archivedIds());
    return workspaces.map((ws) => ({
      workspaceId: ws.id ?? ws.workspaceId,
      path: ws.path,
      title: ws.title,
      sessions: (ws.sessionIds ?? [])
        .filter((id) => !archived.has(id) && byId.has(id))
        .map((id) => ({ id, title: byId.get(id).title, cwd: byId.get(id)?.cwd ?? ws.path })),
    }));
  }
}
