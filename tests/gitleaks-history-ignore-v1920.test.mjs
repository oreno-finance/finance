import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const auditFile = new URL('../scripts/audit-publication.mjs', import.meta.url);
// The single-line vendor exception must fail closed when its actual bytes change.
test('reviewed MSAL vendor fingerprint is tied to the exact generated bundle digest', () => {
  const audit = readFileSync(auditFile, 'utf8');
  const bundle = readFileSync(new URL('../dist/vendor/msal/msal-browser.bundle.js', import.meta.url));
  const match = /const pinnedMsalBundleSha256 = '([a-f0-9]{64})';/.exec(audit);
  assert.ok(match, 'bundle pin missing');
  assert.equal(createHash('sha256').update(bundle).digest('hex'), match[1]);
});
