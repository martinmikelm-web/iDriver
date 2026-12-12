"""Run the VS Code development server and reload it when Python files change."""
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent


def source_versions():
    versions = {}
    for path in ROOT.glob('*.py'):
        try:
            versions[path] = path.stat().st_mtime_ns
        except FileNotFoundError:
            continue
    return versions


def stop_server(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def main():
    versions = source_versions()
    command = [sys.executable, str(ROOT / 'server.py')]
    process = subprocess.Popen(command, cwd=ROOT)
    try:
        while True:
            time.sleep(0.75)
            latest = source_versions()
            if latest != versions:
                versions = latest
                stop_server(process)
                process = subprocess.Popen(command, cwd=ROOT)
    except KeyboardInterrupt:
        pass
    finally:
        stop_server(process)


if __name__ == '__main__':
    main()
