#!/usr/bin/env python3
"""Contact sheet of any video: a frame every N seconds (default 2), 6 columns, each tile labelled with its second.

    python3 tools/sheet.py <video> <out.jpg> [--every 2]

Use it to LOOK at an Awwwards element clip (el/*.mp4) before choosing a range for tools/cut.py.
"""
import math, os, subprocess, sys
import shutil
FF = os.environ.get("FFMPEG") or shutil.which("ffmpeg") or os.path.expanduser("~/.local/bin/ffmpeg")
FP = os.environ.get("FFPROBE") or shutil.which("ffprobe") or os.path.expanduser("~/.local/bin/ffprobe")
a = sys.argv[1:]
if len(a) < 2:
    sys.exit(__doc__)
src, out = a[0], a[1]
every = float(a[a.index("--every") + 1]) if "--every" in a else 2.0
dur = float(subprocess.check_output([FP, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src]).decode().strip())
n = max(1, math.floor(dur / every))
rows = math.ceil(n / 6)
font_opt = next((f"fontfile={p}:" for p in ("/System/Library/Fonts/Menlo.ttc", "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf") if os.path.exists(p)), "")
label = f"drawtext={font_opt}text='%{{eif\\:n*{every}*10\\:d}}ds':x=6:y=6:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4"
subprocess.run([FF, "-v", "error", "-y", "-i", src, "-vf", f"fps=1/{every},scale=320:-2,{label},tile=6x{rows}:padding=4:color=white",
                "-frames:v", "1", "-q:v", "4", out], check=True)
print(f"{out}: {n} tiles, one every {every}s (label = tenths of a second, e.g. 120ds = 12.0 s), source {dur:.1f}s")
