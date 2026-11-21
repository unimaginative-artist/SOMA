import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { readDirectory } from '../frontend/apps/command-bridge/components/directoryListing.js';

test('a real empty listing is distinct from a failed, malformed or unavailable listing', async () => {
  const read = (ok, body) => readDirectory('./',undefined,async () => ({ok,json:async () => body}));
  assert.deepEqual(await read(true,{success:true,files:[]}),[]);
  const files = [{name:'notes.md',isDirectory:false}];
  assert.deepEqual(await read(true,{success:true,files}),files);
  for (const [ok,body] of [[false,{}],[true,{success:false,files}],[true,{success:true,files:[{}]}]])
    await assert.rejects(read(ok,body));
  await assert.rejects(readDirectory('./',undefined,async () => {throw Error('offline');}));
});

test('scan scores and annual returns never generate an equity curve', async t => {
  const server = await createServer({configFile:false,optimizeDeps:{noDiscovery:true},
    server:{middlewareMode:true,hmr:false,watch:null},appType:'custom'});
  t.after(() => server.close());
  const {default: Summary} = await server.ssrLoadModule('/frontend/apps/command-bridge/components/BacktestSummary.jsx');
  for (const results of [undefined,{}, {timeframe_alignment:0.9},{annual_return:'NaN'}]) {
    const html = renderToStaticMarkup(React.createElement(Summary,{results}));
    assert.match(html,/No backtest metrics reported/);
    assert.match(html,/Equity curve unavailable/);
  }
  const render = () => renderToStaticMarkup(React.createElement(Summary,{results:{annual_return:'2%',sharpe_ratio:0}}));
  assert.match(render(),/2%/);
  assert.match(render(),/>0</);
  assert.doesNotMatch(render(),/svg|Projected Equity/);
  assert.equal(render(),render());
});
