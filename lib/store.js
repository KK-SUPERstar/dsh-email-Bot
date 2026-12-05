/**
 * Config and binding-state persistence for the Email bridge.
 *
 * Config lives next to the profile data (~/.dsh-email/config.json), state
 * maps each sender address to the DSH session it talks to.
 */
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR = join(homedir(), '.dsh-email');
const CONFIG_PATH = join(DIR, 'config.json');
const STATE_PATH = join(DIR, 'state.json');

export const DEFAULT_CONFIG = {
  imap: { host: '', port: 993, user: '', password: '', tls: true },
  smtp: { host: '', port: 465, user: '', password: '', tls: true },
  pollIntervalMs: 30000,
  defaultCwd: '',
  allowedSenders: [],
  replySubjectPrefix: 'Re: ',
};

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return fallback;
  }
}

async function writeJson(file, value) {
  await mkdir(DIR, { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Load config merged over defaults. */
export async function loadConfig() {
  const saved = await readJson(CONFIG_PATH, {});
  return {
    imap: { ...DEFAULT_CONFIG.imap, ...(saved.imap ?? {}) },
    smtp: { ...DEFAULT_CONFIG.smtp, ...(saved.smtp ?? {}) },
    pollIntervalMs: saved.pollIntervalMs ?? DEFAULT_CONFIG.pollIntervalMs,
    defaultCwd: saved.defaultCwd ?? DEFAULT_CONFIG.defaultCwd,
    allowedSenders: Array.isArray(saved.allowedSenders) ? saved.allowedSenders : [],
    replySubjectPrefix:
      typeof saved.replySubjectPrefix === 'string' ? saved.replySubjectPrefix : DEFAULT_CONFIG.replySubjectPrefix,
  };
}

/** Merge a patch over the stored config and persist. Blank password fields
 * mean "keep the stored value" — the form never reloads saved credentials, so
 * an untouched password box must not wipe them. */
let configWrites = Promise.resolve();
let stateWrites = Promise.resolve();

export function saveConfig(patch) {
  const operation = configWrites.then(() => mergeConfig(patch));
  configWrites = operation.catch(() => {});
  return operation;
}

async function mergeConfig(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('配置必须是对象');
  const current = await loadConfig();
  const keepPassword = (patchVal, storedVal) => {
    const v = typeof patchVal === 'string' ? patchVal.trim() : '';
    return v ? patchVal : storedVal;
  };
  const next = {
    imap: {
      ...current.imap,
      ...(patch.imap ?? {}),
      password: keepPassword(patch.imap?.password, current.imap.password),
    },
    smtp: {
      ...current.smtp,
      ...(patch.smtp ?? {}),
      password: keepPassword(patch.smtp?.password, current.smtp.password),
    },
    pollIntervalMs: patch.pollIntervalMs ?? current.pollIntervalMs,
    defaultCwd: patch.defaultCwd ?? current.defaultCwd,
    allowedSenders: Array.isArray(patch.allowedSenders)
      ? patch.allowedSenders
      : current.allowedSenders,
    replySubjectPrefix:
      patch.replySubjectPrefix ?? current.replySubjectPrefix,
  };
  for (const box of [next.imap, next.smtp]) {
    if (!box.host || !box.user) throw new Error('IMAP/SMTP 服务器和用户名必填');
    box.port = Number(box.port);
    if (!Number.isInteger(box.port) || box.port < 1 || box.port > 65535) throw new Error('端口应为 1–65535');
  }
  next.pollIntervalMs = Number(next.pollIntervalMs);
  if (!Number.isFinite(next.pollIntervalMs) || next.pollIntervalMs < 5000 || next.pollIntervalMs > 2147483647) {
    throw new Error('轮询间隔应为 5000–2147483647 毫秒');
  }
  if (!next.allowedSenders.every(s => typeof s === 'string')) throw new Error('白名单应为邮箱地址数组');
  if (typeof next.defaultCwd !== 'string' || typeof next.replySubjectPrefix !== 'string') throw new Error('目录和主题前缀必须是文本');
  await writeJson(CONFIG_PATH, next);
  return next;
}

/** Load sender → session binding state. */
export async function loadState() {
  const saved = await readJson(STATE_PATH, {});
  const senders = {};
  for (const [key, value] of Object.entries(saved.senders ?? {})) {
    if (!value || typeof value.addr !== 'string') throw new Error('邮箱绑定状态损坏');
    const addr = value.addr.trim().toLowerCase();
    senders[addr] = { ...value, addr };
  }
  return { ...saved, senders };
}

/** Persist binding state. */
export function saveState(state) {
  const snapshot = structuredClone(state);
  const operation = stateWrites.then(() => writeJson(STATE_PATH, snapshot));
  stateWrites = operation.catch(() => {});
  return operation;
}

/** Whether a config file exists yet (panel shows a hint until it does). */
export function hasConfig() {
  return existsSync(CONFIG_PATH);
}
