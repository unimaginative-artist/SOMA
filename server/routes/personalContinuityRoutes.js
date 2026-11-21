import express from 'express';
import { randomUUID } from 'node:crypto';
import { getPersonalContinuityEngine } from '../../core/memory/PersonalContinuityEngine.js';
import { conversationActorFromRequest } from '../../core/ConversationVoice.js';
import { requireStudioSession } from '../studio/StudioSessionAuth.js';

/** Self-service only. Never accept user/org/identity authority from request bodies. */
export default function createPersonalContinuityRoutes(system={}, {engine=getPersonalContinuityEngine(system), authenticate=requireStudioSession({allowTrustedLocal:true})}={}) {
    const router=express.Router(); router.use(authenticate);
    router.use((req,res,next)=>{
        if(req.get('origin')) {try {if(new URL(req.get('origin')).host!==req.get('host')) return res.status(403).json({success:false,error:'Use the same-origin personal memory controls.'});}
            catch {return res.status(403).json({success:false,error:'Invalid origin'});}}
        next();
    });
    const handle=action=>async(req,res)=>{
        try {
            const identity=engine.resolve(conversationActorFromRequest(req));
            if(identity.status!=='identified') return res.status(409).json({success:false,status:identity.status,clarificationRequired:true});
            if(['userId','organizationId','tenantId','scopeId'].some(k=>Object.hasOwn(req.query,k)||req.method!=='PATCH'&&req.body&&Object.hasOwn(req.body,k))) {
                engine.audit(identity.scope,'access_denied',{reason:'client_scope_override'});
                return res.status(403).json({success:false,status:'access_denied',error:'Cross-context lookup is not authorized.'});
            }
            res.json({success:true,...await action(identity.scope,req)});
        }catch(error){res.status(error.status||500).json({success:false,status:error.code||'memory_failed',error:error.message});}
    };
    const source=req=>({conversationId:'personal-memory-controls',messageId:randomUUID()});
    router.get('/profile',handle(scope=>({profile:engine.profile(scope)})));
    router.patch('/profile',handle((scope,req)=>({profile:engine.updateProfile(scope,req.body)})));
    router.get('/memories',handle((scope,req)=>{
        if(req.query.q&&String(req.query.q).length>2000) throw Object.assign(new Error('Query is too long'),{status:400});
        return {memories:req.query.history==='true'?engine.history(scope,50):engine.retrieve(scope,String(req.query.q||''),50)};
    }));
    router.get('/export',handle(scope=>({markdown:engine.exportProfile(scope)})));
    router.get('/audit',handle(scope=>({events:engine.auditTrail(scope,500)})));
    router.get('/memories/:id',handle((scope,req)=>({memory:engine.getMemory(scope,req.params.id)})));
    router.delete('/memories/:id',handle((scope,req)=>engine.forget(scope,req.params.id)));
    router.delete('/memories',handle(scope=>{engine.purge(scope);return {status:'deleted'};}));
    router.post('/memories/:id/correct',handle((scope,req)=>({memory:engine.correct(scope,req.params.id,{content:req.body.content,deadlineDate:req.body.deadlineDate,...source(req)})})));
    router.post('/memories/:id/confirm',handle((scope,req)=>({memory:engine.confirm(scope,req.params.id,source(req))})));
    router.post('/memories/:id/report-complete',handle((scope,req)=>({memory:engine.reportCompletion(scope,req.params.id,source(req))})));
    router.post('/memories/:id/reminder',handle((scope,req)=>({memory:engine.reminderPreference(scope,req.params.id,req.body.enabled)})));
    return router;
}
