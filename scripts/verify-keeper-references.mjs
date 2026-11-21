import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import express from 'express';
import puppeteer from 'puppeteer';
import CampaignEngine from '../core/rpg/CampaignEngine.js';
import CampaignRecaps from '../core/rpg/CampaignRecaps.js';
import LocalKeeperModel from '../core/rpg/LocalKeeperModel.js';
import createCampaignRoutes from '../server/routes/campaignRoutes.js';

// Real source files + real SQL import, served through the actual browser interface.
// Campaign changes remain in a checked temporary directory; full SOMA is untouched.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'keeper-live-proof-'));
const output = path.resolve('data/tabletop/reference-proof', 'keeper-'+new Date().toISOString().replace(/[:.]/g,'-'));
await fs.mkdir(output,{recursive:true});
function memorySnapshot() {
    const db = new Database(path.resolve('SOMA/soma-vectors.db'),{readonly:true,fileMustExist:true});
    try {
        const rows = db.prepare("SELECT id, memory_id, content, dim, tier, embedding FROM vectors WHERE tier='mythos_lore' ORDER BY id").all();
        return { rows:rows.length,sha256:createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
    } finally { db.close(); }
}
const before = memorySnapshot();
const engine = new CampaignEngine({dataDir:path.join(root,'campaigns')});
const model = new LocalKeeperModel();
const app = express(); app.use(express.json());
app.use('/api/campaigns',createCampaignRoutes({}, {engine,model,recaps:new CampaignRecaps({engine,dataDir:path.join(root,'recaps')})}));
app.use(express.static(path.resolve('frontend/public')));
let server, browser;
try {
    server = await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    browser = await puppeteer.launch({headless:true});
    const page = await browser.newPage(); await page.setViewport({width:1440,height:1100});
    const errors=[]; page.on('pageerror',e=>errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/campaign-master.html?campaign=reference-proof`,{waitUntil:'networkidle0'});
    await page.$eval('#use-model',node=>{node.checked=false;});
    const initial = engine.snapshot('reference-proof');
    async function ask(text) {
        const start=performance.now(); await page.type('#utterance',text);
        const waiting=page.waitForResponse(r=>r.url().endsWith('/turn')&&r.request().method()==='POST',{timeout:60000});
        await page.click('#send'); const response=await waiting; assert.equal(response.status(),200);
        const data=await response.json(); await page.waitForFunction(()=>!document.getElementById('send').disabled);
        return {elapsedMs:Math.round(performance.now()-start),...data};
    }
    const sanity=await ask('How do Sanity rolls work?');
    assert.equal(sanity.references[0].pdfPage,12); assert.match(sanity.text,/SANITY/);
    assert.equal(sanity.referenceLookup.sqlMemory.status,'read_only_lexical');
    assert.ok(sanity.referenceLookup.sqlMemory.matchedChunks>0);
    assert.doesNotMatch(JSON.stringify(sanity.references),/Corbitt|The Haunting|contraband|second ledger/i);
    let narration=null;
    if (process.argv.includes('--model')) {
        const health=await model.health(); assert.ok(health.available,'Configured local model must be installed for --model proof');
        await page.$eval('#use-model',node=>{node.checked=true;});
        narration=await ask('How do bonus and penalty dice work?');
        assert.equal(narration.references[0].pdfPage,11);
    }
    assert.deepEqual(engine.snapshot('reference-proof'),initial);
    const after=memorySnapshot(); assert.deepEqual(after,before); assert.deepEqual(errors,[]);
    const rendered=await page.$eval('#dialogue',node=>node.textContent);
    assert.match(rendered,/PDF page 12/);
    await page.screenshot({path:path.join(output,'keeper-rules.png'),fullPage:true});
    const verification={verifiedAt:new Date().toISOString(),interface:'Actual Campaign Master browser and HTTP routes in an isolated host',
        originalBooksReadOnly:true,sqlMemoryBefore:before,sqlMemoryAfter:after,sqlImportUnchanged:true,
        campaignUnchanged:true,browserErrors:errors,sanity,narration,
        limitation:'Full running SOMA must reload these modules. Published rules are reference guidance; the mechanics engine remains soma-percentile-v1.'};
    await fs.writeFile(path.join(output,'verification.json'),JSON.stringify(verification,null,2)+'\n');
    console.log(JSON.stringify({output,sanityMs:sanity.elapsedMs,sqlChunks:sanity.referenceLookup.sqlMemory.matchedChunks,
        pdfPage:sanity.references[0].pdfPage,modelUsed:narration?.modelUsed,modelError:narration?.modelError,modelMs:narration?.elapsedMs}));
} finally {
    await browser?.close(); if(server) await new Promise(resolve=>server.close(resolve));
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep)); await fs.rm(root,{recursive:true,force:true});
}
