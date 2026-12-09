#!/usr/bin/env python3
"""Manage persistent background services (recorder + evidence worker) outside the agent session.

    python3 tools/daemons.py start [--conc 2]   install & start KeepAlive services (launchd on macOS, nohup elsewhere)
    python3 tools/daemons.py stop               unload & remove the services for this workspace
    python3 tools/daemons.py status             show live daemon PIDs and recording queue counts

Why: Agent harness restarts terminate in-session child processes. Running rec.mjs and evidence.py under
macOS launchd (KeepAlive) ensures long multi-agent runs survive session restarts and network blips.
"""
import json
import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROJ = json.loads((ROOT / "project.json").read_text()) if (ROOT / "project.json").exists() else {"slug": "board"}
SLUG = PROJ.get("slug", "board").replace("_", "-")
LAUNCH_DIR = Path.home() / "Library" / "LaunchAgents"
NODE = os.environ.get("NODE_BIN") or shutil.which("node") or os.path.expanduser("~/.local/share/fnm/aliases/default/bin/node")
PYTHON = sys.executable


def labels():
    return {
        "recq": f"com.awwwards-board.{SLUG}.recq",
        "evidence": f"com.awwwards-board.{SLUG}.evidence",
    }


def write_plist(label, argv, out_log):
    LAUNCH_DIR.mkdir(parents=True, exist_ok=True)
    path = LAUNCH_DIR / f"{label}.plist"
    payload = {
        "Label": label,
        "ProgramArguments": argv,
        "WorkingDirectory": str(ROOT),
        "KeepAlive": True,
        "RunAtLoad": True,
        "StandardOutPath": str(ROOT / "logs" / out_log),
        "StandardErrorPath": str(ROOT / "logs" / out_log),
        "EnvironmentVariables": {
            "PATH": f"{Path.home() / '.local/bin'}:{Path(NODE).parent}:/usr/local/bin:/usr/bin:/bin",
        },
    }
    path.write_bytes(plistlib.dumps(payload))
    return path


def start(conc):
    (ROOT / "logs").mkdir(exist_ok=True)
    lbs = labels()
    if sys.platform == "darwin":
        uid = os.getuid()
        specs = [
            (lbs["recq"], [NODE, str(ROOT / "tools" / "rec.mjs"), "daemon", "--conc", str(conc)], "recq.out"),
            (lbs["evidence"], [PYTHON, str(ROOT / "tools" / "evidence.py"), "worker"], "evidence.out"),
        ]
        for label, argv, log_name in specs:
            plist = write_plist(label, argv, log_name)
            subprocess.run(["launchctl", "bootout", f"gui/{uid}", str(plist)], capture_output=True)
            subprocess.run(["launchctl", "bootstrap", f"gui/{uid}", str(plist)], check=True)
            print(f"started launchd service {label} -> {plist}")
    else:
        for name, argv, log_name in [
            ("recq", [NODE, "tools/rec.mjs", "daemon", "--conc", str(conc)], "recq.out"),
            ("evidence", [PYTHON, "tools/evidence.py", "worker"], "evidence.out"),
        ]:
            out = open(ROOT / "logs" / log_name, "a")
            proc = subprocess.Popen(argv, cwd=ROOT, stdout=out, stderr=out, start_new_session=True)
            (ROOT / "logs" / f"{name}.pid").write_text(str(proc.pid))
            print(f"started background process {name} (pid={proc.pid})")


def stop():
    lbs = labels()
    if sys.platform == "darwin":
        uid = os.getuid()
        for label in lbs.values():
            plist = LAUNCH_DIR / f"{label}.plist"
            subprocess.run(["launchctl", "bootout", f"gui/{uid}", str(plist)], capture_output=True)
            if plist.exists():
                plist.unlink()
            print(f"stopped and removed {label}")
    else:
        for name in ("recq", "evidence"):
            pid_file = ROOT / "logs" / f"{name}.pid"
            if pid_file.exists():
                try:
                    os.kill(int(pid_file.read_text().strip()), 15)
                except OSError:
                    pass
                pid_file.unlink()
                print(f"stopped {name}")


def status():
    lbs = labels()
    if sys.platform == "darwin":
        out = subprocess.run(["launchctl", "list"], capture_output=True, text=True).stdout
        for key, label in lbs.items():
            hit = [line for line in out.splitlines() if label in line]
            print(f"{key:10s}: {hit[0] if hit else 'stopped'}")
    q = ROOT / "rec" / "queue"
    if q.exists():
        queued = len(list(q.glob("*.json")))
        done = len(list((q / "done").glob("*.json"))) if (q / "done").exists() else 0
        failed = len(list((q / "failed").glob("*.json"))) if (q / "failed").exists() else 0
        print(f"queue     : queued={queued} done={done} failed={failed}")


if __name__ == "__main__":
    args = sys.argv[1:]
    cmd = args[0] if args else "status"
    if cmd == "start":
        conc = int(args[args.index("--conc") + 1]) if "--conc" in args else 2
        start(conc)
    elif cmd == "stop":
        stop()
    elif cmd == "status":
        status()
    else:
        sys.exit(__doc__)
