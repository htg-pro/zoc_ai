"""Preview-bound native search mutations; generated for the mounted UI."""
from pydantic import BaseModel, ConfigDict, Field


class SearchContract(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ReplacementMatch(SearchContract):
    id: str
    line: int = Field(ge=1)
    column: int = Field(ge=1, description="One-based Unicode scalar column")
    start: int = Field(ge=0, description="UTF-8 byte offset in the original file")
    end: int = Field(ge=0)
    before: str
    after: str


class ReplacementFile(SearchContract):
    file: str
    base_hash: str
    matches: list[ReplacementMatch]


class WorkspaceReplacePreview(SearchContract):
    workspace_root: str
    proposal_id: str
    files: list[ReplacementFile]
    total: int = Field(ge=0)


class WorkspaceReplaceReceipt(SearchContract):
    proposal_id: str
    checkpoint_id: str
    applied_paths: list[str]
    replacements: int = Field(ge=0)


__all__ = ["ReplacementFile", "ReplacementMatch", "SearchContract", "WorkspaceReplacePreview", "WorkspaceReplaceReceipt"]
