#!/usr/bin/env python3
"""Cut one reference clip from a recording (or an Awwwards element clip).

    python3 tools/cut.py <ref-id> <source.mp4> <t0> <t1> [--poster-at SEC]

<ref-id> is the pick id, e.g. H02-3. Times are seconds in the source (look them up on rec/<job>/sheet.jpg,
which labels a frame every 2 s, and in sheet.txt / the watch report). Keep clips 4-12 s: one section, one idea.
Writes (all relative to workspace root):
    clips/<ref-id>.mp4    960 px wide, 25 fps, H.264, no audio, <= ~2.5 MB
    posters/<ref-id>.webp the still shown before the clip plays (default: 40% into the cut)
    sheets/<ref-id>.jpg   8 frames from the cut, labelled with their source second: LOOK at it to check the cut
Prints one JSON line with the sizes. Re-running overwrites the same ref-id.
"""
import json
import os
import subprocess
import sys

V5 = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
import shutil
FF = os.environ.get("FFMPEG") or shutil.which("ffmpeg") or os.path.expanduser("~/.local/bin/ffmpeg")
FP = os.environ.get("FFPROBE") or shutil.which("ffprobe") or os.path.expanduser("~/.local/bin/ffprobe")


def drawtext_font():
    for candidate in (
        "/System/Library/Fonts/Menlo.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
    ):
        if os.path.exists(candidate):
            return f"fontfile={candidate}:"
    return ""


def run(args):
    subprocess.run(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def main():
    a = sys.argv[1:]
    if len(a) < 4:
        print(__doc__)
        sys.exit(2)
    rid, src, t0, t1 = a[0], a[1], float(a[2]), float(a[3])
    poster_at = float(a[a.index("--poster-at") + 1]) if "--poster-at" in a else None
    if not rid.replace("-", "").isalnum():
        sys.exit("ref-id must look like H02-3")
    src = src if os.path.isabs(src) else os.path.join(V5, src)
    dur_src = float(subprocess.check_output([FP, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src]).decode().strip())
    t1 = min(t1, dur_src)
    if not (0 <= t0 < t1):
        sys.exit(f"bad range {t0}-{t1} (source is {dur_src:.1f}s)")
    if t1 - t0 > 14:
        sys.exit("cut is longer than 14 s: pick the one moment that matters")
    for d in ("clips", "posters", "sheets"):
        os.makedirs(os.path.join(V5, d), exist_ok=True)
    clip = os.path.join(V5, "clips", f"{rid}.mp4")
    poster = os.path.join(V5, "posters", f"{rid}.webp")
    sheet = os.path.join(V5, "sheets", f"{rid}.jpg")
    length = t1 - t0
    for crf, width in ((28, 960), (31, 960), (31, 800), (34, 720)):
        run([FF, "-y", "-ss", f"{t0:.3f}", "-i", src, "-t", f"{length:.3f}", "-vf", f"scale={width}:-2:flags=lanczos,fps=25",
             "-c:v", "libx264", "-preset", "slow", "-crf", str(crf), "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", clip])
        if os.path.getsize(clip) <= 2.5 * 1024 * 1024:
            break
    pa = poster_at if poster_at is not None else t0 + 0.4 * length
    run([FF, "-y", "-ss", f"{pa:.3f}", "-i", src, "-frames:v", "1", "-vf", "scale=960:-2:flags=lanczos", "-c:v", "libwebp", "-quality", "80", poster])
    step = length / 8
    label = f"drawtext={drawtext_font()}text='%{{eif\\:{t0:.2f}*100+n*{step:.4f}*100\\:d}}':x=6:y=6:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4"
    # label shows the source time in hundredths of a second (e.g. 1250 = 12.50 s)
    run([FF, "-y", "-ss", f"{t0:.3f}", "-i", src, "-t", f"{length:.3f}", "-vf",
         f"fps=1/{step:.4f},scale=400:-2,{label},tile=4x2:padding=4:color=white", "-frames:v", "1", "-q:v", "4", sheet])
    out = {"id": rid, "source": os.path.relpath(src, V5), "t0": round(t0, 2), "t1": round(t1, 2),
           "clip": f"clips/{rid}.mp4", "clip_kb": os.path.getsize(clip) // 1024,
           "poster": f"posters/{rid}.webp", "poster_kb": os.path.getsize(poster) // 1024, "sheet": f"sheets/{rid}.jpg"}
    print(json.dumps(out))


if __name__ == "__main__":
    main()
