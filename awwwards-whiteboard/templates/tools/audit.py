#!/usr/bin/env python3
"""Lead quality gate: audit picks across refs/, refs-gpt/, and refs-kept/, deduplicate overlaps, and render montages.

    python3 tools/audit.py               run read-only verification and print section table + findings
    python3 tools/audit.py --fix         auto-remove secondary duplicate clips/domains and clear non-Awwwards URLs
    python3 tools/audit.py --montage     render labelled contact sheets (board/qa/montage-home.jpg, montage-pages.jpg)
    python3 tools/audit.py --allow-partial  skip minimum per-section pick count failures during mid-run checks
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent.parent
FF = os.environ.get("FFMPEG") or shutil.which("ffmpeg") or os.path.expanduser("~/.local/bin/ffmpeg")
LABEL_RE = re.compile(r"\[(code|asset|frame|data|inference)\]")
HYPE_RE = re.compile(r"\b(seamless(?:ly)?|robust|powerful|blazing|delightful|effortless(?:ly)?|game-changing|supercharge|unlock(?:s|ing)?|jaw-dropping|breathtaking|mesmerizing)\b", re.I)


def drawtext_font():
    for candidate in (
        "/System/Library/Fonts/Menlo.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
    ):
        if os.path.exists(candidate):
            return f"fontfile={candidate}:"
    return ""


def min_target(picks_spec):
    m = re.match(r"^\s*(\d+)", str(picks_spec or ""))
    return int(m.group(1)) if m else 0


def norm_host(url):
    return urlparse(str(url or "")).netloc.lower().replace("www.", "")


def run_audit(fix=False, montage=False, allow_partial=False):
    sections = json.loads((ROOT / "sections.json").read_text())
    findings = []
    posters_by_group = {"home": [], "pages": []}
    total_picks = 0

    print(f"{'SEC':5s} {'GROUP':7s} {'TARGET':7s} {'PRIMARY':8s} {'EXTRA':6s} {'KEPT':5s} {'TOTAL':6s} NAME")
    for sec in sections:
        sid = sec["id"]
        grp = "home" if sec["group"] == "home" else "pages"
        seen_hosts = {}
        seen_sources = {}
        counts = {"refs": 0, "refs-gpt": 0, "refs-kept": 0}

        for folder in ("refs", "refs-gpt", "refs-kept"):
            fp = ROOT / folder / f"{sid}.json"
            if not fp.is_file():
                continue
            record = json.loads(fp.read_text())
            kept_picks = []
            dirty = False

            for p in record.get("picks", []):
                pid = p.get("id", "?")
                host = norm_host(p.get("page_url"))
                src_file = (p.get("source") or {}).get("file", "")

                dup_reason = None
                if host and host in seen_hosts:
                    dup_reason = f"duplicate domain {host} (already in {seen_hosts[host]})"
                elif src_file and src_file in seen_sources:
                    dup_reason = f"duplicate source {src_file} (already in {seen_sources[src_file]})"

                if dup_reason:
                    if fix and folder != "refs":
                        dirty = True
                        print(f"  [FIXED] dropped {folder}:{pid} ({dup_reason})")
                        continue
                    findings.append(f"{folder}/{sid}.json ({pid}): {dup_reason}")

                if host:
                    seen_hosts[host] = f"{folder}:{pid}"
                if src_file:
                    seen_sources[src_file] = f"{folder}:{pid}"

                aw = p.get("awwwards_url")
                if aw is not None and not str(aw).startswith("https://www.awwwards.com/"):
                    if fix:
                        p["awwwards_url"] = None
                        dirty = True
                        print(f"  [FIXED] cleared non-Awwwards URL on {folder}:{pid}")
                    else:
                        findings.append(f"{folder}/{sid}.json ({pid}): awwwards_url is not an awwwards.com link ({aw})")

                vb = str(p.get("verified_by", ""))
                if "text" in vb or not vb:
                    findings.append(f"{folder}/{sid}.json ({pid}): needs visual frame check (verified_by={vb!r})")

                how = str(p.get("how", ""))
                if not LABEL_RE.search(how):
                    findings.append(f"{folder}/{sid}.json ({pid}): 'how' lacks [code]/[asset]/[frame]/[data]/[inference] label")

                blob = " ".join(str(p.get(k, "")) for k in ("what", "why", "how", "application", "for_brand"))
                hm = HYPE_RE.findall(blob)
                if hm:
                    findings.append(f"{folder}/{sid}.json ({pid}): hype words {sorted(set(x.lower() for x in hm))}")

                for field, min_bytes in (("clip", 15_000), ("poster", 1_500)):
                    rel = p.get(field, "")
                    mp = ROOT / rel if rel else None
                    if not mp or not mp.is_file():
                        findings.append(f"{folder}/{sid}.json ({pid}): missing {field} ({rel})")
                    elif mp.stat().st_size < min_bytes:
                        findings.append(f"{folder}/{sid}.json ({pid}): suspiciously small {field} ({mp.stat().st_size} B)")
                    elif field == "poster":
                        posters_by_group[grp].append((pid, mp))

                kept_picks.append(p)
                counts[folder] += 1
                total_picks += 1

            if dirty:
                record["picks"] = kept_picks
                fp.write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n")

        row_sum = sum(counts.values())
        req_min = min_target(sec.get("picks"))
        if not allow_partial and req_min and row_sum < req_min:
            findings.append(f"{sid} ({sec['name']}): {row_sum} picks below minimum target {req_min} ({sec.get('picks')})")
        print(f"{sid:5s} {sec['group']:7s} {sec['picks']:7s} {counts['refs']:8d} {counts['refs-gpt']:6d} {counts['refs-kept']:5d} {row_sum:6d} {sec['name']}")

    print(f"\nTotal curated picks: {total_picks} | Findings: {len(findings)}")
    for f in findings:
        print(" -", f)

    if montage and FF and os.path.exists(FF):
        qa_dir = ROOT / "board" / "qa"
        qa_dir.mkdir(parents=True, exist_ok=True)
        for grp, items in posters_by_group.items():
            if not items:
                continue
            tdir = ROOT / "tmp" / f"montage-{grp}"
            tdir.mkdir(parents=True, exist_ok=True)
            for old in tdir.glob("*.jpg"):
                old.unlink()
            font_opt = drawtext_font()
            for idx, (pid, ppath) in enumerate(items):
                lbl = f"drawtext={font_opt}text='{pid}':x=4:y=4:fontsize=14:fontcolor=white:box=1:boxcolor=black@0.75:boxborderw=3"
                subprocess.run(
                    [FF, "-y", "-i", str(ppath), "-vf", f"scale=240:150:force_original_aspect_ratio=decrease,pad=240:150:(ow-iw)/2:(oh-ih)/2:black,{lbl}", "-frames:v", "1", "-q:v", "4", str(tdir / f"{idx:03d}.jpg")],
                    check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
            cols = 8
            rows = (len(items) + cols - 1) // cols
            out = qa_dir / f"montage-{grp}.jpg"
            subprocess.run(
                [FF, "-y", "-pattern_type", "glob", "-i", str(tdir / "*.jpg"), "-vf", f"tile={cols}x{rows}:padding=3:color=white", "-frames:v", "1", "-q:v", "4", str(out)],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            print(f"Rendered visual audit montage: {out} ({len(items)} posters)")

    return 1 if findings else 0


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--fix", action="store_true", help="Auto-fix secondary duplicates and non-Awwwards URLs.")
    ap.add_argument("--montage", action="store_true", help="Render contact-sheet montages of all posters.")
    ap.add_argument("--allow-partial", action="store_true", help="Do not fail when sections have fewer picks than target (for mid-run checks).")
    args = ap.parse_args()
    sys.exit(run_audit(args.fix, args.montage, args.allow_partial))
