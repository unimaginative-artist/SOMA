import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getReferenceLibrary, referenceLibraryTools } from '../server/research/ReferenceLibrary.js';

const library = getReferenceLibrary({});
const tools = referenceLibraryTools(library,{authorized:true,libraryScope:'general'});
const listing = await tools.library_list.execute({});
assert.equal(listing.success,true);
assert.ok(listing.items.some(item=>item.relativePath==='Science'&&item.library==='general'));
const found=await tools.library_search.execute({query:'SOMA General Library Guide'});
assert.equal(found.success,true); assert.ok(found.matches.length);
const id=found.matches[0].documentId; assert.ok(id.startsWith('general:'));
const read=await tools.library_read.execute({documentId:id,page:1});
assert.equal(read.success,true); assert.equal(read.document.audience,'owner_private');
assert.match(read.content,/SOMA General Reference Library/);
const bytes=await fs.readFile(read.document.path);
assert.equal(createHash('sha256').update(bytes).digest('hex'),read.citation.sha256);
const recalled=await getReferenceLibrary({}).read({documentId:id,page:1});
assert.equal(recalled.citation.sha256,read.citation.sha256);
const escape=await tools.library_list.execute({relativePath:'../models'});
assert.equal(escape.status,'access_denied');
const denied=await referenceLibraryTools(library,{authorized:false}).library_read.execute({documentId:id});
assert.equal(denied.status,'access_denied');
const output=path.resolve('data/references/general/verification.json');
const proof={verifiedAt:new Date().toISOString(),source:read.document.path,
    guideOnly:true,newBooksAdded:false,library:'general',documentId:id,sha256:read.citation.sha256,
    subjectFolders:listing.items.filter(item=>item.type==='directory').map(item=>item.relativePath),
    listSearchReadPassed:true,freshServiceRecallPassed:true,outsideRootBlocked:true,untrustedCallerBlocked:true,
    scope:'Actual NAS share and registered tool definitions; HTTP chat route is covered separately by tests/reference-library.test.mjs with a controlled model.',
    deployment:'Main SOMA requires normal reload; no full-server restart was performed.'};
await fs.mkdir(path.dirname(output),{recursive:true}); await fs.writeFile(output,JSON.stringify(proof,null,2)+'\n');
console.log(JSON.stringify({output,source:proof.source,passed:true}));
