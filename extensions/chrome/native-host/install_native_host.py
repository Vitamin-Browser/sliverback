#!/usr/bin/env python3
"""Register Sliverback's Chrome Native Messaging host (`dev.sliverback.host`)."""
import argparse
import json
from pathlib import Path
import platform
import stat

HOST_NAME = 'dev.sliverback.host'


def default_manifest_dir():
    system = platform.system()
    if system == 'Darwin':
        return Path.home() / 'Library/Application Support/Google/Chrome/NativeMessagingHosts'
    return Path.home() / '.config/google-chrome/NativeMessagingHosts'


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('extension_id', help='Chrome extension ID from chrome://extensions')
    ap.add_argument('--manifest-dir', type=Path, default=default_manifest_dir())
    args = ap.parse_args()

    host_script = Path(__file__).resolve().with_name('host.py')
    host_script.chmod(host_script.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    args.manifest_dir.mkdir(parents=True, exist_ok=True)
    manifest = {
        'name': HOST_NAME,
        'description': 'Sliverback local companion daemon bridge',
        'path': str(host_script),
        'type': 'stdio',
        'allowed_origins': [f'chrome-extension://{args.extension_id}/'],
    }
    target = args.manifest_dir / f'{HOST_NAME}.json'
    target.write_text(json.dumps(manifest, indent=2) + '\n')
    print(f'Installed {target}')


if __name__ == '__main__':
    main()
