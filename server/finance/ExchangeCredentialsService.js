/** Authenticated exchange credential records; no automatic migration or plaintext cache. */
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {CredentialCipher,CredentialJsonStore,credentialError,isCredentialEnvelope} from '../../core/CredentialStorage.js';

const defaultRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..','..');
const EXCHANGES=new Set(['alpaca','alpaca_paper','alpaca_live','binance','coinbase','kraken','hyperliquid']);

export class ExchangeCredentialsService {
    constructor({root=defaultRoot,credentialsFile=path.join(root,'config','exchange-credentials.json'),cipher=null,allowLegacyReads=true,logger=console}={}) {
        this.filePath=path.resolve(credentialsFile);this.store=new CredentialJsonStore({root,filename:this.filePath});
        this.cipher=cipher||new CredentialCipher({root});this.allowLegacyReads=allowLegacyReads;this.logger=logger;this.lastErrorCode=null;
    }
    _check(exchange){if(!EXCHANGES.has(exchange)) throw credentialError('CREDENTIAL_STORAGE_INVALID');}
    _failed(error){this.lastErrorCode=error.code||'CREDENTIAL_STORAGE_INVALID';this.logger.error?.('[Credentials] Operation failed: '+this.lastErrorCode);return false;}
    _value(creds,exchange) {
        if(!creds||typeof creds.apiKey!=='string'||!creds.apiKey||typeof creds.secretKey!=='string'||!creds.secretKey) throw credentialError('CREDENTIAL_STORAGE_INVALID');
        for(const flag of ['paperTrading','paper','testnet','sandbox']) if(creds[flag]!==undefined&&typeof creds[flag]!=='boolean') throw credentialError('CREDENTIAL_STORAGE_INVALID');
        const value={apiKey:creds.apiKey,secretKey:creds.secretKey};
        if(exchange==='alpaca_paper') value.paperTrading=true;
        else if(exchange==='alpaca_live') value.paperTrading=false;
        else if(exchange==='alpaca') value.paperTrading=creds.paperTrading??creds.paper??true;
        else if(exchange==='binance'||exchange==='hyperliquid') value.testnet=creds.testnet??true;
        else if(exchange==='coinbase') value.sandbox=creds.sandbox??true;
        return value;
    }
    _legacyDecrypt(text,{migration=false}={}) {
        if(!migration&&(!this.allowLegacyReads||this.cipher.isProduction())) throw credentialError('LEGACY_CREDENTIAL_MIGRATION_REQUIRED');
        if(typeof text!=='string'||!/^[\da-f]{32}:(?:[\da-f]{32})+$/i.test(text)) throw credentialError('CREDENTIAL_AUTH_FAILED');
        try {const [iv,data]=text.split(':'),key=crypto.createHash('sha256').update(process.env.COMPUTERNAME||'soma-default').digest();
            const d=crypto.createDecipheriv('aes-256-cbc',key,Buffer.from(iv,'hex'));
            return Buffer.concat([d.update(Buffer.from(data,'hex')),d.final()]).toString('utf8');
        }catch{throw credentialError('CREDENTIAL_AUTH_FAILED');}
    }
    _decode(exchange,record,options={}) {
        this._check(exchange);
        if(record?.version===2) {
            if(!isCredentialEnvelope(record.envelope)) throw credentialError('CREDENTIAL_AUTH_FAILED');
            let value;try {value=JSON.parse(this.cipher.decrypt(record.envelope,'exchange:'+exchange));}
            catch(error){throw error.code?error:credentialError('CREDENTIAL_AUTH_FAILED');}
            return this._value(value,exchange);
        }
        if(!record||Object.hasOwn(record,'version')) throw credentialError('CREDENTIAL_AUTH_FAILED');
        return this._value({...record,apiKey:this._legacyDecrypt(record.apiKey,options),secretKey:this._legacyDecrypt(record.secretKey,options)},exchange);
    }
    _encode(exchange,value) {
        const record={version:2,envelope:this.cipher.encrypt(JSON.stringify(this._value(value,exchange)),'exchange:'+exchange),savedAt:new Date().toISOString()};
        this._decode(exchange,record);return record;
    }
    encrypt(text) {return 'gcm2:'+Buffer.from(JSON.stringify(this.cipher.encrypt(text,'exchange-field:generic'))).toString('base64url');}
    decrypt(text) {
        try {if(typeof text==='string'&&text.startsWith('gcm2:')) return this.cipher.decrypt(JSON.parse(Buffer.from(text.slice(5),'base64url').toString('utf8')),'exchange-field:generic');
            return this._legacyDecrypt(text);
        }catch(error){this._failed(error);return null;}
    }
    loadAllCredentials(){return this.store.read();}
    _invalidateCache(){} // Compatibility: there is no plaintext or stale-record cache.
    saveAllCredentials(records,{expectedHash}={}) {
        try {
            this.store.transaction(current=>{
                if(Object.keys(current).length&&!expectedHash) throw credentialError('CREDENTIAL_STORE_CHANGED');
                if(expectedHash&&this._recordsHash(current)!==expectedHash) throw credentialError('CREDENTIAL_STORE_CHANGED');
                for(const [name,record] of Object.entries(records)) {if(record?.version!==2) throw credentialError('LEGACY_CREDENTIAL_MIGRATION_REQUIRED');this._decode(name,record);}
                return {records,receipt:{status:'stored'}};
            });this.lastErrorCode=null;return true;
        }catch(error){return this._failed(error);}
    }
    _recordsHash(records){return crypto.createHash('sha256').update(JSON.stringify(records)).digest('hex');}
    saveCredentials(exchange,creds) {
        try {
            this._check(exchange);const value=this._value(creds,exchange);
            this.store.transaction(records=>{
                for(const [name,record] of Object.entries(records)) {this._decode(name,record);if(record?.version!==2) throw credentialError('LEGACY_CREDENTIAL_MIGRATION_REQUIRED');}
                records[exchange]=this._encode(exchange,value);return {records,receipt:{status:'stored',formatVersion:2}};
            });this.lastErrorCode=null;return true;
        }catch(error){return this._failed(error);}
    }
    loadCredentials(exchange) {
        try {this._check(exchange);const records=this.store.read();if(!Object.hasOwn(records,exchange)) return null;
            const value=this._decode(exchange,records[exchange]);this.lastErrorCode=null;return value;
        }catch(error){this._failed(error);return null;}
    }
    clearCredentials(exchange) {
        try {this._check(exchange);this.store.transaction(records=>{delete records[exchange];return {records,receipt:{status:'deleted'}};});this.lastErrorCode=null;return true;}
        catch(error){return this._failed(error);}
    }
    hasCredentials(exchange){return Boolean(this.loadCredentials(exchange));}
    getAllStatus(){return Object.fromEntries(['alpaca_paper','alpaca_live','binance','coinbase','kraken'].map(name=>[name,this.hasCredentials(name)]));}
    describe() {const records=Object.values(this.store.read());return {recordCount:records.length,modern:records.filter(r=>r?.version===2).length,
        legacy:records.filter(r=>r?.version!==2).length,production:this.cipher.isProduction()};}
    migrateLegacy() {
        return this.store.transaction(records=>{
            let count=0;const next={};
            for(const [name,record] of Object.entries(records)) {
                const value=this._decode(name,record,{migration:true});
                if(record.version===2) next[name]=record;else {next[name]=this._encode(name,value);count++;}
            }
            if(!count) return {write:false,receipt:{status:'already_current',migrated:0}};
            return {records:next,backup:true,receipt:{status:'migrated',migrated:count,formatVersion:2,legacyAuthenticityVerified:false}};
        });
    }
}

export default new ExchangeCredentialsService();
