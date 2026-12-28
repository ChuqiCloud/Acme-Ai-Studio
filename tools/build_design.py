"""Build the Chinese design reader from Markdown. Requires markdown-it-py."""
from markdown_it import MarkdownIt
from pathlib import Path
from build_tasks import build_tasks
import base64, html, re
md=MarkdownIt("commonmark",{"html":False}).enable('table')
ROOT=Path(__file__).resolve().parents[1]
D=ROOT/"docs"
read=lambda f:Path(f).read_text(encoding='utf-8-sig')
def uri(f):
 return 'data:image/'+Path(f).suffix[1:]+';base64,'+base64.b64encode(Path(f).read_bytes()).decode()
demo='AcmeStudio-demo.html'
tasks=base64.b64encode(build_tasks().read_bytes()).decode('ascii')
layout="""<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI 视频工作站设计方案 · Acme Studio</title>
<style>
*{box-sizing:border-box;scrollbar-color:#a9b3b5 transparent;scrollbar-width:thin}
:root{--ink:#16232c;--link:#085e64;--text:#283842;--gray:#556574;--line:#dce1e3;--light:#f3f6f6;--warm:#ffbc65;--top:64px}
body{margin:0;background:#fdfdfb;color:var(--text);font:16px/1.86 "Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;-webkit-font-smoothing:antialiased;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
::selection{background:#ffdaa2;color:#101c23}
header{position:sticky;top:0;background:#15202a;color:white;z-index:2}
header>div,.page{max-width:1310px;padding:0 40px;margin:auto;display:flex;align-items:center}
header>div{height:var(--top);gap:14px}
header strong{font-size:17px;display:flex;align-items:center;gap:9px;white-space:nowrap}
header svg{width:27px;fill:var(--warm)}
header span{font-size:13px;color:#c3cfd8;margin-left:8px;padding-left:22px;border-left:1px solid #51616f}
header a,header button{display:flex;align-items:center;line-height:1;height:35px;color:#192027;font:600 14px/1 inherit;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600}
header a{background:var(--warm);margin-left:auto;padding:0 16px}
header a:hover{background:#ffd18c;color:#111e25}
header button{display:none;background:none;border:0;color:white;font-family:inherit;cursor:pointer;padding:0}
header button:hover{color:var(--warm)}
.page{align-items:flex-start;gap:clamp(32px,5vw,80px)}
a{color:var(--link);text-underline-offset:4px;text-decoration-thickness:1px}
a:hover{color:#923c0a}
:focus-visible{outline:3px solid #c5731a;outline-offset:3px}
nav{flex:none;width:235px;height:calc(100dvh - var(--top));overflow:auto;position:sticky;top:var(--top);padding:26px 16px 65px 0;border-right:1px solid var(--line)}
nav a{display:block;padding:5px 10px;line-height:1.5;font-size:14px;color:#425562;text-decoration:none;border-radius:4px}
nav a.major{font-size:15px;font-weight:700;color:var(--ink);margin-top:13px}
nav a.major:first-child{margin-top:0}
nav a[aria-current],nav a:hover{color:#00595b;background:#e1eeeb}
main{min-width:0;padding:42px 0 78px;max-width:905px}
article+article{margin-top:70px;padding-top:40px;border-top:2px solid var(--ink)}
:is(h1,h2,h3){line-height:1.4;color:var(--ink);text-wrap:pretty;scroll-margin-top:calc(var(--top) + 26px)}
h1,.title{font-size:2rem;margin:0 0 14px;letter-spacing:-.025em}
h2{font-size:1.42rem;margin:42px 0 14px}
h3{font-size:1.12rem;margin:30px 0 10px}
p,ul,ol{max-width:49em;margin:12px 0}
strong{color:var(--ink)}header strong{color:inherit}
ul,ol{padding-left:1.4em}
li{padding-left:.25em;margin-block:10px}
li::marker{color:var(--link);font-weight:bold}
figure{margin:24px 0 28px}
figure img{width:100%;height:auto;display:block;border-radius:6px}
figcaption,.refs{color:var(--gray);font-size:14px;margin-top:8px}
.refs{border-bottom:1px solid var(--line);padding:0 0 26px;max-width:none}
.download{display:inline-block;padding:3px 12px;background:#e1eeeb;border-radius:5px;font-weight:600}
.pair{display:flex;align-items:center;gap:30px;margin:20px 0 28px}
.pair img{width:232px}
.pair h3{margin-top:0}
table{border-collapse:collapse;width:100%;font-size:14px;line-height:1.75;margin:18px 0 26px}
th,td{text-align:left;padding:12px 13px;vertical-align:top;border-bottom:1px solid var(--line)}
th{background:#e5edec;color:#203d41;padding-block:10px}
td:first-child{font-weight:600;min-width:7rem;color:#1c303a}
@media(min-width:701px){.number{text-align:right;white-space:nowrap}}
tbody tr:hover{background:#f3f7f6}
pre{background:#17232d;color:#e6f2f1;padding:18px 22px;border-radius:6px;line-height:1.65;font-size:14px;overflow-x:auto;tab-size:2}
code{font-family:Consolas,"Microsoft YaHei",monospace}
.flow{padding:22px 22px 8px;background:#eef3f2;border-radius:6px;display:grid;grid-template-columns:1fr 1fr;gap:8px}
.flow div{border:1px solid #bdcfce;border-radius:4px;background:#fff;display:grid;align-content:center;text-align:center;padding:12px;line-height:1.6;font-size:14px}
.flow div.full,.flow figcaption{grid-column:1/-1}
.flow .external{background:#fff5e7;border-color:#e4bd85}
.flow div.full:first-child{background:#243642;color:white;border:0}
.flow figcaption{margin:0 auto 4px;text-align:center}
@media(max-width:980px){
 :root{--top:56px}
 .page,header>div{padding-inline:22px;gap:16px}
 main{width:100%;padding-top:26px;margin:auto}
 header span,nav{display:none}header button{display:block}
 nav.open{display:block;position:fixed;z-index:1;top:var(--top);left:0;background:#fdfdfb;width:min(340px,95vw);padding:12px 14px 40px;box-shadow:8px 22px 40px #07151f2e}
 nav a{padding-block:8px}
}
@media(max-width:700px){
 body{font-size:16px;line-height:1.8}
 h1,.title{font-size:1.53rem}h2{font-size:1.2rem;margin-top:32px}h3{font-size:1.04rem}
 header strong{font-size:14px;gap:5px}header svg{width:20px}header a{font-size:13px;padding:0 10px}
 .page,header>div{padding-inline:16px;gap:12px}
 .pair{flex-direction:column;gap:24px}
 .pair img{width:min(74vw,280px)}
 table,tbody,tr,td{display:block;width:auto}
 table{font-size:15px;margin-block:16px}
 thead{position:absolute;clip-path:inset(100%);width:1px;height:1px;overflow:hidden}
 tr{border-bottom:1px solid #c7d1d1;padding:14px 0 16px}
 td{padding:0;border:0;margin-top:9px}
 td:first-child{margin:0;font-size:16px;color:var(--link)}
 td:not(:first-child)::before{display:block;content:attr(data-label);font-size:13px;font-weight:600;color:var(--gray)}
 .flow{padding:10px;grid-template-columns:1fr}
 pre{font-size:13px;padding:14px}
}
@media print{
 @page{margin:16mm}
 body{font-size:10pt;background:white}
 header,nav{display:none}.page,main{display:block;padding:0;width:auto;max-width:100%}
 article+article{break-before:page;border:none;margin:0;padding:0}
 h1,h2,h3{break-after:avoid}tr,figure,pre{break-inside:avoid}
 table{font-size:9pt}td,th{padding:6px}pre{font-size:8pt;white-space:pre-wrap}
}
</style>
<header><div><strong><svg viewBox="0 0 32 30" aria-hidden="true"><path d="M1 26 13 3h8L9 26zM14 26l5-10 12 10zM22 11l3-6 6 13z"/></svg>Acme Studio</strong>
<span>产品设计与技术方案　/　2026.12</span><button aria-expanded="false" aria-controls="toc">目录</button><a href="AcmeStudio-demo.html" target="_blank" rel="noopener">打开交互原型</a></div></header>
<div class="page"><nav id="toc" aria-label="文档目录">#NAV#</nav><main>#MAIN#</main></div>
<script>
const nav=document.querySelector('nav'),toggle=document.querySelector('header button');
function menu(value){nav.classList.toggle("open",value);toggle.setAttribute("aria-expanded",value);toggle.textContent=value?"收起":"目录"}
toggle.onclick=()=>menu(!nav.classList.contains("open"));
document.addEventListener('click',e=>{if(e.target!==toggle && (!nav.contains(e.target)||e.target.closest('a')))menu(false)});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&nav.classList.contains('open')){menu(false);toggle.focus()}});
const links=[...nav.querySelectorAll('a')],sections=links.map(x=>document.getElementById(x.hash.slice(1)));
let prev=-1;
function position(){
 let active=0;
 sections.forEach((el,i)=>{if(el.getBoundingClientRect().top<=115)active=i});
 if(window.scrollY+window.innerHeight>=document.documentElement.scrollHeight-4)active=links.length-1;
 if(prev===active)return;
 if(prev>=0)links[prev].removeAttribute('aria-current');
 links[active].setAttribute('aria-current','location');prev=active;
 if(nav.clientHeight && (links[active].offsetTop<nav.scrollTop || links[active].offsetTop+45>nav.scrollTop+nav.clientHeight))nav.scrollTop=links[active].offsetTop-nav.clientHeight/3;
}
addEventListener('scroll',position,{passive:true});addEventListener('resize',position);addEventListener('load',position);position()
</script></html>"""
flow="""<figure class="flow" aria-label="私有部署各层职责">
<div class="full">Web　 /　PC 客户端　 /　手机 App</div>
<figcaption>通过 HTTPS 连接团队实例</figcaption>
<div class="full"><strong>业务 API</strong>身份、项目权限、模型目录、预算和进度</div>
<div><strong>PostgreSQL</strong>项目版本、作业队列与账目</div>
<div><strong>私有媒体库</strong>原件、预览代理与交付版本</div>
<div><strong>作业进程</strong>调度生成、轮询、结果转存</div>
<div><strong>媒体进程</strong>文件检查、转码、字幕与渲染</div>
<figcaption>生成作业先检查外发策略，再按管理员授权分流</figcaption>
<div><strong>内网推理</strong>自管模型及审核过的 ComfyUI 工作流</div>
<div class="external"><strong>外部供应商</strong>方舟、Grok 等，仅接收获准的输入</div>
</figure>"""
nav=[];content=[]
s=read(ROOT/"README.md")
overview=s.split('\n\n',2)[-1].split('## 产品与研发资料')[0]
overview=re.sub(r'\[!\[.*?\]\(docs/(director|workstation|skills)\.png\)\]\(AcmeStudio-demo\.html(?:#pro|#skills)?\)',r'PHOTO-\1',overview)
overview+='\n\n## 首版开发顺序'+s.split('## 首版开发顺序')[1]
def article(key,title,short,body):
 nav.append(f'<a class="major" href="#{key}">{short}</a>')
 level='h1' if key=="intro" else "h2"
 body=re.sub('~~~mermaid.*?~~~','FLOW',body,flags=re.S)
 body=re.sub(r'(?m)^## \d\d　','## ',body)
 body=body.replace('[离线交互样稿](../prototype/index.html)','[离线交互样稿](AcmeStudio-demo.html)')
 body=body.replace('[交互原型](../AcmeStudio-demo.html)','[交互原型](AcmeStudio-demo.html)')
 body=body.replace('(../server/pi-spike.mjs)','(server/pi-spike.mjs)')
 body=body.replace('(architecture.md#08对话-agent-与-pi-的生产边界)','(#tech-8)')
 body=body.replace('(../AcmeStudio-demo.html#skills)','(AcmeStudio-demo.html#skills)')
 chapter_targets={'README.md':'intro','product.md':'product','skills.md':'skills','research.md':'research','architecture.md':'tech','development-plan.md':'plan'}
 body=re.sub(r'\]\((?:\.\./)?(?:docs/)?(README|product|skills|research|architecture|development-plan)\.md(?:#[^)]*)?\)',
             lambda m:'](#'+chapter_targets[m.group(1)+'.md']+')',body)
 section=md.render(body)
 section_index=0
 def toc(m):
  nonlocal section_index
  section_index+=1
  text=m[1];target=key+'-'+str(section_index)
  nav.append(f'<a href="#{target}">{text}</a>')
  return f'<h2 id="{target}">{text}</h2>'
 section=re.sub(r'<h2>(.*?)</h2>',toc,section)
 if key!='intro':
  section=section.replace('<h3>','<h4>').replace('</h3>','</h4>').replace('<h2 id','<h3 id').replace('</h2>','</h3>').replace('<h4>','<h4 class="minor">')
 section=section.replace('<p>FLOW</p>',flow)
 if key=='intro':
  for name,link,caption in [('director',demo,'普通模式 · 和导演助手对话，核对计划与报价'),('skills',demo+'#skills','制作 Skill · 组合六项能力，核对角色设定与模拟报价'),('workstation',demo+'#pro','专业模式 · 第 03 镜「崖边停步」的分镜、版本与时间线')]:
   section=section.replace(f'<p>PHOTO-{name}</p>',f'<figure><a href="{link}" target="_blank" rel="noopener"><img width="1440" height="900" src="{uri(D/(name+".png"))}" alt="{caption}"></a><figcaption>{caption}。点击画面打开相应模式。</figcaption></figure>')
 if key=='plan':
  section=section.replace('href="tasks.csv"',f'class="download" download="AcmeStudio-tasks.csv" href="data:text/csv;charset=utf-8;base64,{tasks}"')
 if key=='product':
  section=section.replace('<p><strong>从「继续制作」',f'<figure class="pair"><img width="390" height="844" src="{uri(D/"chat-mobile.png")}" alt="手机普通模式的当前镜头、对话示例和输入框"><div><h4 class="minor">在手机上也能提要求、改范围</h4><p>先点一个示例，或直接输入「只做第 3、5 镜」。选镜范围和发送按钮紧贴输入框。生成完成后，点候选查看画面。</p><p>普通模式先看对话，专业模式先看画面。两边指向同一个镜头。</p></div></figure><p><strong>从「继续制作」')
  section=section.replace('<p>手机通过团队内网',f'<figure class="pair"><img width="390" height="844" src="{uri(D/"mobile.png")}" alt="窄屏工作台的版本选择和横向镜头条"><div><h4 class="minor">手机先让导演看到要审的那一镜</h4><p>第 03 镜正在预览 V2，V1 仍在时间线上。双版本对比、批注和采纳紧靠画面。横向滑动镜头条查看前后场景，生成参数排在下面。</p><p>图为 390 像素宽度的浏览器演示。原生客户端的相机、通知和离线能力需要另行开发。</p></div></figure><p>手机通过团队内网')
 if key=='research':
  section=re.sub(r'<p>(<a href="https://github.com/[^"]+/commit/)',r'<p class="refs">\1',section)
 def label(table):
  table_html=table[0].replace('style="text-align:right"','class="number"')
  labels=re.findall(r'<th\b[^>]*>(.*?)</th>',table_html)
  i=iter(labels*table_html.count('<tr>'))
  return re.sub(r'<td\b',lambda m:f'<td data-label="{html.escape(next(i))}"',table_html)
 section=re.sub('<table>.*?</table>',label,section,flags=re.S)
 section=section.replace('<a href="https:', '<a target="_blank" rel="noopener noreferrer" href="https:')
 content.append(f'<article><{level} class="title" id="{key}">{title}</{level}>'+section+'</article>')
article('intro','AI 视频工作站设计方案','设计总览',overview)
article('product','从剧本到交付','产品流程',read(D/'product.md').split('\n\n',2)[-1].split('[下一篇')[0])
article('skills','制作 Skill 设计与验收','制作 Skill',read(D/'skills.md').split('\n\n',1)[-1])
article('research','GitHub 调研与取舍','GitHub 调研',read(D/'research.md').split('\n\n',1)[-1].split('返回 [设计总览]')[0])
article('tech','私有部署与模型接入','技术架构与接口',read(D/'architecture.md').split('\n\n',2)[-1])
article('plan','研发落地计划与任务清单','研发计划',read(D/'development-plan.md').split('\n\n',1)[-1])
layout=layout.replace('font:600 14px/1 inherit;','').replace('h3{font-size:1.12rem;margin:30px 0 10px}','h3{font-size:1.42rem;margin:42px 0 14px}h4.minor{color:var(--ink);line-height:1.55;font-size:1.12rem;margin:30px 0 10px}').replace('h3{font-size:1.04rem}', 'h3{font-size:1.2rem}h4.minor{font-size:1.03rem}')
out=layout.replace('#MAIN#','\n'.join(content)).replace('#NAV#','\n'.join(nav))
(ROOT/'AcmeStudio-design.html').write_text(out,encoding='utf-8')
print(len(nav),'chapters/sections',len(out),'characters', re.findall(r'href="((?!https|#|data:)[^"]+)"',out))

