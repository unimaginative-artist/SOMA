import test from 'node:test';
import assert from 'node:assert/strict';
import { decide, grade } from '../scripts/lib/memory-correction-trial.mjs';
const q = { subject:'A', context:'desk', fact:'color', asOf:3 };
const a = { ...q, at:1, source:'m1', id:'a', content:'use blue', value:'blue' };
const b = { ...q, at:2, source:'m2', id:'b', content:'use red instead', value:'red', supersedes:'a' };
function pick(rows, ids, query=q, evidence=rows) {
    return decide(ids, rows, new Map(evidence.map(r=>[r.source,{...r}])), query);
}
test('binding and temporal scope defeat stale ranking without erasing history', () => {
    assert.equal(pick([a,b], ['a','b']).id, 'b');
    assert.equal(pick([a,b], ['b','a'], {...q, asOf:1}).id, 'a');
    assert.equal(pick([a,b], ['a']).state, 'UNCERTAIN');
    assert.equal(pick([a,{...b, context:'work'}], ['b','a']).id, 'a');
});
test('dangling, reversed, and unsupported links do not resolve conflicting claims', () => {
    for(const row of [{...b, supersedes:'other'}, {...b,at:1}, {...b,supersedes:null}])
        assert.equal(pick([a,row], ['b','a']).state,'UNCERTAIN');
    assert.equal(pick([b], ['b'], q, [{...b,value:'invented'}]).state, 'UNCERTAIN');
});
test('abstentions are not assertions or automatic wins', () => {
    assert.deepEqual([grade(null,null,[a]), grade(null,'blue',[a]), grade('a',null,[a]), grade('a','blue',[a])],
        ['correctAbstention','unnecessaryAbstention','wrongAssertion','correctAnswer']);
});
