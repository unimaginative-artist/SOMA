import crypto from 'node:crypto';
import path from 'path';
import os from 'os';
import {CredentialCipher,CredentialJsonStore,credentialError,isCredentialEnvelope,validCredentialName} from './CredentialStorage.js';

/**
 * SecretSanctum - "The Vault of SOMA"
 * 
 * Authenticated credential storage. No plaintext cache or automatic legacy migration.
 * Production requires an operator-managed external key; desktop can use a local random key.
 */
export class SecretSanctum {
    constructor({root=process.cwd(),vaultPath=path.join(root,'.soma','secrets.vault'),cipher=null,allowLegacyReads=true}={}) {
        this.vaultPath = path.resolve(vaultPath);
        this.cipher=cipher||new CredentialCipher({root});
        this.store=new CredentialJsonStore({root,filename:this.vaultPath});
        this.allowLegacyReads=allowLegacyReads;
        this.isLocked = false;
    }

    /**
     * Legacy-read compatibility only. This predictable key never encrypts a new record.
     */
    _deriveMasterKey() {
        const secret = os.hostname() + os.userInfo().username + (process.env.SOMA_SALT || 'lobster_soul');
        return crypto.createHash('sha256').update(secret).digest();
    }

    /**
     * Store a new secret in the vault
     */
    async storeSecret(key, value) {
        if(this.isLocked) throw new Error('Vault is LOCKED');
        if(!validCredentialName(key)||typeof value!=='string'||!value) throw credentialError('CREDENTIAL_STORAGE_INVALID');
        return this.store.transaction(records=>{
            // Validate the existing key and records before creating/updating any key material.
            for(const [name,record] of Object.entries(records)) {
                this._decode(name,record);
                if(!isCredentialEnvelope(record)) throw credentialError('LEGACY_CREDENTIAL_MIGRATION_REQUIRED');
            }
            const record=this.cipher.encrypt(value,'sanctum:'+key);this.cipher.decrypt(record,'sanctum:'+key);
            records[key]=record;return {records,receipt:{status:'stored',formatVersion:2}};
        });
    }

    /**
     * Retrieve a secret (Only if not locked)
     */
    async getSecret(key) {
        if(this.isLocked) return null;
        if(!validCredentialName(key)) throw credentialError('CREDENTIAL_STORAGE_INVALID');
        const records=this.store.read();return Object.hasOwn(records,key)?this._decode(key,records[key]):null;
    }

    /**
     * Instant lockdown: Wipe cache and block access
     */
    lock() {
        this.isLocked = true;
    }

    unlock() {
        this.isLocked = false;
    }

    _decode(name,record,{migration=false}={}) {
        if(isCredentialEnvelope(record)) return this.cipher.decrypt(record,'sanctum:'+name);
        if(!migration&&(!this.allowLegacyReads||this.cipher.isProduction())) throw credentialError('LEGACY_CREDENTIAL_MIGRATION_REQUIRED');
        if(!record||!/^[\da-f]{32}$/i.test(record.iv||'')||typeof record.encrypted!=='string'||!/^(?:[\da-f]{32})+$/i.test(record.encrypted)) throw credentialError('CREDENTIAL_AUTH_FAILED');
        try {
            const decipher=crypto.createDecipheriv('aes-256-cbc',this._deriveMasterKey(),Buffer.from(record.iv,'hex'));
            return Buffer.concat([decipher.update(Buffer.from(record.encrypted,'hex')),decipher.final()]).toString('utf8');
        } catch {throw credentialError('CREDENTIAL_AUTH_FAILED');}
    }
    describe() {
        const values=Object.values(this.store.read());return {recordCount:values.length,modern:values.filter(isCredentialEnvelope).length,
            legacy:values.filter(v=>!isCredentialEnvelope(v)).length,production:this.cipher.isProduction()};
    }
    async migrateLegacy() {
        if(this.isLocked) throw new Error('Vault is LOCKED');
        return this.store.transaction(records=>{
            let count=0;const next={};
            for(const [name,record] of Object.entries(records)) {
                const value=this._decode(name,record,{migration:true});
                if(isCredentialEnvelope(record)) next[name]=record;
                else {next[name]=this.cipher.encrypt(value,'sanctum:'+name);if(this.cipher.decrypt(next[name],'sanctum:'+name)!==value) throw credentialError('CREDENTIAL_AUTH_FAILED');count++;}
            }
            if(!count) return {write:false,receipt:{status:'already_current',migrated:0}};
            return {records:next,backup:true,receipt:{status:'migrated',migrated:count,formatVersion:2,legacyAuthenticityVerified:false}};
        });
    }
}

export default new SecretSanctum();
