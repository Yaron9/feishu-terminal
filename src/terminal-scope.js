// hc remote addresses contain a machine prefix; local and non-hc backends do
// not. Keep this check independent of the connected hc machines themselves.
export function remoteTerminalAddress(id) {
  return /^(?:hc:)?([a-zA-Z0-9_.-]+\/[^/]+)$/.exec(String(id ?? ''))?.[1] ?? null;
}

export function terminalInScope(id, scope = 'all') {
  return scope !== 'local' || !remoteTerminalAddress(id);
}
