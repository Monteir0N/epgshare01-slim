#!/usr/bin/env python3
"""Convert the EPGShare01 XMLTV feed into a compact, sharded JSON dataset.

Output (written to OUTPUT_DIR):
  epg-index.json.gz        {"v", "sp", "c"}  channel list + string pool (a few MB)
  shards/<key>.json.gz     {"p": [...]}      programmes, one file per country suffix

The full feed is far too large for a serverless function to load on every request
(~0.4 GB of JSON for just two days), so api/epg.js loads the small index, matches the
playlist, and then downloads only the shards that hold the matched channels.
Programme channel indexes refer to the global string pool in the index.

Only a short rolling window is kept (api/epg.js serves now -> now + 1 day and the data
is rebuilt every 12 hours), and descriptions are truncated.

The script exits non-zero *without writing anything* if the result looks stale or
empty, so a scheduled run can never publish an EPG that has no upcoming programmes.
"""
import gzip
import json
import re
import shutil
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

URL = "https://epgshare01.online/epgshare01/epg_ripper_ALL_SOURCES1.xml.gz"
OUTPUT_DIR = Path("epg-data")

# Rolling window to keep. The data is rebuilt every 12h and api/epg.js serves
# now -> now + 24h, so 12h + 24h = 36h is needed; 40h leaves a little slack.
KEEP_PAST_HOURS = 1
KEEP_FUTURE_HOURS = 40

# Descriptions are about half of the data; keep them but cap their length.
MAX_DESC_CHARS = 300

# Sanity checks on the *trimmed* result.
MIN_PROGRAMMES = 1000
MIN_FUTURE_COVERAGE_HOURS = 12  # newest programme must end at least this far ahead

TS_RE = re.compile(r"^(\d{14})(?:\s*([+-])(\d{2})(\d{2}))?")


def to_utc(ts):
    """Parse an XMLTV timestamp ('YYYYMMDDHHMMSS +HHMM') to a naive UTC datetime."""
    m = TS_RE.match(ts.strip())
    if not m:
        return None
    try:
        dt = datetime.strptime(m.group(1), "%Y%m%d%H%M%S")
    except ValueError:
        return None
    if m.group(2):
        offset = timedelta(hours=int(m.group(3)), minutes=int(m.group(4)))
        dt = dt - offset if m.group(2) == "+" else dt + offset
    return dt


def truncate_desc(desc):
    """Cap a description at MAX_DESC_CHARS, at a word boundary, never mid-entity ("&amp;")."""
    if not desc or len(desc) <= MAX_DESC_CHARS:
        return desc
    cut = desc[:MAX_DESC_CHARS].rsplit(" ", 1)[0]
    cut = re.sub(r"&[^;\s]{0,8}$", "", cut).rstrip()
    return cut + "..."


def fetch_xml():
    print(f"Fetching {URL}...")
    response = requests.get(URL, timeout=(30, 600))
    response.raise_for_status()
    print("Decompressing...")
    return gzip.decompress(response.content).decode("utf-8")


def convert(xml_content, now):
    """Return (epg_dict, stats). `now` is a naive UTC datetime."""
    string_pool = {}
    channels = []
    programmes = []

    channel_pattern = re.compile(r'<channel[^>]*id="([^"]+)"[^>]*>(.*?)</channel>', re.DOTALL)
    for match in channel_pattern.finditer(xml_content):
        channel_id = match.group(1)
        channel_xml = match.group(2)

        if channel_id not in string_pool:
            string_pool[channel_id] = len(string_pool)

        name_match = re.search(r"<display-name[^>]*>([^<]+)</display-name>", channel_xml)
        name = name_match.group(1) if name_match else channel_id

        icon_match = re.search(r'<icon[^>]*src="([^"]+)"', channel_xml)
        icon = icon_match.group(1) if icon_match else None

        channel_data = {"i": channel_id, "n": name}
        if icon:
            channel_data["ic"] = icon
        channels.append(channel_data)

    print(f"Found {len(channels)} channels")

    window_start = now - timedelta(hours=KEEP_PAST_HOURS)
    window_end = now + timedelta(hours=KEEP_FUTURE_HOURS)

    # Attributes are parsed individually so the order in the feed doesn't matter.
    prog_pattern = re.compile(r"<programme\b([^>]*)>(.*?)</programme>", re.DOTALL)
    attr_pattern = re.compile(r'([\w:-]+)="([^"]*)"')

    seen = 0
    out_of_window = 0
    unknown_channel = 0
    bad_time = 0
    newest_stop = None

    for match in prog_pattern.finditer(xml_content):
        seen += 1
        if seen % 100000 == 0:
            print(f"  Processed {seen} programmes...")

        attrs = dict(attr_pattern.findall(match.group(1)))
        channel_idx = string_pool.get(attrs.get("channel"))
        if channel_idx is None:
            # Not in the channel list, so it can never be matched. (The old code
            # silently attributed these to channel index 0.)
            unknown_channel += 1
            continue

        start_dt = to_utc(attrs.get("start", ""))
        stop_dt = to_utc(attrs.get("stop", ""))
        if start_dt is None or stop_dt is None:
            bad_time += 1
            continue

        if stop_dt < window_start or start_dt > window_end:
            out_of_window += 1
            continue

        if newest_stop is None or stop_dt > newest_stop:
            newest_stop = stop_dt

        content = match.group(2)

        title_match = re.search(r"<title[^>]*>([^<]+)</title>", content)
        title = title_match.group(1) if title_match else ""

        subtitle_match = re.search(r"<sub-title[^>]*>([^<]+)</sub-title>", content)
        subtitle = subtitle_match.group(1) if subtitle_match else None

        desc_match = re.search(r"<desc[^>]*>([^<]+)</desc>", content)
        desc = desc_match.group(1) if desc_match else None
        desc = truncate_desc(desc)

        # Times are normalised to UTC; api/epg.js stamps them as +0000.
        prog = [channel_idx, start_dt.strftime("%Y%m%d%H%M%S"), stop_dt.strftime("%Y%m%d%H%M%S"), title]

        if subtitle:
            prog.append(subtitle)
        elif desc:
            prog.append(None)
            prog.append(desc)

        while prog and prog[-1] is None:
            prog.pop()

        programmes.append(prog)

    string_pool_array = [""] * len(string_pool)
    for s, idx in string_pool.items():
        string_pool_array[idx] = s

    epg = {"v": 2, "sp": string_pool_array, "c": channels, "p": programmes}
    stats = {
        "seen": seen,
        "kept": len(programmes),
        "out_of_window": out_of_window,
        "unknown_channel": unknown_channel,
        "bad_time": bad_time,
        "newest_stop": newest_stop,
    }
    return epg, stats


def shard_key(channel_id):
    """Shard name for a channel id: its country suffix ("Foo.pt" -> "pt").

    MUST stay identical to shardKey() in api/epg.js.
    """
    if "." not in channel_id:
        return "misc"
    suffix = re.sub(r"[^a-z0-9_]", "_", channel_id.rsplit(".", 1)[-1].lower())[:40]
    return suffix or "misc"


def _write_gz_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(path, "wt", encoding="utf-8", compresslevel=9) as f:
        json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)


def write_output(epg, out_dir):
    """Write the index and per-country programme shards. Returns {shard_key: count}."""
    out_dir = Path(out_dir)
    if out_dir.exists():
        shutil.rmtree(out_dir)  # never leave shards from an earlier run behind

    shards = {}
    pool = epg["sp"]
    for prog in epg["p"]:
        shards.setdefault(shard_key(pool[prog[0]]), []).append(prog)

    _write_gz_json(out_dir / "epg-index.json.gz", {"v": epg["v"], "sp": pool, "c": epg["c"]})
    for key, progs in shards.items():
        _write_gz_json(out_dir / "shards" / f"{key}.json.gz", {"p": progs})
    return {key: len(progs) for key, progs in shards.items()}


def check(stats, now):
    """Return a list of problems; empty means the result is safe to publish."""
    problems = []
    if stats["kept"] < MIN_PROGRAMMES:
        problems.append(f"only {stats['kept']} programmes in the window (need >= {MIN_PROGRAMMES})")
    newest = stats["newest_stop"]
    if newest is None or newest < now + timedelta(hours=MIN_FUTURE_COVERAGE_HOURS):
        problems.append(
            f"newest programme ends {newest} UTC, less than {MIN_FUTURE_COVERAGE_HOURS}h ahead of now "
            f"({now:%Y-%m-%d %H:%M} UTC) - the source feed looks stale"
        )
    return problems


def main():
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    epg, stats = convert(fetch_xml(), now)

    print(
        f"Programmes: {stats['seen']} in feed, {stats['kept']} kept, "
        f"{stats['out_of_window']} outside window, {stats['unknown_channel']} for unknown channels, "
        f"{stats['bad_time']} with unparseable times"
    )

    problems = check(stats, now)
    if problems:
        print("Refusing to write output:", file=sys.stderr)
        for p in problems:
            print(f"  - {p}", file=sys.stderr)
        sys.exit(1)

    print(f"Writing to {OUTPUT_DIR}/ ...")
    counts = write_output(epg, OUTPUT_DIR)
    files = sorted(OUTPUT_DIR.rglob("*.gz"))
    total_mb = sum(f.stat().st_size for f in files) / 1024 / 1024
    biggest = max(files, key=lambda f: f.stat().st_size)
    print(
        f"Done! {len(counts)} shards + index, {total_mb:.1f} MB total; "
        f"largest file {biggest.name} ({biggest.stat().st_size / 1024 / 1024:.1f} MB)"
    )


if __name__ == "__main__":
    main()
