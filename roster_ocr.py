import json
from pathlib import Path
import platform
from threading import BoundedSemaphore
import subprocess
import sys
import tempfile


_ocr_slot = BoundedSemaphore(1)


def image_text(environ):
    length = int(environ.get('CONTENT_LENGTH') or 0)
    if not 0 < length <= 15 * 1024 * 1024:
        raise ValueError('Použijte obrázek do 15 MB.')
    image = environ['wsgi.input'].read(length)
    if image.startswith(b'\x89PNG\r\n\x1a\n'):
        extension = 'png'
    elif image.startswith(b'\xff\xd8\xff'):
        extension = 'jpg'
    elif image[4:8] == b'ftyp' and image[8:12] in (b'heic', b'heix', b'mif1', b'hevc', b'msf1'):
        extension = 'heic'
    else:
        raise ValueError('Použijte obrázek PNG, JPEG nebo HEIC.')
    with tempfile.TemporaryDirectory(prefix='idriver-ocr-') as folder:
        path = Path(folder) / f'roster.{extension}'
        path.write_bytes(image)
        try:
            if platform.system() == 'Darwin':
                cache = Path.home() / 'Library' / 'Caches' / 'iDriver' / 'SwiftModules'
                cache.mkdir(parents=True, exist_ok=True)
                command = ['/usr/bin/swift', '-module-cache-path', str(cache), str(Path(__file__).with_suffix('.swift'))]
            else:
                command = [sys.executable, str(Path(__file__).with_name('roster_ocr_linux.py'))]
            if not _ocr_slot.acquire(blocking=False):
                raise RuntimeError('Rozpoznávání právě zpracovává jiný obrázek. Zkuste to za chvíli.')
            try:
                process = subprocess.run([*command, str(path)], capture_output=True, timeout=240, check=False)
            finally:
                _ocr_slot.release()
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError('Rozpoznání obrázku se nepodařilo dokončit.') from error
        if process.returncode:
            raise RuntimeError('Obrázek se nepodařilo přečíst. Ověřte formát a rozměry.')
    try:
        result = json.loads(process.stdout)
    except ValueError as error:
        raise RuntimeError('Rozpoznaný text se nepodařilo načíst.') from error
    return {'text': result['text'][:40000], 'boxes': result['boxes'][:1500]}
