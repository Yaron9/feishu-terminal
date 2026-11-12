import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, join, isAbsolute, dirname } from 'node:path';
import { runtimePaths } from './runtime.js';
import { cleanModel, safeModelValue } from './group-model.js';

const validLabels = labels => labels && typeof labels === 'object' && !Array.isArray(labels) &&
  Object.values(labels).every(value => typeof value === 'string');
const validDefaultModels = models => models && typeof models === 'object' && !Array.isArray(models) &&
  Object.entries(models).every(([cli, value]) => /^[a-z][a-z0-9-]*$/.test(cli) && value && typeof value === 'object' &&
    !Array.isArray(value) && cleanModel(value) &&
    (value.provider === undefined || safeModelValue(value.provider)) && (value.effort === undefined || safeModelValue(value.effort)));

export async function loadConfig(env = process.env) {
  if (!env.FEISHU_APP_ID || !env.FEISHU_APP_SECRET) throw new Error('Set FEISHU_APP_ID and FEISHU_APP_SECRET on the runtime machine');
  const filename = runtimePaths(env).configFile;
  const config = JSON.parse(await readFile(filename, 'utf8'));
  if (!Array.isArray(config.chatIds) || !config.chatIds.length || !config.chatIds.every(id => /^oc_[A-Za-z0-9]+$/.test(id))) throw new Error('Configure allowed Feishu groups in chatIds');
  if (!Array.isArray(config.operatorOpenIds) || !config.operatorOpenIds.length || !config.operatorOpenIds.every(id => /^ou_[A-Za-z0-9]+$/.test(id))) throw new Error('Configure operatorOpenIds');
  if (typeof config.defaultCwd !== 'string' || !isAbsolute(config.defaultCwd)) throw new Error('defaultCwd must be an absolute path');
  if (!await stat(config.defaultCwd).then(info => info.isDirectory(), () => false)) throw new Error('defaultCwd must be an existing directory');
  if (config.labels !== undefined && !validLabels(config.labels)) throw new Error('Invalid labels');
  if (config.defaultModels !== undefined && !validDefaultModels(config.defaultModels)) throw new Error('Invalid defaultModels');
  if (config.groups !== undefined) {
    if (!config.groups || typeof config.groups !== 'object' || Array.isArray(config.groups)) throw new Error('Invalid groups configuration');
    for (const [chatId, group] of Object.entries(config.groups)) {
      if (!/^oc_[A-Za-z0-9]+$/.test(chatId) || !group || typeof group !== 'object' || Array.isArray(group)) throw new Error('Invalid group');
      if (group.operatorOpenIds !== undefined && (!Array.isArray(group.operatorOpenIds) ||
          !group.operatorOpenIds.every(id => /^ou_[A-Za-z0-9]+$/.test(id)))) throw new Error('Invalid group operatorOpenIds');
      if (group.cwd !== undefined && (typeof group.cwd !== 'string' || !isAbsolute(group.cwd) ||
          !await stat(group.cwd).then(info => info.isDirectory(), () => false))) throw new Error('group cwd must be an existing absolute directory');
      for (const key of ['project', 'machine']) if (group[key] !== undefined && typeof group[key] !== 'string') throw new Error('Invalid group metadata');
      if (group.labels !== undefined && !validLabels(group.labels)) throw new Error('Invalid group labels');
      if (group.defaultModels !== undefined && !validDefaultModels(group.defaultModels)) throw new Error('Invalid group defaultModels');
    }
  }
  // Credentials are never read from JSON, nor returned as part of the config.
  if ('appId' in config || 'appSecret' in config || 'FEISHU_APP_SECRET' in config) throw new Error('Credentials belong only in env/.env');
  const backends = config.backends ?? ['hc', 'herdr'];
  const newTerminalBackend = config.newTerminalBackend ?? 'hc', sessionFollow = config.sessionFollow ?? 'newest';
  const terminalScope = config.terminalScope ?? 'all';
  if (!['all', 'local'].includes(terminalScope)) throw new Error('Invalid terminalScope');
  let claudeCswapPath = env.FEISHU_CSWAP_PATH;
  if (claudeCswapPath !== undefined && (typeof claudeCswapPath !== 'string' || !isAbsolute(claudeCswapPath)))
    throw new Error('FEISHU_CSWAP_PATH must be an absolute path');
  if (claudeCswapPath === undefined && process.platform === 'linux') {
    const candidate = join(homedir(), '.local', 'bin', 'cswap');
    if (await stat(candidate).then(info => info.isFile(), () => false)) claudeCswapPath = candidate;
  }
  const idleMinutes = config.idleMinutes === undefined ? 10 : config.idleMinutes;
  if (typeof idleMinutes !== 'number' || !Number.isFinite(idleMinutes) || idleMinutes <= 0)
    throw new Error('idleMinutes must be a positive finite number');
  if (!Array.isArray(backends) || !backends.length || new Set(backends).size !== backends.length ||
      !backends.every(b => ['hc', 'herdr'].includes(b)) || !backends.includes(newTerminalBackend) ||
      !['newest', 'warn'].includes(sessionFollow)) throw new Error('Invalid backend/sessionFollow configuration');
  return { chatIds: config.chatIds, operatorOpenIds: config.operatorOpenIds, defaultCwd: config.defaultCwd,
    ...(config.labels === undefined ? {} : { labels: config.labels }),
    ...(config.defaultModels === undefined ? {} : { defaultModels: config.defaultModels }),
    ...(config.groups === undefined ? {} : { groups: config.groups }),
    backends, newTerminalBackend, sessionFollow, terminalScope, idleMinutes,
    ...(claudeCswapPath ? { claudeCswapPath } : {}),
    stateFile: resolve(dirname(filename), config.stateFile || join(homedir(), '.local/state/feishu-terminal/bridge.json')),
    auditFile: resolve(dirname(filename), config.auditFile || join(homedir(), '.local/state/feishu-terminal/audit.jsonl')) };
}
