---
name: awwwards-whiteboard
description: Use when researching website inspiration before a redesign, flagship site or creative direction, and screenshots or link lists are not enough; when an agent must gather motion references (scroll, hover, transitions, preloaders) per page section from Awwwards-level sites; or when many research agents need to feed one shared, playable video whiteboard.
---

# Awwwards motion whiteboard

## Overview

A screenshot freezes one frame of an award site. The scroll trigger, easing and settle are lost, so a model that learns from screenshots builds a static template. This kit records every reference as a short MP4 clip, proves how each move was built from the shipped code, and lays 250–400+ clips out on one pan-and-zoom HTML board, section by section.

**Core principle:** keep three jobs apart. *Capture* runs in background daemons. *Taste* comes from vision models looking at labeled contact sheets. *Mechanism* comes from runtime and bundle evidence, never from how a frame looks.

## Requirements

- macOS (the daemons run under `launchd`), Python 3.10+, Node 18+, `ffmpeg` and `ffprobe`
- Playwright with Chromium (for capture) and WebKit (for board QA): `npx playwright install chromium webkit`
- Optional: the Awwwards MCP cache at `~/.awwwards-mcp/cache.db` (or `AWWWARDS_CACHE_DB`) for the studio-clip library and site discovery

## Workflow

| Stage | Command (run from the new workspace) | Done when |
|---|---|---|
| 1. Scaffold | `python3 <skill-dir>/scripts/init.py <dir> --brand "Name" --domain "what it does" --preset agency\|saas\|ecommerce [--no-portfolio]` | `BRIEF.md`, `sections.json`, `prompts/`, `tools/`, `board/` exist and `board/data.json` builds |
| 2. Daemons | `python3 tools/daemons.py start --conc 2` | `python3 tools/daemons.py status` shows `recq` and `evidence` running |
| 3. Library (optional) | `python3 tools/lib.py harvest --local-only --workers 2` | `lib/index.json` lists clips routed to sections |
| 4. Fan out | Give lanes `prompts/01-…`, `02-…`, `03-…` (the lead runs `prompts/00-lead-orchestrator.md`) | Every section meets its pick count; `rec/queue/` is empty |
| 5. Publish as you go | `python3 tools/board_delta.py delta`, publish each `board/publish/delta-<board>.json`, then `python3 tools/board_delta.py commit <board>` | Each finished section is on the board within minutes, not at the end |
| 6. Audit and ship | `python3 tools/audit.py --fix --montage`, look at both montages, then `node board/qa/check.mjs` | `Findings: 0`, montages show no error pages or blanks, every WebKit check passes |

## Rules

**Capture outside the agent session.** Start the recorder and evidence worker only with `tools/daemons.py`. A recorder started with `&` inside a tool call dies when the session restarts, mid-clip. On slow or shared networks keep `--conc 2` and run live checks one at a time.

**One writer per file.** Primary lanes own `refs/<SEC>.json` (ids `<SEC>-1..10`). Cross-model lanes read `refs/` first, skip domains already taken, and write only `refs-gpt/<SEC>.json` (ids `<SEC>-G1..G4`). If a lane rewrite drops a pick that is already published, copy it into `refs-kept/`; the build keeps it unless the id comes back.

**Resume, don't restart.** After a quota wall or network drop, relaunch the lane with `prompts/04-resume-after-outage.md`. It resumes from `logs/<lane>.md` and keeps finished picks and queued recordings.

**Every "how" claim carries a label:** `[code]`, `[asset]`, `[frame]`, `[data]` or `[inference]`, backed by `python3 tools/evidence.py show <rec-id>`. If the evidence shows zero WebGL canvases and zero WebGL files, describe the DOM, SVG, CSS or video mechanism that is actually there.

**Never invent proof.** When the brand has no portfolio yet (`--no-portfolio`), study proof and testimonial sections for their form only. No made-up clients, numbers, awards or quotes in any "apply it" note.

**Redact people before publishing.** Read every changed item (`board/publish/review.txt`) before a publish. Credited studios and designers stay. Replace the names of staff, testimonial givers and other private individuals with their role.

**Look before you ship.** Valid JSON can still point at a cookie wall or a blank fade frame. Open both montage images and fix weak posters with `python3 tools/cut.py <ID> <src> <t0> <t1> --poster-at <sec>`.

## Publishing to claude.ai artifacts

One artifact version holds at most **512 files** (about 250 clip + poster pairs), and one publish call takes at most **256 paths**, removals included. `board_delta.py` splits the board into a Home board and a Systems + inner pages board (`board/publish/boards.json`) with links between them, and sends only changed files. Split a call when files plus removals exceed 256.

## Common mistakes

| Mistake | Fix |
|---|---|
| Starting `node tools/rec.mjs daemon &` in a shell tool call | Use `tools/daemons.py start`; `launchd` keeps it alive across restarts |
| Two models writing the same `refs/<SEC>.json` | Primary lanes write `refs/`, cross-model lanes write `refs-gpt/` |
| Calling a 3D-looking frame "a WebGL shader" | Check `stack.json` and the WebGL file count first |
| Copying the live URL into `awwwards_url` | Set `"awwwards_url": null` when the site has no Awwwards page |
| One artifact for the whole board | Split with `board_delta.py`; stay under 500 files per board |
| Waiting for every lane before publishing | Publish each finished section; the board is the progress report |
| Trusting `audit.py` alone | Open the montage images before shipping |

## Kit contents

- `scripts/init.py`, the scaffold CLI. Presets: `presets/agency.json` (31 sections), `saas.json` (26), `ecommerce.json` (21)
- `templates/tools/`: `rec.mjs` (recorder), `evidence.py` (stack and bundle census), `lib.py`, `cut.py`, `sheet.py`, `audit.py`, `board_delta.py`, `daemons.py`
- `templates/board/`: `index.html` (the whiteboard, at most 10 videos decoding at once), `build.py`, `qa/check.mjs` (WebKit QA)
- `templates/prompts/00..05`: lead, primary lane, cross-model lane, library annotator, resume, audit and publish
