#!/usr/bin/env python3
"""Bundle-shape gate — ui-rebuild UR5.2 (task 7.1).

Refuses a frontend build whose chunk count or Monaco chunk sizes have grown past
a recorded baseline.

Monaco is the heaviest thing in this bundle by a wide margin: `goToCommands`
1.4 MB, `views` 1.0 MB, `messageController` 868 kB, `editor.api` 837 kB, plus a
1.7 MB extension-host worker. UR5.2 forbids a *second* editor instance, and the
Overlay_Editor (task 7.1) is the first surface that could have introduced one by
accident. Three numbers are enough to see that happen:

* **the entry chunk** — the failure a reviewer is least likely to spot. Monaco
  reaches the browser through dynamic `import()`; make one of those static and
  the megabytes move *into* the entry chunk while the chunk **count goes down**.
  Watching only counts and lazy-chunk sizes would call that an improvement.
* **the chunk count** — a second editor stack, or a second copy of one, arrives
  as new files.
* **each named Monaco chunk** — the split staying where it is.

Deliberately not a vitest test: `make check` runs no build, so a test asserting
on `dist/` would either be skipped (green while asserting nothing) or fail on
every clean checkout. A missing `dist/` is an error here, not a pass.

Usage:
    python3 scripts/check_bundle.py                  # compare the real build
    python3 scripts/check_bundle.py --update         # re-record the baseline
    python3 scripts/check_bundle.py --dist /tmp/d --baseline /tmp/b.json
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_DIST = REPO_ROOT / "apps" / "frontend" / "dist"
DEFAULT_BASELINE = REPO_ROOT / "apps" / "frontend" / "bundle-baseline.json"

#: Chunk stems tracked by name. Vite appends a content hash (`views-Bk6wa7RY.js`),
#: so the stem before the last `-` is the identity that survives a rebuild.
MONACO_CHUNKS = (
    "goToCommands",
    "views",
    "messageController",
    "editor.api",
    "extension.api",
    "extensionHost.worker",
    "editor.worker",
)

#: Minifier output moves by a few bytes between runs on identical input, and the
#: app's own code legitimately grows. 2% is wide enough not to cry wolf and far
#: too narrow to hide a duplicated editor stack.
TOLERANCE = 0.02

_ENTRY = re.compile(r'<script[^>]+src="/?(assets/[^"]+\.js)"')
_HASHED = re.compile(r"^(?P<stem>.+)-[A-Za-z0-9_-]{8}\.js$")


def entry_chunk(dist: Path) -> Path:
    """The module the page actually loads, read from `index.html` rather than guessed."""
    html = (dist / "index.html").read_text(encoding="utf-8")
    match = _ENTRY.search(html)
    if match is None:
        raise SystemExit(f"❌ no module script found in {dist / 'index.html'}")
    return dist / match.group(1)


def stem_of(name: str) -> str:
    match = _HASHED.match(name)
    return match.group("stem") if match else name[:-3] if name.endswith(".js") else name


def measure(dist: Path) -> dict[str, object]:
    assets = dist / "assets"
    scripts = sorted(p for p in assets.glob("*.js"))
    sizes: dict[str, int] = {}
    for path in scripts:
        stem = stem_of(path.name)
        if stem in MONACO_CHUNKS:
            # Summed rather than assigned: a stem that splits into two files is
            # exactly the growth this gate is here to see.
            sizes[stem] = sizes.get(stem, 0) + path.stat().st_size
    return {
        "chunkCount": len(scripts),
        "entryBytes": entry_chunk(dist).stat().st_size,
        "monacoChunkBytes": dict(sorted(sizes.items())),
    }


def compare(baseline: dict[str, object], actual: dict[str, object]) -> list[str]:
    """Every way `actual` is worse than `baseline`, as sentences."""
    failures: list[str] = []

    # The mounted frontend now owns an explicit entry ceiling instead of a stale
    # whole-build snapshot. Retain the legacy shape for existing comparisons.
    if "entryMaxBytes" in baseline:
        limit = int(baseline["entryMaxBytes"])  # type: ignore[arg-type]
        size = int(actual["entryBytes"])  # type: ignore[arg-type]
        return [f"entry chunk grew beyond its budget: {size:,} > {limit:,} bytes"] if size > limit else []

    was_count = int(baseline["chunkCount"])  # type: ignore[arg-type]
    now_count = int(actual["chunkCount"])  # type: ignore[arg-type]
    if now_count > was_count:
        failures.append(f"chunk count grew: {was_count} → {now_count}")

    was_entry = int(baseline["entryBytes"])  # type: ignore[arg-type]
    now_entry = int(actual["entryBytes"])  # type: ignore[arg-type]
    if now_entry > round(was_entry * (1 + TOLERANCE)):
        failures.append(
            f"entry chunk grew: {was_entry:,} → {now_entry:,} bytes "
            f"(over the {TOLERANCE:.0%} allowance)"
        )

    was_chunks: dict[str, int] = dict(baseline["monacoChunkBytes"])  # type: ignore[arg-type]
    now_chunks: dict[str, int] = dict(actual["monacoChunkBytes"])  # type: ignore[arg-type]
    for stem, was in sorted(was_chunks.items()):
        now = now_chunks.get(stem)
        if now is None:
            # Not a size regression, but the baseline has stopped measuring
            # something. Silence here is how a stale baseline passes for ever.
            failures.append(f"{stem}: recorded in the baseline, absent from the build")
        elif now > round(was * (1 + TOLERANCE)):
            failures.append(f"{stem} grew: {was:,} → {now:,} bytes")
    for stem in sorted(set(now_chunks) - set(was_chunks)):
        failures.append(f"{stem}: in the build, absent from the baseline")
    return failures


def run(dist: Path, baseline_path: Path, update: bool) -> int:
    if not (dist / "assets").is_dir():
        print(
            f"❌ no build to check at {dist}\n   run `pnpm --filter @zoc-studio/frontend build` first",
            file=sys.stderr,
        )
        return 2

    actual = measure(dist)

    if update:
        baseline_path.write_text(json.dumps(actual, indent=2) + "\n", encoding="utf-8")
        # `--baseline` can point anywhere (the tests record into a tmpdir), so the
        # tidy relative form is an optimisation, not an assumption.
        shown = (
            baseline_path.relative_to(REPO_ROOT)
            if baseline_path.is_relative_to(REPO_ROOT)
            else baseline_path
        )
        print(f"✅ baseline re-recorded at {shown}")
        print(json.dumps(actual, indent=2))
        return 0

    if not baseline_path.is_file():
        print(f"❌ no baseline at {baseline_path}; run with --update", file=sys.stderr)
        return 2
    baseline = json.loads(baseline_path.read_text(encoding="utf-8"))

    failures = compare(baseline, actual)
    if "entryMaxBytes" in baseline:
        stems = {stem_of(path.name) for path in (dist / "assets").glob("*.js")}
        failures.extend(
            f"required lazy module has no separate chunk: {name}"
            for name in baseline.get("lazyChunks", [])  # type: ignore[union-attr]
            if name not in stems
        )
    if failures:
        print("❌ bundle shape regressed (UR5.2)", file=sys.stderr)
        print(
            "   Monaco is the heaviest thing in the bundle and the editor is mounted once.\n"
            "   If the growth is intended, re-record with --update and say why in the commit.",
            file=sys.stderr,
        )
        for failure in failures:
            print(f"  {failure}", file=sys.stderr)
        return 1

    monaco_total = sum(dict(actual["monacoChunkBytes"]).values())  # type: ignore[arg-type]
    print(
        f"✅ bundle shape held: {actual['chunkCount']} chunks, "
        f"entry {int(actual['entryBytes']):,} B, Monaco {monaco_total:,} B"
    )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, default=DEFAULT_DIST)
    parser.add_argument("--baseline", type=Path, default=DEFAULT_BASELINE)
    parser.add_argument("--update", action="store_true", help="re-record the baseline")
    args = parser.parse_args()
    return run(args.dist.resolve(), args.baseline.resolve(), args.update)


if __name__ == "__main__":
    sys.exit(main())
