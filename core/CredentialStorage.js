import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { securityProfile } from './SecurityProfile.js';

const MAX_FILE=4*1024*1024;
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
export const credentialError=code=>Object.assign(new Error({
    CREDENTIAL_KEY_REQUIRED:'A configured credential master key is required.',
    CREDENTIAL_KEY_INVALID:'Credential master key configuration is invalid.',
    CREDENTIAL_STORAGE_INVALID:'Credential storage is invalid or unavailable.',
    CREDENTIAL_AUTH_FAILED:'Credential authentication failed.',
    CREDENTIAL_STORE_BUSY:'Credential storage is busy; retry after the current operation.',
    CREDENTIAL_STORE_CHANGED:'Credential storage changed during the operation; retry.',
    LEGACY_CREDENTIAL_MIGRATION_REQUIRED:'Legacy credentials require an explicit migration.',
}[code]||'Credential operation failed.'),{code});

function noLinks(filename) {
    const resolved=path.resolve(filename),parts=resolved.slice(path.parse(resolved).root.length).split(path.sep);
    let current=path.parse(resolved).root;
    for(const part of parts) {
        current=path.join(current,part);
        try {if(fs.lstatSync(current).isSymbolicLink()) throw credentialError('CREDENTIAL_STORAGE_INVALID');}
        catch(error) {if(error.code!=='ENOENT') throw error;}
    }
}
function privateFile(filename) {
    noLinks(filename);
    const stat=fs.statSync(filename);
    if(!stat.isFile()||stat.size>MAX_FILE||process.platform!=='win32'&&(stat.mode&0o077)!==0) throw credentialError('CREDENTIAL_STORAGE_INVALID');
}
function readBytes(filename,{optional=false}={}) {
    noLinks(filename);
    try {
        const stat=fs.statSync(filename);if(!stat.isFile()||stat.size>MAX_FILE) throw credentialError('CREDENTIAL_STORAGE_INVALID');
        return fs.readFileSync(filename);
    } catch(error) {if(optional&&error.code==='ENOENT') return null;throw credentialError('CREDENTIAL_STORAGE_INVALID');}
}
function syncDirectory(directory) {
    if(process.platform==='win32') return; // Node does not expose portable Windows directory fsync.
    const fd=fs.openSync(directory,'r');try {fs.fsyncSync(fd);}finally {fs.closeSync(fd);}
}
function writePrivateNew(filename,bytes) {
    const fd=fs.openSync(filename,'wx',0o600);
    try {fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally {fs.closeSync(fd);}
}
function recordsObject(value) {
    return value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length<=1024&&Object.keys(value).every(validCredentialName);
}
export function validCredentialName(name) {
    return typeof name==='string'&&/^[\w.-]{1,100}$/.test(name)&&!['__proto__','constructor','prototype'].includes(name);
}
export function isCredentialEnvelope(value) {return Boolean(value&&value.version===2&&value.algorithm==='aes-256-gcm');}

/** Uses standard AES-GCM. Local key files are a desktop convenience, not an OS vault. */
export class CredentialCipher {
    constructor({root=process.cwd(),keyFile=null,masterKey=null,production=null,env=process.env}={}) {
        this.root=path.resolve(root);this.explicitKeyFile=keyFile;this.configuredMasterKey=masterKey;this.production=production;this.env=env;
    }
    isProduction(){return this.production??securityProfile(this.env).production;}
    key({create=false}={}) {
        let raw;const configured=this.configuredMasterKey??this.env.SOMA_CREDENTIAL_MASTER_KEY;
        if(configured!==undefined&&configured!==null) {
            if(typeof configured!=='string'||!(/^[\da-f]{64}$/i.test(configured))) throw credentialError('CREDENTIAL_KEY_INVALID');
            raw=Buffer.from(configured,'hex');
        } else {
            const explicit=this.explicitKeyFile||this.env.SOMA_CREDENTIAL_KEY_FILE;
            const filename=path.resolve(explicit||path.join(this.root,'.soma','credential-master.key'));
            if(this.isProduction()) {
                const relative=path.relative(this.root,filename);
                if(!explicit||!path.isAbsolute(explicit)||relative===''||!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative)) throw credentialError('CREDENTIAL_KEY_REQUIRED');
            }
            noLinks(filename);
            try {privateFile(filename);raw=Buffer.from(fs.readFileSync(filename,'utf8').trim(),'hex');
                if(raw.length!==32||!/^[\da-f]{64}$/i.test(fs.readFileSync(filename,'utf8').trim())) throw credentialError('CREDENTIAL_KEY_INVALID');
            } catch(error) {
                if(error.code!=='ENOENT') throw error;
                if(!create||this.isProduction()) throw credentialError('CREDENTIAL_KEY_REQUIRED');
                fs.mkdirSync(path.dirname(filename),{recursive:true,mode:0o700});noLinks(filename);
                const generated=crypto.randomBytes(32);
                try {writePrivateNew(filename,generated.toString('hex')+'\n');syncDirectory(path.dirname(filename));}
                catch(writeError) {if(writeError.code!=='EEXIST') throw credentialError('CREDENTIAL_STORAGE_INVALID');}
                finally {generated.fill(0);}
                return this.key({create:false});
            }
        }
        const keyId=digest(raw).slice(0,24),key=crypto.createSecretKey(raw);raw.fill(0);return {key,keyId};
    }
    encrypt(value,context,{create=true}={}) {
        if(typeof value!=='string'||Buffer.byteLength(value)>64*1024||typeof context!=='string'||context.length>250) throw credentialError('CREDENTIAL_STORAGE_INVALID');
        const {key,keyId}=this.key({create}),iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv,{authTagLength:16});
        cipher.setAAD(Buffer.from(JSON.stringify([2,keyId,context])));
        const encrypted=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
        return {version:2,algorithm:'aes-256-gcm',keyId,iv:iv.toString('hex'),tag:cipher.getAuthTag().toString('hex'),encrypted:encrypted.toString('hex')};
    }
    decrypt(envelope,context) {
        if(!isCredentialEnvelope(envelope)||!/^[\da-f]{24}$/i.test(envelope.keyId||'')||!/^([\da-f]{2})*$/i.test(envelope.encrypted||'')||
            typeof envelope.encrypted!=='string'||envelope.encrypted.length>128*1024||!/^[\da-f]{24}$/i.test(envelope.iv||'')||!/^[\da-f]{32}$/i.test(envelope.tag||'')) throw credentialError('CREDENTIAL_AUTH_FAILED');
        const {key,keyId}=this.key({create:false});if(keyId!==envelope.keyId) throw credentialError('CREDENTIAL_AUTH_FAILED');
        try {
            const decipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(envelope.iv,'hex'),{authTagLength:16});
            decipher.setAAD(Buffer.from(JSON.stringify([2,keyId,context])));decipher.setAuthTag(Buffer.from(envelope.tag,'hex'));
            return Buffer.concat([decipher.update(Buffer.from(envelope.encrypted,'hex')),decipher.final()]).toString('utf8');
        } catch {throw credentialError('CREDENTIAL_AUTH_FAILED');}
    }
}

/** Small bounded synchronous store: cooperating writers use exclusive locks and fresh reads. */
export class CredentialJsonStore {
    constructor({root=process.cwd(),filename}={}) {this.root=path.resolve(root);this.filename=path.resolve(filename);}
    read() {
        const bytes=readBytes(this.filename,{optional:true});if(bytes===null) return {};
        try {const data=JSON.parse(bytes.toString('utf8'));
            if(!recordsObject(data)) throw new Error();
            return data;
        } catch {throw credentialError('CREDENTIAL_STORAGE_INVALID');}
    }
    lockPath(){return path.join(this.root,'.soma','credential-locks',digest(this.filename)+'.lock');}
    transaction(change) {
        const lock=this.lockPath();noLinks(lock);fs.mkdirSync(path.dirname(lock),{recursive:true,mode:0o700});
        let fd;try {fd=fs.openSync(lock,'wx',0o600);}catch(error){throw credentialError(error.code==='EEXIST'?'CREDENTIAL_STORE_BUSY':'CREDENTIAL_STORAGE_INVALID');}
        try {
            fs.writeFileSync(fd,JSON.stringify({pid:process.pid,createdAt:new Date().toISOString()}));
            const before=readBytes(this.filename,{optional:true}),records=this.read();
            const result=change(records,{beforeHash:before?digest(before):null});
            if(result&&typeof result.then==='function') throw credentialError('CREDENTIAL_STORAGE_INVALID');
            if(result?.write===false) return result.receipt;
            const next=result?.records||records;
            if(!recordsObject(next)) throw credentialError('CREDENTIAL_STORAGE_INVALID');
            const serialized=result?.bytes||Buffer.from(JSON.stringify(next,null,2)+'\n');
            if(!Buffer.isBuffer(serialized)||serialized.length>MAX_FILE) throw credentialError('CREDENTIAL_STORAGE_INVALID');
            const current=readBytes(this.filename,{optional:true});
            if((before===null)!==(current===null)||before&&digest(before)!==digest(current)) throw credentialError('CREDENTIAL_STORE_CHANGED');
            const backup=result?.backup&&before?this.backup(before):null;
            this.atomicWrite(serialized);
            const persisted=readBytes(this.filename);
            if(digest(persisted)!==digest(serialized)) throw credentialError('CREDENTIAL_STORE_CHANGED');
            return {...result?.receipt,...(backup?{backupId:backup}:{}),beforeHash:before?digest(before):null,afterHash:digest(persisted)};
        } finally {fs.closeSync(fd);fs.unlinkSync(lock);}
    }
    atomicWrite(bytes) {
        noLinks(this.filename);fs.mkdirSync(path.dirname(this.filename),{recursive:true,mode:0o700});
        const temp=path.join(path.dirname(this.filename),'.'+path.basename(this.filename)+'.'+crypto.randomUUID()+'.tmp');
        let fd;
        try {fd=fs.openSync(temp,'wx',0o600);fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);fs.closeSync(fd);fd=null;
            fs.renameSync(temp,this.filename);
            syncDirectory(path.dirname(this.filename));
        } catch {throw credentialError('CREDENTIAL_STORAGE_INVALID');}
        finally {if(fd!==null&&fd!==undefined) fs.closeSync(fd);try {fs.unlinkSync(temp);}catch(error){if(error.code!=='ENOENT') throw credentialError('CREDENTIAL_STORAGE_INVALID');}}
    }
    backup(bytes) {
        const id=crypto.randomUUID(),filename=path.join(this.root,'.soma','credential-migrations',id+'.json');
        noLinks(filename);fs.mkdirSync(path.dirname(filename),{recursive:true,mode:0o700});writePrivateNew(filename,bytes);
        writePrivateNew(filename+'.meta',JSON.stringify({storeId:digest(this.filename),hash:digest(bytes)}));syncDirectory(path.dirname(filename));
        if(digest(readBytes(filename))!==digest(bytes)) throw credentialError('CREDENTIAL_STORAGE_INVALID');return id;
    }
    restoreBackup(id,{expectedCurrentHash}={}) {
        if(typeof id!=='string'||!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(id)||!/^[\da-f]{64}$/i.test(expectedCurrentHash||'')) throw credentialError('CREDENTIAL_STORAGE_INVALID');
        const filename=path.join(this.root,'.soma','credential-migrations',id+'.json'),bytes=readBytes(filename);
        let meta,records;try {meta=JSON.parse(readBytes(filename+'.meta'));records=JSON.parse(bytes);}
        catch {throw credentialError('CREDENTIAL_STORAGE_INVALID');}
        if(meta.storeId!==digest(this.filename)||meta.hash!==digest(bytes)||!recordsObject(records)) throw credentialError('CREDENTIAL_STORAGE_INVALID');
        return this.transaction((_current,{beforeHash})=>{
            if(beforeHash!==expectedCurrentHash) throw credentialError('CREDENTIAL_STORE_CHANGED');
            return {records,bytes,backup:true,receipt:{status:'restored',legacyProtectionMayBePresent:true}};
        });
    }
}
