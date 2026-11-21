import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import { securityProfile, allowedBrowserOrigin, hasForwardingHeaders, trustedLocalOperatorRequest as trustedSocketPeer } from '../../core/SecurityProfile.js';
import { hasOperatorToken } from '../loaders/localOnlyGuard.js';

function isPrivateHostHeader(hostHeader) {
    if (!hostHeader) return true;
    try {
        const hostname = new URL(`http://${hostHeader}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
        return ['localhost', '127.0.0.1', '::1', os.hostname().toLowerCase()].includes(hostname)
            || (net.isIP(hostname) === 4 && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(hostname));
    } catch {
        return false;
    }
}

export function hasSentinelToken(req) {
    const expected = String(process.env.SOMA_SENTINEL_TOKEN || '').trim();
    const supplied = String(req?.headers?.['x-sentinel-token'] || '').trim();
    if (!expected || !supplied || req?.headers?.origin || hasForwardingHeaders(req)) return false;
    const expectedBuf = Buffer.from(expected, 'utf8');
    const suppliedBuf = Buffer.from(supplied, 'utf8');
    return expectedBuf.length === suppliedBuf.length && crypto.timingSafeEqual(suppliedBuf, expectedBuf);
}

export function isTrustedLanSentinelSocket(req, profile = securityProfile()) {
    if (profile.production || req?.headers?.origin || req?.headers?.['sec-fetch-site'] === 'cross-site' || hasForwardingHeaders(req)) {
        return false;
    }
    const rawIp = String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || '').replace(/^::ffff:/i, '');
    if (net.isIP(rawIp) !== 4 || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(rawIp)) {
        return false;
    }
    return isPrivateHostHeader(req?.headers?.host);
}

/** Private SOMA backend only. The future public visitor gateway is a separate service. */
export function createRequestBoundary({profile=securityProfile()}={}) {
    return (req,res,next)=>{
        res.setHeader('X-Content-Type-Options','nosniff');
        res.setHeader('Referrer-Policy','no-referrer');
        res.setHeader('X-Frame-Options','DENY');
        if(!allowedBrowserOrigin(req,profile)) return res.status(403).json({ok:false,code:'ORIGIN_DENIED',error:'Browser origin is not approved.'});
        if(req.headers.origin) {
            res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
            res.vary('Origin');
            res.setHeader('Access-Control-Allow-Methods','GET, POST, PUT, PATCH, DELETE, OPTIONS');
            res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization, X-API-Key, X-Operator-Token, X-Studio-Device-Id, X-Studio-Device-Name, X-Studio-Device-Type, X-Studio-Session, X-Axis-User-Id, X-Axis-User-Name, X-Axis-User-Color');
        }
        if(req.method==='OPTIONS') return res.sendStatus(204);
        if(profile.production) {
            // Minimal liveness is the only unauthenticated production route.
            if(req.method==='GET'&&req.path==='/health') return res.json({ok:true,status:'private_backend',profile:'production'});
            if(!hasOperatorToken(req)) return res.status(401).json({ok:false,code:'PRIVATE_BACKEND_AUTH_REQUIRED',error:'Operator authentication is required for this private backend.'});
        }
        next();
    };
}

export function authorizeOperatorSocket(req,profile=securityProfile()) {
    if(!allowedBrowserOrigin(req,profile)) return false;
    // This channel carries commands and approval responses, plus headless LAN sentinel signals in desktop mode.
    return hasOperatorToken(req)
        || hasSentinelToken(req)
        || (!profile.production && (trustedSocketPeer(req,profile) || isTrustedLanSentinelSocket(req,profile)));
}

export function operatorSocketOptions(profile=securityProfile()) {
    // Reflection accompanies request-bound origin + operator checks, not an
    // unrestricted CORS permission. Every polling request is checked below.
    return {path:'/socket.io/',cors:{origin:true,methods:['GET','POST'],credentials:false},
        allowRequest:(req,callback)=>callback(null,authorizeOperatorSocket(req,profile)),
        maxHttpBufferSize:1024*1024,allowEIO3:false,transports:['polling','websocket']};
}

export function installOperatorSocketBoundary(io,profile=securityProfile()) {
    io.engine.use((req,res,next)=>{
        if(authorizeOperatorSocket(req,profile)) return next();
        // Engine.IO's upgrade response is not a normal ServerResponse; let its
        // documented middleware error path reject the upgrade with HTTP 400.
        if(String(req.headers.upgrade||'').toLowerCase()==='websocket') return next(new Error('Operator authentication required'));
        res.writeHead(401,{'Content-Type':'application/json'});
        res.end(JSON.stringify({ok:false,code:'SOCKET_OPERATOR_AUTH_REQUIRED'}));
    });
    return io;
}

export function operatorWebSocketOptions(profile=securityProfile()) {
    return {path:'/ws',maxPayload:1024*1024,
        verifyClient:({req},done)=>done(authorizeOperatorSocket(req,profile),401,'Unauthorized')};
}
