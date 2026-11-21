import test from 'node:test';
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';

const base = 'http://127.0.0.1:3001';
const post = {
    id: 'cross-client-contract-post', authorId: 'creator-a', authorName: 'Creator A',
    text: 'Shared Studio contract post', type: 'text', trust: 'camera',
    createdAt: Date.now(), likes: 0, comments_count: 0,
};

async function openClient(browser, path, posts, signals = [], rooms = [], streamProbe = false) {
    const page = await browser.newPage();
    page.clientErrors = [];
    page.streamRequests = [];
    page.on('pageerror', error => page.clientErrors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request', request => {
        const url = new URL(request.url());
        if (!url.pathname.startsWith('/api/')) return request.continue();
        if (streamProbe && url.pathname === '/api/studio/events') {
            page.streamRequests.push({ url: request.url(), headers: request.headers() });
            return request.respond({
                status: request.method() === 'OPTIONS' ? 204 : 200,
                headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'Authorization, x-studio-device-id, x-studio-device-name, x-studio-device-type' },
                body: request.method() === 'OPTIONS' ? '' : 'event: studio-axis\ndata: {"type":"contract-event"}\n\n',
            });
        }
        let payload = { ok: true };
        if (url.pathname === '/api/studio/feed') payload = { ok: true, posts };
        else if (url.pathname === '/api/studio/signals') payload = { ok: true, signals };
        else if (url.pathname === '/api/studio/live') payload = { ok: true, rooms };
        else if (url.pathname === '/api/studio/users') payload = { ok: true, users: [] };
        else if (url.pathname === '/api/studio/profile') payload = { ok: true, profile: { name: 'Contract Viewer', axis: { userId: 'viewer-b', handle: 'viewer_b' } } };
        else if (url.pathname === '/api/studio/identity/bootstrap') payload = { ok: false, error: 'Use a real session' };
        request.respond({
            status: request.method() === 'OPTIONS' ? 204 : 200,
            contentType: 'application/json',
            headers: {
                'access-control-allow-origin': '*',
                'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
                'access-control-allow-headers': 'Authorization, Content-Type, x-studio-device-id, x-studio-device-name, x-studio-device-type, x-axis-user-id, x-axis-user-name',
            },
            body: request.method() === 'OPTIONS' ? '' : JSON.stringify(payload),
        });
    });
    await page.goto(base + path, { waitUntil: 'domcontentloaded', timeout: 30000 });
    return page;
}

test('Stage and phone render the same real feed post and no seeded post in an empty feed', async () => {
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
    try {
        const stage = await openClient(browser, '/stage/Studio.dc.html', [post]);
        const phone = await openClient(browser, '/m/', [post]);
        for (const [name, page] of [['Stage', stage], ['Phone', phone]]) {
            try {
                await page.waitForFunction(() => document.body.innerText.includes('Shared Studio contract post'), { timeout: 15000 });
            } catch (error) {
                const text = await page.evaluate(() => document.body.innerText.slice(0, 500));
                throw new Error(`${name} did not render shared post: ${text}; errors=${page.clientErrors.join(' | ')}`, { cause: error });
            }
        }
        const emptyStage = await openClient(browser, '/stage/Studio.dc.html', []);
        const emptyPhone = await openClient(browser, '/m/', []);
        await emptyStage.waitForFunction(() => document.body.innerText.includes('No real posts match this view yet.'), { timeout: 30000 });
        await emptyPhone.waitForFunction(() => document.body.innerText.includes('No real posts yet.'), { timeout: 30000 });
        await emptyPhone.waitForFunction(() => window.STUDIO_SIGNALS_STATUS === 'ready' && window.STUDIO_LIVE_ROOMS_STATUS === 'ready', { timeout: 30000 });
        const mobileCatalog = await emptyPhone.evaluate(() => ({
            signals: window.SIGNALS.length,
            liveRooms: window.LIVES.length,
        }));
        assert.deepEqual(mobileCatalog, { signals: 0, liveRooms: 0 });
        for (const page of [emptyStage, emptyPhone]) {
            const text = await page.evaluate(() => document.body.innerText);
            assert.equal(text.includes('Wiring the boss-fight state machine'), false);
            assert.equal(text.includes('teaching a city to remember'), false);
        }
        const openStageNav = label => emptyStage.evaluate(name => {
            const item = [...document.querySelectorAll('nav span')].find(element => element.textContent.trim() === name);
            if (!item) throw new Error(`Stage navigation missing ${name}`);
            item.click();
        }, label);
        await openStageNav('Signals');
        await emptyStage.waitForFunction(() => document.body.innerText.includes('Nothing here yet'), { timeout: 15000 });
        await openStageNav('Live');
        await emptyStage.waitForFunction(() => document.body.innerText.includes('No live rooms yet.'), { timeout: 15000 });
        await emptyPhone.click('button[title="Current"]');
        const openPhoneLens = label => emptyPhone.evaluate(name => {
            const button = [...document.querySelectorAll('button')].find(element => element.textContent.trim() === name);
            if (!button) throw new Error(`Phone lens missing ${name}`);
            button.click();
        }, label);
        await openPhoneLens('Signals');
        await emptyPhone.waitForFunction(() => document.body.innerText.includes('No Signals yet.'), { timeout: 15000 });
        await openPhoneLens('Live');
        await emptyPhone.waitForFunction(() => document.body.innerText.includes('No live rooms yet.'), { timeout: 15000 });
    } finally {
        await browser.close();
    }
});

test('phone real-time events use bearer headers and parse an SSE frame', async () => {
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
    try {
        const phone = await openClient(browser, '/m/', [], [], [], true);
        const event = await phone.evaluate(async () => {
            localStorage.setItem('studio_session_token', 'contract-stream-token');
            return new Promise((resolve, reject) => {
                let stream;
                const timeout = setTimeout(() => { stream?.close(); reject(new Error('Studio event timeout')); }, 5000);
                stream = window.StudioAPI.connectStudioEvents(data => {
                    if (data.type !== 'contract-event') return;
                    clearTimeout(timeout);
                    stream.close();
                    resolve(data);
                });
            });
        });
        assert.equal(event.type, 'contract-event');
        assert.equal(phone.streamRequests.some(request => request.headers.authorization === 'Bearer contract-stream-token'), true);
        assert.equal(phone.streamRequests.some(request => request.url.includes('session=')), false);
    } finally {
        await browser.close();
    }
});

test('Stage and phone render the same Signal and live room IDs', async () => {
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
    const signal = {
        id: 'shared-signal-id', authorId: 'creator-a', authorName: 'Creator A',
        title: 'Shared Signal contract', description: 'Cross-client Signal',
        createdAt: Date.now(), visibility: 'Public', media: [], views: 0,
    };
    const room = {
        id: 'shared-live-id', authorId: 'creator-a', authorName: 'Creator A',
        title: 'Shared Live contract', status: 'live', mode: 'signal', viewers: 2,
    };
    try {
        const stage = await openClient(browser, '/stage/Studio.dc.html', [], [signal], [room]);
        const phone = await openClient(browser, '/m/', [], [signal], [room]);
        const stageNav = label => stage.evaluate(name => {
            const item = [...document.querySelectorAll('nav span')].find(element => element.textContent.trim() === name);
            if (!item) throw new Error(`Stage navigation missing ${name}`);
            item.click();
        }, label);
        const phoneLens = label => phone.evaluate(name => {
            const button = [...document.querySelectorAll('button')].find(element => element.textContent.trim() === name);
            if (!button) throw new Error(`Phone lens missing ${name}`);
            button.click();
        }, label);
        await stageNav('Signals');
        await stage.waitForFunction(() => document.body.innerText.includes('Shared Signal contract'), { timeout: 15000 });
        await phone.click('button[title="Current"]');
        await phoneLens('Signals');
        await phone.waitForFunction(() => document.body.innerText.includes('Shared Signal contract'), { timeout: 15000 });
        assert.equal(await phone.evaluate(() => window.SIGNALS[0]?.backendId), signal.id);
        await stageNav('Live');
        await stage.waitForFunction(() => document.body.innerText.includes('Shared Live contract'), { timeout: 15000 });
        await phoneLens('Live');
        await phone.waitForFunction(() => document.body.innerText.includes('Shared Live contract'), { timeout: 15000 });
        assert.equal(await phone.evaluate(() => window.LIVES[0]?.backendId), room.id);
    } finally {
        await browser.close();
    }
});
