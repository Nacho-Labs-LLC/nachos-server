#!/usr/bin/env python3
"""Actual-image mode regression: permissive checkout/native RED, normalized GREEN.
Only creates uniquely tagged disposable local images; never changes host sources.
"""
import argparse
import pathlib
import secrets
import shlex
import subprocess

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--host', required=True)
p.add_argument('--host-root', required=True)
p.add_argument('--image', required=True)
p.add_argument('--build-image', required=True)
p.add_argument('--negative-image', help='Optional retained pre-fix actual image; must fail the same oracle')
a = p.parse_args()
root = pathlib.Path(__file__).resolve().parents[1]
normalizer = '&& chmod -R u=rwX,go=rX,a-s,a-t /runtime-app'
docker = (root / 'Dockerfile').read_text()
assert docker.count(normalizer) == 1
stages = docker[docker.index('FROM build AS production-dependencies'):]
# Simulate checkout leakage and npm/postinstall extraction modes, including
# directory write, existing JS/SQL/package write and native library write.
fixture = '''RUN chmod 0777 /app/schema /app/node_modules/onnxruntime-node/bin/napi-v6/linux/x64 \\
    && chmod 0666 /app/package.json /app/schema/*.sql /app/dist/*.js \\
    /app/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/*.so
'''
stages = stages.replace('RUN npm prune --omit=dev\n', 'RUN npm prune --omit=dev\n' + fixture)
prefix = 'FROM ' + a.build_image + ' AS build\n'
suffix = secrets.token_hex(6)
created = []

def remote(args, **kwargs):
    return subprocess.run(['ssh', a.host, shlex.join(args)], timeout=1200, **kwargs)

def oracle(image, expected):
    result = remote(['docker', 'run', '--rm', '-v', a.host_root + '/tests/container-surface.test.mjs:/container-surface.test.mjs:ro', image, '--test', '--test-reporter=tap', '/container-surface.test.mjs'], capture_output=True, text=True)
    print(result.stdout + result.stderr, flush=True)
    assert result.returncode == expected, (image, result.returncode, expected)
    if expected:
        assert 'not ok 3 - all shipped application/native entries' in result.stdout
        assert '# pass 2' in result.stdout and '# fail 1' in result.stdout
    else:
        assert '# pass 3' in result.stdout and '# fail 0' in result.stdout
    print(image, 'expected', expected, 'PASS', flush=True)

try:
    if a.negative_image:
        oracle(a.negative_image, 1)
    for mode in ['red', 'green']:
        tag = 'company-brain-modes-' + suffix + ':' + mode
        created.append(tag)
        text = prefix + stages
        if mode == 'red':
            text = text.replace(' \\\n    ' + normalizer, '')
            assert normalizer not in text
        result = remote(['docker', 'build', '-t', tag, '-f', '-', a.host_root], input=text, text=True)
        result.check_returncode()
        oracle(tag, 1 if mode == 'red' else 0)
    oracle(a.image, 0)
finally:
    for tag in reversed(created):
        remote(['docker', 'image', 'rm', tag], capture_output=True).check_returncode()
        result = remote(['docker', 'image', 'inspect', tag], capture_output=True)
        assert result.returncode != 0
    print('Verified disposable fixture image tags removed; prior images/source untouched', flush=True)
