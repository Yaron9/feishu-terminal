// Apply group labels only when creating a terminal. Internal launch labels
// take precedence, and the source marker always identifies this bridge.
export function terminalLabels(registry, chatId, extra = {}) {
  return { ...registry?.get?.(chatId)?.labels, ...extra, source: 'feishu-terminal' };
}
