export const isTrainingCheckpoint=file=>/(?:^|[/\\])checkpoints?(?:[-/\\]|$)/i.test(file);

/** Identical names are not evidence. Hashes and compatible base identity are. */
export function duplicateWeightGroups(records,{hashKey='weightHash',baseKey='baseModel'}={}) {
    const groups=new Map();
    for(const record of records){
        const fingerprint=record[hashKey];if(!fingerprint)continue;
        const key=JSON.stringify([record[baseKey]||null,fingerprint]);
        if(!groups.has(key))groups.set(key,[]);groups.get(key).push(record);
    }
    return [...groups.values()].filter(group=>group.length>1);
}
