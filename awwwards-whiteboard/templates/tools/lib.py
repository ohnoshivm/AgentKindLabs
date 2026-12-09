#!/usr/bin/env python3
"""Awwwards element-clip library: every studio-uploaded element video in the local cache, cut for the board.

    python3 tools/lib.py harvest [--workers 2]   download + encode every element video into lib/ (resumable)
    python3 tools/lib.py status                  counts per auto section and per state

Writes (relative to workspace root; the lead owns this tool and lib/index.json):
    lib/src/<n>.mp4          original download: untrusted media, only ever read by ffmpeg/ffprobe
    lib/clips/<id>.mp4       720 px wide, 25 fps, H.264, no audio, first <= 16 s, ~<= 1.6 MB
    lib/posters/<id>.webp    still at 40 % of the clip
    lib/sheets/<id>.jpg      8 frames (4x2) labelled with their time in the clip: annotators LOOK at this
    lib/index.json           {"items":[...]} one record per element video (plan first, states filled in)
    lib/HARVEST_DONE         written once every item has been attempted
Item ids are L001... in board order (auto section order, then award rank, then newest year).
"""
import concurrent.futures as cf
import json
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time

V5 = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LIB = os.path.join(V5, "lib")
DB_PATH = os.path.expanduser(os.environ.get("AWWWARDS_CACHE_DB", "~/.awwwards-mcp/cache.db"))
DB = f"file:{DB_PATH}?mode=ro"
import shutil
FF = os.environ.get("FFMPEG") or shutil.which("ffmpeg") or os.path.expanduser("~/.local/bin/ffmpeg")
FP = os.environ.get("FFPROBE") or shutil.which("ffprobe") or os.path.expanduser("~/.local/bin/ffprobe")
ASSET = "https://assets.awwwards.com/awards/"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
MAX_S = 16.0
LOCK = threading.Lock()

# Semantic routing rules: first match wins, resolved dynamically against the workspace's sections.json.
# Each entry is (element_title_regex, preferred_section_ids, section_name_fallback_regex).
SEMANTIC_RULES = [
    (r"404|not found|cookie|easter|error page|you made it to the end", ("S05",), r"404|cookie|small life"),
    (r"pre-?load|loader|loading|intro|opening", ("H01",), r"pre-?load|boot|drop reveal"),
    (r"transition|next project|page change", ("S03",), r"transition"),
    (r"menu|navigation|\bnav\b|navbar", ("S01",), r"navigation|menu"),
    (r"work hover|works hover|project hover|projects hover|cards? hover", ("H06", "H04"), r"work|showcase|collection|rail"),
    (r"cursor|mouse|hover|magnetic|drag", ("S02", "S04"), r"cursor|hover|micro"),
    (r"footer", ("H14", "H12", "H10"), r"footer"),
    (r"contact", ("P07",), r"contact"),
    (r"pricing|plans|packages", ("P05", "P02", "H10"), r"pricing"),
    (r"blog|journal|news|article|insight|\bpost|changelog", ("P08", "P05"), r"journal|editorial|changelog|blog"),
    (r"career|jobs|join us|hiring", ("P11", "P08"), r"career"),
    (r"about|team|studio|culture|people|manifesto|our story|story page", ("P06", "P07", "P04"), r"about|atelier|story|company"),
    (r"services? page|capabilities page|expertise page", ("P03",), r"services? page|capabilities"),
    (r"services?|capabilit|expertise|what we do|offer", ("H05", "P03"), r"services?|capabilit|bento|feature"),
    (r"product|configurator|collection|shop|store|cart|bag", ("P09", "P02", "P03", "P01", "S02"), r"product|configurator|pdp|collection|cart"),
    (r"case stud|project page|project detail|single project|work detail|project template", ("P02", "P03"), r"case stud|customer"),
    (r"works? page|projects page|portfolio|work list|list view|archive|index|filters?", ("P01", "P03"), r"work|collection|plp|customer"),
    (r"works?\b|projects?|gallery|showcase|cases?\b|grid|slider|carousel", ("H06", "H04", "P01"), r"work|showcase|lookbook|collection"),
    (r"homepage|home page|^home|hero|header|landing|showreel|\breel", ("H02",), r"hero"),
    (r"scroll|horizontal|parallax|zoom", ("H03",), r"first scroll|handoff"),
]
DEFAULT_EXCLUDE = re.compile(r"real.?estate|propert|residen|apartment|condo|realty|housing", re.I)


def build_rules():
    sections = json.load(open(os.path.join(V5, "sections.json")))
    by_id = {s["id"]: s for s in sections}
    resolved = []
    for title_rx, preferred_ids, name_rx in SEMANTIC_RULES:
        target = None
        for sid in preferred_ids:
            if sid in by_id and re.search(name_rx, f"{by_id[sid].get('name', '')} {by_id[sid].get('look_for', '')}", re.I):
                target = sid
                break
        if not target:
            for s in sections:
                if re.search(name_rx, f"{s.get('name', '')} {s.get('look_for', '')}", re.I):
                    target = s["id"]
                    break
        if target:
            resolved.append((target, title_rx))
    return resolved


def build_exclude():
    p = os.path.join(V5, "project.json")
    if not os.path.exists(p):
        return DEFAULT_EXCLUDE
    raw = str(json.load(open(p)).get("excluded_categories") or "").strip()
    if not raw:
        return None
    if re.search(r"real.?estate|propert", raw, re.I):
        return DEFAULT_EXCLUDE
    terms = [re.escape(t.strip()) for t in re.split(r"[,;/]+", raw) if len(t.strip()) >= 3]
    return re.compile("|".join(terms), re.I) if terms else None


def drawtext_font():
    for candidate in (
        "/System/Library/Fonts/Menlo.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
    ):
        if os.path.exists(candidate):
            return f"fontfile={candidate}:"
    return ""


AWARD_RANK = [("Site of the Year", 0), ("Site of the Month", 1), ("Developer Award", 2), ("Site of the Day", 3), ("Honorable Mention", 4)]


ELMAP = {}
LOCAL_ONLY = False


def recording_now():
    """True while the recorder is capturing a page: the library then sips bandwidth."""
    rec = os.path.join(V5, "rec")
    for d in os.listdir(rec):
        p = os.path.join(rec, d)
        if d in ("queue", "_bad") or not os.path.isdir(p):
            continue
        if not os.path.exists(os.path.join(p, "done.json")) and not os.path.exists(os.path.join(p, "failed.json")):
            return True
    return False


def wait_net():
    while subprocess.run(["curl", "-s", "-o", "/dev/null", "--max-time", "8", "-w", "%{http_code}", "https://www.google.com/generate_204"],
                         capture_output=True, text=True).stdout != "204":
        time.sleep(30)


def build_elmap():
    """Map Awwwards media URLs to clips the lanes already downloaded into el/ (by their candidates, then by exact size)."""
    import glob
    m = {}
    for f in glob.glob(os.path.join(V5, "candidates", "*.json")):
        try:
            for c in json.load(open(f)).get("candidates", []):
                ec = c.get("element_clip") or {}
                if ec.get("url") and ec.get("path") and os.path.exists(os.path.join(V5, ec["path"])):
                    m[ec["url"]] = ec["path"]
        except Exception:  # noqa: BLE001
            pass
    sizes = {}
    for f in glob.glob(os.path.join(V5, "el", "*.mp4")):
        sizes.setdefault(os.path.getsize(f), []).append(os.path.relpath(f, V5))
    con = sqlite3.connect(DB, uri=True)
    urls = [ASSET + r[0] for r in con.execute("select mediaPath from elements where mediaPath like '%.mp4'")]
    todo = [u for u in urls if u not in m]

    def head(u):
        r = subprocess.run(["curl", "-sIL", "--max-time", "20", "-A", UA, u], capture_output=True, text=True)
        cl = re.findall(r"(?im)^content-length:\s*(\d+)", r.stdout)
        return u, int(cl[-1]) if cl else None
    with cf.ThreadPoolExecutor(6) as ex:
        for u, n in ex.map(head, todo):
            if n and len(sizes.get(n, [])) == 1:
                m[u] = sizes[n][0]
    json.dump(m, open(os.path.join(LIB, "el-map.json"), "w"), indent=1)
    return m


def sec_order():
    order = [x["id"] for x in json.load(open(os.path.join(V5, "sections.json")))]
    return {s: i for i, s in enumerate(order + ["MORE"])}


def rank(awards):
    best = 9
    for name, r in AWARD_RANK:
        if name in awards:
            best = min(best, r)
    if "Developer Award" in awards and ("Site of the Month" in awards or "Site of the Year" in awards):
        best -= 0.5
    return best


def plan():
    con = sqlite3.connect(DB, uri=True)
    rows = con.execute(
        "select e.slug, e.title, e.mediaPath, s.slug, s.title, s.studio, s.awards, s.createdAt, s.liveUrl, s.tags "
        "from elements e left join sites s on s.slug = e.siteSlug where e.mediaPath like '%.mp4'").fetchall()
    order = sec_order()
    rules = build_rules()
    exclude_re = build_exclude()
    items = []
    for eslug, etitle, mpath, sslug, stitle, studio, awards, created, live, tags in rows:
        awards = [a for a in json.loads(awards or "[]") if a != "ah"]
        tags = json.loads(tags or "[]")
        t = (etitle or "").strip().lower()
        sec, why = "MORE", "no title rule matched"
        for s_id, rx in rules:
            if re.search(rx, t):
                sec, why = s_id, f"title matches /{rx}/"
                break
        hay = " ".join([sslug or "", stitle or "", " ".join(tags)])
        excl = exclude_re.search(hay) if exclude_re else None
        items.append({
            "element_slug": eslug, "element_title": etitle, "auto_section": sec, "auto_reason": why,
            "site": stitle or sslug, "studio": studio, "site_slug": sslug, "awards": awards,
            "year": time.gmtime(created).tm_year if created else None, "page_url": live,
            "awwwards_url": f"https://www.awwwards.com/sites/{sslug}" if sslug else None,
            "tags_site": tags, "media_url": ASSET + mpath,
            "excluded": f"excluded ({excl.group(0)})" if excl else None,
        })
    items.sort(key=lambda x: (x["excluded"] is not None, order.get(x["auto_section"], 99), rank(x["awards"]), -(x["year"] or 0), x["site"] or "", x["element_title"] or ""))
    for i, x in enumerate(items, 1):
        x["id"] = f"L{i:03d}"
    return items


def sh(args, timeout=300):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)


def probe(path):
    out = sh([FP, "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height:format=duration", "-of", "json", path]).stdout
    j = json.loads(out)
    st = (j.get("streams") or [{}])[0]
    return float(j["format"]["duration"]), st.get("codec_name"), st.get("width"), st.get("height")


def work(x):
    i = x["id"]
    src = os.path.join(LIB, "src", f"{x['element_slug'][-40:]}.mp4")
    clip, poster, sheet = (os.path.join(LIB, d, f"{i}{e}") for d, e in (("clips", ".mp4"), ("posters", ".webp"), ("sheets", ".jpg")))
    if not os.path.exists(src):
        el = ELMAP.get(x["media_url"])
        if el and os.path.exists(os.path.join(V5, el)):
            os.link(os.path.join(V5, el), src)
            x["src_from"] = el
        else:
            wait_net()
            part = src + ".part"
            sh(["curl", "-sL", "--fail", "--retry", "3", "--retry-delay", "20", "--retry-all-errors", "--max-time", "600",
                "--limit-rate", "200K" if recording_now() else "700K", "-A", UA, "-o", part, x["media_url"]], timeout=2000)
            os.replace(part, src)
    dur, codec, w, h = probe(src)
    if dur <= 0.3:
        raise RuntimeError(f"source too short ({dur:.2f}s)")
    length = min(dur, MAX_S)
    for crf, width in ((28, 720), (32, 720), (34, 640)):
        sh([FF, "-v", "error", "-y", "-t", f"{length:.3f}", "-i", src, "-vf", f"scale={width}:-2:flags=lanczos,fps=25",
            "-c:v", "libx264", "-preset", "faster", "-crf", str(crf), "-threads", "2", "-pix_fmt", "yuv420p",
            "-movflags", "+faststart", "-an", clip])
        if os.path.getsize(clip) <= 1.6 * 1024 * 1024:
            break
    cdur = probe(clip)[0]
    sh([FF, "-v", "error", "-y", "-ss", f"{0.4 * cdur:.3f}", "-i", clip, "-frames:v", "1", "-c:v", "libwebp", "-quality", "80", poster])
    label = f"drawtext={drawtext_font()}text='%{{pts\\:hms}}':x=6:y=6:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4"
    sh([FF, "-v", "error", "-y", "-i", clip, "-vf", f"fps={8.4 / max(cdur, 0.5):.5f},scale=400:-2,{label},tile=4x2:padding=4:color=white",
        "-frames:v", "1", "-q:v", "4", sheet])
    x.update({"src": os.path.relpath(src, V5), "clip": f"lib/clips/{i}.mp4", "poster": f"lib/posters/{i}.webp", "sheet": f"lib/sheets/{i}.jpg",
              "duration": round(cdur, 2), "src_duration": round(dur, 2), "src_codec": codec, "src_size": f"{w}x{h}",
              "clip_kb": os.path.getsize(clip) // 1024, "state": "ok", "trimmed": dur > MAX_S})
    return x


def save(items):
    tmp = os.path.join(LIB, "index.json.tmp")
    json.dump({"updated": time.strftime("%Y-%m-%dT%H:%M:%S"), "count": len(items), "items": items}, open(tmp, "w"), indent=1, ensure_ascii=False)
    os.replace(tmp, os.path.join(LIB, "index.json"))


def harvest(workers):
    for d in ("src", "clips", "posters", "sheets", "notes"):
        os.makedirs(os.path.join(LIB, d), exist_ok=True)
    global ELMAP
    mp = os.path.join(LIB, "el-map.json")
    ELMAP = json.load(open(mp)) if os.path.exists(mp) else build_elmap()
    print(f"reusing {len(ELMAP)} clips the lanes already downloaded", flush=True)
    idx = os.path.join(LIB, "index.json")
    items = json.load(open(idx))["items"] if os.path.exists(idx) else plan()
    save(items)
    todo = [x for x in items if not x.get("excluded") and x.get("state") != "ok"]
    if LOCAL_ONLY:  # the Awwwards asset server is throttling us: use only clips already on disk
        have = lambda x: x["media_url"] in ELMAP or os.path.exists(os.path.join(LIB, "src", f"{x['element_slug'][-40:]}.mp4"))
        todo = [x for x in todo if have(x)]
    print(f"{len(items)} items, {sum(1 for x in items if x.get('excluded'))} excluded, {len(todo)} to do", flush=True)

    def one(x):
        t = time.time()
        try:
            work(x)
        except Exception as e:  # noqa: BLE001
            x["state"] = f"failed: {str(e)[:160]}"
            err = getattr(e, "stderr", b"") or b""
            if err:
                x["state"] += " | " + err.decode(errors="ignore")[-160:]
        with LOCK:
            save(items)
            line = f"{time.strftime('%H:%M:%S')} {x['id']} {x['auto_section']} {x['site']} / {x['element_title']}: {x['state'][:80]} {time.time() - t:.0f}s"
            print(line, flush=True)
            open(os.path.join(V5, "logs", "lib.log"), "a").write(line + "\n")

    with cf.ThreadPoolExecutor(workers) as ex:
        list(ex.map(one, todo))
    if not LOCAL_ONLY:
        open(os.path.join(LIB, "HARVEST_DONE"), "w").write(time.strftime("%Y-%m-%dT%H:%M:%S") + "\n")
    print("done", flush=True)


def status():
    items = json.load(open(os.path.join(LIB, "index.json")))["items"]
    by = {}
    for x in items:
        k = "excluded" if x.get("excluded") else (x.get("state") or "todo").split(":")[0]
        by.setdefault(x["auto_section"], {}).setdefault(k, 0)
        by[x["auto_section"]][k] += 1
    print(json.dumps(by))
    print("total", len(items), "| done marker:", os.path.exists(os.path.join(LIB, "HARVEST_DONE")))


if __name__ == "__main__":
    a = sys.argv[1:]
    LOCAL_ONLY = "--local-only" in a
    if a[:1] == ["harvest"]:
        harvest(int(a[a.index("--workers") + 1]) if "--workers" in a else 2)
    elif a[:1] == ["status"]:
        status()
    else:
        print(__doc__)
