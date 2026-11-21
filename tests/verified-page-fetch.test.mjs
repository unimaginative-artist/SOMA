import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { ToolRegistry } from '../core/ToolRegistry.js';
import { classifyPageRequest, pageTool, executePageRequest, readEvidence, readCompletedEvidence, unreceiptedWebClaim, excerpt, TOOL } from '../server/research/VerifiedPageFetch.js';

const url='https://example.com/';
const response=(html='<main>Actual page.</main>',status=200,headers={})=>new Response(html,{status,headers:{'content-type':'text/html',...headers}});
async function fixture(t,{network=async()=>response(),robots=()=>response('',404),validate=async v=>v}={}) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'page-evidence-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const registry=new ToolRegistry({logger:{}});
    registry.registerTool(pageTool({validate,http:(v,opts)=>new URL(v).pathname==='/robots.txt'?robots(v,opts):network(v,opts)}));
    const run=(text='Fetch '+url,over={})=>executePageRequest(classifyPageRequest(text),{
        root,registry,authorized:true,plan:async u=>({name:TOOL,arguments:{url:u}}),choose:async()=>({index:0}),...over});
    return {root,registry,run};
}
test('normal request, real controlled HTTP, redirect, extracted quote, stored hash and follow-up read',async t=>{
    const requests=[];
    const server=createServer((req,res)=>{
        requests.push(req.url);
        if(req.url==='/robots.txt'){res.writeHead(404);return res.end();}
        if(req.url==='/'){res.writeHead(302,{location:'/article'});return res.end();}
        res.writeHead(200,{'content-type':'text/html'});res.end('<title>Fixture</title><main>A real socket returned this sentence.</main><script>decoy</script>');
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
    const http=(v,o)=>fetch('http://127.0.0.1:'+server.address().port+new URL(v).pathname,o);
    const {run,root}=await fixture(t,{network:http,robots:http});
    const r=await run('Fetch https://example.com/ and summarize the page.');assert.equal(r.success,true,JSON.stringify(r));
    assert.deepEqual(requests,['/robots.txt','/','/robots.txt','/article']);
    const e=await readEvidence(r.receipt.evidenceId,root);
    assert.equal(e.text,'A real socket returned this sentence.');assert.equal(e.finalUrl,url+'article');
    assert.equal(e.contentHash,createHash('sha256').update(e.text).digest('hex'));
    assert.match(excerpt(e),/ev_.*A real socket/);
    assert.equal((await readCompletedEvidence(e.id,root)).text,e.text);
    assert.equal(JSON.parse(await fs.readFile(path.join(root,r.receipt.executionId+'.json'))).finalStatus,'evidence_persisted');
    await fs.writeFile(path.join(root,e.id+'.json'),JSON.stringify({...e,text:'other'}));
    await assert.rejects(readEvidence(e.id,root));
});
test('ordinary Pulse chat cannot claim fetched evidence on these unreceipted phrases',()=>{
    for(const line of ['I searched the web','I scraped the page','I have collected sources','We reviewed the website','I found evidence'])
        assert.ok(unreceiptedWebClaim(line),line);
    assert.equal(unreceiptedWebClaim('I did not search the web.'),false);
});
for(const [label,options,status,attempted] of [
    ['timeout',{network:()=>{throw new DOMException('timeout','TimeoutError');}},'scrape_timeout',true],
    ['DNS failure',{validate:()=>{throw Error('DNS failed');}},'scrape_failed',false],
    ['HTTP 404',{network:()=>response('',404)},'scrape_failed',true],
    ['HTTP 500',{network:()=>response('',500)},'scrape_failed',true],
    ['empty page',{network:()=>response('')},'extraction_empty',true],
    ['no readable text',{network:()=>response('<title>Title only</title>')},'extraction_empty',true],
    ['browser required',{network:()=>response('<main>Please enable JavaScript</main>')},'extraction_empty',true],
    ['oversized body',{network:()=>response('a'.repeat(262145))},'scrape_failed',true],
    ['robots restriction',{robots:()=>response('User-agent: *\nDisallow: /')},'scrape_blocked',false],
    ['off-policy redirect',{network:()=>response('',302,{location:'https://other.example/'})},'scrape_blocked',true],
])test(label,async t=>{
    const {run}=await fixture(t,options);const {receipt,reply}=await run();
    assert.equal(receipt.finalStatus,status);assert.equal(receipt.networkAttempted,attempted);assert.equal(receipt.evidenceId,null);
    assert.doesNotMatch(reply,/I fetched|sources were collected/);
});
for(const [message,status] of [['Scrape','needs_url'],['Fetch malformed','needs_url'],['Fetch ftp://example.com','scrape_blocked'],
    ['Fetch https://localhost','scrape_blocked']])test(message,async t=>{
    const {run}=await fixture(t);const r=await run(message);assert.equal(r.receipt.finalStatus,status);assert.equal(r.receipt.toolDispatched,false);
});
for(const [name,over] of [['unavailable',{registry:null}],['denied',{authorized:false}],['no model call',{plan:()=>null}],
    ['dispatch returned fabricated text',{registry:{getTool:()=>true,execute:async()=>({text:'fabricated'})}}]])
    test(name,async t=>{const {run}=await fixture(t);const r=await run(undefined,over);assert.equal(r.success,false);
        assert.equal(r.receipt.networkAttempted,false);assert.equal(r.receipt.toolDispatched,false);assert.equal(r.receipt.evidenceId,null);});
test('duplicate URL dispatches one page read; generic tool invocation has no authority',async t=>{
    let n=0;const {run,registry}=await fixture(t,{network:()=>{n++;return response();}});
    assert.equal((await run('Fetch '+url+' and '+url)).success,true);assert.equal(n,1);
    await assert.rejects(registry.execute(TOOL,{url}),/authorized/);assert.equal(n,1);
});
test('persistence failure cannot report success',async t=>{
    const {root,run}=await fixture(t);const target=path.join(root,'not-a-directory');await fs.writeFile(target,'fixture');
    const r=await run(undefined,{root:target});assert.equal(r.success,false);assert.equal(r.receipt.finalStatus,'evidence_persistence_failed');
});
