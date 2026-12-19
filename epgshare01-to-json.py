#!/usr/bin/env python3
"""Convert the EPGShare01 XMLTV feed into a compact, trimmed epg.json.gz.

Only a rolling window of programmes is kept (see KEEP_PAST_HOURS / KEEP_FUTURE_DAYS)
because api/epg.js only ever serves "now -> now + daysFuture". Keeping months of
history made the file huge and pushed the Vercel function past its memory limit.

The script exits non-zero *without writing anything* if the result looks stale or
empty, so a scheduled run can never publish an EPG that has no upcoming programmes.
"""
import gzip
import json
import re
import sys
from datetime import datetime, timedelta, timezone

import requests

URL = "https://epgshare01.online/epgshare01/epg_ripper_ALL_SOURCES1.xml.gz"
OUTPUT = "epg.json.gz"

# Rolling window to keep. api/epg.js serves now -> now + 1 day, so this leaves margin.
KEEP_PAST_HOURS = 24
KEEP_FUTURE_DAYS = 3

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
    window_end = now + timedelta(days=KEEP_FUTURE_DAYS)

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

    epg = {"v": 1, "sp": string_pool_array, "c": channels, "p": programmes}
    stats = {
        "seen": seen,
        "kept": len(programmes),
        "out_of_window": out_of_window,
        "unknown_channel": unknown_channel,
        "bad_time": bad_time,
        "newest_stop": newest_stop,
    }
    return epg, stats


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

    print(f"Writing to {OUTPUT}...")
    with gzip.open(OUTPUT, "wt", encoding="utf-8") as f:
        json.dump(epg, f, separators=(",", ":"), ensure_ascii=False)

    print(f"Done! Output: {OUTPUT}")


if __name__ == "__main__":
    main()
