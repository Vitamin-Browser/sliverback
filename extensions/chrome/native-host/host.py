#!/usr/bin/env python3
"""Length-framed Chrome Native Messaging host for standalone Sliverback (`dev.sliverback.host`)."""
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[3]


def probe(home: Path):
    try:
        info = json.loads((home / 'daemon.json').read_text())
        token = (home / 'daemon.token').read_text().strip()
        port = int(info['port'])
        if not 0 < port < 65536 or not token:
            return None
        req = urllib.request.Request(
            f'http://127.0.0.1:{port}/v1/status?readiness=1',
            headers={'X-Sliverback-Token': token},
        )
        with urllib.request.urlopen(req, timeout=1) as resp:
            if resp.status == 200:
                return {'ok': True, 'home': str(home), 'port': port, 'token': token}
    except (OSError, ValueError, KeyError):
        return None


def connect():
    home = Path(os.environ.get('SLIVERBACK_HOME') or Path.home() / '.sliverback')
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    status = probe(home)
    if status:
        return status
    with (home / 'daemon.log').open('ab') as log:
        cmd = [os.environ.get('NODE_BIN', 'node'), str(ROOT / 'src' / 'sliverback_daemon.mjs')]
        proc = subprocess.Popen(
            cmd,
            env={**os.environ, 'SLIVERBACK_HOME': str(home)},
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            start_new_session=True,
        )
    for _ in range(80):
        if proc.poll() is not None:
            raise RuntimeError('Sliverback daemon exited; inspect ~/.sliverback/daemon.log')
        status = probe(home)
        if status:
            return status
        time.sleep(0.1)
    raise RuntimeError('Sliverback daemon startup timed out')


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    msg_len = struct.unpack('<I', raw_len)[0]
    return json.loads(sys.stdin.buffer.read(msg_len).decode('utf-8'))


def write_message(obj):
    data = json.dumps(obj).encode('utf-8')
    sys.stdout.buffer.write(struct.pack('<I', len(data)) + data)
    sys.stdout.buffer.flush()


def main():
    while True:
        msg = read_message()
        if msg is None:
            break
        try:
            if msg.get('operation') == 'connect':
                write_message(connect())
            else:
                write_message({'ok': False, 'error': 'unknown_operation'})
        except Exception as err:
            write_message({'ok': False, 'error': str(err)})


if __name__ == '__main__':
    main()
