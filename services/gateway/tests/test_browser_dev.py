"""Real ASGI coverage of browser FS compatibility and local admission boundaries."""

from __future__ import annotations

import os

import httpx
import pytest
from zocai_gateway import dev_fs
from zocai_gateway.app import create_app
from zocai_gateway.dev_app import create_dev_app, resolve_dev_workspace
from zocai_gateway.settings import GatewaySettings


def client_for(app, *, address="127.0.0.1", headers=None):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, client=(address, 12345)),
        base_url="http://127.0.0.1:3001",
        headers=headers,
    )


@pytest.fixture
def browser_app(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    return create_dev_app(root, drive=False, lazy_index=True), root


@pytest.mark.asyncio
async def test_filesystem_wire_matches_browser_bridge(browser_app):
    app, root = browser_app
    async with client_for(app, headers={"Origin": "http://127.0.0.1:1420"}) as client:
        workspace = await client.get("/api/workspace")
        assert workspace.json() == {"root": str(root)}
        created = await client.post("/api/fs/create", json={"path": "notes/hello.txt"})
        assert created.json() == {"ok": True, "path": str(root / "notes/hello.txt")}
        written = await client.post(
            "/api/fs/write", json={"path": str(root / "notes/hello.txt"), "content": "hello\n世界"}
        )
        assert written.status_code == 200
        assert (await client.get("/api/fs/read", params={"path": "notes/hello.txt"})).json() == {
            "content": "hello\n世界"
        }
        # Create is idempotent and must not truncate an existing editor document.
        assert (
            await client.post("/api/fs/create", json={"path": "notes/hello.txt"})
        ).status_code == 200
        assert (root / "notes/hello.txt").read_text() == "hello\n世界"
        info = (await client.get("/api/fs/stat", params={"path": "notes/hello.txt"})).json()
        assert info["exists"] and info["is_file"] and not info["is_dir"]
        assert info["size"] == len("hello\n世界".encode()) and info["modified_ms"] > 0
        assert (await client.get("/api/fs/stat", params={"path": "missing/absent"})).json() == {
            "exists": False,
            "is_dir": False,
            "is_file": False,
            "size": 0,
            "modified_ms": None,
        }
        directory = await client.post("/api/fs/mkdir", json={"path": "other/deep"})
        assert directory.json()["path"] == str(root / "other/deep")
        tree = (await client.get("/api/fs/list", params={"path": str(root), "depth": 4})).json()
        notes = next(node for node in tree if node["name"] == "notes")
        assert notes["kind"] == "dir"
        assert notes["children"] == [
            {
                "name": "hello.txt",
                "path": str(root / "notes/hello.txt"),
                "kind": "file",
                "children": None,
            }
        ]
        renamed = await client.post(
            "/api/fs/rename", json={"from": "notes/hello.txt", "to": "notes/new.txt"}
        )
        assert renamed.json()["path"] == str(root / "notes/new.txt")
        moved = await client.post(
            "/api/fs/move", json={"from": "notes/new.txt", "to": "other/deep/new.txt"}
        )
        assert moved.json()["path"] == str(root / "other/deep/new.txt")
        duplicated = await client.post("/api/fs/duplicate", json={"path": "other/deep/new.txt"})
        assert duplicated.json()["path"] == str(root / "other/deep/new copy.txt")
        assert (root / "other/deep/new copy.txt").read_text() == "hello\n世界"
        assert (await client.post("/api/fs/duplicate", json={"path": "other/deep/new.txt"})).json()[
            "path"
        ] == str(root / "other/deep/new copy 2.txt")
        assert (await client.post("/api/fs/duplicate", json={"path": "other"})).status_code == 200
        assert (root / "other copy/deep/new.txt").is_file()
        assert (await client.delete("/api/fs/delete", params={"path": "other copy"})).json() == {
            "ok": True
        }
        assert not (root / "other copy").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation",
    ["list", "read", "stat", "write", "create", "mkdir", "rename", "move", "delete", "duplicate"],
)
async def test_outside_and_prefix_sibling_paths_are_refused(browser_app, operation):
    app, root = browser_app
    sibling = root.parent / "workspace-sibling"
    sibling.mkdir()
    outside = sibling / "private.txt"
    outside.write_text("untouched")
    async with client_for(app) as client:
        for raw in (
            str(outside),
            "../workspace-sibling/private.txt",
            str(root / ".." / "workspace-sibling/private.txt"),
        ):
            if operation in {"list", "read", "stat"}:
                response = await client.get(f"/api/fs/{operation}", params={"path": raw})
            elif operation == "delete":
                response = await client.delete("/api/fs/delete", params={"path": raw})
            else:
                body = (
                    {"from": raw, "to": "new.txt"}
                    if operation in {"rename", "move"}
                    else {"path": raw}
                )
                response = await client.post(f"/api/fs/{operation}", json=body)
            assert response.status_code == 403, (operation, raw, response.text)
    assert outside.read_text() == "untouched"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation", ["write", "create", "mkdir", "rename", "move", "delete", "duplicate"]
)
async def test_workspace_root_cannot_be_mutated(browser_app, operation):
    app, root = browser_app
    async with client_for(app) as client:
        for raw in (str(root), "."):
            if operation == "delete":
                response = await client.delete("/api/fs/delete", params={"path": raw})
            else:
                body = (
                    {"from": raw, "to": "elsewhere"}
                    if operation in {"rename", "move"}
                    else {"path": raw}
                )
                response = await client.post(f"/api/fs/{operation}", json=body)
            assert response.status_code == 403
        if operation in {"rename", "move"}:
            (root / "keep.txt").write_text("keep")
            response = await client.post(
                f"/api/fs/{operation}", json={"from": "keep.txt", "to": str(root)}
            )
            assert response.status_code == 403
    assert root.is_dir()


@pytest.mark.asyncio
async def test_symlinks_are_refused_for_reads_writes_and_recursive_mutations(browser_app):
    app, root = browser_app
    outside = root.parent / "outside"
    outside.mkdir()
    (outside / "private.txt").write_text("private")
    (root / "link").symlink_to(outside, target_is_directory=True)
    (root / "file-link").symlink_to(outside / "private.txt")
    (root / "dangling").symlink_to(outside / "not-yet-created")
    (root / "local.txt").write_text("local")
    (root / "internal-link").symlink_to(root / "local.txt")
    (root / "tree").mkdir()
    (root / "tree/link").symlink_to(outside, target_is_directory=True)
    async with client_for(app) as client:
        for raw in ("link/private.txt", "file-link", "dangling", "internal-link"):
            for operation in ("read", "stat"):
                assert (
                    await client.get(f"/api/fs/{operation}", params={"path": raw})
                ).status_code == 403
            for operation in ("write", "create", "mkdir", "duplicate"):
                assert (
                    await client.post(f"/api/fs/{operation}", json={"path": raw})
                ).status_code == 403
            assert (await client.delete("/api/fs/delete", params={"path": raw})).status_code == 403
            assert (
                await client.post("/api/fs/move", json={"from": "local.txt", "to": raw})
            ).status_code == 403
            assert (
                await client.post("/api/fs/rename", json={"from": raw, "to": "renamed"})
            ).status_code == 403
        for operation in ("duplicate", "delete", "move"):
            if operation == "delete":
                response = await client.delete("/api/fs/delete", params={"path": "tree"})
            else:
                body = (
                    {"from": "tree", "to": "tree-moved"}
                    if operation == "move"
                    else {"path": "tree"}
                )
                response = await client.post(f"/api/fs/{operation}", json=body)
            assert response.status_code == 403
        tree = (await client.get("/api/fs/list", params={"path": str(root)})).json()
        assert not any(
            node["name"] in {"link", "file-link", "dangling", "internal-link"} for node in tree
        )
    assert (outside / "private.txt").read_text() == "private"
    assert not (outside / "not-yet-created").exists()
    assert (root / "tree/link").is_symlink()


@pytest.mark.asyncio
async def test_parent_swapped_to_symlink_after_validation_cannot_redirect_write(
    browser_app, monkeypatch
):
    app, root = browser_app
    (root / "parent").mkdir()
    outside = root.parent / "outside"
    outside.mkdir()
    original = dev_fs.DevFilesystem.checked_path

    def swap_parent(self, raw, **kwargs):
        result = original(self, raw, **kwargs)
        (root / "parent").rename(root / "original-parent")
        (root / "parent").symlink_to(outside, target_is_directory=True)
        return result

    monkeypatch.setattr(dev_fs.DevFilesystem, "checked_path", swap_parent)
    async with client_for(app) as client:
        response = await client.post(
            "/api/fs/write", json={"path": "parent/escape.txt", "content": "no"}
        )
        assert response.status_code in {400, 403}
    assert not (outside / "escape.txt").exists()


@pytest.mark.asyncio
async def test_destination_confinement_and_no_overwrite(browser_app):
    app, root = browser_app
    (root / "source.txt").write_text("source")
    (root / "keep.txt").write_text("keep")
    outside = root.parent / "outside.txt"
    outside.write_text("outside")
    async with client_for(app) as client:
        for operation in ("rename", "move"):
            response = await client.post(
                f"/api/fs/{operation}", json={"from": "source.txt", "to": str(outside)}
            )
            assert response.status_code == 403
            response = await client.post(
                f"/api/fs/{operation}", json={"from": "source.txt", "to": "keep.txt"}
            )
            assert response.status_code == 409
    assert (root / "source.txt").read_text() == "source"
    assert (root / "keep.txt").read_text() == "keep"
    assert outside.read_text() == "outside"


@pytest.mark.asyncio
async def test_streamed_request_body_is_bounded_before_json_parsing(browser_app):
    app, root = browser_app

    async def oversized_body():
        yield b"x" * dev_fs.MAX_BODY_BYTES
        yield b"x"

    async with client_for(app) as client:
        response = await client.post(
            "/api/fs/write", content=oversized_body(), headers={"Content-Type": "application/json"}
        )
        assert response.status_code == 413
    assert not (root / "x").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "headers,address",
    [
        ({"Origin": "https://evil.example"}, "127.0.0.1"),
        ({"Origin": "http://127.0.0.1.evil.example:1420"}, "127.0.0.1"),
        ({"Origin": "null"}, "127.0.0.1"),
        ({"Origin": "http://127.0.0.1:9999"}, "127.0.0.1"),
        ({"Origin": "http://user@127.0.0.1:1420"}, "127.0.0.1"),
        ({"Host": "evil.example:3001"}, "127.0.0.1"),
        ({"Host": "127.0.0.1:3001@evil.example"}, "127.0.0.1"),
        ({"Host": "127.0.0.1:3002"}, "127.0.0.1"),
        ({"Sec-Fetch-Site": "cross-site"}, "127.0.0.1"),
        ({}, "192.0.2.20"),
    ],
)
async def test_untrusted_request_is_rejected_before_any_dev_or_agent_action(
    browser_app, headers, address
):
    app, root = browser_app
    async with client_for(app, address=address, headers=headers) as client:
        assert (await client.get("/api/workspace")).status_code == 403
        assert (
            await client.post("/api/fs/write", json={"path": "bad.txt", "content": "bad"})
        ).status_code == 403
        assert (await client.post("/v1/sessions", json={"title": "bad"})).status_code == 403
        assert (
            await client.options("/api/fs/write", headers={"Access-Control-Request-Method": "POST"})
        ).status_code == 403
    assert not (root / "bad.txt").exists()
    assert app.state.session_registry.list() == []


@pytest.mark.asyncio
async def test_local_requests_and_standard_gateway_separation(browser_app, monkeypatch, tmp_path):
    app, root = browser_app
    async with client_for(
        app, headers={"Origin": "http://localhost:1420", "Sec-Fetch-Site": "same-origin"}
    ) as client:
        assert (await client.get("/health")).status_code == 200
        session = await client.post(
            "/v1/sessions", json={"title": "actual gateway", "workspace_root": "/untrusted"}
        )
        assert session.status_code == 201
        assert session.json()["workspace_root"] == str(root)
        assert (
            await client.post("/api/workspace", json={"root": str(tmp_path)})
        ).status_code == 405
        # Root stays fixed even if developer environment changes after construction.
        monkeypatch.setenv("ZOC_STUDIO_WORKSPACE", str(tmp_path))
        assert (await client.get("/api/workspace")).json() == {"root": str(root)}
        assert (
            await client.post("/v1/agent/run", json={"input": "legacy wire"})
        ).status_code == 422
    standard = create_app(drive=False, lazy_index=True)
    async with client_for(standard) as client:
        assert (await client.get("/api/workspace")).status_code == 404
        assert (await client.get("/api/fs/list")).status_code == 404


@pytest.mark.asyncio
async def test_text_tree_and_body_bounds_and_special_files(browser_app, monkeypatch):
    app, root = browser_app
    (root / "large.txt").write_text("x" * 20)
    (root / "binary").write_bytes(b"\x00\xff")
    os.mkfifo(root / "pipe")
    monkeypatch.setattr(dev_fs, "MAX_TEXT_BYTES", 8)
    async with client_for(app) as client:
        assert (await client.get("/api/fs/read", params={"path": "large.txt"})).status_code == 413
        assert (await client.get("/api/fs/read", params={"path": "binary"})).status_code == 415
        assert (await client.get("/api/fs/read", params={"path": "pipe"})).status_code == 403
        assert (await client.get("/api/fs/read", params={"path": str(root)})).status_code == 400
        assert (
            await client.post("/api/fs/write", json={"path": "large-write", "content": "世界世界"})
        ).status_code == 413
        assert (
            await client.post("/api/fs/write", json={"path": "null-text", "content": "a\u0000"})
        ).status_code == 415
        assert (
            await client.post(
                "/api/fs/write",
                json={"path": "bad", "content": "hi"},
                headers={"Content-Length": str(dev_fs.MAX_BODY_BYTES + 1)},
            )
        ).status_code == 413
        assert (await client.get("/api/fs/list", params={"depth": 99})).status_code == 422
        monkeypatch.setattr(dev_fs, "MAX_TREE_ENTRIES", 2)
        tree = (await client.get("/api/fs/list", params={"path": str(root)})).json()
        assert len(tree) <= 2
    assert not (root / "large-write").exists()
    assert not (root / "bad").exists()


def test_development_factory_refuses_remote_and_dynamic_bind(tmp_path):
    for settings in (
        GatewaySettings(host="0.0.0.0", port=3001, auth_token="token"),
        GatewaySettings(port=0),
    ):
        with pytest.raises(ValueError, match="fixed loopback"):
            create_dev_app(tmp_path, settings=settings)
    assert resolve_dev_workspace({}, cwd=tmp_path) == tmp_path
    assert resolve_dev_workspace({"ZOC_STUDIO_WORKSPACE": str(tmp_path)}) == tmp_path
