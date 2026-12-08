#!/usr/bin/env python3
"""Length-framed Chromium Native Messaging host for Sliverback (`dev.sliverback.host` by default).

Operations (one JSON object per frame, `{"operation": ...}`):
  connect          -> {ok, home, port, token}: discovers the local daemon (`daemon.json` + `daemon.token`
                      in $SLIVERBACK_HOME, default ~/.sliverback) and starts one when none answers.
  developer-tools  -> {ok, directory, launchers}: previews, or with `"confirm": true` writes, launcher
                      scripts in <home>/bin that pin the CLI / git remote helper to this store and daemon.
Anything else answers {ok: false, error: "unsupported_operation"}. A length header over 64 MiB (garbage,
not a real message) answers {ok: false, error: "frame_too_large"} and ends the host; a truncated frame
ends it without a reply.

`install_native_host.py` writes the optional settings below to a JSON file that its launcher passes in
$SLIVERBACK_HOST_CONFIG, so apps that embed Sliverback register this same host instead of forking it:
  daemon      path of the daemon to start: a .mjs/.js/.cjs file runs under node ($NODE_BIN), anything
              else is executed directly (e.g. a bundled binary). Default: src/sliverback_daemon.mjs.
  port        SLIVERBACK_PORT for the first daemon start (0 = any free port). Restarts reuse the port
              the daemon last had, so a connection the extension already holds stays valid.
  ownDaemon   true: restart the daemon when it dies and stop it when the browser disconnects.
              Default false: the daemon outlives the host and is shared with the CLI.
  launchers   {name: [command, args...]} for `developer-tools`. Default: the `sliverback` CLI and
              `git-remote-sliverback` from this package.
"""
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import threading
import time
import urllib.request

try:
    import fcntl
except ImportError:  # Windows: no advisory lock, concurrent hosts may race to start the daemon
    fcntl = None

ROOT = Path(__file__).resolve().parents[3]
# Catastrophe guard only: a garbage length header must not make the host allocate gigabytes.
# Real messages are a few hundred bytes; this is not a size policy.
MAX_FRAME = 64 * 1024 * 1024


class FrameTooLarge(ValueError):
    def __init__(self, size):
        super().__init__(f'Native frame exceeds limit ({size} > {MAX_FRAME} bytes)')
        self.size = size
OWNED_PROCESS = None
LAST_PORT = 0
STOP = threading.Event()


def load_config():
    path = os.environ.get('SLIVERBACK_HOST_CONFIG')
    return json.loads(Path(path).read_text()) if path else {}


def probe(home: Path):
    global LAST_PORT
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
                LAST_PORT = port
                return {'ok': True, 'home': str(home), 'port': port, 'token': token}
    except (OSError, ValueError, KeyError):
        return None


def daemon_command(config):
    entry = config.get('daemon') or str(ROOT / 'src' / 'sliverback_daemon.mjs')
    if not Path(entry).is_file():
        raise RuntimeError(f'Sliverback daemon not found: {entry}')
    if Path(entry).suffix in ('.mjs', '.js', '.cjs'):
        return [os.environ.get('NODE_BIN', 'node'), entry]
    return [entry]


def spawn_daemon(home: Path, config):
    """Start the daemon (caller holds the lock) on the port a previous one had, if known."""
    port = LAST_PORT
    if not port:
        try:
            port = int(json.loads((home / 'daemon.json').read_text())['port'])
        except (OSError, ValueError, KeyError):
            port = 0
    env = {**os.environ, 'SLIVERBACK_HOME': str(home)}
    if 0 < port < 65536:
        env['SLIVERBACK_PORT'] = str(port)
    elif config.get('port') is not None:
        env['SLIVERBACK_PORT'] = str(int(config['port']))
    with (home / 'daemon.log').open('ab') as log:
        return subprocess.Popen(daemon_command(config), env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                start_new_session=True)


def connect():
    global OWNED_PROCESS
    config = load_config()
    home = Path(os.environ.get('SLIVERBACK_HOME') or Path.home() / '.sliverback')
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    status = probe(home)
    if status:
        return status
    # Several hosts (one per extension connection) may race; only one may start a daemon.
    with (home / 'native-host.lock').open('w') as lock:
        if fcntl:
            fcntl.flock(lock, fcntl.LOCK_EX)
        status = probe(home)
        if status:
            return status
        proc = spawn_daemon(home, config)
        if config.get('ownDaemon'):
            OWNED_PROCESS = proc
        for _ in range(100):
            if proc.poll() is not None:
                raise RuntimeError(f'Sliverback daemon exited; inspect {home / "daemon.log"}')
            status = probe(home)
            if status:
                return status
            time.sleep(0.1)
    raise RuntimeError('Sliverback daemon startup timed out')


def launcher_commands(config):
    node = os.environ.get('NODE_BIN', 'node')
    return config.get('launchers') or {
        'sliverback': [node, str(ROOT / 'bin' / 'sliverback.mjs')],
        'git-remote-sliverback': [node, str(ROOT / 'bin' / 'git-remote-sliverback')],
    }


def developer_tools(confirm=False):
    config = load_config()
    home = Path(connect()['home'])
    directory = home / 'bin'
    launchers = []
    for name, command in launcher_commands(config).items():
        content = (
            '#!/usr/bin/env python3\n'
            'import json, os, sys\n'
            'from pathlib import Path\n'
            f'home = {str(home)!r}\n'
            'os.environ["SLIVERBACK_HOME"] = home\n'
            'os.environ["SLIVERBACK_DAEMON_URL"] = "http://127.0.0.1:" + str(json.loads((Path(home) / "daemon.json").read_text())["port"])\n'
            f'os.environ["PATH"] = {str(directory)!r} + os.pathsep + os.environ.get("PATH", "")\n'
            f'command = {list(command)!r}\n'
            'os.execvp(command[0], command + sys.argv[1:])\n'
        )
        file = directory / name
        launchers.append({'file': str(file), 'content': content})
        if confirm:
            directory.mkdir(mode=0o700, exist_ok=True)
            temporary = file.with_suffix('.tmp')
            temporary.write_text(content)
            temporary.chmod(0o700)
            temporary.replace(file)
    return {'ok': True, 'directory': str(directory), 'launchers': launchers}


def supervise():
    """Restart an owned daemon that died while the browser is still connected."""
    while not STOP.wait(1):
        if OWNED_PROCESS and OWNED_PROCESS.poll() is not None:
            try:
                connect()
            except Exception as err:
                print(f'Sliverback daemon restart failed: {err}', file=sys.stderr)


def read_message():
    header = sys.stdin.buffer.read(4)
    if not header:
        return None
    if len(header) != 4:
        raise ValueError('Truncated native frame')
    size = struct.unpack('<I', header)[0]
    if size > MAX_FRAME:
        raise FrameTooLarge(size)
    raw = sys.stdin.buffer.read(size)
    if len(raw) != size:
        raise ValueError('Truncated native message')
    return raw


def write_message(obj):
    data = json.dumps(obj).encode('utf-8')
    sys.stdout.buffer.write(struct.pack('<I', len(data)) + data)
    sys.stdout.buffer.flush()


def handle(raw):
    try:
        request = json.loads(raw)
        if request.get('operation') == 'connect':
            return connect()
        if request.get('operation') == 'developer-tools':
            return developer_tools(request.get('confirm') is True)
        return {'ok': False, 'error': 'unsupported_operation'}
    except Exception as err:
        return {'ok': False, 'error': str(err)}


def main():
    if load_config().get('ownDaemon'):
        threading.Thread(target=supervise, daemon=True).start()
    while True:
        try:
            raw = read_message()
        except FrameTooLarge as err:
            # Say why before exiting (the unread body leaves the stream unusable).
            write_message({'ok': False, 'error': 'frame_too_large', 'size': err.size, 'limit': MAX_FRAME})
            raise
        if raw is None:
            return
        write_message(handle(raw))


if __name__ == '__main__':
    try:
        main()
    finally:
        STOP.set()
        if OWNED_PROCESS and OWNED_PROCESS.poll() is None:
            OWNED_PROCESS.terminate()
