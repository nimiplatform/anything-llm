import assert from 'node:assert/strict';
import test from 'node:test';
import { supportsWorkspaceTools } from '../src-electron/workspace-contract.ts';

test('automatic agent mode requires a ready route that can return function results', () => {
  const tools = { supportsSync: true, supportsToolResultRoundTrip: true,
    supportedToolSpecKinds: ['function'], supportedToolChoiceModes: ['auto'] };
  const target = { textBehaviors: [{ kind: 'tool-use', configurationState: 'configured', configuredToolUse: tools }] };
  for (const resource of [
    { oneofKind: 'local', local: target },
    { oneofKind: 'cloud', cloud: { target } },
    { oneofKind: 'external', external: { target } },
  ]) {
    assert.equal(supportsWorkspaceTools({ state: 'ready', resource }), true);
    assert.equal(supportsWorkspaceTools({ state: 'unavailable', resource }), false);
  }
  tools.supportsToolResultRoundTrip = false;
  assert.equal(supportsWorkspaceTools({ state: 'ready', resource: { oneofKind: 'local', local: target } }), false);
});
