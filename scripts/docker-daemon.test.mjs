import test from 'node:test';
import assert from 'node:assert/strict';
import { skopeoDaemonArgs } from './docker-daemon.mjs';

test('skopeo daemon transports explicitly share the selected Docker socket', () => {
  for (const direction of ['src', 'dest']) {
    assert.deepEqual(skopeoDaemonArgs(direction, {}), [`--${direction}-daemon-host`, 'unix:///var/run/docker.sock']);
    const env = { DOCKER_HOST: 'unix:///run/isolated/docker.sock', DOCKER_CONFIG: '/tmp/anonymous-config' };
    assert.deepEqual(skopeoDaemonArgs(direction, env), [`--${direction}-daemon-host`, env.DOCKER_HOST]);
    for (const host of ['tcp://127.0.0.1:2375', 'unix://relative', 'unix:///run/docker.sock\n'])
      assert.throws(() => skopeoDaemonArgs(direction, { DOCKER_HOST: host }));
  }
  assert.throws(() => skopeoDaemonArgs('other', {}));
});
