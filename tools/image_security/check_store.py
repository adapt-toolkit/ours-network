"""Fail before product builds unless all release tools use a config-ID Docker store."""
import json
import os
import subprocess
import tempfile
import uuid
from pathlib import Path

import gate


def require_store(info, host):
    gate.demand(isinstance(host, str) and host.startswith('unix:///'), 'explicit Unix DOCKER_HOST required')
    gate.demand(info.get('Driver') == 'overlay2', 'release qualification requires classic overlay2 store')
    status = info.get('DriverStatus')
    gate.demand(isinstance(status, list) and all(isinstance(row, list) and len(row) == 2 for row in status),
                'invalid Docker store status')
    gate.demand(not any('containerd' in str(value).lower() for row in status for value in row),
                'containerd image-ID semantics are unsupported by the strict config-ID gate')


def main():
    def run(args, **kw):
        return subprocess.check_output(args, timeout=180, env=kw.pop("env", gate.docker_env()), **kw)
    info = json.loads(run(['docker', 'info', '--format', '{{json .}}']))
    require_store(info, os.environ.get('DOCKER_HOST'))
    tag = 'ours-store-probe:' + uuid.uuid4().hex
    with tempfile.TemporaryDirectory(prefix='ours-store-', dir=os.environ.get('RUNNER_TEMP')) as tmp:
        root = Path(tmp)
        (root / 'reports').mkdir()
        (root / 'proof').write_text('Disposable Ours release store qualification\n')
        (root / 'Dockerfile').write_text(
            'FROM scratch\nCOPY proof /proof\n'
            f'LABEL org.opencontainers.image.source="{gate.SOURCE}" '
            'org.opencontainers.image.version="store-probe" '
            f'org.opencontainers.image.revision="{"0" * 40}"\n')
        try:
            run(['docker', 'build', '--load', '--provenance=false', '-t', tag, str(root)])
            candidate = gate.export_candidate(tag, 'linux/amd64', root)
            gate.check_archive(root / 'candidate.tar', candidate)
            # Anonymous qualification replaces DOCKER_CONFIG; DOCKER_HOST must retain routing.
            (root / 'anonymous').mkdir()
            env = dict(gate.docker_env(), DOCKER_CONFIG=str(root / 'anonymous'))
            fresh = json.loads(run(['docker', 'image', 'inspect', tag], env=env))[0]
            gate.demand(fresh['Id'] == candidate['id'], 'fresh Docker config selected another daemon')
            run(['docker', 'image', 'save', '-o', str(root / 'anonymous.tar'), tag], env=env)
            gate.check_archive(root / 'anonymous.tar', candidate)
            # skopeo ignores Docker CLI contexts; prove its daemon transport shares this host.
            run(['skopeo', 'copy', '--src-daemon-host', os.environ['DOCKER_HOST'],
                 'docker-daemon:' + tag, 'docker-archive:' + str(root / 'skopeo.tar')])
            gate.check_archive(root / 'skopeo.tar', candidate)
            run(['skopeo', 'copy', '--dest-daemon-host', os.environ['DOCKER_HOST'],
                 'docker-archive:' + str(root / 'skopeo.tar'), 'docker-daemon:' + tag + '-import'])
            imported = gate.export_candidate(tag + '-import', 'linux/amd64', root)
            gate.demand(imported == candidate, 'skopeo destination selected another config or daemon')
            gate.check_archive(root / 'candidate.tar', imported)
            print(json.dumps({'driver': info['Driver'], 'config_id': candidate['id'],
                              'config_id_export_verified': True, 'fresh_config_same_daemon': True,
                              'skopeo_same_daemon': True}))
        finally:
            subprocess.run(['docker', 'image', 'rm', tag, tag + '-import'], check=False, capture_output=True, timeout=60)


if __name__ == '__main__':
    main()
