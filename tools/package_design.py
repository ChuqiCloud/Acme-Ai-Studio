"""Create a portable source and documentation bundle for Acme AI Studio."""
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "AcmeStudio-design-kit.zip"

FILES = [
    "README.md",
    "PRODUCT.md",
    "DESIGN.md",
    ".impeccable/design.json",
    ".impeccable/surfaces/prototype-index-html.md",
    "AcmeStudio-demo.html",
    "AcmeStudio-design.html",
    "package.json",
    "package-lock.json",
    "requirements-docs.txt",
    "docs/architecture.md",
    "docs/skills.md",
    "docs/skills.png",
    "docs/skills.png.json",
    "docs/director.png.json",
    "docs/chat-mobile.png.json",
    "docs/director.png",
    "docs/chat-mobile.png",
    "docs/development-plan.md",
    "docs/tasks.csv",
    "docs/mobile.png",
    "docs/mobile.png.json",
    "docs/product.md",
    "docs/research.md",
    "docs/workstation.png",
    "docs/workstation.png.json",
    "prototype/index.html",
    "prototype/studio.css",
    "prototype/studio.js",
    "prototype/director.css",
    "prototype/director.js",
    "prototype/registry.js",
    "prototype/planner.js",
    "prototype/skills.js",
    "prototype/skills.css",
    "prototype/character.webp",
    "prototype/character.webp.json",
    "server/pi-spike.mjs",
    "tests/pi.test.mjs",
    "tests/skills.test.mjs",
    "tests/skill-ui.mjs",
    "tests/ui.mjs",
    "tests/reader.mjs",
    "tools/build_demo.py",
    "tools/build_skills.py",
    "tools/draw_frames.py",
    "tools/draw_sheet.py",
    "tools/screenshots.mjs",
    "tools/build_design.py",
    "tools/build_tasks.py",
    "tools/package_design.py",
    "skills/catalog.json",
    *[str(p.relative_to(ROOT)) for p in sorted((ROOT/"skills").glob("*/SKILL.md"))],
]

with ZipFile(OUTPUT, "w", compression=ZIP_DEFLATED, compresslevel=8) as archive:
    for relative in FILES:
        path = ROOT / relative
        if not path.is_file():
            raise FileNotFoundError(path)
        archive.write(path, Path("AcmeStudio") / relative)
    for path in sorted((ROOT / "prototype/frames").glob("*")):
        if path.is_file():
            archive.write(path, Path("AcmeStudio") / path.relative_to(ROOT))

print(f"Created {OUTPUT} ({OUTPUT.stat().st_size:,} bytes)")
