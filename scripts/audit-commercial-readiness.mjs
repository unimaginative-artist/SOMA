import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

// Inventory only: no model inference, ingestion, execution, deployment, or secret reads.
const root=process.cwd();
const output=path.resolve(root,'data/commercial-audit',new Date().toISOString().replace(/[:.]/g,'-'));
await fs.mkdir(output,{recursive:true});
async function json(filename) { try{return JSON.parse(await fs.readFile(path.resolve(root,filename),'utf8'));}catch{return null;} }
async function get(port,route) {
    try {
        const response=await fetch(`http://127.0.0.1:${port}${route}`,{signal:AbortSignal.timeout(3000)});
        if(!response.ok) return {status:response.status};
        return {status:response.status,value:await response.json()};
    }catch(error){return {status:'unavailable',error:error.name};}
}
const [runtime,tools,autonomy,version,models,chatVersion,chatModels]=await Promise.all([
    get(3001,'/api/runtime/map'),get(3001,'/api/tools/list'),get(3001,'/api/autonomy/health'),
    get(11434,'/api/version'),get(11434,'/api/ps'),get(11435,'/api/version'),get(11435,'/api/ps')
]);
const r=runtime.value?.runtime;
const a=autonomy.value;
const toolRows=Array.isArray(tools.value?.tools)?tools.value.tools:[];
const live={
    runtime:{httpStatus:runtime.status,generatedAt:r?.generatedAt,ready:r?.ready,counts:r?.counts,
        components:r?.components?.map(c=>({id:c.id,name:c.name,status:c.status})),
        readiness:r?.readiness?{status:r.readiness.status,score:r.readiness.score,counts:r.readiness.counts,
            note:'Heuristic readiness scanner, not a measured customer-task success rate.',
            capabilities:r.readiness.capabilities?.map(c=>({id:c.id,label:c.label,status:c.status,blockers:c.blockers}))}:null},
    tools:{httpStatus:tools.status,count:toolRows.length,
        definitions:toolRows.map(t=>({name:typeof t==='string'?t:t.name,readOnly:t.readOnly,
            namedLibrarySelection:Boolean(t.parameters?.properties?.library)}))},
    autonomy:{httpStatus:autonomy.status,ok:a?.ok,checks:a?.checks?.map?.(c=>({name:c.name,id:c.id,ok:c.ok,passed:c.passed,status:c.status})),
        selfModification:{anchoringConfigured:a?.selfModification?.governance?.anchoring?.configured,
            highRiskRequiresContainer:a?.selfModification?.governance?.isolation?.highRiskRequiresContainer,
            note:'Only status flags are captured; private goals, history and deployment contents are omitted.'}},
    inference:[{port:11434,version:version.value?.version,status:version.status,models:models.value?.models?.map(m=>({name:m.name,sizeVram:m.size_vram,contextLength:m.context_length}))},
        {port:11435,version:chatVersion.value?.version,status:chatVersion.status,models:chatModels.value?.models?.map(m=>({name:m.name,sizeVram:m.size_vram,contextLength:m.context_length}))}]
};
const packageJson=await json('package.json');
const source={
    package:{name:packageJson.name,version:packageJson.version,packageLicense:packageJson.license||null,
        engines:packageJson.engines||null,dependencies:Object.keys(packageJson.dependencies||{}).length,
        devDependencies:Object.keys(packageJson.devDependencies||{}).length,
        desktopPackaging:{files:packageJson.build?.files,extraResources:packageJson.build?.extraResources||null}},
    rootLicenseFirstLine:(await fs.readFile('LICENSE','utf8')).split(/\r?\n/)[0],
    evidence:[],
    historicalAudit:{filename:'data/architecture-truth-map/latest.json',generatedAt:(await json('data/architecture-truth-map/latest.json'))?.generatedAt,
        note:'Historical audit results are not fresh runtime or commercial acceptance evidence.'}
};
for(const [file,expression,meaning] of [
    ['launcher_ULTRA.mjs',"process.env.NODE_ENV = 'development'",'Default launcher forces development mode'],
    ['core/SomaConfig.js','graphifyPath:','Personal-machine executable path exists'],
    ['core/InferenceRoutingPolicy.js',"intensive: 'deepseek_then_local'",'Interactive intensive routing includes a cloud provider'],
    ['core/InferenceRoutingPolicy.js','cloudAllowed:','Provider egress policy must be checked for an offline offer'],
    ['core/BrainAuthorityPolicy.js','RESTRICTED_TOOLS','Tool authority differs from model size'],
    ['server/studio/StudioSessionAuth.js','isTrustedStudioLocalRequest','Optional local trust must be disabled at public boundaries'],
    ['server/studio/StudioSessionAuth.js','timingSafeEqual','Session signatures use timing-safe comparison'],
    ['server/loaders/localOnlyGuard.js','GUARDED','Sensitive endpoint guard list exists'],
    ['server/services/GMNSeal.js','createCipheriv','Encrypted GMN record implementation'],
    ['server/services/GMNSiteService.js','bundleRoot','Content-addressed site bundle implementation'],
    ['core/CapabilityAuditRunner.js',"passed: packageJson",'Legacy audit uses package-file presence as executable-verification evidence'],
    ['core/memory/MemorySubstrateV2.js','export class','Memory substrate implementation'],
    ['server/research/ReferenceLibrary.js','ReferenceLibraryCollection','Named reference library implementation'],
    ['core/rpg/KeeperReferences.js','class KeeperReferences','Separate audience-filtered game-reference retrieval'],
    ['server/finance/RiskGateway.js','class','Finance guard implementation exists; no live trade is tested'],
    ['core/SelfModificationGovernance.js','class','Governed self-modification implementation exists'],
    ['server/social/SomaImageGenerationEngine.js','class','Image-generation service implementation exists'],
    ['server/routes/somaRoutes.js',"router.post('/chat'",'Owner chat route exists'],
    ['server/loaders/core.js','registerGuardian','Security/reputation component registration exists']
]) {
    try {const lines=(await fs.readFile(file,'utf8')).split(/\r?\n/);const index=lines.findIndex(l=>l.includes(expression));
        source.evidence.push({file,line:index>=0?index+1:null,found:index>=0,meaning});}
    catch {source.evidence.push({file,line:null,found:false,meaning});}
}
const hardware={platform:os.platform(),arch:os.arch(),node:process.version,totalRamGiB:Math.round(os.totalmem()/1024**3),
    note:'Operator machine snapshot, not a customer hardware minimum or benchmark.'};
try {hardware.gpu=execFileSync('nvidia-smi',['--query-gpu=name,memory.total,memory.used','--format=csv,noheader'],{encoding:'utf8',timeout:5000,windowsHide:true}).trim();}
catch {hardware.gpu='Query unavailable';}
const report={observedAt:new Date().toISOString(),scope:'Source inventory plus bounded read-only loopback HTTP snapshots. Object presence is not task completion.',
    exclusions:['No credentials or environment-secret values read','No model generation or downloads','No website exposure or deployment','No customer install or multi-tenant isolation trial','No live messaging, trades, device activation or autonomous tasks'],
    live,source,hardware};
await fs.writeFile(path.join(output,'inventory.json'),JSON.stringify(report,null,2)+'\n');
await fs.writeFile(path.resolve('data/commercial-audit/latest.json'),JSON.stringify({observedAt:report.observedAt,inventory:path.relative(root,path.join(output,'inventory.json'))},null,2)+'\n');
console.log(JSON.stringify({output,counts:live.runtime.counts,readiness:live.runtime.readiness?.status,tools:live.tools.count,license:source.rootLicenseFirstLine}));
