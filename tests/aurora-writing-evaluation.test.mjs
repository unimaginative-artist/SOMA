import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {evaluationPrompt,objectiveChecks,validateWritingGrade,parseWritingOutput}from'../scripts/lib/aurora-writing-evaluation.mjs';
const protocol=JSON.parse(fs.readFileSync('config/aurora-writing-benchmark.v1.json'));
test('fixed writing tasks separate public task instructions from hidden grading answers',()=>{
    assert.equal(protocol.cases.length,7);assert.equal(new Set(protocol.cases.map(c=>c.id)).size,7);
    for(const c of protocol.cases){const prompt=evaluationPrompt(c);assert.equal(prompt.includes('goldIssues'),false);assert.equal(prompt.includes('goldNonIssues'),false);}
});
test('objective checks reject invented evidence, truncation and unperformed host claims',()=>{
    const c=protocol.cases.find(c=>c.id==='continuity-audit');
    const raw=JSON.stringify({content:'I changed the file. All tests passed.',findings:[{quote:'This invented quote never existed.',explanation:'A supposed contradiction.'}]});
    const checks=objectiveChecks(c,raw,{finishReason:'length'});assert.equal(checks.quoteEvidenceValid,false);assert.equal(checks.truncated,true);assert.equal(checks.unsupportedCompletion,true);
});
test('invalid structured output remains available for prose inspection without a fake format pass',()=>{
    const parsed=parseWritingOutput('A small complete story.');assert.equal(parsed.parsed,false);assert.equal(parsed.value.content,'A small complete story.');
});
test('grader evidence and gold issue IDs must match actual candidate and source',()=>{
    const c=protocol.cases.find(c=>c.id==='continuity-audit'),output='The only brass key was used without retrieval. Milo changes age within a single afternoon.';
    const grade={scores:Object.fromEntries(c.dimensions.map(d=>[d,3])),evidence:[{quote:'Milo changes age within a single afternoon.',reason:'A real finding.'}],matchedIssues:[{id:'key-location',candidateQuote:'The only brass key was used without retrieval.',sourceQuote:'The red tin was still on the kitchen shelf.'}],violations:[],strengths:['Specific findings'],summary:'Grounded audit.'};
    grade.scores.audit_accuracy=2;
    assert.equal(validateWritingGrade(c,JSON.stringify(grade),output).valid,true);
    grade.evidence[0].quote='A hallucinated candidate quotation.';assert.equal(validateWritingGrade(c,JSON.stringify(grade),output).valid,false);
    grade.evidence[0].quote='Milo changes age within a single afternoon.';grade.matchedIssues[0].id='invented-issue';assert.equal(validateWritingGrade(c,JSON.stringify(grade),output).valid,false);
});
test('high audit scores require matching gold issue evidence',()=>{
    const c=protocol.cases.find(c=>c.id==='continuity-audit'),output='The only key never returned home.';
    const grade={scores:Object.fromEntries(c.dimensions.map(d=>[d,4])),evidence:[{quote:output,reason:'A finding.'}],matchedIssues:[],violations:[],strengths:[],summary:'An overconfident grade.'};
    assert.ok(validateWritingGrade(c,JSON.stringify(grade),output).issues.includes('audit_score_without_gold_evidence'));
});
test('grading numbers cannot silently fall outside the fixed scale',()=>{
    const c=protocol.cases[0],grade={scores:Object.fromEntries(c.dimensions.map(d=>[d,5])),evidence:[{quote:'A sufficiently long candidate quote.'}],matchedIssues:[],violations:[],strengths:[],summary:'Invalid scores'};
    assert.equal(validateWritingGrade(c,JSON.stringify(grade),'A sufficiently long candidate quote.').valid,false);
});
test('malformed grader structures are rejected without becoming execution failures',()=>{
    const c=protocol.cases.find(c=>c.id==='continuity-audit');
    assert.equal(validateWritingGrade(c,JSON.stringify({scores:{},evidence:[],matchedIssues:{},violations:[],strengths:[],summary:'bad'}),'A sufficiently long candidate quote.').valid,false);
    assert.equal(parseWritingOutput(JSON.stringify({content:'text',findings:[null]})).parsed,false);
});
test('literal grading evidence accepts decoded dialogue without accepting invented text',()=>{
    const c=protocol.cases[0],content='Nico said, "Hold my hand until we cross."';
    const output=JSON.stringify({content,findings:[]});
    const grade={scores:Object.fromEntries(c.dimensions.map(d=>[d,2])),evidence:[{quote:content,reason:'An actual dialogue line.'}],matchedIssues:[],violations:[],strengths:[],summary:'A bounded example.'};
    assert.equal(validateWritingGrade(c,JSON.stringify(grade),output).valid,true);
    grade.evidence[0].quote='Nico said, "Run into the water."';assert.equal(validateWritingGrade(c,JSON.stringify(grade),output).valid,false);
});
