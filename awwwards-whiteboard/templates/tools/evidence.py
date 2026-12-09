#!/usr/bin/env python3
"""Evidence for each recording: watch (keyframes + on-screen text), site-teardown code census, REA digest.

    python3 tools/evidence.py worker            (the lead runs this in the background) for every rec/<id>/done.json:
                                                 watch-skill report -> rec/<id>/watch.md (+ frames listed inside),
                                                 teardown_fetch census -> rec/<id>/code/census.md, WebGL file count,
                                                 then rec/<id>/evidence.json
    python3 tools/evidence.py show <id>         one compact read of everything known about a recording
    python3 tools/evidence.py rea <id>          REA analyze-javascript-application on rec/<id>/code (about 75 s);
                                                 keeps a small digest in rec/<id>/rea-digest.json. Run it for your
                                                 final picks only, one at a time.
"""
import glob
import json
import os
import re
import subprocess
import sys
import time

V5 = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
import shutil
def _first(paths):
    for p in paths:
        if p and os.path.exists(os.path.expanduser(p)):
            return os.path.expanduser(p)
    return None

TEARDOWN = _first([
    os.environ.get("TEARDOWN_FETCH"),
    "~/.agents/skills/site-teardown/tools/teardown_fetch.py",
    "~/.claude/skills/site-teardown/tools/teardown_fetch.py",
    "~/.gemini/config/skills/site-teardown/tools/teardown_fetch.py",
])
WATCH = os.environ.get("WATCH_SKILL") or shutil.which("watch-skill") or _first(["~/.local/bin/watch-skill"])
NPX = os.environ.get("NPX_BIN") or _first(["~/.local/share/fnm/aliases/default/bin/npx"]) or shutil.which("npx")
WEBGL_RE = re.compile(r"getContext\([\"'`](webgl2?|experimental-webgl)|gl_FragColor|gl_Position|WebGLRenderer|ShaderMaterial")


def rec_dir(i):
    return os.path.join(V5, "rec", i)


def webgl_files(code_dir):
    n = 0
    for p in glob.glob(os.path.join(code_dir, "src", "**", "*"), recursive=True):
        if os.path.isfile(p):
            try:
                if WEBGL_RE.search(open(p, encoding="utf-8", errors="ignore").read()):
                    n += 1
            except OSError:
                pass
    return n


def process(i):
    d = rec_dir(i)
    meta = json.load(open(os.path.join(d, "meta.json")))
    ev = {"id": i, "url": meta.get("finalUrl") or meta["url"]}
    if WATCH:
      try:
        out = subprocess.run([WATCH, "watch", os.path.join(d, "video.mp4"), "--detail", "efficient", "--no-whisper",
                              "--resolution", "640", "--out-dir", os.path.join(d, "watch")],
                             capture_output=True, text=True, timeout=240)
        open(os.path.join(d, "watch.md"), "w").write(out.stdout)
        ev["watch"] = "watch.md" if out.returncode == 0 else f"failed rc={out.returncode}"
      except Exception as e:  # noqa: BLE001
        ev["watch"] = f"failed {e}"[:200]
    else:
      ev["watch"] = "skipped (watch-skill not installed)"
    code = os.path.join(d, "code")
    if TEARDOWN and not os.path.exists(code):
        try:
            subprocess.run(["python3", "-I", TEARDOWN, ev["url"], code, "--beautify"], capture_output=True, text=True, timeout=240)
        except Exception as e:  # noqa: BLE001
            ev["census_error"] = str(e)[:200]
    ev["census"] = "code/census.md" if os.path.exists(os.path.join(code, "census.md")) else None
    ev["webgl_files"] = webgl_files(code) if ev["census"] else None
    json.dump(ev, open(os.path.join(d, "evidence.json"), "w"), indent=1)
    return ev


def worker():
    while True:
        todo = sorted(os.path.basename(os.path.dirname(p)) for p in glob.glob(os.path.join(V5, "rec", "*", "done.json"))
                      if not os.path.exists(os.path.join(os.path.dirname(p), "evidence.json")))
        for i in todo:
            t = time.time()
            ev = process(i)
            line = f"{time.strftime('%H:%M:%S')} evidence {i} watch={ev.get('watch')} census={ev.get('census')} webgl_files={ev.get('webgl_files')} {time.time()-t:.0f}s"
            print(line, flush=True)
            open(os.path.join(V5, "logs", "evidence.log"), "a").write(line + "\n")
        time.sleep(8)


def first_lines(path, pat, n=4):
    out = []
    if os.path.exists(path):
        for line in open(path, encoding="utf-8", errors="ignore"):
            if re.match(pat, line):
                out.append(line.rstrip()[:400])
                if len(out) >= n:
                    break
    return out


def show(i):
    d = rec_dir(i)
    if not os.path.exists(os.path.join(d, "done.json")):
        print(f"rec/{i}: not recorded yet" + (" (FAILED: see failed.json)" if os.path.exists(os.path.join(d, "failed.json")) else ""))
        return
    m = json.load(open(os.path.join(d, "meta.json")))
    print(f"# rec/{i}  {m['url']}  final={m.get('finalUrl')}  http={m.get('httpStatus')}  {m['duration']:.1f}s  title={m.get('title')!r}")
    print("marks:", json.dumps(m.get("marks")), "| bottom:", m.get("bottom"), "| virtualScroll:", m.get("virtualScroll"))
    st = json.load(open(os.path.join(d, "stack.json"))) if os.path.exists(os.path.join(d, "stack.json")) else {}
    print("runtime stack [code]:", json.dumps({k: v for k, v in st.items() if k not in ("scripts", "title")}))
    net = json.load(open(os.path.join(d, "net.json"))) if os.path.exists(os.path.join(d, "net.json")) else []
    kinds = {}
    for x in net:
        ext = re.sub(r"\?.*$", "", x["url"]).rsplit(".", 1)[-1].lower()[:5]
        kinds.setdefault(x["ct"].split("/")[0] if x["ct"] else ext, []).append(x["url"].rsplit("/", 1)[-1][:50])
    print("media/3D files loaded [asset]:", json.dumps({k: (v[:6] + ([f"+{len(v)-6} more"] if len(v) > 6 else [])) for k, v in kinds.items()}))
    cen = os.path.join(d, "code", "census.md")
    for line in first_lines(cen, r"^(Libraries|Versions|## Fonts|## Media|HTML signals|CustomEase|Durations|Ease names)", 9):
        print("census [code]:", line)
    ev = json.load(open(os.path.join(d, "evidence.json"))) if os.path.exists(os.path.join(d, "evidence.json")) else {}
    print("WebGL signature files [code]:", ev.get("webgl_files"), "| evidence:", "ready" if ev else "pending (worker)")
    if os.path.exists(os.path.join(d, "rea-digest.json")):
        print("REA digest:", open(os.path.join(d, "rea-digest.json")).read()[:600])
    print(f"sheet: rec/{i}/sheet.jpg (a frame every 2 s) | timeline per tile: rec/{i}/sheet.txt")
    wm = os.path.join(d, "watch.md")
    if os.path.exists(wm):
        print("watch keyframes [frame] (t=MM:SS + OCR):")
        cur = None
        for line in open(wm, encoding="utf-8", errors="ignore"):
            mm = re.search(r"`(/[^`]+frame_\d+\.jpg)` \(t=(\d\d:\d\d)", line)
            if mm:
                cur = f"  {mm.group(2)}  {mm.group(1)}"
                print(cur)
            elif line.strip().startswith("- OCR:") and cur:
                print("         OCR:", line.strip()[7:200])


def rea(i):
    d = rec_dir(i)
    code = os.path.join(d, "code")
    if not os.path.exists(os.path.join(code, "census.md")):
        sys.exit("no census yet: wait for the evidence worker (rec/<id>/evidence.json)")
    raw = os.path.join(d, "rea.raw.json")
    t = time.time()
    p = subprocess.run([NPX, "-y", "rea-agents@6.8.0", "analyze-javascript-application", code, "--json"],
                       stdout=open(raw, "w"), stderr=subprocess.PIPE, text=True, timeout=600)
    dig = {"id": i, "seconds": round(time.time() - t), "returncode": p.returncode}
    try:
        n = json.load(open(raw))["normalized_result"]
        nodes = n["graph"]["nodes"]
        kinds = {}
        for x in nodes:
            kinds[x.get("kind", "?")] = kinds.get(x.get("kind", "?"), 0) + 1
        eps = [x for x in nodes if x.get("kind") == "endpoint"]
        urls = []
        for x in eps:
            s = json.dumps(x)
            m = re.findall(r"https?://[^\"\\ ]+|/[A-Za-z0-9_./-]+\.(?:glb|gltf|mp3|ogg|wav|mp4|webm|hdr|exr|ktx2|json|png|jpe?g|webp|frag|vert|glsl)", s)
            urls += m[:2]
        media = sorted({u for u in urls if re.search(r"\.(glb|gltf|mp3|ogg|wav|mp4|webm|hdr|exr|ktx2|frag|vert|glsl)(\?|$)", u)})[:40]
        dig.update({"graph_node_kinds": kinds, "parsed_js_files": n["statistics"].get("parsed_javascript_files"),
                    "ast_nodes": n["statistics"].get("visited_ast_nodes"), "findings": n["statistics"].get("findings"),
                    "functions": sum(1 for x in n["semantic_graph"]["nodes"] if x.get("kind") == "function"),
                    "media_endpoints": media, "limitations": n.get("limitations", [])[:3]})
    except Exception as e:  # noqa: BLE001
        dig["error"] = f"{e}"[:300] + " | " + (p.stderr or "")[-300:]
    finally:
        if os.path.exists(raw):
            os.remove(raw)
    json.dump(dig, open(os.path.join(d, "rea-digest.json"), "w"), indent=1)
    print(json.dumps(dig)[:1500])


if __name__ == "__main__":
    a = sys.argv[1:]
    if not a:
        print(__doc__)
    elif a[0] == "worker":
        worker()
    elif a[0] == "show" and len(a) > 1:
        show(a[1])
    elif a[0] == "rea" and len(a) > 1:
        rea(a[1])
    else:
        print(__doc__)
