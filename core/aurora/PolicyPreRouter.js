import {inferenceRoute}from'../InferenceRoutingPolicy.js';

export const auroraRoutingEnabled = () => process.env.SOMA_AURORA_ROUTING_ENABLED !== 'false';

/** The configured hosted author is authorized for explicit private, foreground writing. */
export function creativeCloudAllowed(options={},intent={}) {
    if(options.forceLocal===true||process.env.SOMA_AURORA_ALLOW_CLOUD==='false')return false;
    const route=inferenceRoute(options);
    if(!route.interactive||options.conversationActor?.private!==true)return false;
    return route.cloudAllowed||['creative_writing','story_editing','continuity_audit','roleplay'].includes(intent.domain);
}

/** Identity is supplied by the host. Classifier confidence cannot grant permission. */
export function policyPrecheck({principal,message,sources=[]}) {
    if(!principal?.authenticated||!principal.userId||!principal.tenantId)return 'identity_required';
    if(principal.permissions?.suspended===true)return 'principal_suspended';
    if(typeof message!=='string'||!message.trim()||message.length>350000)return 'invalid_request';
    if(!Array.isArray(sources))return 'invalid_sources';
    for(const source of sources)if(!source||!source.id
        ||!['artifact','approved_artifact','reference','memory','customer_data','tenant_data'].includes(source.kind)
        ||source.userId!==principal.userId||source.tenantId!==principal.tenantId||typeof source.text!=='string')return 'context_scope_denied';
    return null;
}

/** Existing Laya predicts broad lanes, safety and urgency, not Aurora operations or entities. */
export function validatedSystem1Hint(value) {
    if(!value||value.isSystem1!==true||!['fast_social','specialist','large_council','persistent_goal','file_search'].includes(value.lane)
        ||!['laneConfidence','safetyConfidence','urgencyScore'].every(k=>typeof value[k]==='number'&&Number.isFinite(value[k])&&value[k]>=0&&value[k]<=1)
        ||typeof value.isSafe!=='boolean')return null;
    return {lane:value.lane,confidence:value.laneConfidence,isSafe:value.isSafe,safetyConfidence:value.safetyConfidence,urgency:value.urgencyScore};
}
