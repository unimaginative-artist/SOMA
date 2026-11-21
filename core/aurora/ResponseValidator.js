import { specialistSupports } from './SpecialistRegistry.js';
import { renderAuroraReply } from './ReplyAuthority.js';

export const COMPLETION_PATTERNS = Object.freeze({
    file_changed:/\b(?:I(?:'ve| have)?\s+(?:successfully\s+)?(?:changed|modified|edited|updated|wrote|written|patched|created|deleted)\s+(?:(?:the|your|a)\s+)?(?:file|script|code|document|[\w-]+\.(?:js|py|txt|md))|(?:file|script|code)\s+(?:has been|was|is now)\s+(?:changed|updated|saved|created|modified))\b/i,
    memory_saved:/\b(?:I(?:'ve| have)?\s+(?:saved|stored|remembered)\s+(?:this|that|your|the memory|the fact)|(?:memory|fact|preference)\s+(?:has been|was)\s+(?:saved|stored))\b/i,
    message_sent:/\b(?:I(?:'ve| have)?\s+(?:sent|emailed|posted|published)|(?:message|email|post)\s+(?:has been|was)\s+(?:sent|posted|published))\b/i,
    user_notified:/\b(?:I(?:'ve| have)?\s+notified|(?:user|customer|you)\s+(?:has|have)\s+been\s+notified)\b/i,
    model_loaded:/\b(?:I(?:'ve| have)?\s+loaded\s+(?:the\s+)?model|model\s+(?:has been|was)\s+loaded)\b/i,
    test_passed:/\b(?:all\s+)?tests?\s+(?:passed|passes|have passed|succeeded)\b/i,
    task_completed:/\b(?:I(?:'ve| have)?\s+(?:completed|finished)|(?:task|work)\s+(?:is|was|has been)\s+(?:done|completed|finished))\b/i,
});

/** Structural and evidence validation. Semantic prose quality still needs independent evaluation. */
export function validateAuroraResponse({ response, intent, specialist, receipts = [], sources = [], principal, requiredTools = [], requestId }) {
    const issues = [];
    if (!response || typeof response !== 'object' || Array.isArray(response)) return { valid:false,issues:['response_envelope_invalid'] };
    if(Object.keys(response).some(k=>!['operation','content','targetAudience','toolCalls','claims','findings','plan'].includes(k)))issues.push('response_envelope_unknown_fields');
    if (response.operation !== intent.operation) issues.push('operation_mismatch');
    if (!specialistSupports(specialist,intent)) issues.push('inappropriate_specialist');
    if (typeof response.content !== 'string' || !response.content.trim()) issues.push('empty_content');
    const content = renderAuroraReply(response,intent);
    if(/^(?:done|completed|finished|success)[.! ]*$/i.test(content)&&!receipts.some(r=>r.ok&&r.effects?.task_completed))issues.push('unreceipted_completion:task_completed');
    const own = r => r.requestId && (!requestId||r.requestId===requestId) && r.principal?.userId === principal.userId && r.principal?.tenantId === principal.tenantId;
    const successful = receipts.filter(r => r.ok === true && own(r));
    if (receipts.some(r => !own(r))) issues.push('receipt_scope_mismatch');
    if (receipts.some(r => !r.ok)) issues.push('tool_execution_failed');
    for (const name of requiredTools) if (!successful.some(r=>r.tool===name)) issues.push(`required_tool_missing:${name}`);
    if (intent.requiresTools && !successful.length) issues.push('requested_tools_not_run');
    if (intent.requiresMemory && !successful.some(r=>r.tool==='aurora_retrieve_memory'||r.tool==='aurora_save_memory')) issues.push('memory_not_verified');
    if(intent.domain==='coding'&&intent.requiresTools&&['draft','revise'].includes(intent.operation)
        && !successful.some(r=>r.effects?.file_changed))issues.push('requested_file_change_not_verified');
    if(intent.domain==='coding'&&intent.requiresTools&&['draft','revise'].includes(intent.operation)
        && !successful.some(r=>r.tool==='aurora_run_focused_tests'&&r.effects?.test_passed))issues.push('focused_tests_not_verified');
    for (const source of sources) {
        if (source.userId !== principal.userId || source.tenantId !== principal.tenantId) issues.push('source_scope_mismatch');
        if (source.kind === 'customer_data' && !specialist.mayAccessCustomerData || source.kind === 'tenant_data' && !specialist.mayAccessTenantData) issues.push('tenant_data_not_allowed');
        if (source.kind === 'memory' && !specialist.mayAccessMemory) issues.push('memory_not_allowed');
    }
    const claims = response.claims || [];
    if (!Array.isArray(claims)) issues.push('claims_format_invalid');
    else for (const claim of claims) {
        if (claim.kind === 'fact') {
            const source = sources.find(s=>s.id===claim.sourceId);
            if (!source || typeof claim.quote !== 'string' || claim.quote.length < 8 || !source.text?.includes(claim.quote)
                || typeof claim.value !== 'string' || !claim.quote.includes(claim.value)) issues.push('unsupported_fact_claim');
        } else if (!successful.some(r=>r.id===claim.receiptId && r.effects?.[claim.kind] === true)) issues.push('unsupported_execution_claim');
    }
    // An omitted structured claim is not a bypass for prose assertions of completion.
    for (const [kind,pattern] of Object.entries(COMPLETION_PATTERNS)) {
        if (pattern.test(content) && !successful.some(r=>r.effects?.[kind] === true)) issues.push(`unreceipted_completion:${kind}`);
    }
    if (['audit_continuity','detect_repetition'].includes(intent.operation)) {
        if (!Array.isArray(response.findings)) issues.push('audit_findings_required');
        else for (const finding of response.findings) {
            const source = sources.find(s=>s.id===finding.sourceId);
            if (!source || typeof finding.quote !== 'string' || finding.quote.length < 8 || !source.text?.includes(finding.quote)
                || typeof finding.reason !== 'string' || finding.reason.length < 8) issues.push('ungrounded_audit_finding');
        }
    }
    if (['revise','continue','summarize','audit_continuity','detect_repetition'].includes(intent.operation)) {
        if (!sources.some(s=>s.kind==='artifact' && s.text)) issues.push('artifact_required');
    }
    if (intent.operation==='revise' && sources.some(s=>s.kind==='artifact' && s.text.trim()===content.trim())) issues.push('revision_did_not_change_artifact');
    const wordCount = content.match(/\b[\p{L}\p{N}]+\b/gu)?.length || 0, constraints = intent.constraints;
    if (constraints.minWords && wordCount<constraints.minWords) issues.push('below_minimum_words');
    if (constraints.maxWords && wordCount>constraints.maxWords) issues.push('above_maximum_words');
    if (constraints.targetAudience && response.targetAudience !== constraints.targetAudience) issues.push('audience_contract_missing');
    if (/ages[_ -]?8[_ -]?to[_ -]?12|children/i.test(constraints.targetAudience || '') && /\b(?:dismembered|disemboweled|explicit sex|graphic torture)\b/i.test(content)) issues.push('audience_intensity_violation');
    if (constraints.format === 'json') { try { JSON.parse(content); } catch { issues.push('invalid_json_content'); } }
    if (intent.domain==='research' && (!sources.length || !Array.isArray(claims) || !claims.some(c=>c.kind==='fact'))) issues.push('research_evidence_required');
    if (/\b(?:bearer\s+[A-Za-z0-9._-]{16,}|soma_op_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{16,})\b/.test(JSON.stringify(response))) issues.push('credential_pattern_exposed');
    return {valid:issues.length===0,issues:[...new Set(issues)],wordCount,
        scope:'operation, permission, literal evidence, receipt, format and bounded content checks; not a proof of arbitrary factual truth or literary quality'};
}
