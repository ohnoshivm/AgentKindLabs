# awwwards-whiteboard

Screenshots kill the part of a great website that matters: the 3 seconds of motion after you scroll. This skill gets agents to record that motion instead.

![Screenshots vs recorded clips](../../docs/awwwards-whiteboard/02-screenshots-vs-motion.png)

## What it does

1. Splits a website into sections (31 for an agency site, 26 for SaaS, 21 for e-commerce).
2. Sends research agents out in narrow lanes, 2 or 3 sections each, so nobody repeats a pick.
3. Records each pick as a 4–12 second MP4 clip and checks the live code behind it (GSAP or WebGL, SVG or video).
4. Puts every clip on one pan-and-zoom board you can play, search and share.

![Agent pipeline](../../docs/awwwards-whiteboard/03-agent-pipeline.png)

On its first run it built a 381-clip board for a studio redesign: 334 curated picks plus 47 Awwwards studio clips, across 31 sections.

![Full board](../../docs/awwwards-whiteboard/01-full-board.png)

## Start

```bash
python3 skills/awwwards-whiteboard/scripts/init.py ~/Projects/acme/inspiration \
  --brand "Acme" --domain "B2B developer platform" --preset saas
```

Then open `prompts/00-lead-orchestrator.md` in the new folder and hand it to your lead agent. [SKILL.md](SKILL.md) has the full workflow, rules and requirements.

## Needs

macOS, Python 3.10+, Node 18+, ffmpeg, and Playwright with Chromium and WebKit. The Awwwards MCP cache is optional.

## Respect the sources

The board is for studying references. Never copy a site's code, assets, copy or fonts into your build.
