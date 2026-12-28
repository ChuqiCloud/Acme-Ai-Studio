"""Bundle the trusted six-skill fixture for file:// and the offline Pi test."""
from pathlib import Path
import json, re

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "skills"

def build_skills():
    catalog = json.loads((BASE/"catalog.json").read_text(encoding="utf-8"))
    seen = set()
    for skill in catalog:
        name = skill["id"]
        assert re.fullmatch("[a-z]+", name) and name not in seen
        assert set(skill["after"]) <= seen, f"Order, dependency or cycle: {name}"
        assert skill["tool"] == {"image":"image.reference","video":"video.firstFrame","local":"derive.local"}[skill["kind"]]
        assert skill["scope"] in {"batch","shot"} and 0 < skill["units"] <= 5
        text = (BASE/name/"SKILL.md").read_text(encoding="utf-8-sig")
        fields = re.fullmatch(r"---\nname: (\w+)\ndescription: ([^\n]+)\n---\n+(.*)",text,re.S)
        assert fields and fields[1]==name and fields[3].strip()
        skill.update(description=fields[2], instructions=fields[3].strip())
        seen.add(name)
    target = ROOT/"prototype/registry.js"
    data = json.dumps(catalog,ensure_ascii=False,indent=2).replace("<",r"\u003c")
    target.write_text("// Built from skills/ by tools/build_skills.py\nglobalThis.studioCatalog = "+data+";\n",encoding="utf-8")
    return target

if __name__=="__main__":
    print(build_skills())
