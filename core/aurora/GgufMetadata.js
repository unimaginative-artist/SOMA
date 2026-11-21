import fs from 'node:fs';

/** Read bounded scalar GGUF metadata only; never load tensor weights or instantiate a model. */
export function inspectGgufHeader(file) {
    const fd=fs.openSync(file,'r'),size=fs.fstatSync(fd).size;let offset=0;
    const read=n=>{if(n<0||n>65536||offset+n>size)throw new Error('Invalid GGUF metadata bounds');const b=Buffer.alloc(n);if(fs.readSync(fd,b,0,n,offset)!==n)throw new Error('Truncated GGUF');offset+=n;return b;};
    const u32=()=>read(4).readUInt32LE(),u64=()=>{const n=Number(read(8).readBigUInt64LE());if(!Number.isSafeInteger(n))throw new Error('Oversize GGUF metadata');return n;};
    const string=()=>read(u64()).toString('utf8');
    try{
        if(read(4).toString()!=='GGUF')throw new Error('Not a GGUF model');
        const version=u32();if(![2,3].includes(version))throw new Error('Unsupported GGUF version');
        const tensors=u64(),entries=u64(),metadata={};let partial=false;
        for(let i=0;i<Math.min(entries,256);i++){
            const key=string(),type=u32();let value;
            if(type===8)value=string();
            else if([0,1,7].includes(type)){const b=read(1);value=type===7?Boolean(b[0]):type===1?b.readInt8():b[0];}
            else if([2,3].includes(type)){const b=read(2);value=type===2?b.readUInt16LE():b.readInt16LE();}
            else if([4,5,6].includes(type)){const b=read(4);value=type===4?b.readUInt32LE():type===5?b.readInt32LE():b.readFloatLE();}
            else if([10,11,12].includes(type)){const b=read(8);value=type===12?b.readDoubleLE():String(type===10?b.readBigUInt64LE():b.readBigInt64LE());}
            else {partial=true;break;}
            if(/^general\.|context_length$/.test(key)||key.endsWith('.context_length'))metadata[key]=value;
            if(offset>65536){partial=true;break;}
        }
        return {format:'gguf',version,tensors,metadata,sizeBytes:size,partial,
            scope:'Bounded scalar metadata before the first array; tensor weights were not loaded'};
    }finally{fs.closeSync(fd);}
}
