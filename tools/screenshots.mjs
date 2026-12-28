import {chromium} from 'playwright-core';
import {writeFileSync} from 'node:fs';
const browser=await chromium.launch(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{});
try{
  for(const [name,hash,width,height] of [['director','',1440,900],['chat-mobile','',390,844],['skills','#skills',1440,900],['workstation','#pro',1440,900],['mobile','#pro',390,844]]){
    const page=await browser.newPage({viewport:{width,height}});
    await page.goto(new URL('../prototype/index.html'+hash,import.meta.url).href);
    await page.evaluate(async()=>{await document.fonts.ready;await Promise.all([...document.images].map(im=>im.decode()))});
    const file=new URL('../docs/'+name+'.png',import.meta.url);
    writeFileSync(file,await page.screenshot({animations:'disabled'}));
    writeFileSync(new URL(file.href+'.json'),JSON.stringify({
      origin:'Browser screenshot of the local Acme AI Studio offline prototype.',
      source:'../prototype/index.html'+hash,capture:'Playwright and Chromium, tools/screenshots.mjs',
      dimensions:width+'x'+height,generated_art:false
    },null,2)+'\n');
    await page.close();
  }
}finally{await browser.close()}
