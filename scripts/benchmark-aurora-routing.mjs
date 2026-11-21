import fs from 'node:fs';
import {runContractBenchmark}from'./lib/aurora-contract-benchmark.mjs';
const result=await runContractBenchmark();
fs.mkdirSync('data/aurora-routing/benchmarks',{recursive:true});
fs.writeFileSync('data/aurora-routing/benchmarks/contracts.json',JSON.stringify(result,null,2));
console.log(JSON.stringify({metrics:result.metrics,failed:result.results.filter(r=>!r.passed),modelQualityMeasured:false},null,2));
if(result.metrics.passed!==result.metrics.cases)process.exitCode=1;
