#!/usr/bin/env python3
"""Run the real suite against an independently disposable tmpfs Postgres.
Requires host Docker via explicit SSH host, Python stdlib, local Node/npm.
Never uses .env, runtime credentials, existing databases, or persistent volumes.
"""
import argparse
import os
from pathlib import Path
import secrets
import shlex
import socket
import subprocess
import time

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--host', required=True)
parser.add_argument('--host-root', required=True, help='host-visible path to THIS isolated source worktree')
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
name = 'nachos-hardening-test-' + secrets.token_hex(6)
password = secrets.token_hex(24)  # disposable; never logged

def remote(argv, **kwargs):
    return subprocess.run(['ssh', args.host, shlex.join(argv)], check=True, **kwargs)

def sql(command):
    return remote(['docker', 'exec', '-i', name, 'psql', '-U', 'test_owner', '-d', 'test_db', '-v', 'ON_ERROR_STOP=1'],
                  input=command, text=True)

tunnel = None
created = False
try:
    remote(['docker', 'run', '-d', '--name', name, '--tmpfs', '/var/lib/postgresql/data:rw',
            '-e', 'POSTGRES_USER=test_owner', '-e', 'POSTGRES_DB=test_db',
            '-e', 'POSTGRES_PASSWORD=' + password, '-p', '127.0.0.1::5432', 'pgvector/pgvector:pg16'])
    created = True
    for attempt in range(60):
        result = subprocess.run(['ssh', args.host, shlex.join(['docker', 'exec', name, 'pg_isready', '-U', 'test_owner', '-d', 'test_db'])], capture_output=True)
        if result.returncode == 0:
            break
        time.sleep(0.5)
    else:
        raise RuntimeError('disposable Postgres did not become ready')
    sql((root / 'schema/001_init.sql').read_text())
    sql((root / 'schema/002_token_hash_unique.sql').read_text())
    sql((root / 'schema/003_entry_namespace.sql').read_text())
    sql(f"CREATE ROLE nachos_app LOGIN PASSWORD '{password}' NOSUPERUSER NOBYPASSRLS;\n"
        "GRANT CONNECT ON DATABASE test_db TO nachos_app; GRANT USAGE ON SCHEMA public TO nachos_app;\n"
        "GRANT SELECT, INSERT, UPDATE, DELETE ON entries TO nachos_app;\n"
        "GRANT SELECT, INSERT ON visibility_audit_log TO nachos_app;\n"
        "GRANT SELECT ON teams,principals TO nachos_app; GRANT UPDATE(last_used_at) ON principals TO nachos_app;\n"
        "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nachos_app;")
    remote(['env', 'CONTAINER=' + name, 'DB=test_db', 'OWNER=test_owner', 'APP_ROLE=nachos_app', 'bash', args.host_root + '/tests/proof_rls.sh'])
    sql("DELETE FROM entries; DELETE FROM visibility_audit_log;")
    port_line = remote(['docker', 'port', name, '5432/tcp'], capture_output=True, text=True).stdout.strip()
    host_port = int(port_line.rsplit(':', 1)[1])
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        local_port = sock.getsockname()[1]
    tunnel = subprocess.Popen(['ssh', '-N', '-o', 'ExitOnForwardFailure=yes', '-L',
                               f'127.0.0.1:{local_port}:127.0.0.1:{host_port}', args.host])
    for attempt in range(50):
        if tunnel.poll() is not None:
            raise RuntimeError('SSH forwarding exited')
        try:
            with socket.create_connection(('127.0.0.1', local_port), timeout=0.2):
                break
        except OSError:
            time.sleep(0.1)
    else:
        raise RuntimeError('SSH forwarding did not listen')
    env = dict(os.environ,
               NACHOS_TEST_DB_URL=f'postgresql://nachos_app:{password}@127.0.0.1:{local_port}/test_db',
               NACHOS_TEST_OWNER_DB_URL=f'postgresql://test_owner:{password}@127.0.0.1:{local_port}/test_db')
    print(f'Disposable resource: {name}; data=tmpfs; no production volume', flush=True)
    subprocess.run(['npm', 'test'], cwd=root, env=env, check=True, timeout=900)
finally:
    if tunnel is not None:
        tunnel.terminate()
        try:
            tunnel.wait(timeout=10)
        except subprocess.TimeoutExpired:
            tunnel.kill()
            tunnel.wait(timeout=5)
    if created:
        remote(['docker', 'rm', '-f', name])
        remaining = remote(['docker', 'ps', '-aq', '--filter', 'name=^/' + name + '$'], capture_output=True, text=True).stdout.strip()
        if remaining:
            raise RuntimeError('disposable container cleanup failed: ' + name)
        print('Verified disposable container removed and SSH forward stopped', flush=True)
