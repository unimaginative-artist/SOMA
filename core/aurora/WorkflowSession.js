import fs from 'node:fs';
import path from 'node:path';
import {createHash}from'node:crypto';

const hash=x=>createHash('sha256').update(x).digest('hex');
export function workflowType(intent) {
    if(intent.operation==='ask_clarification'||intent.clarification)return 'ambiguous_request';
    if(intent.operation==='request_human_help')return 'human_help';
    if(intent.domain==='memory')return intent.operation==='save_memory'?'memory_write':'memory_retrieval';
    if(['story_editing','continuity_audit'].includes(intent.domain))return 'story_editing';
    if(intent.domain==='coding'&&intent.requiresTools&&['draft','revise'].includes(intent.operation))return 'code_change';
    if(intent.requiresTools)return 'tool_execution';
    return 'simple_answer';
}
export class WorkflowSession {
    constructor({requestId,intent,principal,artifactRoot=null}) {
        this.requestId=requestId;this.type=workflowType(intent);this.principal=principal;this.artifactRoot=artifactRoot;
        this.events=[];this.artifacts=[];this.state='created';
    }
    step(state){this.state=state;this.events.push({state,at:new Date().toISOString()});}
    report(response,intent) {
        if(this.type!=='story_editing')return;
        if(!this.artifactRoot)throw Object.assign(new Error('Editorial artifact store unavailable'),{code:'EDITORIAL_REPORT_STORE_UNAVAILABLE'});
        const scope=hash(`${this.principal.tenantId}:${this.principal.userId}`),request=hash(this.requestId);
        const directory=path.resolve(this.artifactRoot,scope,request);fs.mkdirSync(directory,{recursive:true});
        const report={schemaVersion:1,requestId:this.requestId,operation:intent.operation,
            content:response.content,findings:response.findings||[],canonicalApproval:false,createdAt:new Date().toISOString()};
        const bytes=JSON.stringify(report,null,2),file=path.join(directory,'editorial-report.json');
        // Unique request artifacts never overwrite a previous report.
        fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});
        if(hash(fs.readFileSync(file))!==hash(bytes))throw new Error('Editorial report readback failed');
        this.artifacts.push({id:hash(bytes),path:file,kind:'editorial_report',verified:true});this.step('editorial_report_verified');
    }
    snapshot(){return {type:this.type,state:this.state,events:[...this.events],artifacts:[...this.artifacts]};}
}
