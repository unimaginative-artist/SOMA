import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Inventory only: no imports of application code, live probing or secret-file reads.
const root=process.cwd(),output=path.resolve(root,process.argv[2]||'data/security-audit/phase1/surface.json');
const roots=['core','server','arbiters','electron','config','scripts','frontend/src','src','lib','services'];
const excluded=new Set(['node_modules','.git','vendor','vendors','external','backups','backup','data','logs','cache','__pycache__']);
const files=[];
function walk(dir) {
    if(!fs.existsSync(dir)) return;
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
        if(entry.isSymbolicLink()||excluded.has(entry.name.toLowerCase())) continue;
        const full=path.join(dir,entry.name);
        if(entry.isDirectory()) walk(full);
        else if(/\.(?:[cm]?js|tsx?|jsx|py|ps1|bat)$/i.test(entry.name)&&!/(?:\.bak|\.backup|backup[-_])/i.test(entry.name)) files.push(full);
    }
}
for(const dir of roots) walk(path.join(root,dir));
for(const name of ['launcher_ULTRA.mjs','start-dev.cjs','vite.config.js','vite.config.ts','ecosystem.config.cjs']) if(fs.existsSync(name)) files.push(path.resolve(name));
const signals={
    identity:/requireStudioSession|studioSessionActor|verifyStudioSessionToken|(?:Identity|Membership|Auth)\b/,
    authorization:/requireEnterpriseAuth|requireSelfModificationOperatorAuth|localOnlyGuard|authorizeExecution|hasOperatorToken|permissionScope|isToolAllowedForTier/,
    network:/createRequestBoundary|authorizeOperatorSocket|trust proxy|Access-Control-Allow|verifyClient|allowRequest|remote-debugging-port/,
    isolation:/NodeVM|vm2|requiresContainer|networkIsolated|--network|sandbox|IsolatedCandidateRunner/i,
    secrets:/ensureOperatorCredential|studioAuthSecret|ExchangeCredentialsService|createCipheriv|scrypt|pbkdf2/,
    governance:/SelfModificationGovernance|capabilityContract|ConstitutionalCore|ArchitectureProtection|QwenAuditGate|ApprovalSystem/,
    audit:/AuditLedger|auditTrail|appendLedger|ExecutionEventLedger|replay|tamper/i,
    advisory:/SecurityCouncil|ImmuneCortex|TrustRegistry|GuardianArbiter|CommandPolicyEngine|CyberSecArbiter/,
};
const inventory=[],routes=[];
for(const full of [...new Set(files)].sort()) {
    const relative=path.relative(root,full).replaceAll('\\','/'),text=fs.readFileSync(full,'utf8'),lines=text.split(/\r?\n/);
    const securityName=/security|auth|permission|sandbox|credential|firewall|ratelimit|guard|policy|constitution|governance|trust|immune|guardian|approval|gmn|audit|pathsafety/i.test(path.basename(full));
    const matches=[];
    for(const [kind,pattern] of Object.entries(signals)) {
        const references=[];for(let i=0;i<lines.length;i++) if(pattern.test(lines[i])) references.push(i+1);
        if(references.length) matches.push({kind,lines:references});
    }
    if(securityName||matches.length) inventory.push({path:relative,sha256:crypto.createHash('sha256').update(text).digest('hex'),
        securityNamed:securityName,evidence:'static_candidate_not_enforcement_proof',signals:matches});
    if(relative.startsWith('server/')||relative==='launcher_ULTRA.mjs') {
        const re=/\b(app|router)\.(get|post|put|patch|delete|use|all)\s*\(\s*(['"`])([^'"`\r\n]+)\3/g;
        for(const m of text.matchAll(re)) routes.push({file:relative,line:text.slice(0,m.index).split('\n').length,method:m[2].toUpperCase(),path:m[4],
            evidence:'literal_source_registration_only',guardSignalsInFile:matches.filter(x=>x.kind==='authorization'||x.kind==='identity').map(x=>x.kind)});
    }
}
const result={generatedAt:new Date().toISOString(),scope:'First-party selected source roots; not vendor copies or a full penetration test',roots,
    exclusions:[...excluded,'symbolic links','runtime data','secret/config values','copied workspace repositories','unsupported file types'],
    scannedFiles:new Set(files).size,securityCandidates:inventory.length,literalRouteRegistrations:routes.length,inventory,routes};
fs.mkdirSync(path.dirname(output),{recursive:true});fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({output,scannedFiles:result.scannedFiles,securityCandidates:inventory.length,literalRouteRegistrations:routes.length}));
