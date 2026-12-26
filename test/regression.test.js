import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { ImapFlow } from 'imapflow';
import { EmailBridge, MAIL_KINDS, composeOutbound } from '../lib/bridge.js';

const home = await mkdtemp(join(tmpdir(), 'email-regression-'));
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === 'node:os' && context.parentURL?.endsWith('/lib/store.js')) {
    return { url: 'data:text/javascript,' + encodeURIComponent('export const homedir = () => ' + JSON.stringify(home)), shortCircuit: true };
  }
  return next(specifier, context);
} });
const store = await import('../lib/store.js');
after(async () => { hook.deregister(); await rm(home, { recursive: true, force: true }); });
const config = { imap: { host: 'offline.invalid', port: 993, user: 'bot', password: 'secret' }, smtp: { host: 'offline.invalid', port: 465, user: 'bot', password: 'secret' }, allowedSenders: [], pollIntervalMs: 5000 };
const model = { provider: 'offline', model: 'test' };
const quiet = { info() {}, warn() {}, error() {} };
function context(services = {}) {
  const listeners = new Set();
  return { logger: quiet, listeners, get: name => services[name], on(name, cb) { listeners.add(cb); return () => listeners.delete(cb); } };
}
function bridge(ctx = context()) { return new EmailBridge(ctx, structuredClone(config), { senders: {} }); }

test('configured defaults reach resume, live agents are reused and repaired', async () => {
  const calls = [];
  const live = { model: { current: () => undefined, select: value => calls.push(value) } };
  const agents = { get: id => id === 'live' ? live : undefined,
    create: async options => { calls.push(options.agentOptions); return { agent: { id: options.sessionId } }; },
    resume: async options => { calls.push(options.agentOptions); return { agent: { id: options.resumeSessionId } }; } };
  const b = bridge(context({ agents, agentDefaultModel: { currentSelection: () => model } }));
  await assert.rejects(b.ensureAgent({}), /已有会话/);
  await b.ensureAgent({ sessionId: 'stored' });
  assert.equal(await b.ensureAgent({ sessionId: 'live' }), live);
  assert.deepEqual(calls, [model, model]);
});

test('resume failure preserves the explicit binding', async () => {
  const b = bridge(context({ agents: { get() {}, create() { assert.fail('must preserve binding'); }, resume() { throw new Error('locked'); } } }));
  const entry = { sessionId: 'stored' };
  await assert.rejects(b.ensureAgent(entry), /locked/);
  assert.equal(entry.sessionId, 'stored');
});

test('polling is serialized, retries failures, and survives recreation without replay', async () => {
  const original = Object.fromEntries(['connect', 'logout', 'getMailboxLock', 'search', 'fetch', 'messageFlagsAdd'].map(k => [k, ImapFlow.prototype[k]]));
  let inbox = [1, 2], fetches = 0, fail = true;
  Object.assign(ImapFlow.prototype, {
    async connect() { this.mailbox = { uidValidity: 7n, uidNext: Math.max(...inbox) + 1 }; },
    async logout() {}, async getMailboxLock() { return { release() {} }; },
    async search() { return inbox; }, async messageFlagsAdd() {},
    async *fetch(range) { fetches++; const [lo, hi] = range.split(':').map(Number); for (const uid of inbox.filter(id => id >= lo && id <= hi)) yield { uid, flags: new Set(), source: '' }; },
  });
  try {
    const b = bridge(); b.running = true;
    const delivered = [];
    b.handleInbound = async (_, uid) => { if (uid === 1 && fail) throw new Error('temporary'); delivered.push(uid); };
    await Promise.all([b.pollOnce(), b.pollOnce()]);
    assert.match(b.lastError, /temporary/);
    assert.equal(b.state.mailbox.lastUid, 0);
    fail = false;
    await b.pollOnce(); await b.pollOnce();
    assert.deepEqual(delivered, [1, 2]);
    assert.equal(fetches, 2);
    const restarted = bridge(); restarted.state = structuredClone(b.state); restarted.running = true;
    restarted.handleInbound = () => assert.fail('replay');
    await restarted.pollOnce(); assert.equal(fetches, 2);
    inbox = [3];
    restarted.handleInbound = async (_, uid) => delivered.push(uid);
    await restarted.pollOnce(); assert.deepEqual(delivered, [1, 2, 3]);
  } finally { Object.assign(ImapFlow.prototype, original); }
});

test('stop removes listeners and cannot recreate a timer after an initial poll', async () => {
  const ctx = context(); const b = bridge(ctx);
  let release; b.pollOnce = () => new Promise(resolve => { release = resolve; });
  const starting = b.start(); await b.stop(); release(); await starting;
  assert.equal(b.pollTimer, null); assert.equal(ctx.listeners.size, 0);
});

test('case normalization, visible workspace binding, uniqueness and disk failure rollback', async () => {
  const ws = { id: 'w', path: 'workspace', sessionIds: ['sub', 'visible', 'other-visible'] };
  const ctx = context({ workspaceRegistry: { resolveByPath: async () => ws, create: async () => { assert.fail('must select existing workspace'); }, list: () => [ws], archivedSessionIds: [] },
    sessionQuery: { listSessions: async () => [{ header: { id: 'sub', origin: 'subagent' } }, { header: { id: 'visible', cwd: 'workspace' } }, { header: { id: 'other-visible', cwd: 'workspace' } }] } });
  const b = bridge(ctx); b.ensureAgent = async entry => { entry.sessionId = 'old'; return { followup() {} }; };
  await b.handleInbound(Buffer.from('From: Mixed@example.invalid\r\nSubject: test\r\n\r\nhello'), 1);
  assert.equal((await b.bindSender('Mixed@example.invalid', { workspacePath: 'workspace', sessionId: 'visible' })).sessionId, 'visible');
  b.state.senders['other@example.invalid'] = { addr: 'other@example.invalid', sessionId: 'old' };
  assert.equal((await b.bindSender('other@example.invalid', { sessionId: 'visible' })).ok, false);
  b.onPersist = async () => { throw new Error('disk full'); };
  await assert.rejects(b.bindSender('fresh@example.invalid', { sessionId: 'other-visible' }), /disk full/);
  assert.equal(b.state.senders['other@example.invalid'].sessionId, 'old');
  assert.equal(b.state.senders['fresh@example.invalid'], undefined);
});

test('SMTP failure keeps a durable reply for retry with the same message identity', async () => {
  const b = bridge(); b.running = true; let fail = true; const ids = [];
  b.sendReply = async (_, text, id) => { ids.push(id); if (fail) throw new Error('offline'); };
  await assert.rejects(b.queueReply({ addr: 'x@example.invalid' }, 'reply'), /offline/);
  assert.equal(b.state.outbox.length, 1); fail = false;
  await b.flushReplies(); assert.equal(b.state.outbox.length, 0); assert.equal(ids[0], ids[1]);
});

test('atomic storage preserves passwords, snapshots concurrent saves and rejects corrupt input', async () => {
  await store.saveConfig(config);
  await store.saveConfig({ imap: { password: '' } });
  assert.equal((await store.loadConfig()).imap.password, 'secret');
  const state = { senders: {} };
  const first = store.saveState(state); state.senders.a = { addr: 'A@example.invalid' };
  await Promise.all([first, store.saveState(state)]);
  assert.equal((await store.loadState()).senders['a@example.invalid'].addr, 'a@example.invalid');
  await assert.rejects(store.saveConfig({ pollIntervalMs: 2147483648 }), /轮询/);
  const path = join(home, '.dsh-email', 'config.json');
  await writeFile(path, '{broken');
  await assert.rejects(store.saveConfig(config));
  assert.equal(await readFile(path, 'utf8'), '{broken');
  await rm(path);
  await store.saveConfig(config);
});

test('HTTP routes enforce local same-origin methods, mask passwords and dispose on reload', async () => {
  const routes = new Map(), cleanups = [];
  const ctx = context();
  ctx.effect = create => { const dispose = create(); cleanups.push(dispose); return dispose; };
  const web = { getOrigin: () => 'http://127.0.0.1:3080', register(route) { assert.equal(routes.has(route.path), false); routes.set(route.path, route); return () => routes.delete(route.path); } };
  ctx.inject = (_, callback) => callback({ get: () => web, effect: ctx.effect });
  const original = EmailBridge.prototype.pollMailbox;
  EmailBridge.prototype.pollMailbox = async function () {};
  const { apply } = await import('../index.js');
  try {
    await apply(ctx); await new Promise(setImmediate); await new Promise(resolve => setTimeout(resolve, 20));
    async function request(path, method, address = '127.0.0.1', origin = 'http://127.0.0.1:3080') {
      const req = { method, headers: { host: '127.0.0.1:3080', origin, 'content-type': 'application/json' }, socket: { remoteAddress: address }, async *[Symbol.asyncIterator]() { yield Buffer.from('{}'); } };
      const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
      await routes.get('/email/api/' + path).handler(req, res); return res;
    }
    assert.equal((await request('config', 'GET')).status, 405);
    assert.equal((await request('status', 'GET', '192.0.2.1')).status, 403);
    assert.equal((await request('status', 'GET', '127.0.0.1', 'https://other.invalid')).status, 403);
    const status = await request('status', 'GET');
    assert.equal(status.body.config.imap.password, '••••••');
    for (const dispose of cleanups.reverse()) await dispose();
    assert.equal(routes.size, 0); assert.equal(ctx.listeners.size, 0);
  } finally { EmailBridge.prototype.pollMailbox = original; }
});

test('first migration skips read mail and UIDVALIDITY changes establish a fresh cursor', async () => {
  const names = ['connect', 'logout', 'getMailboxLock', 'search', 'fetch', 'messageFlagsAdd'];
  const original = Object.fromEntries(names.map(name => [name, ImapFlow.prototype[name]]));
  let validity = 1n;
  const read = new Set([1]);
  Object.assign(ImapFlow.prototype, {
    async connect() { this.mailbox = { uidValidity: validity, uidNext: 3 }; },
    async logout() {},
    async getMailboxLock() { return { release() {} }; },
    async search() { return [2]; },
    async messageFlagsAdd(uid) { read.add(uid); },
    async *fetch() {
      for (const uid of [1, 2]) yield { uid, source: '', flags: new Set(read.has(uid) ? ['\\Seen'] : []) };
    },
  });
  try {
    const b = bridge();
    b.running = true;
    const delivered = [];
    b.handleInbound = async (_, uid) => delivered.push(uid);
    await b.pollOnce();
    assert.deepEqual(delivered, [2]);
    validity = 2n;
    read.delete(2);
    await b.pollOnce();
    assert.deepEqual(delivered, [2, 2]);
    assert.equal(b.state.mailbox.validity, '2');
  } finally {
    Object.assign(ImapFlow.prototype, original);
  }
});

test('settings recover from network failures and refresh workspace data after saving', async () => {
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let module, Section, cursor = 0, unavailable = true;
  let Component;
  const bindings = [];
  const states = [], effects = [], dependencies = [];
  const requests = [];
  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat() }; },
    useState(initial) {
      const slot = cursor++;
      if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial;
      return [states[slot], value => { states[slot] = typeof value === 'function' ? value(states[slot]) : value; }];
    },
    useEffect(callback, deps) {
      const slot = cursor++;
      if (!dependencies[slot] || deps.some((value, i) => dependencies[slot][i] !== value)) effects.push(callback);
      dependencies[slot] = deps;
    },
  };
  const environment = {
    window: { __ModuleLoader__: { load(definition) { module = definition.factory(() => React); } } },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (path, options) => {
      requests.push(path);
      if (path.endsWith('/bind')) bindings.push(JSON.parse(options.body));
      if (unavailable) throw new Error('offline');
      const body = path.endsWith('/status') ? { configured: true, running: true, config, senders: [] }
        : path.endsWith('/workspaces') ? { workspaces: [{ workspaceId: 'w', path: 'workspace', title: 'Project', sessions: [{ id: 'existing', title: 'Existing chat', cwd: 'workspace' }] }] } : { ok: true };
      return { ok: true, status: 200, json: async () => body };
    },
  };
  runInNewContext(source, environment);
  module.apply({ effect: fn => fn(), slots: { inject: (_, fn) => fn(), register: (_, component) => { Section = component; } } });
  function render() {
    cursor = 0;
    const tree = Component ? Component() : Section();
    for (const effect of effects.splice(0)) effect();
    return tree;
  }
  const settle = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };
  function find(tree, predicate) {
    if (!tree || typeof tree !== 'object') return undefined;
    if (predicate(tree)) return tree;
    for (const child of tree.children ?? []) {
      const match = find(child, predicate);
      if (match) return match;
    }
  }
  render(); await settle();
  let tree = render();
  assert.ok(find(tree, node => node.props.className === 'em_err'));
  unavailable = false;
  await find(tree, node => node.type === 'button').props.onClick(); await settle();
  tree = render();
  const save = find(tree, node => node.type === 'button' && node.children.includes('保存并启动'));
  unavailable = true;
  await save.props.onClick();
  tree = render();
  assert.equal(find(tree, node => node.type === 'button' && node.children.includes('保存并启动')).props.disabled, false);
  unavailable = false;
  const before = requests.filter(path => path.endsWith('/workspaces')).length;
  await find(tree, node => node.type === 'button' && node.children.includes('保存并启动')).props.onClick();
  await settle();
  assert.ok(requests.filter(path => path.endsWith('/workspaces')).length > before);
  const picker = find(render(), node => node.type?.name === 'BindingPicker');
  assert.ok(picker);
  states.length = 0;
  dependencies.length = 0;
  Component = () => picker.type(picker.props);
  render();
  tree = render();
  let bind = find(tree, node => node.type === 'button' && node.children.includes('绑定'));
  assert.equal(bind.props.disabled, true);
  find(tree, node => node.type === 'input').props.onChange({ target: { value: 'new@example.invalid' } });
  render(); tree = render();
  const sessionSelect = find(tree, node => node.type === 'select' && node.children.some(child => child.props?.value === 'existing'));
  assert.ok(sessionSelect);
  assert.deepEqual(sessionSelect.children.find(option => option.props.value === 'existing').children, ['Existing chat']);
  sessionSelect.props.onChange({ target: { value: 'existing' } });
  tree = render();
  bind = find(tree, node => node.type === 'button' && node.children.includes('绑定'));
  assert.equal(bind.props.disabled, false);
  await bind.props.onClick();
  assert.deepEqual(bindings, [{ addr: 'new@example.invalid', workspacePath: 'workspace', sessionId: 'existing' }]);

});

test('a socket error is handled and surfaced as poll status', async () => {
  const original = ImapFlow.prototype.connect;
  const logout = ImapFlow.prototype.logout;
  ImapFlow.prototype.connect = async function () {
    this.emit('error', new Error('connection reset'));
    throw new Error('connection reset');
  };
  ImapFlow.prototype.logout = async function () {};
  try {
    const b = bridge();
    b.running = true;
    await b.pollOnce();
    assert.match(b.lastError, /connection reset/);
  } finally {
    ImapFlow.prototype.connect = original;
    ImapFlow.prototype.logout = logout;
  }
});

test('binding before first email delivers to the selected existing session and never creates one', async () => {
  const deliveries = [];
  const selected = { model: { current: () => model }, followup: message => deliveries.push(message) };
  const b = bridge(context({
    agents: { get: id => id === 'existing' ? selected : undefined, resume() { assert.fail('live session must be reused'); }, create() { assert.fail('must not create sessions'); } },
    workspaceRegistry: { archivedSessionIds: [], list: () => [{ path: 'project', sessionIds: ['existing'] }], resolveByPath: async path => path === 'project' ? { path, sessionIds: ['existing'] } : undefined },
    sessionQuery: { listSessions: async () => [{ header: { id: 'existing', cwd: 'project' } }] },
  }));
  assert.equal((await b.bindSender('new@example.invalid', { workspacePath: 'project' })).ok, false);
  assert.equal((await b.bindSender('new@example.invalid', { workspacePath: 'wrong', sessionId: 'existing' })).ok, false);
  assert.equal((await b.bindSender('new@example.invalid', { workspacePath: 'project', sessionId: 'existing' })).ok, true);
  await b.handleInbound(Buffer.from('From: new@example.invalid\r\nSubject: test\r\n\r\nhello'), 9);
  assert.equal(deliveries.length, 1);
  assert.equal(b.state.senders['new@example.invalid'].sessionId, 'existing');
});

test('unbound and archived sessions retain their binding and await explicit selection', async () => {
  const b = bridge(context({
    agents: { get() { assert.fail('archived session must not run'); }, resume() { assert.fail('must not resume'); }, create() { assert.fail('must not create'); } },
    workspaceRegistry: { archivedSessionIds: ['archived'] },
  }));
  await assert.rejects(b.ensureAgent({ sessionId: null }), /已有会话/);
  const entry = { sessionId: 'archived' };
  await assert.rejects(b.ensureAgent(entry), /已归档/);
  assert.equal(entry.sessionId, 'archived');
});

test('session events, not text length, decide the mail boundary and type', async () => {
  const b = bridge();
  b.running = true;
  const entry = { addr: 'a@example.invalid', sessionId: 's1', lastSubject: 'Re: 任务A', lastInboundMessageId: '<in1@example.invalid>' };
  b.state.senders[entry.addr] = entry;
  const sent = [];
  b.sendReply = async (_, text, id, fragment) => { sent.push({ text, id, fragment }); };
  const event = (type, seq, data) => ({ type, seq, data });
  b.onTurnStart(entry, 's1', event('turn/start', 1, { turn: 4 }));
  await b.onAssistantMessage(entry, 's1', event('assistant/message', 2, { turn: 4, message: { content: [{ type: 'text', text: '片段一' }, { type: 'tool_use' }] } }));
  // 同一条助手事件重复投递不能变成两封邮件。
  await b.onAssistantMessage(entry, 's1', event('assistant/message', 2, { turn: 4, message: { content: [{ type: 'text', text: '片段一' }] } }));
  await b.onAssistantMessage(entry, 's1', event('assistant/message', 3, { turn: 4, message: { content: [{ type: 'text', text: '片段二' }] } }));
  await b.onTurnEnd(entry, 's1', event('turn/end', 4, { turn: 4, reason: { kind: 'answer' } }));
  assert.deepEqual(sent.map(m => m.fragment.kind), [MAIL_KINDS.PROGRESS, MAIL_KINDS.PROGRESS, MAIL_KINDS.COMPLETED]);
  assert.deepEqual(sent.map(m => m.fragment.sequence), [1, 2, 3]);
  assert.deepEqual(sent.map(m => m.fragment.turnId), ['s1:4', 's1:4', 's1:4']);
  assert.equal(sent[0].text, '片段一');
  assert.match(sent[2].text, /本轮执行结束/);
  assert.equal(b.state.outbox.length, 0);
  assert.equal(entry.outboundHistory.length, 3);
  assert.equal(entry.lastTurnId, 's1:4');
});

test('failed and forked turns end differently, and empty turns stay silent', async () => {
  const b = bridge();
  b.running = true;
  const entry = { addr: 'b@example.invalid', sessionId: 's2', lastSubject: '任务B' };
  b.state.senders[entry.addr] = entry;
  const sent = [];
  b.sendReply = async (_, text, id, fragment) => { sent.push({ text, id, fragment }); };
  const event = (type, seq, data) => ({ type, seq, data });
  // 纯工具轮：没有任何可读输出，不发信。
  b.onTurnStart(entry, 's2', event('turn/start', 1, { turn: 1 }));
  await b.onTurnEnd(entry, 's2', event('turn/end', 2, { turn: 1, reason: { kind: 'answer' } }));
  assert.equal(sent.length, 0);
  b.onTurnStart(entry, 's2', event('turn/start', 3, { turn: 2 }));
  await b.onAssistantMessage(entry, 's2', event('assistant/message', 4, { turn: 2, message: { content: [{ type: 'text', text: '做到一半' }] } }));
  await b.onTurnEnd(entry, 's2', event('turn/end', 5, { turn: 2, reason: { kind: 'error', cause: new Error('模型超时') } }));
  assert.deepEqual(sent.map(m => m.fragment.kind), [MAIL_KINDS.PROGRESS, MAIL_KINDS.FAILED]);
  assert.match(sent[1].text, /模型超时/);
  b.onTurnStart(entry, 's2', event('turn/start', 6, { turn: 3 }));
  await b.onAssistantMessage(entry, 's2', event('assistant/message', 7, { turn: 3, message: { content: [{ type: 'text', text: '分叉前输出' }] } }));
  await b.onTurnEnd(entry, 's2', event('turn/end', 8, { turn: 3, reason: { kind: 'forked' } }));
  assert.deepEqual(sent.map(m => m.fragment.kind), [MAIL_KINDS.PROGRESS, MAIL_KINDS.FAILED, MAIL_KINDS.PROGRESS]);
});

test('approval requests notify without blocking and only once per call', async () => {
  const listeners = new Map();
  const ctx = {
    logger: quiet,
    get: () => undefined,
    on(name, callback) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(callback);
      return () => listeners.get(name).delete(callback);
    },
  };
  const b = bridge(ctx);
  b.running = true;
  const entry = { addr: 'c@example.invalid', sessionId: 's3', lastSubject: '任务C' };
  b.state.senders[entry.addr] = entry;
  const sent = [];
  b.sendReply = async (_, text, id, fragment) => { sent.push({ text, id, fragment }); };
  b.wireSessionEvents();
  let released = 0;
  const request = { agent: { session: { id: 's3' } }, callId: 'call-1', toolCall: { name: 'shell', title: '执行命令' } };
  for (const callback of listeners.get('approval/request')) callback(request, () => { released += 1; });
  await b.flushReplies();
  assert.equal(released, 1, 'approval hook must not block the host');
  assert.deepEqual(sent.map(m => m.fragment.kind), [MAIL_KINDS.ACTION_REQUIRED]);
  assert.match(sent[0].text, /需要你确认/);
  for (const callback of listeners.get('approval/request')) callback(request, () => { released += 1; });
  await b.flushReplies();
  assert.equal(sent.length, 1, 'same call must not mail twice');
  await b.stop();
  assert.equal(listeners.get('approval/request').size, 0);
});

test('fragments carry correlation headers and thread through references', () => {
  const entry = {
    lastSubject: 'Re: 任务A',
    lastInboundMessageId: '<in1@example.invalid>',
    lastInboundRefs: ['<root@example.invalid>', '<in1@example.invalid>'],
    lastOutboundMessageId: undefined,
    lastTurnId: undefined,
  };
  const first = composeOutbound({ entry, id: 'id-1', fragment: { kind: 'PROGRESS', sessionId: 's1', turnId: 's1:4', sequence: 1 } });
  assert.equal(first.messageId, '<id-1@dsh-email.local>');
  assert.equal(first.subject, 'Re: [PROGRESS] 任务A');
  assert.equal(first.inReplyTo, '<in1@example.invalid>');
  assert.deepEqual(first.references, ['<root@example.invalid>', '<in1@example.invalid>']);
  assert.deepEqual(first.headers, {
    'X-DSH-Kind': 'PROGRESS', 'X-DSH-Session-Id': 's1', 'X-DSH-Turn-Id': 's1:4', 'X-DSH-Sequence': '1',
  });
  entry.lastTurnId = 's1:4';
  entry.lastOutboundMessageId = first.messageId;
  const second = composeOutbound({ entry, id: 'id-2', fragment: { kind: 'COMPLETED', sessionId: 's1', turnId: 's1:4', sequence: 2 } });
  assert.equal(second.inReplyTo, '<id-1@dsh-email.local>', 'same turn chains onto the previous fragment');
  assert.deepEqual(second.references, ['<root@example.invalid>', '<in1@example.invalid>', '<id-1@dsh-email.local>']);
  const nextTurn = composeOutbound({ entry, id: 'id-3', fragment: { kind: 'PROGRESS', sessionId: 's1', turnId: 's1:5', sequence: 1 } });
  assert.equal(nextTurn.inReplyTo, '<in1@example.invalid>', 'a new turn answers the latest inbound mail');
  const legacy = composeOutbound({ entry: { lastSubject: 'x' }, id: 'id-4' });
  assert.equal(legacy.subject, 'Re: x');
  assert.deepEqual(legacy.headers, {});
  assert.equal(legacy.inReplyTo, undefined);
});

test('a reply quoting an older fragment is flagged before reaching the agent', async () => {
  const b = bridge();
  const entry = {
    addr: 'd@example.invalid',
    sessionId: 's4',
    lastSubject: '任务D',
    lastTurnId: 's4:7',
    outboundHistory: [{ messageId: '<old@dsh-email.local>', turnId: 's4:5', sequence: 3, kind: 'PROGRESS' }],
  };
  b.state.senders[entry.addr] = entry;
  let delivered = '';
  b.ensureAgent = async () => ({ followup: message => { delivered = message.content[0].text; } });
  b.onPersist = async () => {};
  assert.match(b.lateReplyNote(entry, ['<old@dsh-email.local>']), /较早的会话片段 #3/);
  assert.equal(b.lateReplyNote(entry, ['<unknown@example.invalid>']), '');
  await b.handleInbound(Buffer.from([
    'From: d@example.invalid',
    'Subject: 任务D',
    'Message-ID: <in9@example.invalid>',
    'References: <old@dsh-email.local>',
    '',
    '接着做',
  ].join('\r\n')), 11);
  assert.match(delivered, /较早的会话片段 #3[\s\S]*接着做/);
  assert.equal(entry.lastInboundMessageId, '<in9@example.invalid>');
  entry.outboundHistory[0].turnId = 's4:7';
  assert.equal(b.lateReplyNote(entry, ['<old@dsh-email.local>']), '', 'current turn replies are not late');
});

test('session choices use host titles and contain only available workspace sessions', async () => {
  let liveTitle = '正在维护的项目';
  const records = [
    { header: { id: 'live-id', cwd: 'project' }, live: true, persisted: true },
    { header: { id: 'cold-id', cwd: 'project' }, live: false, persisted: true },
    { header: { id: 'older-id', cwd: 'project' }, live: false, persisted: true },
    { header: { id: 'unnamed-id', cwd: 'project' }, live: false, persisted: true },
    { header: { id: 'archived-id' }, live: true, persisted: true },
    { header: { id: 'sub-id', origin: 'subagent' }, live: true, persisted: true },
    { header: { id: 'migrate-id' }, formatStatus: 'migration-required', persisted: true },
    { header: { id: 'deleted-id' }, live: false, persisted: false },
    { header: { id: 'outside-id' }, live: true, persisted: true },
  ];
  const ws = { id: 'w', path: 'project', title: '项目', sessionIds: records.map(r => r.header.id).filter(id => id !== 'outside-id') };
  const b = bridge(context({
    workspaceRegistry: { list: () => [ws], archivedSessionIds: ['archived-id'], resolveByPath: async () => ws },
    sessionQuery: { listSessions: async () => records, readSession: async id => ({ events: id === 'older-id' ? [{ type: 'session/title', data: { title: '原列表旧会话名称' } }] : [] }) },
    sessions: { get: id => id === 'live-id' ? { id } : undefined },
    sessionProjections: { snapshot: () => ({ values: { title: liveTitle } }) },
    sessionProjectionCache: { cachedSnapshot: header => header.id === 'cold-id' ? { values: { title: '已保存的会话名称' } } : undefined },
  }));
  const choices = (await b.listWorkspacesWithSessions())[0].sessions;
  assert.deepEqual(choices.map(s => s.title), ['正在维护的项目', '已保存的会话名称', '原列表旧会话名称', '未命名会话']);
  assert.deepEqual(choices.map(s => s.id), ['live-id', 'cold-id', 'older-id', 'unnamed-id']);
  liveTitle = '重命名后的项目';
  assert.equal((await b.listWorkspacesWithSessions())[0].sessions[0].title, liveTitle);
  for (const sessionId of ['archived-id', 'sub-id', 'migrate-id', 'deleted-id', 'outside-id']) {
    assert.equal((await b.bindSender('test@example.invalid', { workspacePath: 'project', sessionId })).ok, false);
  }
  await assert.rejects(b.ensureAgent({ sessionId: 'deleted-id', cwd: 'project' }), /不可用/);
});
