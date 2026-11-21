"""Acquire the reviewed Necronomicon reference pack without replacing library files."""
from datetime import datetime, timezone
import hashlib
import html
import importlib.util
import io
import json
from pathlib import Path
import re

from PIL import Image

spec = importlib.util.spec_from_file_location('keeper_downloads', Path(__file__).with_name('download-keeper-resources.py'))
downloads = importlib.util.module_from_spec(spec)
spec.loader.exec_module(downloads)
downloads.ALLOWED_HOSTS.update({'repository.library.brown.edu', 'www.hplovecraft.com', 'www.hrgiger.com'})
ROOT = Path(r'\\192.0.2.67\Soma\Call of Cthulhu\Additional Resources\2026-10-28\Necronomicon and Forbidden Books')
LOCAL = Path('data/tabletop/references')


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as source:
        for block in iter(lambda: source.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def preserve_write(relative, data):
    target = ROOT / relative
    if not target.resolve().is_relative_to(ROOT.resolve()):
        raise ValueError('Resource escapes collection')
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        if target.read_bytes() != data:
            raise ValueError(f'Existing file differs; preserved: {relative}')
    else:
        with target.open('xb') as out:
            out.write(data)
    return target


def get(url):
    with downloads.request(url) as response:
        payload = response.read(50 * 1024 * 1024 + 1)
    if len(payload) > 50 * 1024 * 1024:
        raise ValueError('Resource exceeds size limit')
    return payload


def save(relative, data, title, url, continuity, rights, **extra):
    target = preserve_write(relative, data)
    return dict(title=title, relativePath=relative, file=str(target), sourcePage=url,
                continuity=continuity, rights=rights, audience='keeper_reference',
                bytes=target.stat().st_size, sha256=digest(target), verified=True, **extra)


def main():
    ROOT.mkdir(parents=True, exist_ok=True)
    originals = json.loads((LOCAL / 'library-inventory.json').read_text(encoding='utf-8'))['books']
    previous = json.loads((LOCAL / 'additional-resources-manifest.json').read_text(encoding='utf-8'))['items']
    baseline = originals + previous
    # Fail before writing if the recorded baseline no longer matches the server.
    for entry in baseline:
        if digest(entry['file']) != entry['sha256']:
            raise ValueError(f'Library baseline changed: {entry["file"]}')

    results = []
    for item in [
        {'title': 'The Festival', 'gutenbergId': 68553, 'relativePath': 'Lovecraft/The Festival.txt'},
        {'title': 'The King in Yellow', 'gutenbergId': 8492, 'relativePath': 'Chambers/The King in Yellow.txt'},
        {'title': 'HR Giger - Official Books and Catalogs Bibliography',
         'relativePath': 'Other Versions/HR Giger - Books and Catalogs.pdf',
         'url': 'https://www.hrgiger.com/pdf/BOOKS_AND_CATALOGS.pdf',
         'sourcePage': 'https://hrgiger.com/books.htm', 'format': 'pdf',
         'edition': 'Bibliography; not a Necronomicon art-book download',
         'audience': 'keeper_reference', 'use': 'Identify Giger publications without confusing them with Lovecraft lore.',
         'rights': 'Publicly offered bibliography on the artist website; underlying copyright retained. Training permission not assessed.'}
    ]:
        result = downloads.acquire(ROOT, item)
        if not result['verified']:
            raise ValueError(result.get('error', 'Download failed'))
        result['continuity'] = ('chambers_original_fiction' if item.get('gutenbergId') == 8492 else
                                'lovecraft_original_fiction' if item.get('gutenbergId') else 'giger_bibliography')
        results.append(result)

    api_url = 'https://repository.library.brown.edu/api/items/bdr:425243/'
    api_bytes = get(api_url)
    metadata = json.loads(api_bytes)
    if metadata.get('primary_title') != 'History of the Necronomicon':
        raise ValueError('Unexpected Brown archival item')
    rights = metadata.get('mods_access_condition_rights_text_tsim', [])
    if 'No Copyright - United States' not in rights:
        raise ValueError('Expected archival rights statement missing')
    rights_note = 'Brown University Library states: No Copyright - United States. Credit Brown University Library, John Hay Library, Howard P. Lovecraft collection.'
    results.append(save('Lovecraft/Manuscript/Brown - Item Metadata.json', api_bytes,
                        'Brown manuscript metadata and rights', api_url, 'archival_metadata', rights_note))
    manifest_url = metadata['links']['views']['iiif_manifest']
    manifest_bytes = get(manifest_url)
    manifest = json.loads(manifest_bytes)
    results.append(save('Lovecraft/Manuscript/Brown - IIIF Manifest.json', manifest_bytes,
                        'Brown manuscript image manifest', manifest_url, 'archival_metadata', rights_note))
    canvases = manifest['sequences'][0]['canvases']
    if len(canvases) != 2:
        raise ValueError('Expected two manuscript images')
    for number, canvas in enumerate(canvases, 1):
        url = canvas['images'][0]['resource']['@id']
        data = get(url)
        with Image.open(io.BytesIO(data)) as image:
            if image.format != 'JPEG':
                raise ValueError('Archive did not return a JPEG')
            width, height = image.size
            image.verify()
        results.append(save(f'Lovecraft/Manuscript/History of the Necronomicon - Manuscript {number:02}.jpg',
                            data, f'History of the Necronomicon - manuscript image {number}', url,
                            'lovecraft_original_fiction', rights_note, width=width, height=height,
                            searchableText=False))

    text_url = 'https://www.hplovecraft.com/writings/texts/fiction/hn.aspx'
    page = get(text_url).decode('utf-8-sig')
    # Keep the original fiction only; omit the website navigation, editorial UI and copyright footer.
    start = page.index('Original title ')
    end = page.index('</div>', start)
    body = re.sub(r'\s+', ' ', page[start:end])
    body = re.sub(r'<br\s*/?>', '\n', body, flags=re.I)
    body = html.unescape(re.sub(r'<[^>]+>', '', body))
    paragraphs = [re.sub(r'\s+', ' ', line).strip() for line in body.split('\n')]
    body = '\n\n'.join(line for line in paragraphs if line)
    if len(body) < 3500 or 'Spanish reprint of Latin text' not in body:
        raise ValueError('Incomplete original history text extraction')
    header = ('History of the Necronomicon\nH. P. Lovecraft\n\n'
              'FICTION: this is the invented history of a fictional book.\n'
              f'Text source: {text_url}\nOriginal-work rights evidence: {api_url}\n'
              f'{rights_note}\nText extracted from the source HTML; this is not a manuscript transcription.\n\n---\n\n')
    results.append(save('Lovecraft/History of the Necronomicon.txt', (header + body + '\n').encode('utf-8'),
                        'History of the Necronomicon - original fiction text', text_url,
                        'lovecraft_original_fiction', rights_note, rightsEvidence=api_url))

    for relative in ['README.md', 'Evil Dead/Source Guide.md', 'Other Versions/Version Guide.md',
                     'SOMA Originals/Forbidden Book Adventure Seeds.md']:
        path = ROOT / relative
        results.append(dict(title=path.stem, relativePath=relative, file=str(path),
                            continuity='curation_or_explicitly_labeled_original', audience='keeper_reference',
                            bytes=path.stat().st_size, sha256=digest(path), verified=True,
                            origin='SOMA reference curation, 2026-10-28'))
    for item in results:
        if digest(item['file']) != item['sha256']:
            raise ValueError('Post-write checksum mismatch')
    for entry in baseline:
        if digest(entry['file']) != entry['sha256']:
            raise ValueError('An existing library source changed')
    record = dict(collection='Necronomicon and Forbidden Books', retrievedAt=datetime.now(timezone.utc).isoformat(),
                  root=str(ROOT), keeperSearchIndexed=False, trainingDatasetImported=False,
                  items=results, verifiedCount=len(results))
    verification = dict(verifiedAt=record['retrievedAt'], verifiedFiles=len(results),
                        downloadedSourceFiles=8, curatedGuideFiles=4, allAddedFilesMatch=True,
                        originalBooksUnchanged=True, previous15DownloadsUnchanged=True,
                        totalBytes=sum(item['bytes'] for item in results))
    preserve_write('sources.json', (json.dumps(record, indent=2, ensure_ascii=False) + '\n').encode('utf-8'))
    preserve_write('verification.json', (json.dumps(verification, indent=2) + '\n').encode('utf-8'))
    (LOCAL / 'necronomicon-resources-manifest.json').write_text(json.dumps(record, indent=2, ensure_ascii=False), encoding='utf-8')
    (LOCAL / 'necronomicon-download-verification.json').write_text(json.dumps(verification, indent=2), encoding='utf-8')
    print(json.dumps(verification), flush=True)


if __name__ == '__main__':
    main()
