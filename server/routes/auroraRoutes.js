import express from 'express';
import { randomUUID } from 'node:crypto';
import { getAuroraRuntime } from '../aurora/AuroraRuntime.js';
import { hasOperatorToken } from '../loaders/localOnlyGuard.js';
import { publicationVerdict } from '../social/StoryEditorialPolicy.js';
import { auroraRoutingEnabled } from '../../core/aurora/PolicyPreRouter.js';

export default function createAuroraRoutes(system) {
    const router=express.Router();
    router.use((req,res,next)=>hasOperatorToken(req)?next():res.status(403).json({ok:false,error:'Authenticated operator access required'}));
    router.use((_req,res,next)=>auroraRoutingEnabled()?next():res.status(503).json({ok:false,error:'AURORA_ROUTING_DISABLED'}));
    router.get('/status',(_req,res)=>{
        try {const runtime=getAuroraRuntime(system);res.json({ok:true,architecture:'hierarchical_specialist_router',trainedGatingNetwork:false,
            specialists:[...runtime.registry.values()].map(({promptProfile,...s})=>s)});}
        catch{res.status(503).json({ok:false,error:'Aurora registry unavailable'});}
    });
    router.post('/route',(req,res)=>{
        try {res.json({ok:true,...getAuroraRuntime(system).preview(req.body.message,{
            constraints:req.body.constraints,intent:req.body.intent,specialistId:req.body.specialistId,
            allowExperimental:process.env.SOMA_AURORA_ALLOW_EXPERIMENTAL==='true'})});}
        catch(e){res.status(400).json({ok:false,error:e.message});}
    });
    router.post('/respond',async(req,res)=>{
        const controller=new AbortController(),abort=()=>controller.abort();res.on('close',()=>{if(!res.writableEnded)abort();});
        try {
            if(['principal','actor','tenantId','userId','sources'].some(k=>Object.hasOwn(req.body,k)))return res.status(403).json({ok:false,error:'Request identity and retrieved sources are assigned by the host'});
            const runtime=getAuroraRuntime(system),principal=runtime.principalForActor({id:'owner',owner:true,private:true});
            principal.permissions.filesWrite=req.body.allowFileChanges===true;
            principal.permissions.memoryWrite=req.body.allowMemorySave===true;
            // Only literal paths in the human request authorize workspace targets. The model
            // cannot expand that list, and scoped-data directories remain unavailable.
            principal.authorizedFiles=[...String(req.body.message||'').matchAll(/(?:[A-Za-z0-9_.-]+[/\\])*[A-Za-z0-9_.-]+\.(?:js|mjs|cjs|ts|tsx|jsx|py|txt|md|json)\b/g)].map(m=>m[0]);
            principal.authorizedTestFiles=req.body.allowFocusedTests===true?principal.authorizedFiles.filter(file=>/\.test\.(?:mjs|cjs|js)$/.test(file)):[];
            const sources=[];
            if(typeof req.body.artifact?.text==='string')sources.push({id:randomUUID(),kind:'artifact',text:req.body.artifact.text,
                userId:principal.userId,tenantId:principal.tenantId});
            if(req.body.editorial){const verdict=publicationVerdict({editorial:req.body.editorial});
                if(!verdict.ok)return res.status(409).json({ok:false,error:verdict.reason});
                sources.push({id:verdict.chapter.contentHash,kind:'approved_artifact',text:verdict.chapter.text,userId:principal.userId,tenantId:principal.tenantId});}
            const result=await runtime.handle({message:req.body.message,intent:req.body.intent,constraints:req.body.constraints,principal,sources,
                specialistId:req.body.specialistId,allowExperimental:process.env.SOMA_AURORA_ALLOW_EXPERIMENTAL==='true',
                allowCloud:req.body.forceLocal!==true&&process.env.SOMA_AURORA_ALLOW_CLOUD!=='false',
                allowedTools:Array.isArray(req.body.allowedTools)?req.body.allowedTools:[],signal:controller.signal});
            if(result.success&&result.intent.domain==='social_writing'){
                const quality=runtime.validateSocial(result.text);if(!quality.ok)return res.status(409).json({ok:false,error:'Social response failed public quality checks'});
            }
            res.status(result.success||result.needsClarification?200:409).json({ok:result.success,...result});
        } catch(e) {res.status(400).json({ok:false,error:e.message});}
    });
    return router;
}
