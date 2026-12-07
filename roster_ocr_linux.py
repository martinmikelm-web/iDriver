"""Tesseract worker for deployed iDriver. Image data stays on this server."""

from hashlib import sha256
import json
import os
from pathlib import Path
import sys
import tempfile
from urllib.request import urlopen


MODEL_ROOT = 'https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/65727574dfcd264acbb0c3e07860e4e9e9b22185/'
MODEL_HASHES = {
    'ces': '934bcaf97ef3348413263331131c9fa7f55f30db333c711929c124fb635f7e1b',
    'eng': '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2',
}


def prepare_models(directory=None):
    directory = Path(directory) if directory else Path(__file__).with_name('data') / 'ocr'
    directory.mkdir(parents=True, exist_ok=True)
    for language, digest in MODEL_HASHES.items():
        name = f'{language}.traineddata'
        path = directory / name
        if path.is_file() and sha256(path.read_bytes()).hexdigest() == digest:
            continue
        with urlopen(MODEL_ROOT + name, timeout=15) as response:
            data = response.read(8 * 1024 * 1024)
        if sha256(data).hexdigest() != digest:
            raise RuntimeError('Kontrolní součet OCR modelu nesouhlasí.')
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as buffer:
            temporary = Path(buffer.name)
            try:
                buffer.write(data)
                buffer.close()
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)
    return directory


def group_words(words, width, height):
    rows = []
    for word in sorted(words, key=lambda word: (word[1] + word[3]) / 2):
        center = (word[1] + word[3]) / 2
        if rows and abs(rows[-1][0] - center) <= (word[3] - word[1]) * .60:
            rows[-1][1].append(word)
        else:
            rows.append((center, [word]))
    lines, boxes = [], []
    for _, row in rows:
        groups = []
        for word in sorted(row, key=lambda word: word[0]):
            if not groups or word[0] - groups[-1][-1][2] > width * .014:
                groups.append([])
            groups[-1].append(word)
        line = []
        for group in groups:
            text = ' '.join(word[4] for word in group)
            line.append(text)
            left, right = group[0][0], max(word[2] for word in group)
            top, bottom = min(word[1] for word in group), max(word[3] for word in group)
            boxes.append({'text': text, 'x': (left + right) / (2 * width), 'y': 1 - (top + bottom) / (2 * height)})
        lines.append('  '.join(line))
    return {'text': '\n'.join(lines)[:40000], 'boxes': boxes[:1500]}


def recognize(path):
    from PIL import Image, ImageOps
    from pillow_heif import register_heif_opener
    from tesserocr import OEM, PSM, RIL, PyTessBaseAPI

    register_heif_opener()
    with Image.open(path) as original:
        width, height = original.size
        if not (0 < width <= 12000 and 0 < height <= 12000 and width * height <= 50_000_000):
            raise ValueError('Nepodporované rozměry.')
        image = ImageOps.exif_transpose(original).convert('L')
    image.thumbnail((2600, 2600))
    image = ImageOps.autocontrast(image)
    with PyTessBaseAPI(path=str(prepare_models()), lang='ces+eng', oem=OEM.LSTM_ONLY, psm=PSM.SPARSE_TEXT) as engine:
        engine.SetImage(image)
        engine.Recognize()
        words = []
        cursor = engine.GetIterator()
        if cursor:
            while True:
                text = (cursor.GetUTF8Text(RIL.WORD) or '').strip()
                bounds = cursor.BoundingBox(RIL.WORD)
                if text and bounds:
                    words.append((*bounds, text))
                if not cursor.Next(RIL.WORD):
                    break
    return group_words(words, *image.size)


if __name__ == '__main__':
    os.environ.setdefault('OMP_THREAD_LIMIT', '1')
    print(json.dumps(recognize(sys.argv[1]), ensure_ascii=False))
