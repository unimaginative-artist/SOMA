import os from 'node:os';
import net from 'node:net';

const LOOPBACK=new Set(['127.0.0.1','::1','::ffff:127.0.0.1']);
const FORWARDED=['forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-proto','x-real-ip'];

export function securityProfile(env=process.env) {
    const selected=env.SOMA_SECURITY_PROFILE;
    if(selected&&!['desktop','production'].includes(selected)) throw new Error('SOMA_SECURITY_PROFILE must be desktop or production.');
    // NODE_ENV=production cannot be weakened with a desktop flag.
    const production=env.NODE_ENV==='production'||selected==='production';
    const origins=String(env.SOMA_ALLOWED_ORIGINS||'').split(',').map(v=>v.trim()).filter(Boolean).map(value=>{
        const url=new URL(value);
        if(!['http:','https:'].includes(url.protocol)||url.origin!==value||url.username||url.password) throw new Error('SOMA_ALLOWED_ORIGINS requires exact HTTP(S) origins, without paths or wildcards.');
        return url.origin;
    });
    return {name:production?'production':'desktop',production,origins,
        bindHost:env.SOMA_BIND_HOST||(production?'127.0.0.1':'0.0.0.0'),
        remoteDebugging:!production&&env.SOMA_ENABLE_REMOTE_DEBUGGING==='1'};
}

const normalizedHost=host=>String(host||'').replace(/^\[|\]$/g,'').toLowerCase();
function privateHost(host) {
    host=normalizedHost(host);
    return ['localhost','127.0.0.1','::1',os.hostname().toLowerCase()].includes(host)||
        net.isIP(host)===4&&/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host);
}
export function hasForwardingHeaders(req) {return FORWARDED.some(k=>Boolean(req.headers?.[k]));}

export function allowedBrowserOrigin(req,profile=securityProfile()) {
    const origin=req.headers?.origin;
    if(!origin) return req.headers?.['sec-fetch-site']!=='cross-site';
    try {
        const url=new URL(origin);
        if(!['http:','https:'].includes(url.protocol)||url.origin!==origin) return false;
        if(profile.origins.includes(origin)) return true;
        const host=new URL(`http://${req.headers?.host||'invalid'}`).hostname;
        if(profile.production) return url.host===req.headers?.host;
        return ['localhost','127.0.0.1','[::1]'].includes(url.hostname)||privateHost(host)&&normalizedHost(url.hostname)===normalizedHost(host);
    } catch {return false;}
}

export function trustedLocalOperatorRequest(req,profile=securityProfile()) {
    if(profile.production||!LOOPBACK.has(req.socket?.remoteAddress||req.connection?.remoteAddress||'')||hasForwardingHeaders(req)||!allowedBrowserOrigin(req,profile)) return false;
    // Block DNS rebinding into a loopback listener through an attacker-controlled Host.
    if(req.headers?.host) {try {if(!privateHost(new URL(`http://${req.headers.host}`).hostname)) return false;}catch{return false;}}
    return true;
}
