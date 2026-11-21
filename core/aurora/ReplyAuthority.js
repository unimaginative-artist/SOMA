// In-process host marker. JSON/model output cannot manufacture this authority.
export const GOVERNED_AURORA_REPLY=Symbol('governed-aurora-reply');

/** Render the structured, audited findings into the text ordinary chat displays. */
export function renderAuroraReply(response,intent) {
    const content=typeof response?.content==='string'?response.content:'';
    if(!['audit_continuity','detect_repetition'].includes(intent?.operation)||!Array.isArray(response?.findings))return content;
    return [content,...response.findings.map((finding,index)=>`${index+1}. ${typeof finding?.reason==='string'?finding.reason:''}\n\n> ${typeof finding?.quote==='string'?finding.quote:''}${typeof finding?.repair==='string'?`\n\nSuggested repair: ${finding.repair}`:''}`)].filter(Boolean).join('\n\n');
}
