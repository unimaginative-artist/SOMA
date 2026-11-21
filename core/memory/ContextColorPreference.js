// A bounded grammar: chat text can name a topic, never an identity or a database scope.
const colors='amber|teal|violet|blue|green|red|yellow|orange|purple|pink|black|white|gray|grey|brown|gold|silver';
const topic='[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*){0,4}';
const statement=new RegExp(`^(?:(actually|correction)[,:]? )?i prefer (${colors}) for (?:my|the) (${topic})[.!]?$`,'i');
const question=new RegExp(`^(?:hey soma,? )?(?:what|which) colou?r (do i (?:currently )?prefer|did i (?:previously prefer|use to prefer)|did i prefer)(?: for (?:my|the) (${topic}))?$`,'i');
const clean=s=>String(s).trim().toLowerCase().replace(/\s+/g,' ');
export function colorStatement(text){
    const m=statement.exec(clean(text));
    return m?{topic:m[3],value:m[2],explicitChange:Boolean(m[1])}:null;
}
export function colorQuestion(text){
    // Strip trailing time modifiers before matching so they are not swallowed as topic words.
    const s=clean(text).replace(/[?!.]$/,'');
    const tail=s.match(/ (before|now)$/)?.[1];
    const m=question.exec(tail?s.slice(0,-tail.length-1):s);
    if(!m)return null;
    const when=m[1].startsWith('do i')?'current':m[1]==='did i prefer'?'unspecified':'previous';
    const time=tail==='now'&&when==='previous'?'unspecified':tail==='before'?'previous':tail==='now'?'current':when;
    return {topic:m[2]||null,time};
}
export function answerColor(q, rows, sourceMatches) {
    const unsure=directReply=>({status:'clarification_required',context:'',memories:[],directReply});
    if(q.time==='unspecified')return unsure('Do you mean your current preference or the one before it?');
    const linked=rows.filter(r=>r.colorTopic && ['active','confirmed','candidate','corrected'].includes(r.status));
    const topics=new Set(linked.filter(r=>r.status!=='corrected').map(r=>r.colorTopic));
    if(!q.topic && topics.size>1)return unsure('Which context do you mean? You have more than one saved color preference.');
    const key=q.topic??[...topics][0];
    const active=linked.filter(r=>r.colorTopic===key && r.status!=='corrected');
    const current=active[0];
    const valid=r=>r && r.verification==='user_statement' && sourceMatches(r)
        && colorStatement(r.content)?.topic===key;
    if(active.length!==1 || current.status==='candidate' || !valid(current))
        return unsure('I don\'t have a confirmed color preference for that context. Which color should I use?');
    let chosen=current;
    if(q.time==='previous'){
        chosen=linked.find(r=>r.memoryId===current.correctsMemoryId && r.claimKey===current.claimKey &&
            r.colorTopic===key && r.status==='corrected');
        if(!current.replacedAdmittedColor || !valid(chosen))
            return unsure('I don\'t have a sourced previous color for that context.');
    }
    const value=colorStatement(chosen.content).value;
    return {status:'attributed_preference',memories:[chosen],context:'',
        directReply:`You told me you ${q.time==='previous'?'previously preferred':'prefer'} ${value} for your ${key}.`};
}
