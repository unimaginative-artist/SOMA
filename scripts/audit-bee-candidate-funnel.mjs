import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BeeCandidateFunnel, makeFunnelRow, excludedFunnelRows, readBeeTrialAuditState,
    recordedMarketState } from '../server/finance/BeeCandidateFunnel.js';
import { createMissionEvidence } from '../server/finance/TradingMissionEvidence.js';
import { summarizeBeeQuoteTrial } from '../server/finance/BeeQuoteStrategyTrial.js';
import marketData from '../server/finance/marketDataService.js';
import alpaca from '../server/finance/AlpacaService.js';

function readJson(filename){
    try { return JSON.parse(fs.readFileSync(filename,'utf8')); }
    catch(error) { if(error.code==='ENOENT') return null; throw error; }
}

const out=new BeeCandidateFunnel();
const startedAt=new Date().toISOString();
const rows=[];
let ledger,records=[];
try { ({ledger,records}=readBeeTrialAuditState()); }
catch(error){ rows.push(makeFunnelRow({fault:{code:'PERSISTENCE_FAILURE',message:error.message}})); }

const tradingDir=path.join('data','trading');
const mission=readJson(path.join(tradingDir,'mission-autopilot.json'));
const intent=readJson(path.join(tradingDir,'trading-intent.json'));
const previousMarket=recordedMarketState(mission?.audit);
const pendingRotation=Object.values(mission?.rotations || {}).some(rotation=>!rotation.backupKey);
let accountNotFlat=false;
const tradesPath=process.env.SOMA_TRADES_DB_PATH || path.join(tradingDir,'trades.db');
if(pendingRotation && fs.existsSync(tradesPath)){
    const db=new DatabaseSync(tradesPath,{readOnly:true});
    try {
        accountNotFlat=Boolean(db.prepare("SELECT 1 FROM trades WHERE status='open' "
            +"AND COALESCE(lower(broker),'') NOT IN ('machine_b_sentinel_bridge','beebots_paper','beebot','isolated_paper_sandbox') "
            +"AND COALESCE(order_id,'') NOT LIKE 'mb_order_%' LIMIT 1").get());
    }finally{db.close();}
}

alpaca.currentCredentialType='alpaca_paper';
const probe=createMissionEvidence({data:marketData,quotes:alpaca,beeTrials:{
    activeCandidates:()=>records.map(record=>record.candidate).filter(Boolean)
},reports:()=>{
    const file=process.env.SOMA_HOLLY_PLAYBOOK_PATH || path.join(tradingDir,'holly-playbook-latest.json');
    const holly=readJson(file);
    return {
        hollyStrategies:Object.values(holly?.playbook || {}).flat().filter(entry=>entry?.passedAllGates)
            .sort((a,b)=>b.hollyScore-a.hollyScore).slice(0,9),
        simToLive:readJson(path.join(tradingDir,'sim-to-live-report.json')),
        offline:readJson(path.join('data','market-lab','offline-evolution-latest.json'))
    };
}});

try {
    const {candidates,excluded}=probe.proposals();
    rows.push(...excludedFunnelRows(excluded));
    const barSnapshots=new Map();
    for(const candidate of candidates){
        const persisted=records.find(record=>record.id===candidate.key);
        const trial=persisted?.quoteTrial ? {...persisted,quoteTrial:summarizeBeeQuoteTrial(persisted.quoteTrial)} : persisted;
        try {
            const result=await probe.diagnose(candidate,{barSnapshots});
            const matchingPendingRotation=Object.values(mission?.rotations || {}).some(rotation=>!rotation.backupKey
                && rotation.domainId===trial?.primaryDomainId);
            rows.push(makeFunnelRow({candidate,trial,...result,accountNotFlat:accountNotFlat && matchingPendingRotation,
                governanceBlocked:intent?.paperMissionEnabled!==true || mission?.desired!=='running'}));
        }catch(error){
            rows.push(makeFunnelRow({candidate,trial,fault:{code:'UNKNOWN_ERROR',message:error.message}}));
        }
    }
    if(!candidates.length && !rows.length) rows.push(makeFunnelRow());
}catch(error){
    rows.push(makeFunnelRow({fault:{code:'SCHEDULER_FAILURE',message:error.message}}));
}

const scheduler=out.scheduler() || {lastRun:mission?.audit?.startedAt ?? null,status:mission?.phase ?? null};
const report=out.save({runId:randomUUID(),kind:'read_only_probe',startedAt,completedAt:new Date().toISOString(),
    rows,ledger,scheduler:{...scheduler,previousMarket}});
console.log(JSON.stringify({ audit:report, tradingStateChangedByAudit:false,ordersSent:0,liveApproved:false },null,2));
