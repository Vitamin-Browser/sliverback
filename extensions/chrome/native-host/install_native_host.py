#!/usr/bin/env python3
"""Register Sliverback's Chrome Native Messaging host (`dev.sliverback.host`).

Apps that embed Sliverback register this same host under their own identity instead of forking it:
--host-name / --description rename it, --home picks its store, --daemon points it at the app's daemon
(a .mjs/.js file runs under node, anything else is executed directly), --port sets the first daemon port
(0 = any free port), --own-daemon makes the host restart the daemon and stop it with the browser, and
--launcher NAME=COMMAND defines the CLI launchers its `developer-tools` operation writes (see host.py).

Registers the host for Chrome (stable/beta/dev), Chromium, Brave and Edge on Linux and macOS
(manifest files) and Windows (`reg add` under HKCU). By default every installed browser is
detected; use --browser to pick explicitly.

A small wrapper script (`.sh` / `.bat`) is generated under ~/.sliverback/native-host/ that bakes in
absolute paths to node and python. Browsers launched from a desktop icon do not inherit your shell
PATH (nvm, asdf, Homebrew, ...), so a bare `node` would not be found when the host starts the daemon.
"""
import argparse
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys

HOST_NAME = 'dev.sliverback.host'
HOST_NAME_RE = re.compile(r'^[a-z0-9_]+(\.[a-z0-9_]+)*$')  # Chrome's rule for native messaging host names
EXT_ID_RE = re.compile(r'^[a-p]{32}$')
LAUNCHER_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]*$')
SCRIPT_SUFFIXES = ('.mjs', '.js', '.cjs')

# name -> profile root, relative to $HOME on Linux/macOS. NativeMessagingHosts lives inside it.
POSIX_ROOTS = {
    'linux': {
        'chrome': '.config/google-chrome',
        'chrome-beta': '.config/google-chrome-beta',
        'chrome-dev': '.config/google-chrome-unstable',
        'chromium': '.config/chromium',
        'brave': '.config/BraveSoftware/Brave-Browser',
        'edge': '.config/microsoft-edge',
    },
    'darwin': {
        'chrome': 'Library/Application Support/Google/Chrome',
        'chrome-beta': 'Library/Application Support/Google/Chrome Beta',
        'chrome-dev': 'Library/Application Support/Google/Chrome Dev',
        'chromium': 'Library/Application Support/Chromium',
        'brave': 'Library/Application Support/BraveSoftware/Brave-Browser',
        'edge': 'Library/Application Support/Microsoft Edge',
    },
}

# name -> (registry key under HKCU, user-data dir relative to %LOCALAPPDATA% used for detection).
# Chrome stable/beta/dev share one registry key.
WINDOWS_BROWSERS = {
    'chrome': (r'Software\Google\Chrome\NativeMessagingHosts', r'Google\Chrome\User Data'),
    'chrome-beta': (r'Software\Google\Chrome\NativeMessagingHosts', r'Google\Chrome Beta\User Data'),
    'chrome-dev': (r'Software\Google\Chrome\NativeMessagingHosts', r'Google\Chrome Dev\User Data'),
    'chromium': (r'Software\Chromium\NativeMessagingHosts', r'Chromium\User Data'),
    'brave': (r'Software\BraveSoftware\Brave-Browser\NativeMessagingHosts', r'BraveSoftware\Brave-Browser\User Data'),
    'edge': (r'Software\Microsoft\Edge\NativeMessagingHosts', r'Microsoft\Edge\User Data'),
}

BROWSER_NAMES = ['chrome', 'chrome-beta', 'chrome-dev', 'chromium', 'brave', 'edge']


def platform_key():
    if sys.platform == 'win32':
        return 'win32'
    if sys.platform == 'darwin':
        return 'darwin'
    return 'linux'


def sliverback_home(explicit=None):
    return Path(explicit or os.environ.get('SLIVERBACK_HOME') or Path.home() / '.sliverback').expanduser()


def host_name(value):
    if not HOST_NAME_RE.match(value) or len(value) > 255:
        raise argparse.ArgumentTypeError(
            f'invalid native messaging host name {value!r}: use lowercase letters, digits, underscores and dots (e.g. com.example.sliverback)'
        )
    return value


def launcher(value):
    name, sep, command = value.partition('=')
    try:
        argv = shlex.split(command)
    except ValueError as err:
        raise argparse.ArgumentTypeError(f'invalid launcher {value!r}: {err}')
    if not sep or not LAUNCHER_NAME_RE.match(name) or not argv:
        raise argparse.ArgumentTypeError(f'invalid launcher {value!r}: expected NAME=COMMAND [ARGS...] with NAME a plain file name')
    return name, argv


def extension_id(value):
    if not EXT_ID_RE.match(value):
        raise argparse.ArgumentTypeError(
            f'invalid Chrome extension ID {value!r}: expected 32 characters in a-p '
            '(copy it from chrome://extensions with Developer mode on)'
        )
    return value


def resolve_node(explicit, required=True):
    candidate = explicit or os.environ.get('NODE_BIN') or shutil.which('node')
    if not candidate and not required:
        return None
    if not candidate:
        raise SystemExit('Could not find `node` on PATH. Pass its absolute path with --node /path/to/node.')
    path = Path(candidate).expanduser()
    if not path.is_absolute():
        found = shutil.which(str(path))
        path = Path(found) if found else path.resolve()
    path = path.resolve()
    if not path.is_file() or not os.access(path, os.X_OK):
        raise SystemExit(f'node binary is not an executable file: {path}')
    return path


def write_wrapper(name, host_script, node_path, python_path, home, home_override, config):
    """Create the launcher the browser executes; returns its absolute path.

    `config` (daemon / port / ownDaemon / launchers, see host.py) is written next to it and passed to the host.
    """
    out_dir = home / 'native-host'
    out_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    config_path = None
    if config:
        config_path = out_dir / f'{name}.config.json'
        config_path.write_text(json.dumps(config, indent=2) + '\n')
    if platform_key() == 'win32':
        wrapper = out_dir / f'{name}.bat'

        def q(value):
            return str(value).replace('%', '%%')

        lines = ['@echo off']
        if node_path:
            lines += [f'set "NODE_BIN={q(node_path)}"', f'set "PATH={q(node_path.parent)};%PATH%"']
        if home_override:
            lines.append(f'set "SLIVERBACK_HOME={q(home_override)}"')
        if config_path:
            lines.append(f'set "SLIVERBACK_HOST_CONFIG={q(config_path)}"')
        lines.append(f'"{q(python_path)}" "{q(host_script)}" %*')
        wrapper.write_text('\r\n'.join(lines) + '\r\n')
        return wrapper

    wrapper = out_dir / f'{name}.sh'
    lines = ['#!/bin/sh', '# Generated by install_native_host.py. Re-run it after moving the repo or changing node.']
    if node_path:
        lines += [f'NODE_BIN={shlex.quote(str(node_path))}', f'PATH={shlex.quote(str(node_path.parent))}:"$PATH"', 'export NODE_BIN PATH']
    for variable, value in (('SLIVERBACK_HOME', home_override), ('SLIVERBACK_HOST_CONFIG', config_path)):
        if value:
            lines += [f'{variable}={shlex.quote(str(value))}', f'export {variable}']
    lines.append(f'exec {shlex.quote(str(python_path))} {shlex.quote(str(host_script))} "$@"')
    wrapper.write_text('\n'.join(lines) + '\n')
    wrapper.chmod(0o755)
    return wrapper


def build_manifest(name, description, wrapper, ids):
    return {
        'name': name,
        'description': description,
        'path': str(wrapper),
        'type': 'stdio',
        'allowed_origins': [f'chrome-extension://{ext_id}/' for ext_id in ids],
    }


def detect_browsers():
    key = platform_key()
    found = []
    if key == 'win32':
        local = Path(os.environ.get('LOCALAPPDATA') or Path.home() / 'AppData/Local')
        for name in BROWSER_NAMES:
            if (local / WINDOWS_BROWSERS[name][1]).exists():
                found.append(name)
    else:
        roots = POSIX_ROOTS[key]
        for name in BROWSER_NAMES:
            if (Path.home() / roots[name]).exists():
                found.append(name)
    return found


def select_browsers(requested):
    names = []
    for item in requested or ['auto']:
        if item == 'all':
            names.extend(BROWSER_NAMES)
        elif item == 'auto':
            detected = detect_browsers()
            if not detected:
                print('No Chromium-family browser profile found; defaulting to Chrome.', file=sys.stderr)
                detected = ['chrome']
            names.extend(detected)
        else:
            names.append(item)
    return list(dict.fromkeys(names))


def install_posix(name, manifest):
    target_dir = Path.home() / POSIX_ROOTS[platform_key()][name] / 'NativeMessagingHosts'
    return write_manifest(target_dir, manifest)


def write_manifest(target_dir, manifest):
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / f'{manifest["name"]}.json'
    target.write_text(json.dumps(manifest, indent=2) + '\n')
    return target


def install_windows(name, manifest, home):
    reg_key, _ = WINDOWS_BROWSERS[name]
    manifest_path = write_manifest(home / 'native-host', manifest)
    full_key = f'HKCU\\{reg_key}\\{manifest["name"]}'
    subprocess.run(
        ['reg', 'add', full_key, '/ve', '/t', 'REG_SZ', '/d', str(manifest_path), '/f'],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    return f'{manifest_path} (registry: {full_key})'


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('extension_ids', metavar='extension_id', nargs='+', type=extension_id,
                    help='Chrome extension ID(s) from chrome://extensions (32 chars, a-p). Pass several to allow more than one.')
    ap.add_argument('--browser', action='append', choices=['auto', 'all', *BROWSER_NAMES],
                    help='Browser(s) to register (default: auto-detect installed ones). May be repeated.')
    ap.add_argument('--node', help='Absolute path to the node binary to bake into the host wrapper (default: node on PATH).')
    ap.add_argument('--manifest-dir', type=Path,
                    help='Write the manifest only into this directory (skips browser detection and the Windows registry).')
    ap.add_argument('--host-name', type=host_name, default=HOST_NAME,
                    help=f'Native messaging host name the extension connects to (default: {HOST_NAME}).')
    ap.add_argument('--description', default='Sliverback local companion daemon bridge', help='Manifest description.')
    ap.add_argument('--home', type=Path,
                    help='Store the host connects to and keeps its launcher in (default: $SLIVERBACK_HOME or ~/.sliverback).')
    ap.add_argument('--daemon', type=Path,
                    help='Daemon the host starts when none is running: a .mjs/.js file runs under node, anything else is executed '
                         "directly (default: this package's src/sliverback_daemon.mjs). Needs no node when it is not a script.")
    ap.add_argument('--port', type=int,
                    help='SLIVERBACK_PORT for the first daemon start, 0 for any free port (default: the daemon default).')
    ap.add_argument('--own-daemon', action='store_true',
                    help='Restart the daemon if it dies and stop it when the browser disconnects (default: it keeps running).')
    ap.add_argument('--launcher', action='append', type=launcher, default=[], metavar='NAME=COMMAND',
                    help='CLI launcher the host writes for the `developer-tools` operation (default: sliverback and git-remote-sliverback). May be repeated.')
    args = ap.parse_args()
    if args.port is not None and not 0 <= args.port < 65536:
        ap.error('--port must be between 0 and 65535')

    ids = list(dict.fromkeys(args.extension_ids))
    host_script = Path(__file__).resolve().with_name('host.py')
    config = {}
    if args.daemon:
        daemon = args.daemon.expanduser().resolve()
        if not daemon.is_file():
            ap.error(f'--daemon is not a file: {daemon}')
        config['daemon'] = str(daemon)
    if args.port is not None:
        config['port'] = args.port
    if args.own_daemon:
        config['ownDaemon'] = True
    if args.launcher:
        config['launchers'] = dict(args.launcher)
    node_path = resolve_node(args.node, required=not args.daemon or args.daemon.suffix in SCRIPT_SUFFIXES)
    python_path = Path(sys.executable).resolve()
    home_override = str(args.home.expanduser().absolute()) if args.home else os.environ.get('SLIVERBACK_HOME')
    home = sliverback_home(home_override)
    wrapper = write_wrapper(args.host_name, host_script, node_path, python_path, home, home_override, config)
    manifest = build_manifest(args.host_name, args.description, wrapper, ids)

    if args.manifest_dir:
        print(f'Installed {write_manifest(args.manifest_dir, manifest)}')
    else:
        for name in select_browsers(args.browser):
            try:
                installed = install_windows(name, manifest, home) if platform_key() == 'win32' else install_posix(name, manifest)
            except (OSError, subprocess.CalledProcessError) as err:
                print(f'Failed to register for {name}: {err}', file=sys.stderr)
                continue
            print(f'Installed [{name}] {installed}')

    print(f'Host launcher: {wrapper}')
    if node_path:
        print(f'node:          {node_path} (re-run this script after changing Node versions)')
    print(f'Allowed IDs:   {", ".join(ids)}')
    print('Reload the extension (or restart the browser) so it picks up the host.')


if __name__ == '__main__':
    main()
