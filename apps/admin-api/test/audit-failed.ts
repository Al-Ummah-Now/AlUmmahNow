/** What a change of unknown outcome leaves behind (lib/audit/settle.ts): one audit row per change, each marked failed. */
import assert from 'node:assert/strict';

export function auditFailed(row: { new_value: string }): boolean {
  const value = JSON.parse(row.new_value);
  return value?.details?.failed === true || value?.failed === true;
}

export function assertKeptAsFailed(rows: readonly { new_value: string }[], count = 1): void {
  assert.equal(rows.length, count);
  assert.ok(rows.every(auditFailed), JSON.stringify(rows));
}
