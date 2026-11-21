import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { WebSocket,WebSocketServer } from 'ws';
import { Server as SocketIOServer } from 'socket.io';
import { securityProfile,trustedLocalOperatorRequest,allowedBrowserOrigin } from '../core/SecurityProfile.js';
import { createRequestBoundary,operatorSocketOptions,operatorWebSocketOptions,installOperatorSocketBoundary } from '../server/security/RequestBoundary.js';
import { localOnlyGuard,isGuardedPath } from '../server/loaders/localOnlyGuard.js';
import { requireEnterpriseAuth } from '../server/loaders/authMiddleware.js';
import { inspectLegacyPatch } from '../core/LegacyPatchVerification.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'soma-security-boundary-')),workspace=process.cwd();
const original={...process.env},token=`test-only-${randomBytes(32).toString('hex')}`;
process.chdir(root);process.env.SOMA_OPERATOR_TOKEN=token;process.env.STUDIO_TRUST_LOCAL_DEV='1';
delete process.env.STUDIO_STRICT_AUTH;delete process.env.NODE_ENV;delete process.env.SOMA_SECURITY_PROFILE;delete process.env.SOMA_ALLOWED_ORIGINS;
const {isTrustedStudioLocalRequest}=await import('../server/studio/StudioSessionAuth.js');
test.after(()=>{
    process.chdir(workspace);
    for(const key of ['SOMA_OPERATOR_TOKEN','STUDIO_TRUST_LOCAL_DEV','STUDIO_STRICT_AUTH','NODE_ENV','SOMA_SECURITY_PROFILE','SOMA_ALLOWED_ORIGINS']) {
        if(original[key]===undefined) delete process.env[key];else process.env[key]=original[key];
    }
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});
});
const profile=securityProfile({NODE_ENV:'production'}),desktop=securityProfile({});
const fake=(headers={},remoteAddress='127.0.0.1')=>({headers,socket:{remoteAddress}});
async function serve(app,t) {
    const server=http.createServer(app);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>server.close(resolve)));return {server,base:`http://127.0.0.1:${server.address().port}`};
}

test('production profile cannot be weakened by desktop flag; binding/debugging/origins are explicit',()=>{
    assert.equal(securityProfile({NODE_ENV:'production',SOMA_SECURITY_PROFILE:'desktop',SOMA_ENABLE_REMOTE_DEBUGGING:'1'}).production,true);
    assert.equal(profile.bindHost,'127.0.0.1');assert.equal(profile.remoteDebugging,false);
    assert.equal(desktop.remoteDebugging,false);assert.equal(securityProfile({SOMA_ENABLE_REMOTE_DEBUGGING:'1'}).remoteDebugging,true);
    for(const value of ['*','null','https://pcn.example/path','https://pcn.example/']) assert.throws(()=>securityProfile({SOMA_ALLOWED_ORIGINS:value}));
    assert.throws(()=>securityProfile({SOMA_SECURITY_PROFILE:'prodution'}),/desktop or production/);
});

test('private production HTTP denies anonymous local traffic before parsing or route execution and serves minimal liveness',async t=>{
    let executed=0;const app=express();app.use(createRequestBoundary({profile}));app.use(express.json());
    app.post('/api/something-not-in-the-old-guard',(_req,res)=>{executed++;res.json({ok:true});});
    const f=await serve(app,t);
    const denied=await fetch(f.base+'/api/something-not-in-the-old-guard',{method:'POST',headers:{'content-type':'application/json'},body:'invalid JSON'});
    assert.equal(denied.status,401);assert.equal(executed,0);
    const accepted=await fetch(f.base+'/api/something-not-in-the-old-guard',{method:'POST',headers:{'x-operator-token':token,'content-type':'application/json'},body:'{}'});
    assert.equal(accepted.status,200);assert.equal(executed,1);
    const health=await fetch(f.base+'/health');assert.deepEqual(await health.json(),{ok:true,status:'private_backend',profile:'production'});
    assert.equal((await fetch(f.base+'/')).status,401);
});

test('a real loopback proxy with no forwarding headers cannot gain production operator authority',async t=>{
    let executed=0;const app=express();app.use(createRequestBoundary({profile}));app.post('/api/command',(_req,res)=>{executed++;res.json({ok:true});});
    const f=await serve(app,t);
    const proxy=http.createServer((req,res)=>{
        const upstream=http.request(f.base+req.url,{method:req.method,headers:{}},response=>{res.writeHead(response.statusCode,response.headers);response.pipe(res);});req.pipe(upstream);
    });
    await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>proxy.close(resolve)));
    assert.equal((await fetch(`http://127.0.0.1:${proxy.address().port}/api/command`,{method:'POST'})).status,401);assert.equal(executed,0);
});

test('desktop browser origin protection blocks cross-site calls, DNS rebinding and reflection of arbitrary requested headers',async t=>{
    let executed=0;const app=express();app.use(createRequestBoundary({profile:desktop}));
    app.post('/api/command',localOnlyGuard,(_req,res)=>{executed++;res.json({ok:true});});const f=await serve(app,t);
    for(const origin of ['https://attacker.example','null','http://localhost.attacker.example']) {
        const r=await fetch(f.base+'/api/command',{method:'POST',headers:{Origin:origin}});assert.equal(r.status,403);assert.notEqual(r.headers.get('access-control-allow-origin'),origin);
    }
    assert.equal(executed,0);assert.equal(trustedLocalOperatorRequest(fake({host:'attacker.example'}),desktop),false);
    const preflight=await fetch(f.base+'/api/command',{method:'OPTIONS',headers:{Origin:'http://localhost:5173','Access-Control-Request-Headers':'x-secret-grant'}});
    assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),'http://localhost:5173');assert.doesNotMatch(preflight.headers.get('access-control-allow-headers'),/x-secret-grant/);
    const normal=await fetch(f.base+'/api/command',{method:'POST',headers:{Origin:'http://localhost:5173'}});assert.equal(normal.status,200);assert.equal(executed,1);
});

test('legacy guarded paths match Express case-insensitive routing and reject forwarded traffic',async t=>{
    let executed=0;const app=express();app.use(localOnlyGuard);app.post('/api/tools/shell',(_req,res)=>{executed++;res.json({ok:true});});const f=await serve(app,t);
    assert.equal(isGuardedPath('/API/TOOLS/SHELL'),true);
    for(const route of ['/api/tools/shell','/API/TOOLS/SHELL']) {
        const r=await fetch(f.base+route,{method:'POST',headers:{'x-forwarded-for':'203.0.113.9'}});assert.equal(r.status,403);
    }
    assert.equal(executed,0);
});

test('Studio local trust rejects LAN callers, all proxy markers and hostile browser origins',()=>{
    assert.equal(isTrustedStudioLocalRequest(fake()),true);
    assert.equal(isTrustedStudioLocalRequest(fake({},'192.0.2.10'),{allowLan:true}),false);
    for(const header of ['forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto','x-real-ip']) assert.equal(isTrustedStudioLocalRequest(fake({[header]:'127.0.0.1'})),false,header);
    assert.equal(isTrustedStudioLocalRequest(fake({origin:'https://attacker.example',host:'localhost'})),false);
    process.env.NODE_ENV='production';try {assert.equal(isTrustedStudioLocalRequest(fake()),false);}finally {delete process.env.NODE_ENV;}
});

test('enterprise auth in production requires a real credential even for loopback requests',async t=>{
    process.env.SOMA_SECURITY_PROFILE='production';t.after(()=>delete process.env.SOMA_SECURITY_PROFILE);
    const app=express();app.get('/protected',requireEnterpriseAuth,(_req,res)=>res.json({ok:true}));const f=await serve(app,t);
    assert.equal((await fetch(f.base+'/protected')).status,401);
    assert.equal((await fetch(f.base+'/protected',{headers:{'x-operator-token':token}})).status,200);
});

async function wsAttempt(url,headers={}) {
    return new Promise((resolve,reject)=>{
        const ws=new WebSocket(url,{headers,handshakeTimeout:3000});
        ws.once('open',()=>{ws.close();resolve('open');});
        ws.once('unexpected-response',(_req,res)=>{res.resume();ws.terminate();resolve(res.statusCode);});
        ws.on('error',e=>{if(!/closed before the connection/.test(e.message)) reject(e);});
    });
}
test('raw command WebSocket rejects anonymous and hostile-origin handshakes; accepts the operator',async t=>{
    const f=await serve(express(),t);const wss=new WebSocketServer({server:f.server,...operatorWebSocketOptions(profile)});
    t.after(()=>new Promise(resolve=>wss.close(resolve)));
    const url=f.base.replace('http:','ws:')+'/ws';
    assert.equal(await wsAttempt(url),401);assert.equal(await wsAttempt(url,{'x-operator-token':token,origin:'https://attacker.example'}),401);
    assert.equal(await wsAttempt(url,{'x-operator-token':token}),'open');
});

test('Socket.IO polling and websocket upgrades enforce operator auth, including requests reusing an established sid',async t=>{
    const f=await serve(express(),t),io=new SocketIOServer(f.server,operatorSocketOptions(profile));installOperatorSocketBoundary(io,profile);
    t.after(()=>new Promise(resolve=>io.close(resolve)));
    const route='/socket.io/?EIO=4&transport=polling';
    assert.equal((await fetch(f.base+route)).status,401);
    const handshake=await fetch(f.base+route,{headers:{'x-operator-token':token}});assert.equal(handshake.status,200);
    const open=await handshake.text(),sid=JSON.parse(open.slice(1)).sid;
    assert.equal((await fetch(f.base+route+'&sid='+sid)).status,401);
    assert.equal((await fetch(f.base+route,{headers:{'x-operator-token':token,origin:'https://attacker.example'}})).status,401);
    assert.equal(await wsAttempt(f.base.replace('http:','ws:')+'/socket.io/?EIO=4&transport=websocket'),400);
    assert.equal(await wsAttempt(f.base.replace('http:','ws:')+'/socket.io/?EIO=4&transport=websocket',{'x-operator-token':token}),'open');
});

test('legacy patch inspection never executes a supplied host-write or shell import, and never claims syntax is functional verification',()=>{
    const marker=path.join(root,'must-not-exist.txt');
    const code=`require('node:fs').writeFileSync(${JSON.stringify(marker)},'unsafe');require('node:child_process');module.exports={ok:true};`;
    const result=inspectLegacyPatch(code);assert.equal(result.syntaxValid,true);assert.equal(result.success,false);assert.equal(result.passed,false);assert.equal(result.code,'ISOLATED_EXECUTION_REQUIRED');
    assert.equal(fs.existsSync(marker),false);assert.equal(inspectLegacyPatch('const = ;').syntaxValid,false);
    assert.equal(inspectLegacyPatch('x'.repeat(1024*1024+1)).code,'INVALID_PATCH');
});

test('actual ImmuneSystem legacy verification blocks patch execution and leaves the original module unchanged',async()=>{
    const {ImmuneSystemArbiter}=await import('../arbiters/ImmuneSystemArbiter.js');
    const marker=path.join(root,'legacy-marker.txt'),target=path.join(root,'target.cjs');fs.writeFileSync(target,'module.exports={value:1};');
    const host={name:'fixture',log(){},auditLogger:console,activeAntibodies:new Map()};
    const result=await ImmuneSystemArbiter.prototype.runSandboxTests.call(host,`require('fs').writeFileSync(${JSON.stringify(marker)},'bad');module.exports={};`,target);
    assert.equal(result.success,false);assert.equal(result.code,'ISOLATED_EXECUTION_REQUIRED');assert.equal(fs.existsSync(marker),false);
    host.guardian={analyzeError:async()=>({strategy:'test'}),generatePatch:()=>"module.exports={value:2};"};
    const healed=await ImmuneSystemArbiter.prototype.healModule.call(host,target,new Error('test'));
    assert.equal(healed.success,false);assert.equal(fs.readFileSync(target,'utf8'),'module.exports={value:1};');assert.equal(host.activeAntibodies.size,0);
});

test('Engineering Swarm fails closed on denied/failed approval and internal legacy calls without executing the model or changing source',async()=>{
    const {EngineeringSwarmArbiter}=await import('../arbiters/EngineeringSwarmArbiter.js');
    const {SELF_MODIFICATION_INTERNAL}=await import('../core/SelfModificationProtocol.js');
    const target=path.join(root,'swarm-target.js');fs.writeFileSync(target,'export const original=1;');let modelCalls=0;
    const swarm=new EngineeringSwarmArbiter({rootPath:root,quadBrain:{reason:async()=>{modelCalls++;throw new Error('must not run');}}});
    try {
        swarm.system={commandBridgeSettings:{authority:{humanInLoopOverride:true}},approvalGate:{request:async()=>({approved:false,reason:'denied'})}};
        assert.equal((await swarm.modifyCode(target,'change source')).humanRejected,true);
        swarm.system.approvalGate.request=async()=>{throw new Error('approval service offline');};
        assert.equal((await swarm.modifyCode(target,'change source')).deferred,true);
        swarm.system.approvalGate.request=async()=>({approved:true});
        const blocked=await swarm.modifyCode(target,'change source',null,{protocolToken:SELF_MODIFICATION_INTERNAL});
        assert.equal(blocked.success,false);assert.match(blocked.error,/legacy in-place.*disabled/);
        const surgery=await swarm.performSelfSurgery('launcher_ULTRA.mjs','rewrite the core');
        assert.equal(surgery.success,false);assert.match(surgery.error,/Protected path/);
        assert.equal(modelCalls,0);assert.equal(fs.readFileSync(target,'utf8'),'export const original=1;');
    } finally {await swarm.shutdown();}
});

test('maintenance verification rejects model-supplied shell commands and cannot bypass mandatory checks',async()=>{
    const {EngineeringSwarmArbiter}=await import('../arbiters/EngineeringSwarmArbiter.js');
    const swarm=new EngineeringSwarmArbiter({rootPath:root,quadBrain:{}}),marker=path.join(root,'no-shell-marker');
    try {
        const patch={files:[{path:'swarm-target.js'}]},plan=swarm.buildRequiredVerificationPlan(patch);
        assert.equal((await swarm.verifyPatch(patch,[])).passed,false);
        assert.equal((await swarm.verifyPatch(patch,[...plan,{command:`node -e "require('fs').writeFileSync('${marker}','bad')"`}])).passed,false);
        assert.equal(fs.existsSync(marker),false);
    } finally {await swarm.shutdown();}
});
