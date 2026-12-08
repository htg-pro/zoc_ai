"""Versioned legacy migration records remain bounded inert persistence contracts."""

from uuid import uuid4

import pytest
from pydantic import ValidationError
from shared_schema.persistence_contracts import (
    LegacyDiaryMigrationReport,
    LegacyDiaryMigrationRequest,
)


def test_migration_report_roundtrips_exact_wire_aliases() -> None:
    wire = {
        "schemaVersion": 1,
        "sessions": [{"sessionId": str(uuid4()), "outcome": "already-imported"}],
        "skippedRecords": 4,
        "conflictingRuns": ["legacy-run"],
    }
    report = LegacyDiaryMigrationReport.model_validate(wire)
    assert report.model_dump(mode="json", by_alias=True) == wire
    assert "runJournal" not in report.model_dump(by_alias=True)


@pytest.mark.parametrize("root", [1, True, "", "x" * 4097])
def test_migration_workspace_identity_is_strict_and_bounded(root: object) -> None:
    with pytest.raises(ValidationError):
        LegacyDiaryMigrationRequest.model_validate({"workspaceRoot": root})


@pytest.mark.parametrize("count", [True, "1", -1, 20_001])
def test_migration_counters_cannot_coerce_or_exceed_reader_bounds(count: object) -> None:
    with pytest.raises(ValidationError):
        LegacyDiaryMigrationReport.model_validate(
            {"sessions": [], "skippedRecords": count, "conflictingRuns": []}
        )


@pytest.mark.parametrize(
    "session",
    [
        {"sessionId": "not-a-session", "outcome": "created"},
        {"sessionId": str(uuid4()), "outcome": "running"},
        {"sessionId": str(uuid4()), "outcome": "created", "permission": "allow"},
    ],
)
def test_migration_rows_cannot_advertise_execution_or_permissions(session: object) -> None:
    with pytest.raises(ValidationError):
        LegacyDiaryMigrationReport.model_validate(
            {"sessions": [session], "skippedRecords": 0, "conflictingRuns": []}
        )
