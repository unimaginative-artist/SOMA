import fs from 'node:fs/promises';
import path from 'node:path';

// Windows cloud placeholders can have a reparse tag and be reported as links by
// readdir, while lstat establishes that they are ordinary files/directories.
// Actual symlinks and junctions stay links and are never followed by walkers.
export async function normalizeFilesystemEntry(directory, entry, lstat = fs.lstat) {
    if (!entry.isSymbolicLink()) return entry;
    try {
        const stat = await lstat(path.join(directory, entry.name));
        if (stat.isSymbolicLink()) return entry;
        return { name: entry.name, isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => false };
    } catch { return entry; }
}

export async function readFilesystemEntries(directory) {
    return Promise.all((await fs.readdir(directory, { withFileTypes: true })).map(entry => normalizeFilesystemEntry(directory, entry)));
}
