import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { securityEnvironment } from './security-revision.mjs';

test('scanner subprocess uses verified checkout head despite the event merge SHA', () => {
  const head = 'a'.repeat(40), event = 'b'.repeat(40);
  const env = securityEnvironment(head, head, { ...process.env, GITHUB_ACTIONS: 'true', GITHUB_SHA: event });
  assert.equal(execFileSync(process.execPath, ['-e', 'process.stdout.write(process.env.GITHUB_SHA)'], { env, encoding: 'utf8' }), head);
  assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.equal(securityEnvironment(head, head, {}).GITHUB_SHA, head);
  for (const [plan, checkout] of [[event, head], [head, event], ['main', head], [undefined, head]])
    assert.throws(() => securityEnvironment(plan, checkout, {}), /checked-out image plan/);
});
