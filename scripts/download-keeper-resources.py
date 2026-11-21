"""Download a reviewed resource plan without overwriting the user's original library."""
import concurrent.futures
from datetime import datetime, timezone
import hashlib
import html
import json
from pathlib import Path
import re
import ssl
import sys
import urllib.request
import uuid

import pdfplumber
import certifi

ALLOWED_HOSTS = {'www.chaosium.com', 'downloads.chaosium.com', 'www.gutenberg.org', 'gutenberg.org'}
TLS_CONTEXT = ssl.create_default_context(cafile=certifi.where())


def request(url):
    from urllib.parse import urlparse
    if urlparse(url).hostname not in ALLOWED_HOSTS:
        raise ValueError('Unexpected source host')
    response = urllib.request.urlopen(urllib.request.Request(url, headers={
        'User-Agent': 'SOMA personal reference collection; curated downloads'
    }), timeout=45, context=TLS_CONTEXT)
    if urlparse(response.url).hostname not in ALLOWED_HOSTS:
        response.close()
        raise ValueError('Unexpected redirect host')
    return response


def acquire(root, item):
    item = dict(item)
    if item.get('gutenbergId'):
        item.update({'sourcePage': f'https://www.gutenberg.org/ebooks/{item["gutenbergId"]}',
                     'url': f'https://www.gutenberg.org/ebooks/{item["gutenbergId"]}.txt.utf-8',
                     'format': 'txt', 'edition': 'Original fiction; not RPG rules', 'audience': 'keeper_reference',
                     'use': 'Primary mythos fiction for lore, atmosphere and narrative study.',
                     'rights': 'See retained Project Gutenberg license and the copyright statement on the item page.'})
    target = root / item['relativePath']
    if not target.resolve().is_relative_to(root.resolve()):
        raise ValueError('Resource path escapes collection')
    item['file'] = str(target)
    try:
        if item.get('gutenbergId'):
            with request(item['sourcePage']) as response:
                page = response.read(2*1024*1024).decode('utf-8')
            plain = html.unescape(re.sub('<[^>]+>', ' ', page))
            plain = ' '.join(plain.split())
            if 'Public domain in the USA' not in plain:
                raise ValueError('Project Gutenberg item did not provide the expected rights statement')
            item['rightsAsStatedBySource'] = 'Public domain in the USA; retain the included Project Gutenberg terms.'
        if target.exists():
            data = target.read_bytes()
            item['downloadStatus'] = 'EXISTING_FILE_PRESERVED'
        else:
            with request(item['url']) as response:
                data = response.read(50*1024*1024+1)
                item['resolvedUrl'] = response.url
            if len(data) > 50*1024*1024:
                raise ValueError('Download exceeds 50 MB limit')
            if item['format'] == 'pdf' and not data.startswith(b'%PDF-'):
                raise ValueError('Source did not return a PDF')
            if item['format'] == 'txt':
                text = data.decode('utf-8-sig')
                if '*** START OF' not in text or 'PROJECT GUTENBERG' not in text.upper() or len(text) < 3000:
                    raise ValueError('Source did not return the expected Gutenberg text')
            target.parent.mkdir(parents=True, exist_ok=True)
            # Exclusive creation: a newly appeared user file is never overwritten.
            with target.open('xb') as output:
                output.write(data)
            item['downloadStatus'] = 'DOWNLOADED'
        item['bytes'] = len(data)
        item['sha256'] = hashlib.sha256(data).hexdigest()
        if item['format'] == 'pdf':
            if not data.startswith(b'%PDF-'):
                raise ValueError('Existing file is not a PDF')
            with pdfplumber.open(target) as pdf:
                item['pageCount'] = len(pdf.pages)
                if not pdf.pages:
                    raise ValueError('PDF has no pages')
        else:
            text = data.decode('utf-8-sig')
            item['characters'] = len(text)
        item['verified'] = True
    except Exception as error:
        item['verified'] = False
        item['error'] = str(error)[:500]
    print(json.dumps({'title': item['title'], 'verified': item['verified'],
                      'bytes': item.get('bytes'), 'error': item.get('error')}), flush=True)
    return item


def main():
    plan = json.loads(Path('config/keeper-download-plan.json').read_text(encoding='utf-8'))
    root = Path(plan['destination'])
    root.mkdir(parents=True, exist_ok=True)
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(lambda item: acquire(root, item), plan['items']))
    manifest = {'collection': plan['collection'], 'retrievedAt': datetime.now(timezone.utc).isoformat(),
                'originalLibraryFilesModified': False, 'keeperSearchIndexed': False,
                'items': results, 'verifiedCount': sum(bool(item['verified']) for item in results)}
    temp = root / f'.manifest-{uuid.uuid4().hex}.tmp'
    temp.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')
    temp.replace(root / 'sources.json')
    Path('data/tabletop/references').mkdir(parents=True, exist_ok=True)
    Path('data/tabletop/references/additional-resources-manifest.json').write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps({'root': str(root), 'verified': manifest['verifiedCount'], 'planned': len(results)}), flush=True)
    if manifest['verifiedCount'] != len(results):
        sys.exit(1)


if __name__ == '__main__':
    main()
