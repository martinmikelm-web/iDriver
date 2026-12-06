import json
from pathlib import Path
import platform
import subprocess
import tempfile


def image_text(environ):
    length = int(environ.get('CONTENT_LENGTH') or 0)
    if not 0 < length <= 15 * 1024 * 1024:
        raise ValueError('Použijte obrázek do 15 MB.')
    if platform.system() != 'Darwin':
        raise RuntimeError('Rozpoznávání obrázků je dostupné v lokálním iDriveru na macOS.')
    image = environ['wsgi.input'].read(length)
    if image.startswith(b'\x89PNG\r\n\x1a\n'):
        extension = 'png'
    elif image.startswith(b'\xff\xd8\xff'):
        extension = 'jpg'
    elif image[4:8] == b'ftyp' and image[8:12] in (b'heic', b'heix', b'mif1', b'hevc'):
        extension = 'heic'
    else:
        raise ValueError('Použijte obrázek PNG, JPEG nebo HEIC.')
    with tempfile.TemporaryDirectory(prefix='idriver-ocr-') as folder:
        path = Path(folder) / f'roster.{extension}'
        path.write_bytes(image)
        cache = Path.home() / 'Library' / 'Caches' / 'iDriver' / 'SwiftModules'
        try:
            cache.mkdir(parents=True, exist_ok=True)
            process = subprocess.run(['/usr/bin/swift', '-module-cache-path', str(cache),
                                      str(Path(__file__).with_suffix('.swift')), str(path)],
                                     capture_output=True, timeout=240, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            raise RuntimeError('Rozpoznání obrázku se nepodařilo dokončit.') from error
        if process.returncode:
            raise RuntimeError('Obrázek se nepodařilo přečíst. Ověřte formát a rozměry.')
    try:
        result = json.loads(process.stdout)
    except ValueError as error:
        raise RuntimeError('Rozpoznaný text se nepodařilo načíst.') from error
    return {'text': result['text'][:40000], 'boxes': result['boxes'][:1500]}
