import fs from 'node:fs/promises';
import path from 'node:path';
import hunt from '../server/utils/KevinLogHunt.cjs';

if (process.platform !== 'win32' || !hunt.providerRoot) throw new Error('Windows account profile required');
const { RELEASE, providerRoot, verifyArchive } = hunt;
const target = path.join(providerRoot, 'release.zip');
try {
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.size !== RELEASE.bytes || !verifyArchive(await fs.readFile(target))) throw new Error('Existing provider differs from pinned release');
    console.log('Pinned Hayabusa ' + RELEASE.version + ' is already installed. No logs were scanned.');
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const response = await fetch(RELEASE.url, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok || !response.body) throw new Error('Hayabusa download failed');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > RELEASE.bytes) throw new Error('Download exceeds pinned size');
        chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, size);
    if (!verifyArchive(bytes)) throw new Error('Hayabusa release checksum mismatch');
    await fs.mkdir(providerRoot, { recursive: true });
    await fs.writeFile(target, bytes, { flag: 'wx' });
    console.log('Pinned Hayabusa ' + RELEASE.version + ' installed. No logs were scanned.');
}
