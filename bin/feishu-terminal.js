#!/usr/bin/env node
import { loadConfig } from '../src/config.js';
import { createBackends } from '../src/backends/index.js';
import { Feishu } from '../src/feishu.js';
import { createBridge, createConfigRegistry } from '../src/lib.js';
import { FeishuWSClient } from '../src/feishu-ws.js';
import { acquireLock } from '../src/instance-lock.js';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { prepareEnvironment, runtimePaths } from '../src/runtime.js';
import { createUsageReader } from '../src/usage.js';
import { createStatusReader } from '../src/status-commands.js';
import { startHealthMonitor } from '../src/vps-health.js';
import { startQuotaMonitor } from '../src/quota-alert.js';
import { createOperatorNotifier } from '../src/notify-operator.js';

let bridge, transport, releaseLock, commandAbort, stopHerdrProbe;
const integratedMonitors = [];
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' || command === '-h') {
    console.log('用法：feishu-terminal [setup [--new-app] [--new-group] [--operator ou_xxx] | selftest --herdr-socket <路径>]\n不带参数启动；setup 配置机器人（--new-app 新建应用，--new-group 新建群，--operator 指定操作者）；selftest 检查连接。'); return;
  }
  if (command === 'setup') {
    const options = {};
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--new-group') options.newGroup = true;
      else if (args[i] === '--new-app') options.newApp = true;
      else if (args[i] === '--operator' && /^ou_[A-Za-z0-9]+$/.test(args[i + 1] ?? '')) options.operator = args[++i];
      else throw new Error('Invalid setup option');
    }
    const paths = prepareEnvironment();
    const { setup } = await import('../src/setup.js');
    commandAbort = new AbortController();
    process.exitCode = await setup({ paths, ...options, signal: commandAbort.signal }); return;
  }
  if (command === 'selftest') {
    if (args.length && (args.length !== 2 || args[0] !== '--herdr-socket' || !args[1] || args[1].startsWith('--'))) throw new Error('Invalid selftest option');
    if (!args.length && !process.env.HERDR_TCP) throw new Error('Explicit selftest endpoint required');
    const paths = prepareEnvironment();
    console.error(`CONFIG ${paths.configFile}`);
    const { selftest } = await import('../src/selftest.js');
    commandAbort = new AbortController();
    process.exitCode = await selftest({ config: await loadConfig(), socket: args[1], signal: commandAbort.signal }); return;
  }
  if (command) throw new Error('Unknown subcommand');
  prepareEnvironment();
  const config = await loadConfig();
  const lockFile = config.stateFile + '.lock';
  await mkdir(dirname(lockFile), { recursive: true, mode: 0o700 });
  releaseLock = await acquireLock(lockFile);
  const backend = createBackends(config, { onError: code => console.error(code) });
  await backend.list(); // Safe startup probe; one backend may be unavailable.
  const credentials = { appId: process.env.FEISHU_APP_ID, appSecret: process.env.FEISHU_APP_SECRET };
  transport = new Feishu({ ...credentials, ws: new FeishuWSClient(credentials) });
  const usageReader = createUsageReader();
  const monitoring = process.env.FEISHU_VPS_MONITOR === '1' ? { health: 'starting', quota: 'starting' } : null;
  const statusReader = createStatusReader(usageReader, () => monitoring);
  // The standalone host may run long-lived commander sessions.
  bridge = createBridge({ reapOptions: { reapCreated: false }, config, transport, registry: createConfigRegistry(config), backends: backend,
    storeFile: config.stateFile, auditFile: config.auditFile, log: code => console.error(code), usageReader, statusReader,
    timing: event => console.log('turn_timing ' + JSON.stringify(event)) });
  await bridge.start();
  await transport.start(raw => bridge.accept(raw), code => console.error(code), { rawEvents: true });
  if (monitoring) {
    const notify = createOperatorNotifier(transport, config.operatorOpenIds[0]);
    const send = async text => { try { await notify(text); } catch { console.error('integrated_alert_send_failed'); throw new Error('notification failed'); } };
    const options = { send, stateDir: runtimePaths().stateDir };
    try { integratedMonitors.push(await startHealthMonitor({ ...options,
      onError: code => { monitoring.health = 'unavailable'; console.error(code); },
      onHealthy: () => { monitoring.health = 'running'; } }));
      monitoring.health = 'running'; console.log('integrated_health_monitor_started'); }
    catch { monitoring.health = 'unavailable'; console.error('integrated_health_monitor_unavailable'); }
    try { integratedMonitors.push(await startQuotaMonitor({ ...options, usageReader,
      onError: code => { monitoring.quota = 'unavailable'; console.error(code); },
      onHealthy: () => { monitoring.quota = 'running'; } }));
      monitoring.quota = 'running'; console.log('integrated_quota_monitor_started'); }
    catch { monitoring.quota = 'unavailable'; console.error('integrated_quota_monitor_unavailable'); }
  }
  console.log('feishu-terminal running');
}
let stopping = false;
async function stop(exitCode) {
  if (stopping) return; stopping = true;
  stopHerdrProbe?.();
  if (commandAbort) { commandAbort.abort(); process.exitCode = exitCode; return; }
  const deadline = setTimeout(() => process.exit(exitCode), 15000); deadline.unref();
  try { await Promise.allSettled(integratedMonitors.map(m => m.stop())); transport?.close(); await bridge?.stop(); }
  finally {
    if (releaseLock) await releaseLock();
    process.exitCode = exitCode;
  }
}
process.once('SIGINT', () => { stop(0).catch(() => process.exit(1)); });
process.once('SIGTERM', () => { stop(0).catch(() => process.exit(1)); });
main().catch(() => {
  console.error('startup_failed: check command options, env, configuration, state permissions and instance lock');
  stop(1).catch(() => process.exit(1));
});
