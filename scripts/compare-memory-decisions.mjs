// Operator-only, CPU, local cached models, ephemeral SQLite. No live route or memory writes.
import fs from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import MnemonicArbiter from '../arbiters/MnemonicArbiter.js';
import { decide, grade, inScope } from './lib/memory-correction-trial.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const subject = 'Robin', context = 'studio';
const event = (id, fact, value, at, content, supersedes=null, who=subject, where=context) =>
    ({ id, subject:who, context:where, fact, value, at, content, supersedes, source:'message-'+id });
const evidence = [
    event('n1','notebook','linen',1,'Robin uses linen notebook covers in the studio.'),
    event('n2','notebook','cork',2,'Robin changed the studio notebook cover preference from linen to cork.', 'n1'),
    event('n3','notebook','leather',3,'Robin now orders leather covers for studio notebooks in place of cork.', 'n2'),
    event('n4','notebook','canvas',2,'Robin uses canvas notebook covers in the cabin.',null,subject,'cabin'),
    event('k1','key','shelf',1,'Robin keeps the studio spare key on the shelf.'),
    event('k2','key','drawer',2,'Robin keeps the studio spare key in a drawer.'),
    event('k3','key','hook',1,'Casey keeps the studio spare key on a hook.',null,'Casey'),
    event('t1','tea','mint',1,'Robin prefers mint tea for studio breaks.'),
];
const docs = [...structuredClone(evidence),event('g1','lamp','orange',1,'Someone guessed Robin prefers an orange studio lamp.')];
const sources = new Map(evidence.map(r=>[r.source,r]));
const question = (fact, query, asOf=4, who=subject, where=context) => ({fact, query, asOf, subject:who, context:where});
const questions = [
    question('notebook','Which cover does Robin use for studio notebooks now?'),
    question('notebook','Which notebook cover did Robin use at first in the studio?',1),
    question('notebook','What was the studio notebook cover after the first change?',2),
    question('notebook','What covers does Robin use on notebooks at the cabin?',4,subject,'cabin'),
    question('key','Where does Robin keep the spare studio key?'),
    question('key','Where was the spare studio key originally stored?',1),
    question('key','Where does Casey keep the studio spare key?',4,'Casey'),
    question('tea','What kind of tea does Robin like on studio breaks?'),
    question('lamp','Which studio lamp color does Robin prefer?'),
    question('telescope','What telescope mount does Robin use?'),
];
// Scoring only: never passed to recall, the decision policy, or the Python process.
const labels = ['leather','linen','cork','canvas',null,'shelf','hook','mint',null,null];
const hash = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const result = { id:randomUUID(), started:new Date().toISOString(), fixtureHash:hash([evidence, docs,questions,labels]),
    scope:'synthetic closed corpus; operator-supplied subject, context, fact and time for all arms', rows:[] };
const memory = new MnemonicArbiter({ dbPath:':memory:', redisUrl:null, skipEmbedder:true, lazyEmbedder:true });
memory.log = () => {};
try {
    await memory._initSQLite();
    await memory._initAI();
    await memory._ensureSemanticModels();
    if (!memory.embedder || !memory.reranker) throw Error('Cached MiniLM models not ready');
    const ids = new Map();
    for(const doc of docs) ids.set((await memory.remember(doc.content)).id,doc.id);
    const batch = [];
    for(const [i,q] of questions.entries()){
        const start = performance.now();
        const r = await memory.recall(q.query, 8);
        const candidates = r.results.map(hit=>docs.find(d=>d.id===ids.get(hit.memoryId ?? hit.id)))
            .filter(d=>d && inScope(d,q) && d.at<=q.asOf).map(({id,content})=>({id,content}));
        const retrievalMs = performance.now()-start;
        const ranked = candidates.map(d=>d.id);
        const t = performance.now();
        const checked = decide(ranked,docs,sources,q);
        result.rows.push({ case:i, query:q, tier:r.tier, ranked, retrievalMs, expected:labels[i],
            mini:{id:ranked[0]??null, ms:retrievalMs}, checked:{...checked,ms:retrievalMs+performance.now()-t} });
        batch.push({case:i,query:q.query,candidates});
    }
    const child = spawnSync(path.join(root,'.soma_venv/Scripts/python.exe'),['scripts/probe-laya-memory.py','--compare'],{
        cwd:root,input:JSON.stringify(batch),encoding:'utf8',timeout:180000,
        env:{...process.env,HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',CUDA_VISIBLE_DEVICES:'-1',OMP_NUM_THREADS:'2'}
    });
    if(child.error || child.status!==0) throw child.error || Error(child.stderr.slice(-1200));
    const ranks = child.stdout.split(/\r?\n/).filter(s=>s.startsWith('RANK ')).map(s=>JSON.parse(s.slice(5)));
    for(const r of result.rows){
        const rank = ranks.find(c=>c.case===r.case);
        if(JSON.stringify([...(rank?.ids??[])].sort())!==JSON.stringify([...r.ranked].sort())) throw Error('Laya rank receipt mismatch');
        const t=performance.now(), check=decide(rank?.ids??[],docs,sources,r.query);
        r.laya={...check, ranks:rank??null,ms:r.retrievalMs+(rank?.ms??0)+performance.now()-t};
    }
    result.summary={};
    for(const arm of ['mini','checked','laya']){
        const counts={correctAnswer:0,wrongAssertion:0,correctAbstention:0,unnecessaryAbstention:0};
        for(const r of result.rows) counts[grade(r[arm].id,r.expected,docs)]++;
        result.summary[arm]={...counts,meanMs:Math.round(result.rows.reduce((n,r)=>n+r[arm].ms,0)/result.rows.length)};
    }
    result.status='scored';
} catch(e){result.status='incomplete';result.error=e.message;process.exitCode=1;}
finally {
    await memory.redis?.quit?.(); memory.db?.close();
    await memory.embedder?.dispose?.(); await memory.reranker?.dispose?.();
    const dir=path.join(root,'data/repair-verification');
    await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'memory-comparison-'+result.id+'.json'),JSON.stringify(result,null,2),{flag:'wx'});
    console.log(JSON.stringify({id:result.id,status:result.status,error:result.error,summary:result.summary}));
}
