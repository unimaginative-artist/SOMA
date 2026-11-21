import test from 'node:test';
import assert from 'node:assert/strict';
import { isTrustedStudioLocalRequest } from '../server/studio/StudioSessionAuth.js';

test('Studio local trust uses the socket peer and ignores spoofable headers', () => {
    const previousStrict = process.env.STUDIO_STRICT_AUTH;
    const previousTrust = process.env.STUDIO_TRUST_LOCAL_DEV;
    try {
        delete process.env.STUDIO_STRICT_AUTH;
        process.env.STUDIO_TRUST_LOCAL_DEV = '1';
        const request = (address, headers = {}) => ({
            ip: '127.0.0.1',
            socket: { remoteAddress: address },
            headers,
        });
        assert.equal(isTrustedStudioLocalRequest(request('203.0.113.77')), false);
        assert.equal(isTrustedStudioLocalRequest(request('203.0.113.77', { host: '127.0.0.1' })), false);
        assert.equal(isTrustedStudioLocalRequest(request('203.0.113.77', { 'x-forwarded-for': '127.0.0.1' })), false);
        assert.equal(isTrustedStudioLocalRequest(request('127.0.0.1')), true);
        assert.equal(isTrustedStudioLocalRequest(request('::ffff:127.0.0.1')), true);
        assert.equal(isTrustedStudioLocalRequest(request('192.0.2.10')), false);
        assert.equal(isTrustedStudioLocalRequest(request('192.0.2.10'), { allowLan: true }), false);
        assert.equal(isTrustedStudioLocalRequest(request('192.0.2.10'), { allowLan: false }), false);
        process.env.STUDIO_STRICT_AUTH = '1';
        assert.equal(isTrustedStudioLocalRequest(request('127.0.0.1')), false);
    } finally {
        if (previousStrict === undefined) delete process.env.STUDIO_STRICT_AUTH;
        else process.env.STUDIO_STRICT_AUTH = previousStrict;
        if (previousTrust === undefined) delete process.env.STUDIO_TRUST_LOCAL_DEV;
        else process.env.STUDIO_TRUST_LOCAL_DEV = previousTrust;
    }
});
