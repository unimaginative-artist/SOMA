import 'dotenv/config';
import { parseArgs } from 'node:util';
import { CostAwareExperimentStore, freezeScalpingExperiment } from '../server/finance/CostAwareScalpingExperiment.js';
import { BeeCandidateFunnel } from '../server/finance/BeeCandidateFunnel.js';
import { normalizeDecisionBars } from '../server/finance/TradingDataFreshness.js';
import alpaca from '../server/finance/AlpacaService.js';

const MINUTE=60_000;
const API='https://data.alpaca.markets/v1beta3/crypto/us/';
const SYMBOL='BTC/USD';

async function* marketPages(type,start,end){
    const credentials=alpaca.loadCredentials('alpaca_paper');
    if(!credentials) throw Error('Paper market-data credentials are unavailable.');
    const query=new URLSearchParams({symbols:SYMBOL,start:new Date(start).toISOString(),end:new Date(end).toISOString(),limit:'10000',sort:'asc'});
    if(type==='bars') query.set('timeframe','1Min');
    const tokens=new Set();
    for(let page=0;page<240;page++){
        const response=await fetch(API+type+'?'+query,{method:'GET',signal:AbortSignal.timeout(15_000),
            headers:{'APCA-API-KEY-ID':credentials.apiKey,'APCA-API-SECRET-KEY':credentials.apiSecret}});
        if(!response.ok) throw Error('Alpaca market data '+type+' returned HTTP '+response.status);
        const body=await response.json();
        const rows=body[type]?.[SYMBOL];
        if(!Array.isArray(rows)) throw Error('Alpaca returned no '+type+' for the requested symbol and window.');
        yield rows;
        if(!body.next_page_token) return;
        if(tokens.has(body.next_page_token)) throw Error('Alpaca repeated a market-data page.');
        tokens.add(body.next_page_token);
        query.set('page_token',body.next_page_token);
        if(type==='quotes') await new Promise(resolve=>setTimeout(resolve,350));
    }
    throw Error('Market-data page budget reached before the sealed window was fully received.');
}

async function barsBetween(start,end){
    const bars=[];
    for await(const rows of marketPages('bars',start,end-1)){
        bars.push(...rows.map(row=>({timestamp:row.t,open:row.o,close:row.c,high:row.h,low:row.l,volume:row.v,source:'alpaca_crypto_us'})));
    }
    return normalizeDecisionBars(bars);
}

async function holdoutTape(plan){
    const {start,end,intervalMs}=plan.holdout;
    let decisionAt=start+intervalMs, latest=null,lastTime=start;
    const tape=[];
    function retain(){
        tape.push({decisionAt,observation:latest && decisionAt-Date.parse(latest.timestamp)<=60_000 ? latest : null});
        decisionAt+=intervalMs;
    }
    for await(const rows of marketPages('quotes',start,end)){
        for(const row of rows){
            const at=Date.parse(row.t);
            if(!Number.isFinite(at)||at<lastTime||at>end) throw Error('Quote tape has invalid source timestamps or order.');
            lastTime=at;
            while(decisionAt<at) retain();
            if(at>start) latest={symbol:'BTC-USD',timestamp:row.t,bid:row.bp,ask:row.ap,source:'alpaca_crypto_us'};
        }
    }
    while(decisionAt<=end) retain();
    return tape;
}

const {values,positionals}=parseArgs({allowPositionals:true,options:{'margin-floor-bps':{type:'string'}}});
const [action='status']=positionals;
const store=new CostAwareExperimentStore();
let current=store.status();
if(action==='lock'){
    if(current) throw Error('An immutable experiment is already saved.');
    const report=new BeeCandidateFunnel().latest('read_only_probe');
    const row=report?.rows.find(item=>item.symbol==='BTC-USD' && item.strategyId==='scalping_confluence' && item.timeframe==='1Min');
    if(!row?.dataWindow?.first || !row.dataWindow.last) throw Error('The existing BTC research window is unavailable.');
    const firstBar=Date.parse(row.dataWindow.first),lastBar=Date.parse(row.dataWindow.last);
    const bars=await barsBetween(firstBar,lastBar+1);
    current=store.lock(freezeScalpingExperiment({bars,firstBar,lastBar,reportId:report.runId,
        marginFloorBps:values['margin-floor-bps']===undefined?5:Number(values['margin-floor-bps'])}));
} else if(action==='evaluate'){
    if(current?.stage!=='locked') throw Error('The holdout is already consumed or has no immutable plan.');
    if(Date.now()<current.plan.holdout.end) throw Error('The locked forward holdout has not ended. No holdout data was fetched.');
    const [bars,tape]=await Promise.all([
        barsBetween(current.plan.holdout.start-250*MINUTE,current.plan.holdout.end),holdoutTape(current.plan)
    ]);
    store.evaluate({bars,tape});
    current=store.status();
} else if(action!=='status') throw Error('Use lock, status or evaluate.');

console.log(JSON.stringify(current,null,2));
