#!/usr/bin/env python3
"""Initialize a brand-new Awwwards pan-and-zoom visual research workspace in one command.

Usage:
    python3 scripts/init.py <target-dir> --brand "Acme Cloud" --domain "B2B developer infrastructure" [--preset agency|saas|ecommerce] [--no-portfolio]
"""
import argparse
import datetime
import json
import re
import shutil
from pathlib import Path

SYS_DIR = Path(__file__).resolve().parent.parent
PRESETS = SYS_DIR / "presets"
TMPL = SYS_DIR / "templates"


def slugify(text):
    return re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_") or "project"


def render_template(src_path, replacements):
    txt = src_path.read_text(encoding="utf-8")
    for k, v in replacements.items():
        txt = txt.replace("{{" + k + "}}", v)
    return txt


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("target", help="Target directory for the new research workspace")
    ap.add_argument("--brand", required=True, help="Brand or product name, e.g. 'Acme Studio' or 'Acme Cloud'")
    ap.add_argument("--domain", required=True, help="What the brand does, e.g. 'B2B AI developer infrastructure'")
    ap.add_argument("--preset", choices=["agency", "saas", "ecommerce"], default="agency", help="Section taxonomy preset")
    ap.add_argument("--sections-file", help="Optional custom sections.json path overriding --preset")
    ap.add_argument("--no-portfolio", action="store_true", help="Note in BRIEF.md that the brand has no legacy portfolio/metrics yet (never invent proof)")
    ap.add_argument("--exclude", default="real-estate and property sales sites", help="Categories to exclude during discovery")
    args = ap.parse_args()

    out = Path(args.target).expanduser().resolve()
    out.mkdir(parents=True, exist_ok=True)
    slug = slugify(args.brand)

    for folder in ("candidates", "clips", "el", "lib/notes", "logs", "posters", "rec/queue/done", "rec/queue/failed", "refs", "refs-gpt", "refs-kept", "sheets", "tmp", "tools", "board/qa", "board/publish", "prompts"):
        (out / folder).mkdir(parents=True, exist_ok=True)

    project = {
        "brand": args.brand,
        "slug": slug,
        "domain": args.domain,
        "preset": args.preset,
        "board_title": f"{args.brand}: Awwwards inspiration",
        "application_label": f"For {args.brand}",
        "excluded_categories": args.exclude,
        "created": datetime.date.today().isoformat(),
    }
    (out / "project.json").write_text(json.dumps(project, ensure_ascii=False, indent=2) + "\n")

    sec_src = Path(args.sections_file).expanduser().resolve() if args.sections_file else (PRESETS / f"{args.preset}.json")
    shutil.copyfile(sec_src, out / "sections.json")

    boards_cfg = {
        "home": {"label": "Home page", "groups": ["home"], "slug": "", "url": ""},
        "pages": {"label": "Systems + inner pages", "groups": ["system", "page"], "more": True, "slug": "", "url": ""},
    }
    if not (out / "board" / "publish" / "boards.json").exists():
        (out / "board" / "publish" / "boards.json").write_text(json.dumps(boards_cfg, indent=2) + "\n")

    proof_note = (
        f"{args.brand} has no public client portfolio or metrics yet, so the website must prove its craft through its own interactive experience and process. Study proof sections strictly for structural form — never invent client names, numbers, awards, or testimonials."
        if args.no_portfolio
        else f"Study proof, metrics, and case-study sections for how they turn real evidence for {args.brand} ({args.domain}) into high-craft visual storytelling — never invent claims."
    )

    replacements = {
        "BRAND": args.brand,
        "SLUG": slug,
        "DOMAIN": args.domain,
        "WORKSPACE": str(out),
        "DATE": datetime.date.today().isoformat(),
        "PROOF_NOTE": proof_note,
        "EXCLUDED_CATEGORIES": args.exclude,
    }

    (out / "BRIEF.md").write_text(render_template(TMPL / "BRIEF.md.tmpl", replacements))

    for p_tmpl in sorted((TMPL / "prompts").glob("*.tmpl")):
        dest_name = p_tmpl.name[:-5]
        (out / "prompts" / dest_name).write_text(render_template(p_tmpl, replacements))

    for tool_file in (TMPL / "tools").iterdir():
        if tool_file.is_file():
            shutil.copyfile(tool_file, out / "tools" / tool_file.name)

    shutil.copyfile(TMPL / "board" / "index.html", out / "board" / "index.html")
    shutil.copyfile(TMPL / "board" / "build.py", out / "board" / "build.py")
    shutil.copyfile(TMPL / "board" / "qa" / "check.mjs", out / "board" / "qa" / "check.mjs")

    # Run initial empty build so board/ serves immediately with 'Coming' placeholders
    import subprocess, sys as _sys
    subprocess.run([_sys.executable, "build.py"], cwd=out / "board", check=True)

    sec_count = len(json.loads((out / "sections.json").read_text()))
    print(f"Initialized {args.brand} workspace at {out} ({sec_count} sections, preset={args.preset})")
    print(f"Next: read {out / 'prompts/00-lead-orchestrator.md'}")


if __name__ == "__main__":
    main()
