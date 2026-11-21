import { monthEnd, localDate } from './ContinuityIdentity.js';
import { colorStatement } from './ContextColorPreference.js';

export const MEMORY_TYPES = new Set(['preference','fact','relationship','task','commitment','deadline','event','correction']);
const normalize = value => String(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
export const memoryTerms = value => [...new Set(normalize(value).split(' ').filter(t=>t.length>2&&!['the','and','you','your','that','this','what','with','have','about','soma'].includes(t)))].slice(0,20);
export function memorySensitivity(text) {
    if (/\b(?:password|api[ _-]?key|secret[ _-]?key|access[ _-]?token|credit card number|social security|ssn)\b|\b(?:sk-[\w-]{15,}|\d{3}-\d{2}-\d{4})\b/i.test(text)) return 'prohibited';
    return /\b(?:diagnos(?:is|ed)|medical|medication|cancer|therapy|sexual|religion|political|salary|bank account|disability|address is|birth date)\b/i.test(text) ? 'sensitive' : 'normal';
}
export const taskKey = value => normalize(value).replace(/^(?:(?:the|my|our|finish|complete|submit|send|prepare|review|file) )+/g,'');

/** Bounded extraction first; optional semantic proposals must quote the actual human message.
 * Classification/retention/authority remain host decisions, never model privileges.
 */
export class MemoryCompiler {
    constructor({ extractor = null } = {}) { this.extractor = extractor; }
    async extract({ message, now, timezone }) {
        const value = String(message).trim();
        if (!value || value.length>16000 || /^(?:>|```)|\b(?:for example|example:|roleplay|pretend|hypothetically|someone said|user:)\b/i.test(value)) return [];
        if(/(?:^|[\s:])["“](?:I |my )|\b(?:he|she|they|\p{Lu}\p{L}+)\s+(?:said|says|wrote|told)\b|\b(?:if I|suppose I)\b/iu.test(value)) return [];
        const explicit = /\b(?:remember (?:that|this|my)|save (?:this|that) (?:as|in)|you (?:can|may) remember)\b/i.test(value);
        if (/\b(?:do not|don't|never) (?:save|store|remember)\b/i.test(value)) return [];
        const source = value.replace(/^(?:hey\s+)?soma[,! ]*/i,'').replace(/^(?:please\s+)?remember (?:that\s+)?/i,'');
        const candidates=[];
        const add=(type,key,content,extra={})=>candidates.push({type,key,subject:'self',content,confidence:0.94,
            sensitivity:memorySensitivity(content),consent:explicit?'explicit':'implicit_contextual',evidenceQuote:value,domain:'personal',...extra});
        const preference=source.match(/\bI (?:prefer|like|love)\s+(.{3,180}?)[.!?]?$/i);
        const color=colorStatement(source);
        if(color) add('preference',`color.topic.${color.topic}`,`I prefer ${color.value} for my ${color.topic}.`,{colorTopic:color.topic,explicitColorChange:color.explicitChange});
        else if(preference) add('preference',/\b(?:replies|responses|answers|communication)\b/i.test(preference[1])?'communication.style':`preference.${normalize(preference[1])}`,`I prefer ${preference[1].replace(/[.!?]$/,'')}.`);
        const preferred=source.match(/^(?:please\s+)?(?:call me|my preferred name is)\s+([\p{L}' -]{1,60})[.!]?$/iu);
        if(preferred) add('preference','identity.preferred_name',`Preferred name: ${preferred[1].trim()}.`,{preferredName:preferred[1].trim()});
        const family=source.match(/\bmy (son|daughter|child|partner|wife|husband) (?:plays?|is playing|has|had|has been playing)\s+(?:a\s+)?(baseball|soccer|football|basketball|tennis|hockey|volleyball|cricket|rugby|golf|softball|swimming)\b/i);
        if(family) {
            const day=source.match(/\b(?:on|this) (Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\b/i);
            const today=Date.parse(localDate(now,timezone)+'T00:00:00Z');let eventDate=null;
            if(/\btomorrow\b/i.test(source)) eventDate=new Date(today+86400000).toISOString().slice(0,10);
            else if(day) {const weekdays=['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
                eventDate=new Date(today+(weekdays.indexOf(day[1].toLowerCase())-new Date(today).getUTCDay()+7)%7*86400000).toISOString().slice(0,10);}
            add('relationship',`family.${family[1].toLowerCase()}.sport`,eventDate?source.slice(family.index,Math.min(source.length,family.index+180)):`My ${family[1].toLowerCase()} plays ${family[2].toLowerCase()}.`,
                {ongoing:true,followUpTopic:`your ${family[1].toLowerCase()}'s ${family[2].toLowerCase()}`,expiresInDays:180,
                    followUpNeedsDate:!eventDate&&/\b(?:this weekend|next week|next (?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)|later today|soon)\b/i.test(source),
                    ...(eventDate?{eventDate,followUpAfterDate:new Date(Date.parse(eventDate+'T00:00:00Z')+86400000).toISOString().slice(0,10)}:{})});
        }
        const task=source.match(/\bI (?:have to|need to|must|will|am going to|promised to)\s+((?:finish|complete|submit|send|prepare|review|file)\s+.{3,180}?)(?=\s+(?:before|by|at)\s+(?:the\s+)?(?:end of (?:(?:the|this|current) )?month|month[- ]end|eom)|[.!?]|$)/i)||
            source.match(/\bI have\s+(.{3,120}?)\s+due\s+(?:(?:at|by|before)\s+)?(?:the\s+)?(?:end of (?:(?:the|this|current) )?month|month[- ]end|eom)\b/i);
        if(task) {
            const deadline=/\b(?:end of (?:(?:the|this|current) )?month|month[- ]end|eom)\b/i.test(source)?monthEnd(now,timezone):null;
            add('commitment',`task.${taskKey(task[1])}`,task[1].trim(),{domain:'work',taskStatus:'pending',deadlineDate:deadline,deadlineTimezone:timezone,ongoing:true,taskSubject:taskKey(task[1]),offerHelp:true,
                deadlineNeedsClarification:!deadline&&/\b(?:by|before|due)\b/i.test(source)});
        }
        const correctedDeadline=source.match(/^(?:actually[, ]+|correction[, :]+)?(?:the )?(.{3,100}?) (?:are |is )?due (\d{4}-\d{2}-\d{2})[.!]?$/i);
        if(correctedDeadline&&Number.isFinite(Date.parse(correctedDeadline[2]))&&new Date(correctedDeadline[2]).toISOString().slice(0,10)===correctedDeadline[2])
            add('correction',`deadline.${taskKey(correctedDeadline[1])}`,source,{domain:'work',taskSubject:taskKey(correctedDeadline[1]),deadlineCorrection:correctedDeadline[2]});
        const done=source.match(/\bI (?:have\s+)?(?:finished|completed|submitted|sent|filed)\s+(.{3,160}?)[.!]?$/i);
        if(done&&!/\?|\b(?:think|thought|guess|maybe|perhaps|not sure|might|may have|don't know|do not know)\b/i.test(source))
            add('task',`completion.${taskKey(done[1])}`,`User reports completing ${done[1].replace(/[.!]$/,'')}.`,{domain:'work',taskSubject:taskKey(done[1]),taskStatus:'user_reported_done',completionReport:true});
        const project=source.match(/\bmy (?:current |ongoing )?project is (.{2,120}?)[.!]?$/i);
        if(project) add('fact','project.current',`My current project is ${project[1]}.`,{ongoing:true});
        if(explicit&&!candidates.length&&source.length>=8) add('fact',`explicit.${normalize(source).slice(0,120)}`,source,
            {domain:/\b(?:at work|my employer|our company|work task|TPS reports)\b/i.test(source)?'work':'personal'});
        if(!candidates.length&&this.extractor) {
            const proposed=await this.extractor({message:value,maxCandidates:4});
            for(const p of Array.isArray(proposed)?proposed.slice(0,4):[]) {
                // Models cannot paraphrase an unsupported claim into durable truth.
                if(!MEMORY_TYPES.has(p.type)||typeof p.evidenceQuote!=='string'||p.evidenceQuote.length<8||!value.includes(p.evidenceQuote)) continue;
                const commitment=['task','commitment','deadline'].includes(p.type);
                add(p.type,`proposal.${normalize(p.evidenceQuote).slice(0,120)}`,p.evidenceQuote,{confidence:Math.min(0.79,Number(p.confidence)||0),requiresConfirmation:true,extraction:'structured_proposal',sensitivity:memorySensitivity(p.evidenceQuote),
                    ...(commitment?{domain:'work',taskStatus:'pending',taskSubject:taskKey(p.evidenceQuote),deadlineDate:null,deadlineTimezone:timezone,ongoing:true,deadlineNeedsClarification:true}:{})});
            }
        }
        return candidates.map(c=>({...c,sensitivity:memorySensitivity(value)==='prohibited'?'prohibited':memorySensitivity(value)==='sensitive'?'sensitive':c.sensitivity,
            correction:/\b(?:actually|correction|instead|not .+ but)\b/i.test(source)}));
    }
}
