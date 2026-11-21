import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('Studio people reads are cached without writes and external changes remain visible', async () => {
    const originalCwd = process.cwd();
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-users-cache-'));
    const file = path.join(temp, 'SOMA', 'studio-people.json');
    try {
        process.chdir(temp);
        const source = pathToFileURL(path.join(originalCwd, 'server/studio/StudioUsersStore.js'));
        const { default: users } = await import(source.href + '?test=' + Date.now());
        assert.equal(users.get('usr-soma').name, 'SOMA');
        const initial = fs.statSync(file).mtimeMs;
        for (let i = 0; i < 25; i++) assert.equal(users.get('usr-soma').name, 'SOMA');
        assert.equal(fs.statSync(file).mtimeMs, initial, 'reads must not rewrite the registry');

        const outside = users.get('usr-soma');
        outside.name = 'mutated caller copy';
        assert.equal(users.get('usr-soma').name, 'SOMA');

        const db = JSON.parse(fs.readFileSync(file, 'utf8'));
        db.users.push({ id: 'creator-x', name: 'External creator' });
        fs.writeFileSync(file, JSON.stringify(db));
        fs.utimesSync(file, new Date(initial + 2000), new Date(initial + 2000));
        assert.equal(users.get('creator-x').name, 'External creator');

        users.upsert({ id: 'creator-x', name: 'Updated creator' });
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).users.find(u => u.id === 'creator-x').name, 'Updated creator');
    } finally {
        process.chdir(originalCwd);
        fs.rmSync(temp, { recursive: true, force: true });
    }
});
