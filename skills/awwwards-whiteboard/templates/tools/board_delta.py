"""Incremental whiteboard publishing helper (lead only).

The board is split into several artifacts, because one artifact version holds at most 512 files.
board/publish/boards.json lists each board: its groups, artifact slug and claude.ai URL.

  python3 tools/board_delta.py delta          rebuild, split, then write board/publish/delta-<board>.json
                                              (files to publish) and board/publish/review.txt
  python3 tools/board_delta.py commit <board> mark that board's last delta as published
  python3 tools/board_delta.py init <board>   record that board's current split as published
  python3 tools/board_delta.py watch          loop: every 180 s, if refs/, refs-gpt/ or lib/notes/
                                              changed, run delta and print one DELTA line per board

Each board publishes index.html, split/<board>/data.json (served as data.json) and its media.
The publish itself is done by the lead through the artifact tool.
"""
import hashlib, json, os, subprocess, sys, time
from pathlib import Path

V5 = Path(__file__).resolve().parent.parent
BOARD = V5 / "board"
PUB = BOARD / "publish"
SPLIT = BOARD / "split"
BOARDS = PUB / "boards.json"
REVIEW = PUB / "review.txt"
FILE_LIMIT = 500  # artifact version limit is 512; keep headroom
TEXT_KEYS = ("site", "studio", "page_url", "awwwards_url", "element_title", "what", "why", "how", "application")


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def boards():
    return json.loads(BOARDS.read_text())


def items(data):
    for s in data["sections"]:
        for p in s["picks"]:
            yield s["id"], "pick", p
        for p in s.get("library", []):
            yield s["id"], "clip", p
    for p in data.get("more", []):
        yield "MORE", "clip", p


def split():
    full = json.loads((BOARD / "data.json").read_text())
    cfg = boards()
    for name, b in cfg.items():
        sub = {k: v for k, v in full.items() if k not in ("sections", "more", "counts")}
        sub["sections"] = [s for s in full["sections"] if s["group"] in b["groups"]]
        sub["more"] = full.get("more", []) if b.get("more") else []
        sub["counts"] = {"picks": sum(len(s["picks"]) for s in sub["sections"]),
                         "clips": sum(len(s.get("library", [])) for s in sub["sections"]) + len(sub["more"]),
                         "sections": len(sub["sections"])}
        proj = json.loads((V5 / "project.json").read_text()) if (V5 / "project.json").exists() else {"brand": "Project"}
        sub["board_title"] = f"{proj.get('brand', 'Project')} inspiration: {b['label']}"
        sub["boards"] = [{"label": o["label"], "url": o.get("url") or "", "current": n == name}
                         for n, o in cfg.items() if n == name or o.get("url")]
        out = SPLIT / name
        out.mkdir(parents=True, exist_ok=True)
        (out / "data.json").write_text(json.dumps(sub, ensure_ascii=False, indent=2) + "\n")


def snapshot(name):
    path = SPLIT / name / "data.json"
    data = json.loads(path.read_text())
    media, text = {}, {}
    for sec, kind, p in items(data):
        key = f"{sec}:{p['id']}"
        text[key] = hashlib.sha256(json.dumps(p, sort_keys=True).encode()).hexdigest()
        for k in ("clip", "poster"):
            rel = p.get(k)
            if rel and (BOARD / rel).exists():
                media[rel] = sha(BOARD / rel)
    return data, {"media": media, "items": text, "data": sha(path), "index": sha(BOARD / "index.html")}


def build():
    r = subprocess.run([sys.executable, "build.py"], cwd=BOARD, capture_output=True, text=True)
    if r.returncode:
        raise SystemExit("build failed:\n" + r.stdout[-2000:] + r.stderr[-2000:])
    return r.stdout.strip().splitlines()[-1] if r.stdout.strip() else ""


def state_path(name):
    return PUB / f"published-{name}.json"


def delta():
    msg = build()
    split()
    lines, summary = [], {}
    for name in boards():
        data, snap = snapshot(name)
        sp = state_path(name)
        old = json.loads(sp.read_text()) if sp.exists() else {"media": {}, "items": {}, "data": "", "index": ""}
        files = []
        if snap["index"] != old.get("index"):
            files.append({"as": "index.html", "path": str(BOARD / "index.html")})
        if snap["data"] != old["data"]:
            files.append({"as": "data.json", "path": str(SPLIT / name / "data.json")})
        for rel, h in sorted(snap["media"].items()):
            if old["media"].get(rel) != h:
                files.append({"as": rel, "path": str(BOARD / rel)})
        stale = sorted(set(old["media"]) - set(snap["media"]))
        changed = [k for k, h in snap["items"].items() if old["items"].get(k) != h]
        total = 2 + len(snap["media"])
        for sec, kind, p in items(data):
            if f"{sec}:{p['id']}" in changed:
                lines.append(f"## [{name}] {sec} {p['id']} [{kind}] " + " | ".join(str(p.get(k)) for k in TEXT_KEYS))
        (PUB / f"delta-{name}.json").write_text(json.dumps({
            "files": files, "remove": stale, "changed_items": changed, "build": msg,
            "total_files": total, "over_limit": total > FILE_LIMIT,
            "mb": round(sum(os.path.getsize(f["path"]) for f in files) / 2**20, 2)}, indent=1))
        (PUB / f"pending-{name}.json").write_text(json.dumps(snap))
        summary[name] = (len(changed), len(files), total)
    REVIEW.write_text("\n".join(lines) + "\n")
    return summary


def commit(name):
    state_path(name).write_text((PUB / f"pending-{name}.json").read_text())


def fingerprint():
    parts = []
    for d in ("refs", "refs-gpt", "refs-kept", "lib/notes"):
        p = V5 / d
        if p.exists():
            for f in sorted(p.iterdir()):
                st = f.stat()
                parts.append(f"{f}:{st.st_mtime_ns}:{st.st_size}")
    return hashlib.sha256("\n".join(parts).encode()).hexdigest()


def watch():
    last = fingerprint()
    while True:
        time.sleep(180)
        now = fingerprint()
        if now == last:
            continue
        last = now
        try:
            summary = delta()
        except SystemExit as e:
            print(f"{time.strftime('%H:%M')} BUILD-ERROR {str(e)[:300]}", flush=True)
            continue
        for name, (n_items, n_files, total) in summary.items():
            if n_items:
                warn = " OVER-LIMIT" if total > FILE_LIMIT else ""
                print(f"{time.strftime('%H:%M')} DELTA {name}: {n_items} new or changed items, "
                      f"{n_files} files ready, {total} total{warn}", flush=True)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "delta"
    if cmd == "delta":
        print(delta())
    elif cmd == "commit":
        commit(sys.argv[2]); print("committed", sys.argv[2])
    elif cmd == "init":
        split()
        _, snap = snapshot(sys.argv[2])
        state_path(sys.argv[2]).write_text(json.dumps(snap))
        print("recorded", len(snap["items"]), "items,", len(snap["media"]), "media")
    elif cmd == "watch":
        watch()
