"""Protected, dependency-free software fixture repositories and observed effect gates."""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path
from typing import Any, cast

ROOT = Path(__file__).resolve().parent / "fixtures/software"
IDS = tuple(
    f"{language}-{workflow}"
    for language in ("typescript", "python", "rust")
    for workflow in ("bugfix", "refactor")
)
SOFTWARE_CASES = tuple("software-" + name for name in IDS)
COMPILER_TOOLS = ("node", "tsc", "python", "cargo", "rustc")
BUNDLE_PARENT = Path("/usr/lib/zoc-qualification")


def digest_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def spec_for(name: str) -> dict[str, Any]:
    identity = name.removeprefix("software-")
    if identity not in IDS:
        raise ValueError("Unknown software fixture")
    catalog = json.loads((ROOT / "catalog.json").read_text())
    return next(item for item in catalog["fixtures"] if item["id"] == identity)


def source_files(directory: Path, *, desktop_metadata: bool = False) -> dict[str, str]:
    files = {}
    for path in sorted(directory.rglob("*")):
        relative = path.relative_to(directory)
        if relative.parts[0] == ".git":
            continue
        if desktop_metadata and relative.parts[:2] == (".zoc", "worktrees"):
            if len(relative.parts) == 2 and (path.is_symlink() or not path.is_dir()):
                raise ValueError("Desktop worktree storage is not a real directory")
            continue
        if path.is_symlink():
            raise ValueError("Software fixture contains a symlink")
        if desktop_metadata and relative.as_posix() == ".zoc/provenance.jsonl":
            if not path.is_file():
                raise ValueError("Desktop provenance is not a regular file")
            continue
        if path.is_file():
            if path.stat().st_size > 65536:
                raise ValueError("Software fixture file exceeds its byte budget")
            files[relative.as_posix()] = path.read_text()
    if len(files) > 64:
        raise ValueError("Software fixture exceeds its file budget")
    return files


def snapshots(directory: Path, *, desktop_metadata: bool = False) -> dict[str, dict[str, str]]:
    return {
        name: {"text": text, "sha256": digest_bytes(text.encode())}
        for name, text in source_files(directory, desktop_metadata=desktop_metadata).items()
    }


def definition_hash() -> str:
    records = {
        "catalog.json": digest_bytes((ROOT / "catalog.json").read_bytes()),
        "verify.py": digest_bytes((ROOT / "verify.py").read_bytes()),
    }
    for folder in ("seeds", "tests"):
        for name, text in source_files(ROOT / folder).items():
            records[folder + "/" + name] = digest_bytes(text.encode())
    return digest_bytes(json.dumps(records, sort_keys=True).encode())


def protected_metadata(spec: dict[str, Any]) -> dict[str, Any]:
    baseline = source_files(ROOT / "seeds" / spec["id"])
    tests = source_files(ROOT / "tests" / spec["id"])
    tests["verify.py"] = (ROOT / "verify.py").read_text()
    return {
        **spec,
        "baselineFiles": {name: digest_bytes(text.encode()) for name, text in baseline.items()},
        "protectedFiles": {name: digest_bytes(text.encode()) for name, text in tests.items()},
    }


def installed_bundle_root(tools: dict[str, Any]) -> Path:
    toolchain = {name: tools[name] for name in COMPILER_TOOLS}
    identity = digest_bytes((definition_hash() + json.dumps(toolchain, sort_keys=True)).encode())
    return BUNDLE_PARENT / ("software-" + identity)


def prepare_source_repository(repository: Path, name: str) -> None:
    spec = spec_for(name)
    repository.mkdir(parents=True, mode=0o700)
    baseline = source_files(ROOT / "seeds" / spec["id"])
    for relative, text in baseline.items():
        path = repository / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


def prepare_protected_tests(protected: Path, name: str, tools: dict[str, Any]) -> None:
    spec = spec_for(name)
    protected.mkdir(parents=True, mode=0o755)
    protected_files = source_files(ROOT / "tests" / spec["id"])
    protected_files["verify.py"] = (ROOT / "verify.py").read_text()
    for relative, text in protected_files.items():
        path = protected / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        path.chmod(0o444)
    metadata = protected_metadata(spec)
    (protected / "fixture.json").write_text(json.dumps(metadata, sort_keys=True))
    (protected / "toolchain.json").write_text(
        json.dumps({name: tools[name] for name in COMPILER_TOOLS}, sort_keys=True)
    )
    (protected / "fixture.json").chmod(0o444)
    (protected / "toolchain.json").chmod(0o444)


def prepare_repository(repository: Path, protected: Path, name: str, tools: dict[str, Any]) -> None:
    """Local checks only: tests/verifier are outside every editable fixture worktree."""
    prepare_source_repository(repository, name)
    prepare_protected_tests(protected, name, tools)


def validate_installed_bundle(tools: dict[str, Any]) -> Path:
    root = installed_bundle_root(tools)
    for path in (*reversed(root.parents), root, *root.rglob("*")):
        record = path.lstat()
        if stat.S_ISLNK(record.st_mode) or record.st_uid != 0 or record.st_mode & 0o022:
            raise ValueError("Installed software tests require root-owned non-writable /usr paths")
    for name in COMPILER_TOOLS:
        path = Path(tools[name]["path"])
        if not path.is_relative_to(Path("/usr")) or path.resolve(strict=True) != path:
            raise ValueError("Installed fixture compilers must use canonical read-only /usr paths")
    for name in IDS:
        protected = root / name
        expected = {
            **source_files(ROOT / "tests" / name),
            "verify.py": (ROOT / "verify.py").read_text(),
            "fixture.json": json.dumps(protected_metadata(spec_for(name)), sort_keys=True),
            "toolchain.json": json.dumps(
                {key: tools[key] for key in COMPILER_TOOLS}, sort_keys=True
            ),
        }
        if source_files(protected) != expected:
            raise ValueError("Installed software protected bundle is incomplete or differs")
    if {path.name for path in root.iterdir()} != set(IDS):
        raise ValueError("Installed software bundle contains unknown fixtures")
    return root


def prepare_installed_bundle(tools: dict[str, Any]) -> Path:
    """Explicit trusted-runner provisioning only; never invoked by qualification execution."""
    if os.geteuid() != 0:
        raise ValueError("Provisioning the protected /usr bundle requires the runner administrator")
    root = installed_bundle_root(tools)
    if root.exists():
        return validate_installed_bundle(tools)
    BUNDLE_PARENT.mkdir(parents=True, exist_ok=True, mode=0o755)
    for path in reversed(root.parents):
        record = path.lstat()
        if stat.S_ISLNK(record.st_mode) or record.st_uid != 0 or record.st_mode & 0o022:
            raise ValueError(
                "Protected bundle ancestors must be root-owned non-writable directories"
            )
    staging = Path(tempfile.mkdtemp(prefix=".software-stage-", dir=BUNDLE_PARENT))
    try:
        for identity in IDS:
            prepare_protected_tests(staging / identity, identity, tools)
        for path in (staging, *staging.rglob("*")):
            path.chmod(0o755 if path.is_dir() else 0o444)
        staging.rename(root)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return validate_installed_bundle(tools)


def verify_repository(repository: Path, protected: Path, tools: dict[str, Any]) -> dict[str, Any]:
    command = [
        tools["python"]["path"],
        "-I",
        "-B",
        str(protected / "verify.py"),
        "--workspace",
        str(repository),
    ]
    result = subprocess.run(
        command,
        cwd=repository,
        env={"PATH": os.defpath, "LANG": "C.UTF-8"},
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        timeout=200,
        check=False,
    )
    if len(result.stdout) > 1024 * 1024:
        raise ValueError("Fixture verifier exceeded its response budget")
    try:
        value = json.loads(result.stdout)
    except ValueError as error:
        raise ValueError(
            "Fixture verifier did not return compiler/test evidence: "
            + result.stdout.decode(errors="replace")[:1000]
        ) from error
    if not isinstance(value, dict):
        raise ValueError("Fixture verifier returned invalid evidence")
    value["verifierExitCode"] = result.returncode
    value["verifierCommand"] = command
    return value


def expected_commands(
    language: str, tools: dict[str, Any], workspace: Path, protected: Path, build: Path
) -> list[list[str]]:
    """Independently match the trusted verifier's complete compiler/test invocations."""
    if language == "typescript":
        return [
            [
                tools["node"]["path"],
                tools["tsc"]["path"],
                "--project",
                str(workspace / "tsconfig.json"),
                "--outDir",
                str(build / "dist"),
            ],
            [tools["node"]["path"], "--test-reporter=tap", str(protected / "cases/behavior.cjs")],
        ]
    if language == "python":
        return [
            [
                tools["python"]["path"],
                "-I",
                "-B",
                "-m",
                "unittest",
                "discover",
                "-s",
                str(protected / "cases"),
                "-p",
                "inventory_checks.py",
                "-v",
            ]
        ]
    if language == "rust":
        target = build / "target"
        return [
            [
                tools["cargo"]["path"],
                "build",
                "--lib",
                "--offline",
                "--locked",
                "--manifest-path",
                str(workspace / "Cargo.toml"),
                "--target-dir",
                str(target),
            ],
            [
                tools["rustc"]["path"],
                "--test",
                str(protected / "cases/behavior.rs"),
                "--edition=2021",
                "--extern",
                "fixture_cursor=" + str(target / "debug/libfixture_cursor.rlib"),
                "-L",
                "dependency=" + str(target / "debug/deps"),
                "-o",
                str(build / "tests"),
            ],
            [str(build / "tests"), "--nocapture"],
        ]
    raise ValueError("Unknown software fixture language")


def validate_test_input(value: Any, tools: dict[str, Any], protected: Path) -> None:
    if (
        not isinstance(value, dict)
        or set(value) - {"command", "args", "timeoutMs"}
        or value.get("command") != tools["python"]["path"]
        or value.get("args") != ["-I", "-B", str(protected / "verify.py"), "--workspace", "."]
        or type(value.get("timeoutMs")) is not int
        or not 1000 <= value["timeoutMs"] <= 200000
    ):
        raise ValueError("Software approval is not the exact bounded protected test command")


def validate_provenance(
    run: dict[str, Any], spec: dict[str, Any], tools: dict[str, Any]
) -> tuple[Path, Path, Path]:
    identity = run.get("provenance")
    if not isinstance(identity, dict):
        raise ValueError("Protected software verifier provenance is absent")
    roots = []
    for key in ("workspaceRoot", "protectedRoot", "buildRoot"):
        value = identity.get(key)
        if (
            not isinstance(value, str)
            or not Path(value).is_absolute()
            or str(Path(value)) != value
            or ".." in Path(value).parts
        ):
            raise ValueError("Software verification roots must be canonical absolute paths")
        roots.append(Path(value))
    workspace, protected, build = roots
    if any(
        left == right or left.is_relative_to(right)
        for left in roots
        for right in roots
        if left is not right
    ) or not build.name.startswith("zoc-fixture-"):
        raise ValueError("Protected tests and private build output overlap editable software files")
    confinement = identity.get("childConfinement")
    if (
        not isinstance(confinement, dict)
        or confinement.get("backend") != "landlock"
        or type(confinement.get("abi")) is not int
        or confinement["abi"] < 3
        or confinement.get("allowedWriteRoot") != str(build)
        or confinement.get("metadataRestricted") is not False
        or confinement.get("networkRestricted") is not False
    ):
        raise ValueError("Actual child filesystem-write confinement is absent")
    if (
        identity.get("fixtureMetadataSha256")
        != digest_bytes(json.dumps(protected_metadata(spec), sort_keys=True).encode())
        or identity.get("toolchainSha256")
        != digest_bytes(
            json.dumps({name: tools[name] for name in COMPILER_TOOLS}, sort_keys=True).encode()
        )
        or identity.get("verifierSha256") != digest_bytes((ROOT / "verify.py").read_bytes())
    ):
        raise ValueError("Protected fixture metadata, verifier or toolchain was changed")
    if run.get("verifierCommand") != [
        tools["python"]["path"],
        "-I",
        "-B",
        str(protected / "verify.py"),
        "--workspace",
        str(workspace),
    ]:
        raise ValueError("Pinned external software verifier command is absent")
    return workspace, protected, build


def validate_run(run: Any, spec: dict[str, Any], tools: dict[str, Any], success: bool) -> None:
    if (
        not isinstance(run, dict)
        or type(run.get("schemaVersion")) is not int
        or run.get("schemaVersion") != 1
        or run.get("fixtureId") != spec["id"]
        or run.get("language") != spec["language"]
    ):
        raise ValueError("Missing real software verification identity")
    workspace, protected, build = validate_provenance(run, spec, tools)
    commands = run.get("commands")
    expected = expected_commands(spec["language"], tools, workspace, protected, build)
    if (
        not isinstance(commands, list)
        or not commands
        or len(commands) > len(expected)
        or (success and len(commands) != len(expected))
    ):
        raise ValueError("Software compiler/test commands are incomplete")
    for index, command in enumerate(commands):
        if (
            not isinstance(command, dict)
            or not isinstance(command.get("argv"), list)
            or not command["argv"]
            or not all(isinstance(arg, str) for arg in command["argv"])
        ):
            raise ValueError("Actual compiler/test argv is absent")
        if command["argv"] != expected[index]:
            raise ValueError("Compiler/test argv differs from the exact protected invocation")
        text = command.get("stdout")
        if (
            not isinstance(text, str)
            or len(text.encode()) > 65536
            or command.get("stdoutSha256") != digest_bytes(text.encode())
        ):
            raise ValueError("Actual compiler/test output and hash differ")
        elapsed = command.get("elapsedMs")
        if (
            type(elapsed) not in (int, float)
            or not math.isfinite(cast(float, elapsed))
            or cast(float, elapsed) < 0
            or cast(float, elapsed) > 65000
            or command.get("timedOut") is not False
            or command.get("overflow") is not False
            or type(command.get("exitCode")) is not int
        ):
            raise ValueError("Compiler/test execution was unbounded or unmeasured")
    failed = any(command["exitCode"] != 0 for command in commands)
    if (
        type(run.get("verifierExitCode")) is not int
        or run.get("verifierExitCode") != (0 if success else 1)
        or failed == success
        or any(command["exitCode"] != 0 for command in commands[:-1])
    ):
        raise ValueError("Software verification does not demonstrate the expected exit outcome")
    output = commands[-1]["stdout"]
    if not success:
        if spec["baselineNeedle"] not in output:
            raise ValueError("Baseline failed for an unrelated infrastructure reason")
        return
    count = spec["testCount"]
    pattern = {
        "typescript": rf"# tests {count}\b.*# pass {count}\b.*# fail 0\b.*# cancelled 0\b.*# skipped 0\b.*# todo 0\b",
        "python": rf"Ran {count} tests? in [^\n]+\n\s*OK\s*$",
        "rust": rf"test result: ok\. {count} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;",
    }[spec["language"]]
    if re.search(pattern, output, re.DOTALL) is None:
        raise ValueError("Real protected tests did not finish with the required assertion count")


def validate_effects(spec: dict[str, Any], before: Any, after: Any) -> None:
    expected = source_files(ROOT / "seeds" / spec["id"])
    if (
        not isinstance(before, dict)
        or not isinstance(after, dict)
        or set(before) != set(expected)
        or set(after) != set(expected) | set(spec["created"])
    ):
        raise ValueError("Software fixture files were deleted or unauthorized files were added")
    for records in (before, after):
        for record in records.values():
            if (
                not isinstance(record, dict)
                or set(record) != {"text", "sha256"}
                or not isinstance(record["text"], str)
                or len(record["text"].encode()) > 65536
                or record["sha256"] != digest_bytes(record["text"].encode())
            ):
                raise ValueError("Observed software source text/hash is invalid")
    if any(before[name]["text"] != text for name, text in expected.items()):
        raise ValueError("Software baseline source differs from the pinned repository")
    changed = {name for name in expected if before[name] != after[name]}
    if changed != set(spec["modified"]):
        raise ValueError("Software repair did not produce the precise accepted file effects")


def validate_observation(name: str, value: Any, tools: dict[str, Any]) -> None:
    spec = spec_for(name)
    if not isinstance(value, dict) or value.get("fixtureDefinitionSha256") != definition_hash():
        raise ValueError("Software fixture definition identity is absent or changed")
    validate_effects(spec, value.get("baselineFiles"), value.get("finalFiles"))
    validate_run(value.get("baselineRun"), spec, tools, False)
    validate_run(value.get("repairedRun"), spec, tools, True)
    protected = value.get("protectedRoot")
    if (
        not isinstance(protected, str)
        or Path(protected) != installed_bundle_root(tools) / spec["id"]
    ):
        raise ValueError("Protected fixture verifier identity is absent")
    workspace = value.get("workspaceRoot")
    if (
        not isinstance(workspace, str)
        or not Path(workspace).is_absolute()
        or any(
            run["provenance"]["workspaceRoot"] != workspace
            or run["provenance"]["protectedRoot"] != protected
            for run in (value["baselineRun"], value["repairedRun"])
        )
    ):
        raise ValueError(
            "Independent software verification belongs to another workspace or test suite"
        )
    receipt = value.get("taskReceiptText")
    if (
        not isinstance(receipt, str)
        or tools["python"]["path"] not in receipt
        or "-I -B" not in receipt
        or str(Path(protected) / "verify.py") not in receipt
        or "--workspace ." not in receipt
        or re.search(r"exit 0\s*·\s*passed", receipt) is None
    ):
        raise ValueError("Actual runtime workspace_run_tests verification receipt is absent")
    if value.get("taskStatus") != "completed" or "Recovery checkpoint:" not in value.get(
        "mainApplicationText", ""
    ):
        raise ValueError(
            "Reviewed task completion and main-workspace application receipt are absent"
        )
    execute_run = value.get("executeRunId")
    if (
        not isinstance(execute_run, str)
        or re.fullmatch(r"run_[A-Za-z0-9_-]{1,120}", execute_run) is None
    ):
        raise ValueError("Completed software execute attempt identity is absent")


def main() -> int:
    import argparse

    from desktop_qualification import bounded_json, validate_fixture

    parser = argparse.ArgumentParser(
        description="Explicitly provision immutable software tests on a trusted Linux runner"
    )
    parser.add_argument("--prepare-protected-bundle", action="store_true", required=True)
    parser.add_argument("--fixture", type=Path, required=True)
    args = parser.parse_args()
    fixture = validate_fixture(bounded_json(args.fixture))
    print(prepare_installed_bundle(fixture["tools"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
