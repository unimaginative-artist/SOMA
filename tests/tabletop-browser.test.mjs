import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { TabletopIdentity } from '../core/TabletopIdentity.js';
import { TabletopObserver } from '../core/TabletopObserver.js';
import createTabletopRoutes from '../server/routes/tabletopRoutes.js';

test('room UI processes synthetic browser devices through the real worker and stops cleanly', { timeout: 60_000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'soma-table-browser-'));
    const identity = new TabletopIdentity({ dataDir: root });
    const observer = new TabletopObserver();
    const app = express(); app.use(express.json({ limit: '2mb' }));
    app.use('/api/tabletop', createTabletopRoutes({}, { identity, observer }));
    app.use(express.static(path.resolve('frontend/public')));
    const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
    const browser = await puppeteer.launch({ headless: true, args: [
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'
    ] });
    t.after(async () => {
        await browser.close(); observer.stop();
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 950 });
    const errors = []; page.on('pageerror', error => errors.push(error.message));
    const url = `http://127.0.0.1:${server.address().port}/tabletop-enrollment.html`;
    await page.goto(url, { waitUntil: 'networkidle0' });
    assert.equal(observer.getStatus().running, false);
    assert.equal(await page.$eval('#video', element => element.srcObject), null);
    const firstObservation = page.waitForResponse(response => response.url().endsWith('/observe') && response.status() === 200,
        { timeout: 20_000 });
    await page.click('#start'); await firstObservation;
    const state = identity.get('room-table');
    assert.ok(state.streamId);
    assert.ok(state.latest);
    assert.equal(state.latest.canExecuteGameActions, false);
    assert.equal(state.latest.calibrated, false);
    await page.click('#record');
    await page.waitForFunction(() => !document.getElementById('transcribe').disabled, { timeout: 12_000 });
    assert.equal(await page.$eval('#confirm', button => button.disabled), true);
    await page.type('#player', 'Ben'); await page.type('#character', 'Mr Green');
    fs.mkdirSync(path.resolve('Artifacts/tabletop'), { recursive: true });
    await page.screenshot({ path: path.resolve('Artifacts/tabletop/enrollment-prototype.png'), fullPage: true });
    const deviceState = await page.evaluate(() => {
        const tracks = document.getElementById('video').srcObject.getTracks();
        window.__testTracks = tracks;
        return tracks.map(track => track.readyState);
    });
    assert.ok(deviceState.every(state => state === 'live'));
    await page.click('#stop');
    await page.waitForFunction(() => document.getElementById('video').srcObject === null);
    assert.ok((await page.evaluate(() => window.__testTracks.map(track => track.readyState))).every(state => state === 'ended'));
    assert.equal(identity.get('room-table').streamId, null);
    assert.equal(observer.getStatus().running, false);
    assert.deepEqual(errors, []);
});
