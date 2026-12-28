import { chromium } from 'playwright-core';
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'});
for (const [width,height] of [[1440,900],[1024,768],[820,1180],[390,844],[320,640]]) { const p=await browser.newPage({viewport:{width,height}}); await p.goto('file:///D:/projects/AcmeAiStudio/AcmeStudio-design.html'); console.log(width,'nav vis',await p.locator('nav').isVisible()); if(width<=980) await p.click('header button'); try{await p.locator('nav a[href="#plan"]').click({timeout:5000}); console.log(width,'clicked',p.url())} catch(e){console.log(width,'ERR',e.message)} await p.close(); }
await browser.close();
