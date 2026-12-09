#!/usr/bin/env python3
"""Collect workspace references and their local media into the static board."""

import argparse
import filecmp
import json
import os
import re
import shutil
import sys
import tempfile
from datetime import date
from io import BytesIO
from pathlib import Path


BOARD = Path(__file__).resolve().parent
ROOT = BOARD.parent
REQUIRED = ("id", "site", "page_url", "clip", "poster", "what")
MEDIA = {"clip": ("mp4", 2_500_000), "poster": ("webp", 200_000)}
SAFE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
AWARDS = ("site of the year", "site of the month", "developer award", "site of the day", "honorable mention")
MIB = 1024 ** 2
MAX_BATCH_BYTES = 60 * MIB
MAX_BATCH_FILES = 250


def read_project():
    p = ROOT / "project.json"
    cfg = read_json(p) if p.is_file() else {}
    brand = str(cfg.get("brand") or "Project").strip()
    slug = re.sub(r"[^a-z0-9]+", "_", brand.lower()).strip("_") or "project"
    return {
        "brand": brand,
        "slug": cfg.get("slug") or slug,
        "board_title": cfg.get("board_title") or f"{brand}: Awwwards inspiration",
        "application_label": cfg.get("application_label") or f"For {brand}",
    }


def normalize_application(item, slug):
    val = item.get("application") or item.get(f"for_{slug}") or item.get("for_brand")
    if isinstance(val, str) and val.strip():
        item["application"] = val.strip()


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise ValueError(f"{path}: {error}") from error


def require_strings(item, fields, location):
    if not isinstance(item, dict):
        raise ValueError(f"{location}: expected an object")
    for field in fields:
        value = item.get(field)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{location}: {field!r} must be a nonempty string")


def local_media(relative, location):
    source = (ROOT / relative).resolve()
    if Path(relative).is_absolute() or ROOT not in source.parents:
        raise ValueError(f"{location}: media path must be relative to workspace root: {relative}")
    if not source.is_file():
        raise ValueError(f"{location}: media file missing: {relative}")
    return source


def collect_media(item, directory, location, seen_ids):
    item_id = item["id"]
    if not SAFE_ID.fullmatch(item_id) or item_id.casefold() in seen_ids:
        raise ValueError(f"{location}: unsafe or duplicate id: {item_id!r}")
    seen_ids.add(item_id.casefold())
    pair = []
    for field, (extension, limit) in MEDIA.items():
        source = local_media(item[field], location)
        size = source.stat().st_size
        if size > limit:
            print(f"Warning: {item_id} {field} is {size:,} bytes (limit {limit:,})", file=sys.stderr)
        target = f"{directory}/{item_id}.{extension}"
        pair.append((source, BOARD / target, size))
        item[field] = target
    return pair


def source_key(value):
    if not isinstance(value, str) or not value.strip():
        return None
    value = value.strip()
    return value if value.startswith(("http://", "https://")) else str((ROOT / value).resolve())


def award_rank(item):
    names = {str(name).strip().casefold().replace("honourable", "honorable") for name in item.get("awards") or []}
    return tuple(-int(award in names) for award in AWARDS) + (-len(names),)


def clip_order(item):
    return (-item["quality"], award_rank(item), -int(item.get("year") or 0), item["id"])


def collect_library(directory, by_section, picks, seen_ids, media_pairs):
    index_path = directory / "index.json"
    if not index_path.is_file():
        return []
    record = read_json(index_path)
    items = record.get("items") if isinstance(record, dict) else None
    if not isinstance(items, list):
        raise ValueError(f"{index_path}: items must be an array")

    map_path = directory / "el-map.json"
    el_map = read_json(map_path) if map_path.is_file() else {}
    if not isinstance(el_map, dict):
        raise ValueError(f"{map_path}: expected a media URL to file map")
    curated_sources = set()
    for pick in picks:
        source = pick.get("source")
        if isinstance(source, dict) and isinstance(source.get("file"), str):
            path = source["file"].strip()
            curated_sources.update(filter(None, (source_key(path), source_key(el_map.get(path)))))

    more = []
    for index, entry in enumerate(items, 1):
        location = f"{index_path}, item {index}"
        if not isinstance(entry, dict):
            raise ValueError(f"{location}: expected an object")
        if entry.get("state") != "ok" or entry.get("excluded") is not None:
            continue
        require_strings(entry, ("id", "element_title", "clip", "poster"), location)
        item_id = entry["id"]
        if not SAFE_ID.fullmatch(item_id):
            raise ValueError(f"{location}: unsafe id: {item_id!r}")

        src = entry.get("src")
        media_url = entry.get("media_url")
        sources = [src, media_url]
        sources.extend(el_map.get(value) for value in (src, media_url) if isinstance(value, str))
        if any(source_key(value) in curated_sources for value in sources):
            continue

        note_path = directory / "notes" / f"{item_id}.json"
        note = read_json(note_path) if note_path.is_file() else {}
        if not isinstance(note, dict):
            raise ValueError(f"{note_path}: expected an object")
        if note.get("keep") is False:
            continue

        fields = ("id", "site", "studio", "element_title", "year", "awards", "page_url", "awwwards_url", "clip", "poster")
        item = {field: entry[field] for field in fields if field in entry}
        item.update({field: note[field] for field in ("what", "why", "application", "for_brand", "tags") if field in note})
        normalize_application(item, read_project()["slug"])
        quality = note.get("quality")
        item["quality"] = quality if type(quality) is int and 1 <= quality <= 5 else 0

        section = note.get("section") or entry.get("auto_section")
        if not isinstance(section, str) or (section != "MORE" and section not in by_section):
            section = entry.get("auto_section")
        block = by_section[section]["library"] if isinstance(section, str) and section in by_section else more
        media_pairs.append(collect_media(item, "media/lib", location, seen_ids))
        block.append(item)

    for section in by_section.values():
        section["library"].sort(key=clip_order)
    more.sort(key=clip_order)
    return more


def collect(inputs):
    sections = read_json(ROOT / "sections.json")
    if not isinstance(sections, list):
        raise ValueError("sections.json: expected an array")
    by_section = {}
    for section in sections:
        require_strings(section, ("id", "group", "name", "look_for"), "sections.json")
        key = section["id"]
        if key in by_section or section["group"] not in {"home", "system", "page"}:
            raise ValueError(f"sections.json: duplicate id or invalid group for {key}")
        by_section[key] = section
        section["picks"] = []
        section["library"] = []

    seen_ids = set()
    media_pairs = []
    curated_picks = []
    ref_paths = sorted((inputs / "refs").glob("*.json")) + sorted((inputs / "refs-gpt").glob("*.json"))
    ref_paths += sorted((inputs / "refs-kept").glob("*.json"))  # restored picks; skipped once a lane re-adds the id
    for ref_path in ref_paths:
        record = read_json(ref_path)
        require_strings(record, ("section",), ref_path)
        key = record["section"]
        if key != ref_path.stem or key not in by_section:
            raise ValueError(f"{ref_path}: section must match a known section and the filename")
        picks = record.get("picks")
        if not isinstance(picks, list):
            raise ValueError(f"{ref_path}: picks must be an array")
        if ref_path.parent.name == "refs-kept":
            picks = [pick for pick in picks if isinstance(pick, dict) and str(pick.get("id", "")).casefold() not in seen_ids]
        for index, pick in enumerate(picks, 1):
            location = f"{ref_path}, pick {index}"
            require_strings(pick, REQUIRED, location)
            normalize_application(pick, read_project()["slug"])
            media_pairs.append(collect_media(pick, "media", location, seen_ids))
        by_section[key]["picks"].extend(picks)
        curated_picks.extend(picks)

    more = collect_library(inputs / "lib", by_section, curated_picks, seen_ids, media_pairs)
    counts = {
        "picks": len(curated_picks),
        "clips": len(more) + sum(len(section["library"]) for section in sections),
        "sections": len(sections),
    }
    proj = read_project()
    return {"board_title": proj["board_title"], "application_label": proj["application_label"], "sections": sections, "more": more, "counts": counts, "built": date.today().isoformat()}, media_pairs


def write_file(destination, stream):
    descriptor, filename = tempfile.mkstemp(dir=destination.parent, prefix=".build-")
    temp_path = Path(filename)
    try:
        with os.fdopen(descriptor, "wb") as temp:
            shutil.copyfileobj(stream, temp)
        temp_path.chmod(0o644)
        os.replace(temp_path, destination)
    finally:
        temp_path.unlink(missing_ok=True)


def json_bytes(value):
    return json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8") + b"\n"


def plan_batches(data_size, media_pairs):
    index = BOARD / "index.html"
    files = [((index, index.stat().st_size), (BOARD / "data.json", data_size))]
    files.extend(tuple((target, size) for _, target, size in pair) for pair in media_pairs)
    batches = []
    entries = []
    size = 0
    for group in files:
        group_size = sum(item_size for _, item_size in group)
        if group_size > MAX_BATCH_BYTES:
            raise ValueError(f"{group[0][0].name}: file pair exceeds 60 MiB")
        if len(entries) + len(group) > MAX_BATCH_FILES or size + group_size > MAX_BATCH_BYTES:
            batches.append({"n": len(batches) + 1, "files": entries, "mb": round(size / MIB, 3)})
            entries = []
            size = 0
        entries.extend({"as": target.relative_to(BOARD).as_posix(), "path": str(target)} for target, _ in group)
        size += group_size
    batches.append({"n": len(batches) + 1, "files": entries, "mb": round(size / MIB, 3)})
    return batches


def build(mock):
    inputs = BOARD / "mock" if mock else ROOT
    data, media_pairs = collect(inputs)
    data["mock"] = mock
    encoded = json_bytes(data)
    batches = plan_batches(len(encoded), media_pairs)
    (BOARD / "media" / "lib").mkdir(parents=True, exist_ok=True)
    (BOARD / "publish").mkdir(exist_ok=True)

    copied = 0
    for pair in media_pairs:
        for source, destination, _ in pair:
            if destination.is_file() and filecmp.cmp(source, destination, shallow=False):
                continue
            with source.open("rb") as stream:
                write_file(destination, stream)
            copied += 1
    write_file(BOARD / "data.json", BytesIO(encoded))
    write_file(BOARD / "publish" / "batches.json", BytesIO(json_bytes(batches)))

    counts = data["counts"]
    total_mb = sum(size for pair in media_pairs for _, _, size in pair) / 1_000_000
    print(f"Built {counts['sections']} sections, {counts['picks']} picks, {counts['clips']} studio clips.")
    print(f"{2 * len(media_pairs)} media files ({total_mb:.2f} MB), {copied} changed, {len(batches)} publish batches.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mock", action="store_true", help="Use the bundled test fixtures.")
    arguments = parser.parse_args()
    try:
        build(arguments.mock)
    except (OSError, ValueError) as error:
        parser.exit(1, f"Build failed: {error}\n")
