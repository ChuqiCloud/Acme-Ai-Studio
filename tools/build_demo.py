"""Build the offline prototype from the HTML, CSS, JS and local frames."""
from pathlib import Path
import base64,json
from build_skills import build_skills
build_skills()
root=Path(__file__).resolve().parents[1]
base=root/'prototype'
def read(f):return (base/f).read_text(encoding='utf-8-sig')
index=read('index.html')
data={p.relative_to(base).as_posix():'data:image/webp;base64,'+base64.b64encode(p.read_bytes()).decode('ascii') for p in sorted((base/'frames').glob('*.webp'))}
assert len(data)==18
js=read('studio.js').replace('const src=frameName;', 'const framesByName='+json.dumps(data,separators=(',',':'))+';\nconst src=(id,v)=>framesByName[frameName(id,v)];')
html=index.replace('<link rel="stylesheet" href="studio.css">', '<style>\n'+read('studio.css')+'</style>')
html=html.replace('<link rel="stylesheet" href="director.css">', '<style>\n'+read('director.css')+'</style>')
html=html.replace('<link rel="stylesheet" href="skills.css">', '<style>\n'+read('skills.css')+'</style>')
for script in ['registry.js','planner.js','skills.js']:
 code=read(script)
 if script=='skills.js':
  code=code.replace("'character.webp'", "'data:image/webp;base64,"+base64.b64encode((base/'character.webp').read_bytes()).decode('ascii')+"'")
 html=html.replace('<script src="'+script+'"></script>', '<script>\n'+code+'</script>')
for part,url in data.items():
 html=html.replace('src="'+part+'"', 'src="'+url+'"')
html=html.replace('<script src="studio.js"></script>', '<script>\n'+js+'</script>')
html=html.replace('<script src="director.js"></script>', '<script>\n'+read('director.js')+'</script>')
assert 'src="frames/' not in html and '<script src=' not in html and read('director.js') in html
file=root/'AcmeStudio-demo.html'
file.write_text(html,encoding='utf-8')
print('bundle',file.stat().st_size)
