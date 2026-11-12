import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
// Read the current managed account only. Do not print the JSON: it contains
// account identity. This function never switches accounts or consumes tokens.
export async function inheritedClaudeAccount({ sessionId, savedAccounts, follow, command, status = currentClaudeAccount }) {
  const saved = typeof sessionId === 'string' && Object.hasOwn(savedAccounts ?? {}, sessionId) ? savedAccounts[sessionId] : null;
  if (Number.isSafeInteger(saved) && saved > 0) return saved;
  const live = typeof follow?.liveCswapSessions === 'function' ? await follow.liveCswapSessions() : [];
  const account = live.find(item => Number.isSafeInteger(item.claudeAccount) && item.claudeAccount > 0)?.claudeAccount;
  return account ?? status(command);
}

export async function currentClaudeAccount(command, { run = exec, timeoutMs = 20000 } = {}) {
  const { stdout } = await run(command, ['status', '--json'], { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true });
  const payload = JSON.parse(stdout), account = payload?.active;
  if (payload.schemaVersion !== 1 || account?.managed !== true || !Number.isSafeInteger(account.number) || account.number < 1 ||
      account.usageStatus === 'no_credentials') throw new Error('cswap_current_account_unavailable');
  return account.number;
}
