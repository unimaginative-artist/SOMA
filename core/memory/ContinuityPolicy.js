import { localDate } from './ContinuityIdentity.js';

export const followUpDefaults = () => ({personal:true,work:true,recencyDays:90,cooldownDays:3,
    quietHours:{enabled:true,start:'22:00',end:'08:00'}});

export function validateFollowUpPreferences(changes,previous=followUpDefaults()) {
    if(!changes||typeof changes!=='object'||Array.isArray(changes)||Object.keys(changes).some(k=>!Object.hasOwn(previous,k))) throw new Error('Invalid follow-up preferences.');
    const next={...previous,...changes,quietHours:{...previous.quietHours,...changes.quietHours}};
    if(typeof next.personal!=='boolean'||typeof next.work!=='boolean'||!Number.isInteger(next.recencyDays)||next.recencyDays<1||next.recencyDays>365||
        !Number.isInteger(next.cooldownDays)||next.cooldownDays<1||next.cooldownDays>30) throw new Error('Invalid follow-up preferences.');
    if(changes.quietHours&&(typeof changes.quietHours!=='object'||Array.isArray(changes.quietHours)||Object.keys(changes.quietHours).some(k=>!['enabled','start','end'].includes(k)))) throw new Error('Invalid quiet hours.');
    if(typeof next.quietHours.enabled!=='boolean'||![next.quietHours.start,next.quietHours.end].every(v=>typeof v==='string'&&/^([01]\d|2[0-3]):[0-5]\d$/.test(v))||next.quietHours.start===next.quietHours.end) throw new Error('Quiet hours require distinct HH:mm times.');
    return next;
}

export function quietNow(now,timezone,preferences) {
    const q=preferences.quietHours;if(!q.enabled) return false;
    const parts=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(now)).map(p=>[p.type,p.value]));
    const time=`${parts.hour}:${parts.minute}`;
    return q.start<q.end?time>=q.start&&time<q.end:time>=q.start||time<q.end;
}

export function followUpOpening(message) {
    if(/\b(?:urgent|emergency|not now|don't ask|do not ask)\b/i.test(message)) return false;
    return /^\s*(?:(?:hey|hi|hello|morning|evening)(?:\s+(?:soma|again|there|once more))*[\s,.!?]*|what.*(?:pending|attention|due)[?.!]?|let['’]?s (?:work|catch up)[.!]?)$/i.test(message);
}

export function memoryState(record) {
    if(record.status==='expired') return 'expired_information';
    if(record.status==='candidate') return 'uncertain_candidate';
    if(record.status==='corrected') return 'superseded_fact';
    if(record.status==='deleted') return 'deleted_information';
    if(record.taskStatus==='pending') return 'open_task';
    if(record.taskStatus==='user_reported_done') return 'completed_task_user_confirmed';
    if(record.taskStatus==='verified_done') return 'completed_task_tool_verified';
    return record.status==='confirmed'?'confirmed_fact':'user_stated_fact';
}

export function provenance(record) {
    return {sourceConversationId:record.sourceConversationId||null,sourceMessageId:record.sourceMessageId||null,
        sourceHash:record.sourceHash||null,firstObservedAt:record.firstObservedAt||record.createdAt,
        lastConfirmedAt:record.lastConfirmedAt||null,verification:record.verification||'unverified',
        ...(record.correctsMemoryId?{correctsMemoryId:record.correctsMemoryId}:{}),
        ...(record.confirmationEvidence?{confirmationEvidence:record.confirmationEvidence}:{})};
}

export function followUpEligible(record,profile,now,message) {
    const prefs=profile.followUpPreferences||followUpDefaults(),date=localDate(now,profile.timezone),DAY=86400000;
    return record.ongoing&&record.sensitivity==='normal'&&!record.followUpNeedsDate&&
        (record.domain==='work'?prefs.work:prefs.personal)&&now-Date.parse(record.lastConfirmedAt)<=prefs.recencyDays*DAY&&
        (!record.lastFollowedUpAt||now-Date.parse(record.lastFollowedUpAt)>=prefs.cooldownDays*DAY)&&
        (!record.followUpAfterDate||record.followUpAfterDate<=date)&&
        (record.taskStatus?record.taskStatus==='pending'&&record.reminderConsent!=='denied'&&record.deadlineDate&&
            (Date.parse(record.deadlineDate)-Date.parse(date))/DAY<=7&&(now-Date.parse(record.lastConfirmedAt)>=DAY||record.reminderConsent==='granted'):
            now-Date.parse(record.lastConfirmedAt)>=DAY&&!/let['’]?s work/i.test(message));
}
