"""Read-only PDF inventory and sampled extraction checks; never changes source books."""
import argparse
import hashlib
import json
from pathlib import Path
import time

import pdfplumber


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', required=True)
    parser.add_argument('--output', default='data/tabletop/references/library-inventory.json')
    args = parser.parse_args()
    root = Path(args.source)
    records = []
    for source in sorted(root.glob('*.pdf')):
        entry = {'file': str(source), 'name': source.name, 'bytes': source.stat().st_size,
                 'modifiedNs': source.stat().st_mtime_ns, 'samples': []}
        digest = hashlib.sha256()
        with source.open('rb') as stream:
            for block in iter(lambda: stream.read(1024*1024), b''):
                digest.update(block)
        entry['sha256'] = digest.hexdigest()
        try:
            with pdfplumber.open(source) as pdf:
                entry['pageCount'] = len(pdf.pages)
                entry['metadataTitle'] = str(pdf.metadata.get('Title', ''))
                for index in sorted({0, 1, min(7, len(pdf.pages)-1), min(19, len(pdf.pages)-1)}):
                    if index >= len(pdf.pages):
                        continue
                    text = pdf.pages[index].extract_text() or ''
                    entry['samples'].append({'pdfPage': index+1, 'characters': len(text.strip()),
                                             'words': len(text.split())})
                    pdf.pages[index].close()
                body_samples = [sample for sample in entry['samples'] if sample['pdfPage'] >= 8]
                entry['sampleStatus'] = 'TEXT_FOUND' if any(sample['characters'] >= 100 for sample in body_samples) else 'OCR_OR_EXTRACTION_REVIEW'
        except Exception as error:
            entry['sampleStatus'] = 'EXTRACTION_FAILED'
            entry['error'] = str(error)[:500]
        records.append(entry)
        print(json.dumps({'name': source.name, 'pages': entry.get('pageCount'),
                          'status': entry['sampleStatus'], 'samples': entry['samples']}), flush=True)
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps({'sourceRoot': str(root), 'observedAtUnix': int(time.time()),
        'sourceAccess': 'read_only', 'indexedForKeeperSearch': False,
        'scope': 'Top-level PDFs; four sample pages per book, not a full extraction or completeness audit',
        'books': records}, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main()
