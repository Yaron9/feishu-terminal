import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { localFiles } from './transcripts/files.js';

// Config roots are credentials boundaries. Never log process environments or
// enumerate credential files; only inspect pid metadata and project transcripts.
export function claudeConfigFromEnv(env, home = homedir()) {
  const fallback = join(home, '.claude');
  const value = env?.CLAUDE_CONFIG_DIR;
  const configDir = typeof value === 'string' && isAbsolute(value) ? normalize(value) : fallback;
  const root = normalize(join(home, '.local', 'share', 'claude-swap', 'sessions'));
  const dir = normalize(configDir), name = dir.slice(root.length + 1);
  const match = dirname(dir) === root && /^(\d+)-[^/\\]+$/.exec(name);
  const account = match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) > 0 ? Number(match[1]) : null;
  return { configDir, account };
}

export async function claudeProcessConfig(pid, { home = homedir(), procRoot = '/proc', read = readFile } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return claudeConfigFromEnv({}, home);
  try {
    const raw = await read(join(procRoot, String(pid), 'environ'), 'utf8');
    const value = raw.split('\0').find(item => item.startsWith('CLAUDE_CONFIG_DIR='));
    return claudeConfigFromEnv(value ? { CLAUDE_CONFIG_DIR: value.slice('CLAUDE_CONFIG_DIR='.length) } : {}, home);
  } catch { return claudeConfigFromEnv({}, home); }
}

export async function claudeConfigRoots({ home = homedir(), files = localFiles({ home }), strict = false } = {}) {
  const root = join(home, '.local', 'share', 'claude-swap', 'sessions');
  let entries = [];
  try { entries = await files.list(root); } catch (error) { if (strict && error.code !== 'ENOENT') throw error; }
  return [join(home, '.claude'), ...entries.filter(entry => entry.isDirectory && /^\d+-[^/\\]+$/.test(entry.name)).map(entry => join(root, entry.name))];
}
