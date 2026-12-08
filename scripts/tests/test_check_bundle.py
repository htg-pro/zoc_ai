"""Guard for the bundle-shape gate — ui-rebuild UR5.2 (task 7.1).

`check_bundle.py` is the half of UR5.2's guard that watches bytes (the other is
`apps/frontend/src/__tests__/monaco-single-stack.test.ts`, which watches
imports). A size gate is only worth having if it fails in both directions, so
each test here pins one:

* too loose and it never fires — a grown Monaco chunk, a new chunk, or the
  quiet case where a dynamic import turned static (entry grows, chunk count
  *falls*, and a count-only gate calls that an improvement);
* too tight and it fires on every build — minifier jitter and the app's own
  legitimate growth have to pass;
* and a missing `dist/` or baseline must be an *error*, because a gate that
  passes when it measured nothing is the one failure mode nobody notices.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))

import check_bundle  # noqa: E402

#: Two tracked Monaco stems plus one untracked chunk, so "tracked by name" is
#: itself under test: `vendor` growth is the app's business, not this gate's.
CHUNKS = {"views": 5_000, "editor.api": 4_000, "vendor": 2_000}
ENTRY = 1_000


def test_modern_entry_budget_and_required_lazy_chunks(tmp_path: Path) -> None:
    baseline = tmp_path / "modern.json"
    baseline.write_text(json.dumps({"entryMaxBytes": 1100, "lazyChunks": ["views"]}))
    assert check_bundle.run(_dist(tmp_path), baseline, update=False) == 0
    assert check_bundle.run(_dist(tmp_path, "too-big", entry=1101), baseline, update=False) == 1
    baseline.write_text(json.dumps({"entryMaxBytes": 1100, "lazyChunks": ["MissingPopup"]}))
    assert check_bundle.run(_dist(tmp_path, "missing"), baseline, update=False) == 1


def _dist(
    tmp_path: Path, name: str = "dist", *, entry: int = ENTRY, chunks: dict[str, int] | None = None
) -> Path:
    """A synthetic `dist/`: hashed asset names and an `index.html` that names the entry.

    `name` keeps the before and after builds in separate directories. Writing both
    into one would leave the first build's files behind, so a test that removes a
    chunk would silently still have it — the two tests below that turn on a chunk
    *disappearing* would then assert nothing.
    """
    dist = tmp_path / name
    assets = dist / "assets"
    assets.mkdir(parents=True, exist_ok=True)
    (dist / "index.html").write_text(
        '<!doctype html><html><head><script type="module" crossorigin '
        'src="/assets/index-A1b2C3d4.js"></script></head><body></body></html>',
        encoding="utf-8",
    )
    (assets / "index-A1b2C3d4.js").write_bytes(b"x" * entry)
    for stem, size in (CHUNKS if chunks is None else chunks).items():
        (assets / f"{stem}-Zz9Yy8Xx.js").write_bytes(b"x" * size)
    return dist


def _record(dist: Path, baseline: Path) -> None:
    assert check_bundle.run(dist, baseline, update=True) == 0


def test_the_same_build_twice_passes(tmp_path: Path) -> None:
    baseline = tmp_path / "baseline.json"
    _record(_dist(tmp_path), baseline)
    assert check_bundle.run(_dist(tmp_path, "after"), baseline, update=False) == 0


def test_jitter_and_app_growth_stay_under_the_allowance(tmp_path: Path) -> None:
    # The other direction from every test below: minified output moves a few
    # bytes between runs, and the app's own code grows. A gate that fails here
    # gets switched off within a week.
    baseline = tmp_path / "baseline.json"
    _record(_dist(tmp_path), baseline)
    grown = _dist(tmp_path, "after", entry=int(ENTRY * 1.01), chunks={**CHUNKS, "vendor": 20_000})
    assert check_bundle.run(grown, baseline, update=False) == 0


def test_a_grown_monaco_chunk_fails(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    baseline = tmp_path / "baseline.json"
    _record(_dist(tmp_path), baseline)
    fat = _dist(tmp_path, "after", chunks={**CHUNKS, "views": 6_000})
    assert check_bundle.run(fat, baseline, update=False) == 1
    assert "views grew" in capsys.readouterr().err


def test_a_second_stack_arriving_as_new_chunks_fails(tmp_path: Path) -> None:
    baseline = tmp_path / "baseline.json"
    _record(_dist(tmp_path), baseline)
    twice = _dist(tmp_path, "after", chunks={**CHUNKS, "views2": 5_000})
    assert check_bundle.run(twice, baseline, update=False) == 1


def test_a_split_stem_is_summed_not_overwritten(tmp_path: Path) -> None:
    # A duplicated stack can arrive as `views-A.js` + `views-B.js`, each of them
    # *smaller* than the baseline. Assigning per file instead of summing would
    # read that as a shrink.
    #
    # Asserted on `measure` rather than through `run`: two files where there was
    # one also grows the chunk count, so the end-to-end exit code fails either
    # way and would keep passing with the summing removed.
    baseline = tmp_path / "baseline.json"
    dist = _dist(tmp_path)
    _record(dist, baseline)
    (dist / "assets" / "views-Aa1Bb2Cc.js").write_bytes(b"x" * 3_000)
    assert dict(check_bundle.measure(dist)["monacoChunkBytes"])["views"] == 8_000  # type: ignore[arg-type]
    assert check_bundle.run(dist, baseline, update=False) == 1


def test_a_dynamic_import_gone_static_fails_even_as_the_count_drops(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    # The failure this gate exists for: megabytes move *into* the entry chunk and
    # one lazy chunk disappears. Fewer chunks, so a count-only gate applauds.
    baseline = tmp_path / "baseline.json"
    _record(_dist(tmp_path), baseline)
    inlined = _dist(
        tmp_path,
        "after",
        entry=ENTRY + 2_000,
        chunks={k: v for k, v in CHUNKS.items() if k != "vendor"},
    )
    assert check_bundle.run(inlined, baseline, update=False) == 1
    assert "entry chunk grew" in capsys.readouterr().err


def test_a_baseline_stem_vanishing_from_the_build_fails(tmp_path: Path) -> None:
    # Not a size regression — the baseline has stopped measuring something.
    # Silence here is how a stale baseline passes for ever.
    baseline = tmp_path / "baseline.json"
    _record(_dist(tmp_path), baseline)
    without = _dist(
        tmp_path, "after", chunks={k: v for k, v in CHUNKS.items() if k != "editor.api"}
    )
    assert check_bundle.run(without, baseline, update=False) == 1


def test_no_build_is_an_error_not_a_pass(tmp_path: Path) -> None:
    baseline = tmp_path / "baseline.json"
    _record(_dist(tmp_path), baseline)
    assert check_bundle.run(tmp_path / "nowhere", baseline, update=False) == 2


def test_no_baseline_is_an_error_not_a_pass(tmp_path: Path) -> None:
    assert check_bundle.run(_dist(tmp_path), tmp_path / "absent.json", update=False) == 2


def test_the_content_hash_is_not_part_of_the_identity() -> None:
    # Every stem below is one Vite rebuild away from a different hash; a stem
    # that changed with it would make the baseline unmatchable, and `compare`
    # would report the whole set as new *and* missing on every run.
    assert check_bundle.stem_of("views-Bk6wa7RY.js") == "views"
    assert check_bundle.stem_of("editor.api-Bk6wa7RY.js") == "editor.api"
    assert check_bundle.stem_of("extensionHost.worker-A1b2C3d4.js") == "extensionHost.worker"
    # Unhashed names are left alone rather than truncated to a false stem.
    assert check_bundle.stem_of("editor.worker.js") == "editor.worker"


def test_the_entry_is_read_from_the_page_not_guessed(tmp_path: Path) -> None:
    # `assets/` holds ~50 scripts and only one of them is the entry. Guessing it
    # (first alphabetically, largest, `index-*`) is how the number silently
    # becomes a different chunk's size after a rename.
    dist = _dist(tmp_path)
    assert check_bundle.entry_chunk(dist).name == "index-A1b2C3d4.js"
    (dist / "index.html").write_text("<html><body>no script</body></html>", encoding="utf-8")
    with pytest.raises(SystemExit):
        check_bundle.entry_chunk(dist)


def test_the_recorded_baseline_is_the_shape_the_gate_reads(tmp_path: Path) -> None:
    # `--update` and the comparison have to agree on the file's shape, or a
    # re-record leaves the gate reading keys that are no longer there.
    baseline = tmp_path / "baseline.json"
    _record(_dist(tmp_path), baseline)
    recorded = json.loads(baseline.read_text(encoding="utf-8"))
    assert recorded["chunkCount"] == len(CHUNKS) + 1
    assert recorded["entryBytes"] == ENTRY
    assert recorded["monacoChunkBytes"] == {"editor.api": 4_000, "views": 5_000}
