// Old jobs stored exception messages. Only recognize known forms when building an alert.
export function safeReleaseReason(reason: unknown): string {
  if (typeof reason !== 'string') return 'unclassified Error';
  if (/^(fetch|GitHub feed|GitHub compare patch|api-videos notes|assets|validate|db) (HTTP [1-5]\d{2}|Error|SyntaxError|TypeError|TimeoutError|AbortError|RangeError|ZodError|D1Error)$/.test(reason)) return reason;
  const status = /^GitHub returned HTTP ([1-5]\d{2})$/.exec(reason);
  if (status) return `fetch HTTP ${status[1]}`;
  if (reason === 'Release notes asset does not match the schema or tag') return 'validate Error';
  if (reason.startsWith('D1_ERROR:')) return 'db D1Error';
  return 'unclassified Error';
}
