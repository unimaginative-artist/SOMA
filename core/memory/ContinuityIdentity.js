const clean = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200 ? value.trim() : null;

/** Input is a server-created actor, never a conversation body or a model result. */
export function continuityIdentityClaims(actor) {
    if (actor?.private !== true) return { status: 'private_context_required', claims: [] };
    const claims = [];
    const add = (provider, id, strength) => { if (clean(id)) claims.push({ provider, externalId: clean(id), strength }); };
    if (actor.authenticated === true && clean(actor.accountId || actor.userId)) add(`account:${clean(actor.identityIssuer) || 'studio'}`, actor.accountId || actor.userId, 5);
    if (/^studio:/.test(actor.id || '') && actor.memoryUserId) add('account:studio', actor.memoryUserId, 5);
    if (/^discord:/.test(actor.id || '') && actor.memoryUserId) add('platform:discord', actor.memoryUserId, 4);
    if (actor.owner === true && actor.private === true && actor.id === 'owner' && actor.authenticated !== true) {
        // Existing web/Discord adapters already construct this privileged actor on the server.
        if (actor.memoryUserId) add('platform:discord', actor.memoryUserId, 4);
        else add('approved-local:owner', 'local-owner', 1);
    }
    if (actor.verifiedSessionIdentity === true) add(`session:${clean(actor.identityIssuer) || 'studio'}`, actor.sessionIdentity, 3);
    if (actor.emailVerified === true) add('verified-email', clean(actor.email)?.toLowerCase(), 2);
    if (actor.localIdentityApproved === true) add('approved-local:mapping', actor.localIdentityId, 1);
    return { status: claims.length ? 'identified' : 'identity_uncertain', claims: claims.sort((a,b) => b.strength-a.strength) };
}

export function validTimezone(value) {
    if (typeof value !== 'string' || value.length > 100) return false;
    try { new Intl.DateTimeFormat('en',{timeZone:value}).format(); return true; } catch { return false; }
}

export function localDate(now, timezone) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(now)).map(p=>[p.type,p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
}

export function monthEnd(now, timezone) {
    const [year,month] = localDate(now,timezone).split('-').map(Number);
    return `${year}-${String(month).padStart(2,'0')}-${new Date(Date.UTC(year,month,0)).getUTCDate()}`;
}
