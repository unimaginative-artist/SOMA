// Uses the existing development browser dependency. No browser/profile or
// conversation data from the personal SOMA installation is opened.
const puppeteer=require('puppeteer');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const assert=require('node:assert/strict');
(async()=>{
 const profile=await fs.mkdtemp(path.join(os.tmpdir(),'soma-vanilla-browser-'));
 const output='Z:/SOMA-Enterprise/.verification';let browser;
 try{
  browser=await puppeteer.launch({headless:true,userDataDir:profile,protocolTimeout:360000,args:['--disable-gpu'],defaultViewport:{width:1440,height:1050}});
  const page=await browser.newPage();const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto('http://127.0.0.1:3101',{waitUntil:'networkidle0',timeout:30000});
  await page.waitForFunction(()=>document.querySelector('#status')?.textContent.includes('Local model available'),{timeout:15000});
  await page.type('#message','Read source:core/SomaValues.js using read_file and tell me the six constitutional values.');
  await page.click('#send');
  await page.waitForFunction(()=>document.querySelectorAll('.message.assistant').length>0||document.querySelectorAll('.message.error').length>0,{timeout:600000,polling:1000});
  const failures=await page.$$eval('.message.error',elements=>elements.map(element=>element.textContent));assert.deepEqual(failures,[],JSON.stringify(failures));
  const reply=await page.$eval('.message.assistant',element=>element.textContent);assert.match(reply,/Truth/i);assert.match(reply,/Humility/i);assert.match(reply,/Empathy/i);
  assert.match(reply,/read_file/);assert.equal(await page.$$eval('.message.error',elements=>elements.length),0);
  await page.click('#memory-toggle');await page.waitForFunction(()=>document.querySelector('#memories')?.textContent.includes('No active saved memories'),{timeout:10000});
  await page.click('#receipts-toggle');await page.waitForFunction(()=>document.querySelector('#receipts')?.textContent.includes('read_file'),{timeout:10000});
  assert.deepEqual(errors,[]);await page.screenshot({path:path.join(output,'vanilla-ui.png'),fullPage:true});
  const report={status:'passed',realBrowser:true,realModel:true,mockedProvider:false,url:'http://127.0.0.1:3101',checks:['Private session and model health rendered','Real browser chat executed an actual source read','Grounded values answer rendered','Private memory controls opened with no invented memories','Real receipt appeared in the sidebar','No browser page errors'],reply,screenshot:'vanilla-ui.png'};
  await fs.writeFile(path.join(output,'vanilla-ui.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({status:report.status,checks:report.checks,receipt:'Z:/SOMA-Enterprise/.verification/vanilla-ui.json'},null,2));
 }catch(error){await fs.writeFile(path.join(output,'vanilla-ui-failure.json'),JSON.stringify({status:'failed',error:error.message},null,2));console.error(error);process.exitCode=1;}
 finally{if(browser)await browser.close();const real=await fs.realpath(profile);assert(real.toLowerCase()===path.resolve(profile).toLowerCase()&&path.basename(profile).startsWith('soma-vanilla-browser-'));await fs.rm(profile,{recursive:true,force:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
