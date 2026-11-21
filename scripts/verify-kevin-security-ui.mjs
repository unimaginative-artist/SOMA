import express from 'express';
import puppeteer from 'puppeteer';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const artifacts=await fs.mkdtemp(path.join(os.tmpdir(),'soma-kevin-ui-'));
const app=express();
app.use(express.json());
let scans=0;
let audit=0;
let hunts=0;
const huntStamp='2026-11-17T12:00:00.000Z';
app.get('/api/kevin/security/log-hunt',(_req,res)=>res.json({ready:true,state:hunts?'finished':'idle',finishedAt:hunts?huntStamp:undefined,...(hunts?{result:{
 status:'matches_need_review',from:'2026-11-16T12:00:00.000Z',to:huntStamp,eventsRead:1,version:'4.4.0',ruleCount:3,
 coverage:[{channel:'Security',status:'unavailable',count:0},{channel:'Microsoft-Windows-Windows Defender/Operational',status:'checked',count:1}],
 matches:[{id:'fixture-rule:1',ruleId:'e6c2628d-e4dc-0b32-e087-1c205385af72',title:'Windows Defender Real-time Protection Disabled',
 author:'Ján Trenčanský, frack113',severity:'high',at:huntStamp,eventId:5001,recordId:1234,ruleSource:'https://github.com/Yamato-Security/hayabusa-rules'}]
 }}:{})}));
app.post('/api/kevin/security/log-hunt',(req,res)=>{
 assert.deepEqual(req.body,{consent:true});hunts++;
 res.status(202).json({state:'running',ready:true});
});
let defenderRequests=0;
let defenderStage='idle',defenderUnavailable=false,defenderRequestedAt=null;
let holdDefenderReply=false;
const heldDefenderReplies=[];
const stamp='2026-11-17T15:00:00.000Z';
app.use('/api/kevin/security/defender',(req,res,next)=>{
 if(req.method==='GET'&&holdDefenderReply){
  holdDefenderReply=false;
  const send=res.json.bind(res);
  res.json=body=>{heldDefenderReplies.push(()=>send(body));return res;};
 }
 next();
});
app.get('/api/kevin/security/defender',(_req,res)=>defenderUnavailable?res.status(503).json({error:'Fixture status unavailable'}):res.json({
 protection:{mode:'Normal',antivirus:true,realTime:true,tamperProtection:true,signaturesOutOfDate:false,definitionVersion:'1.2.3.4',quickScanEndedAt:stamp},
 coverage:{protection:'checked',scans:'checked',detections:'checked'},
 canRequestScan:!defenderRequests, request:defenderRequests?{id:'fixture-scan-request',mode:'quick',state:defenderStage,requestedAt:defenderRequestedAt,
 ...(defenderStage==='observed_running'||defenderStage==='finished'?{startedAt:defenderRequestedAt}:{}),
 ...(defenderStage==='finished'?{endRecordId:10,endedAt:new Date().toISOString()}:{})}:null,
 reviewItems:[{id:'r1',threatName:'Trojan:Win32/Fixture.A!test',threatId:'12345',detectedAt:stamp,status:'quarantined',at:stamp},
  {id:'r2',threatName:'Trojan:Win32/Fixture.B!test',threatId:'12346',detectedAt:stamp,status:'detected',at:stamp}],
 timeline:[{id:'1',at:stamp,source:'defender',status:'detected'},
 {id:'2',at:stamp,source:'defender',status:'quarantined'},
 {id:'3',at:stamp,source:'zero_breach',status:'incomplete',gaps:2},
 {id:'4',at:stamp,source:'kevin_audit',status:'audit_incomplete',gaps:1}]
}));
app.post('/api/kevin/security/defender/scan',(req,res)=>{
 assert.deepEqual(req.body,{mode:'quick',consent:true});
 defenderRequests++;
 defenderStage='requested';defenderRequestedAt=new Date().toISOString();
 res.status(202).json({request:{id:'fixture-scan-request',mode:'quick',state:'requested',requestedAt:defenderRequestedAt}});
});
let state='idle';
app.get('/api/kevin/security/spyware',(_req,res)=>res.json({ready:true,state,...(state==='finished'?{result:{
 status:'incomplete',checks:12,gaps:3,findings:0,references:0,withdrawn:0,caveats:['No separately refreshed indicator feeds were available.'],coverageIncomplete:true,version:'3.0.2'
 }}:{})}));
app.post('/api/kevin/security/spyware',(req,res)=>{
 assert.deepEqual(req.body,{consent:true,mode:'default'});
 scans++;
 res.status(202).json({state:'running',mode:'default'});
 state='finished';
});
app.get('/api/kevin/security/configuration-audit',(_req,res)=>{
 audit++;
 res.json({summary:{passed:false,status:'incomplete'},coverage:{ports:{status:'not_checked',reason:'Listening-port check timed out'}},findings:[]});
});
app.get('/api/kevin/status',(_req,res)=>res.json({success:true,status:{online:false,mood:'idle',usingRealEmail:false,stats:{}}}));

const integrityModule=await import('../server/utils/KevinIntegrityBaseline.cjs');
const singleton=integrityModule.default.fileIntegrity;
const {default:integrityRoutes}=await import('../server/routes/kevinRoutes.js');
let integrityRoot,integrityService,compares=0,saves=0;
for(const name of ['status','compare','saveReference']) singleton[name]=(...args)=>{
 if(name==='compare')compares++;if(name==='saveReference')saves++;
 return integrityService[name](...args);
};
app.use('/api/kevin',(req,res,next)=>req.path.startsWith('/security/integrity')?integrityRoutes(req,res,next):next());

app.use('/api',(_req,res)=>res.json({success:false}));
app.use(express.static('frontend/dist'));
const srv=await new Promise(resolve=>{const http=app.listen(0,'127.0.0.1',()=>resolve(http));});
const base='http://127.0.0.1:'+srv.address().port;
let browser;
try {
 browser=await puppeteer.launch({executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true,args:['--disable-background-networking','--no-first-run']});
 for(const viewport of [{width:1440,height:960},{width:390,height:844}]) {
  scans=0; audit=0; defenderRequests=0; hunts=0; state='idle';compares=0;saves=0;
  defenderStage='idle';defenderUnavailable=false;defenderRequestedAt=null;
  holdDefenderReply=false;
integrityRoot=await fs.mkdtemp(path.join(os.tmpdir(),'soma-integrity-ui-fixture-'));
await fs.writeFile(path.join(integrityRoot,'package.json'),'fixture one');
integrityService=new integrityModule.default.KevinIntegrityBaseline({root:integrityRoot});
  const page=await browser.newPage();
  await page.setViewport(viewport);
  await page.evaluateOnNewDocument(()=>localStorage.setItem('soma_onboarded','1'));
  await page.setRequestInterception(true);
  page.on('request',req=>req.url().startsWith(base)||req.url().startsWith('data:')?void req.continue():void req.abort());
  const errors=[];page.on('pageerror',err=>errors.push(err.message));
  await page.goto(base,{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.body.innerText.includes('SOMA'),{timeout:10000});
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent('commandbridge:navigate',{detail:{module:'kevin'}})));
  const nav='button[aria-label="Antivirus"]';
  await page.waitForSelector(nav,{visible:true,timeout:10000});
  assert.equal(await page.$eval(nav+' span',el=>getComputedStyle(el).display!=='none'),true);
  assert.equal(await page.$eval(nav,el=>el.scrollWidth<=el.clientWidth+1),true);
  await page.click(nav);
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('header h1')).some(el=>el.textContent==='Antivirus & Security'));
  await page.waitForSelector('#kevin-scan-now:not(:disabled)');
  const threatButton='#kevin-scan-now';
  assert.equal(await page.$eval(threatButton,el=>el.textContent.trim()),'Scan now');
  assert.equal(await page.$eval(threatButton,el=>el.disabled),false);
  assert.equal(await page.$eval(threatButton,el=>{const rect=el.getBoundingClientRect();return rect.top>=0&&rect.bottom<=innerHeight&&rect.left>=0&&rect.right<=innerWidth;}),true);
  assert.equal(defenderRequests,0);
  page.once('dialog',dialog=>{assert.match(dialog.message(),/quarantine or remove/);return dialog.dismiss();});
  await page.click(threatButton);
  assert.equal(defenderRequests,0);
  await page.screenshot({path:path.join(artifacts,'antivirus-entry-'+viewport.width+'.png')});
  await page.waitForSelector('#kevin-spyware',{visible:true,timeout:10000});
  await page.waitForSelector('section[aria-labelledby="kevin-spyware"] input:not(:disabled)');
  const pane='section[aria-labelledby="kevin-spyware"]';
  const hunt='section[aria-labelledby="kevin-log-hunt"]';
  await page.waitForSelector(hunt+' input:not(:disabled)');
  assert.equal(await page.$eval(hunt+' button',el=>el.disabled),true);
  assert.equal(hunts,0);
  await page.click(hunt+' input');
  await page.click(hunt+' button');
  await page.waitForFunction(()=>document.body.innerText.includes('Rule matches need review'));
  assert.match(await page.$eval(hunt,el=>el.innerText),/Security: could not read/);
  assert.match(await page.$eval(hunt,el=>el.innerText),/Record 1234/);
  assert.match(await page.$eval(hunt,el=>el.innerText),/Rule by/);
  assert.equal(await page.$eval(hunt,el=>el.scrollWidth<=el.clientWidth+1),true);
  assert.equal(await page.$eval(hunt,el=>el.querySelectorAll('a[href^="windowsdefender:"]').length),0);
  await page.$eval(hunt,el=>el.scrollIntoView());
  await page.screenshot({path:path.join(artifacts,'event-log-'+viewport.width+'.png')});
  
  const integrity='section[aria-labelledby="kevin-file-integrity"]';
  await page.waitForFunction(()=>document.body.innerText.includes('No observed reference saved'));
  assert.equal(compares,0);assert.equal(saves,0);
  assert.equal(await page.$eval(integrity+' > button',el=>el.disabled),true);
  await page.click(integrity+' > div > button');
  await page.waitForSelector(integrity+' input:not(:disabled)');
  assert.equal(compares,1);assert.equal(saves,0);
  await page.click(integrity+' input');
  page.once('dialog',dialog=>dialog.dismiss());
  await page.click(integrity+' > button');
  assert.equal(saves,0);
  page.once('dialog',dialog=>dialog.accept());
  await page.click(integrity+' > button');
  await page.waitForFunction(()=>document.body.innerText.includes('1 saved references'));
  assert.equal(saves,1);
  await fs.writeFile(path.join(integrityRoot,'package.json'),'fixture two');
  await page.click(integrity+' > div > button');
  await page.waitForFunction(()=>document.body.innerText.includes('Changes need review'));
  await page.click(integrity+' > div > button');
  assert.equal(saves,1);
  await page.$eval(integrity,el=>el.scrollIntoView());
  assert.equal(await page.$eval(integrity,el=>el.scrollWidth<=el.clientWidth+1),true);
  await page.screenshot({path:path.join(artifacts,'file-integrity-'+viewport.width+'.png')});
  const defender='section[aria-labelledby="kevin-defender"]';
  const start='#kevin-scan-now';
  assert.equal(await page.$eval(start,btn=>btn.disabled),false);
  holdDefenderReply=true;
  await page.click(defender+' button[aria-label="Refresh Defender status"]');
  for(let attempt=0;!heldDefenderReplies.length&&attempt<100;attempt++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(heldDefenderReplies.length,1);
  page.once('dialog',dialog=>dialog.accept());
  await page.click(start);
  await page.waitForFunction(()=>document.body.innerText.includes('Waiting for Windows'));
  const staleReply=page.waitForResponse(response=>response.url().endsWith('/api/kevin/security/defender'));
  heldDefenderReplies.shift()();
  await(await staleReply).text();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.match(await page.$eval(defender,el=>el.innerText),/Waiting for Windows/);
  assert.equal(await page.$eval(start,btn=>btn.disabled),true);
  assert.equal(await page.$eval(defender+' progress',el=>el.hasAttribute('value')),false);
  assert.doesNotMatch(await page.$eval(defender,el=>el.innerText),/Scan completed/);
  defenderStage='observed_running';
  await page.click(defender+' button[aria-label="Refresh Defender status"]');
  await page.waitForFunction(()=>document.body.innerText.includes('Scanning for threats'));
  assert.match(await page.$eval(defender,el=>el.innerText),/Elapsed since request:/);
  assert.equal(await page.$eval(start,el=>el.scrollWidth<=el.clientWidth+1),true);
  await page.$eval(defender,el=>el.scrollIntoView());
  await page.screenshot({path:path.join(artifacts,'scan-running-'+viewport.width+'.png')});
  defenderUnavailable=true;
  await page.click(defender+' button[aria-label="Refresh Defender status"]');
  await page.waitForFunction(()=>document.body.innerText.includes('Scan status unavailable'));
  assert.equal(await page.$(defender+' progress'),null);
  defenderUnavailable=false;defenderStage='finished';
  await page.click(defender+' button[aria-label="Refresh Defender status"]');
  await page.waitForFunction(()=>document.body.innerText.includes('Windows logged completion for the matching scan.'),{timeout:13000});
  assert.match(await page.$eval(defender,el=>el.innerText),/Scan completed/);
  assert.equal(await page.$(defender+' progress'),null);
  assert.equal(defenderRequests,1);
  const reviews = await page.$$(defender+' ul li details');
  assert.equal(reviews.length,2);
  await (await reviews[0].$('summary')).click();
  const handoff=await reviews[0].$eval('a',el=>({href:el.getAttribute('href'),text:el.innerText}));
  assert.equal(handoff.href,'windowsdefender://history');
  assert.match(handoff.text,/Open Protection History/);
  assert.match(await reviews[0].evaluate(el=>el.innerText),/Choose Remove/);
  await page.screenshot({path:path.join(artifacts,'removal-'+viewport.width+'.png')});
  await (await reviews[0].$('summary')).click();
  await page.click(defender+' > details > summary');
  assert.match(await page.$eval(defender+' > details',el=>el.innerText),/Threat detected/);
  assert.match(await page.$eval(defender+' > details',el=>el.innerText),/Quarantined/);
  await page.select(defender+' > details select','zero_breach');
  assert.match(await page.$eval(defender+' > details ul',el=>el.innerText),/Spyware coverage incomplete/);
  assert.doesNotMatch(await page.$eval(defender+' > details ul',el=>el.innerText),/Quarantined/);
  assert.equal(await page.$eval(defender,el=>el.scrollWidth<=el.clientWidth+1),true);
  await page.screenshot({path:path.join(artifacts,'defender-'+viewport.width+'.png')});
  await page.click(defender+' > details > summary');
  assert.equal(await page.$eval(pane+' button',el=>el.disabled),true);
  assert.equal(scans,0);
  await page.click(pane+' input');
  await page.click(pane+' button');
  await page.waitForFunction(()=>document.body.innerText.includes('Missing coverage was not cleared.'));
  await page.click('section[aria-labelledby="kevin-config-audit"] button');
  await page.waitForFunction(()=>document.body.innerText.includes('Listening-port check timed out'));
  assert.equal(await page.$eval(pane,el=>el.scrollWidth<=el.clientWidth+1),true);
  assert.equal(scans,1);assert.equal(audit,1);
  assert.deepEqual(errors,[]);
  await page.screenshot({path:path.join(artifacts,'kevin-'+viewport.width+'.png')});
  console.log(JSON.stringify({viewport,scans,audit,coverageDisplayed:true,defenderRequests,timelineVerified:true,perFindingReview:true,eventLogReview:hunts,overflow:false}));
  await page.close();
 await fs.rm(integrityRoot,{recursive:true,force:true});
 }
 console.log('Screenshots: '+artifacts);
} finally {
 if(browser) await browser.close();
 srv.closeAllConnections();
 await new Promise(resolve=>srv.close(resolve));
}
