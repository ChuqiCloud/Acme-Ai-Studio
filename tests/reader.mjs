import { chromium } from 'playwright-core';
import { existsSync,readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const address = new URL('../AcmeStudio-design.html',import.meta.url);
const csv = readFileSync(new URL('../docs/tasks.csv',import.meta.url));
const browser = await chromium.launch(process.env.CHROME_PATH ? {executablePath:process.env.CHROME_PATH} : {});
try {
  for (const [width,height] of [[1440,900],[1024,768],[820,1180],[390,844],[320,640]]) {
    const p = await browser.newPage({viewport:{width,height},acceptDownloads:true});
    p.setDefaultTimeout(5000);
    const errors = [];
    p.on('pageerror',e=>errors.push(e.message));
    p.on('request',r=>{if(!/^(file|blob|data):/.test(r.url()))errors.push(r.url())});
    await p.goto(address.href);
    const report = await p.evaluate(()=>{
      const list = selector=>[...document.querySelectorAll(selector)];
      const targets = list('[id]').map(el=>el.id);
      const links = list('a[href]').map(el=>el.getAttribute('href'));
      return {
        width:document.documentElement.scrollWidth,
        missing:links.filter(a=>a.startsWith('#')&&!targets.includes(a.slice(1))),
        local:links.filter(a=>!a.match(/^(https:|data:|#)/)),
        repeated:targets.length-new Set(targets).size,
        sections:list('nav a').length,
        images:list('img').filter(im=>im.complete&&im.naturalWidth===Number(im.getAttribute('width'))&&im.alt).length,
        tasks:list('td:first-child').filter(el=>/^P\d-\d\d$/.test(el.textContent)).length,
        unlabelled:list('td').filter(el=>!el.dataset.label).length,
        commits:links.filter(a=>/github.com\/.+\/commit\/[0-9a-f]{40}$/.test(a)).length,
        placeholders:/PHOTO-|#MAIN#|#NAV#/.test(document.body.innerText),
        pi:document.querySelector('#tech-8')?.textContent
      };
    });
    assert.equal(report.width,width);
    assert.deepEqual(report.missing,[]);
    for (const path of report.local) assert(existsSync(new URL(path,address)),path);
    assert.equal(report.repeated,0);
    assert.equal(report.images,5);
    assert.equal(report.tasks,50);
    assert.match(await p.locator('#skills-3').innerText(),/一次报价/);
    assert.match(await p.locator('#tech-9').innerText(),/Skill/);
    assert.equal(report.unlabelled,0);
    assert.equal(report.commits,14);
    assert.equal(report.placeholders,false);
    assert.match(report.pi,/Pi/);
    if (width<=980) await p.click('header button');
    await p.locator('nav a[href="#plan"]').click();
    await p.waitForURL(url=>url.hash==='#plan');
    if (width<=980) assert.equal(await p.locator('nav').isVisible(),false);
    const done = p.waitForEvent('download');
    await p.locator('a[download]').click();
    assert.deepEqual(readFileSync(await (await done).path()),csv);
    if (width===390 || width===1440) {
      for (const [target,mode] of [['AcmeStudio-demo.html','simple'],['AcmeStudio-demo.html#pro','pro'],['AcmeStudio-demo.html#skills','simple']]) {
        const opened = p.waitForEvent('popup');
        await p.locator('figure a[href="'+target+'"]').first().click();
        const demo = await opened;
        await demo.waitForSelector('#workspace [aria-pressed=true][data-arg="'+mode+'"]');
        if(target.endsWith('#skills'))await demo.waitForSelector('#skillPanel');
        await demo.close();
      }
    }
    assert.deepEqual(errors,[]);
    console.log('PASS reader',width,height,report.sections,'links in contents');
    await p.close();
  }
} finally {
  await browser.close();
}
