//! Workspace-scoped language servers. Only the main desktop webview can grant
//! trust or use these IPC commands. No server accepts arbitrary argv or a port.
use crate::workspace::WorkspaceState;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, watch};

const FRAME_LIMIT: usize = 4 * 1024 * 1024;
const HEADER_LIMIT: usize = 4096;

#[derive(Clone, PartialEq, Eq)]
struct Grant {
    root: PathBuf,
    #[cfg(unix)]
    identity: (u64, u64),
}

#[cfg(target_os = "linux")]
fn open_granted_directory(grant: &Grant) -> Result<std::fs::File, String> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(&grant.root)
        .map_err(|error| format!("Could not open the selected workspace: {error}"))?;
    let meta = file.metadata().map_err(|error| error.to_string())?;
    if (meta.dev(), meta.ino()) != grant.identity {
        return Err("The workspace directory changed. Select the workspace again.".into());
    }
    Ok(file)
}

fn grant(root: &Path) -> Result<Grant, String> {
    let meta = root.symlink_metadata().map_err(|e| e.to_string())?;
    if !meta.is_dir() || root.canonicalize().map_err(|e| e.to_string())? != root {
        return Err("The workspace directory changed. Select the workspace again.".into());
    }
    Ok(Grant {
        root: root.to_owned(),
        #[cfg(unix)]
        identity: {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino())
        },
    })
}

struct Session {
    server: String,
    stop: watch::Sender<bool>,
    input: mpsc::Sender<String>,
    output: tokio::sync::Mutex<mpsc::Receiver<Result<String, String>>>,
    last_read: Mutex<Instant>,
}

#[derive(Default)]
pub(crate) struct Sessions {
    trusted: Option<Grant>,
    active: HashMap<String, Arc<Session>>,
}

impl Sessions {
    pub(crate) fn revoke(&mut self) {
        self.trusted = None;
        for (_, entry) in self.active.drain() {
            entry.stop.send_replace(true);
        }
    }

    fn check(&self, root: &Path) -> Result<Grant, String> {
        let bound = grant(root)?;
        if self.trusted.as_ref() != Some(&bound) {
            return Err("Trust the selected workspace in Settings → Permissions before starting language services.".into());
        }
        Ok(bound)
    }
}

fn selected(root: Option<&Path>, expected: &str) -> Result<PathBuf, String> {
    let visible = Path::new(expected);
    root.filter(|path| {
        visible.is_absolute()
            && (visible.as_os_str() == path.as_os_str()
                || visible
                    .canonicalize()
                    .is_ok_and(|resolved| resolved == *path))
    })
    .map(Path::to_owned)
    .ok_or_else(|| "The selected workspace changed. Reopen the editor.".into())
}

#[tauri::command]
pub fn lsp_workspace_trust(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    expected_root: String,
    trusted: bool,
) -> Result<(), String> {
    let root = workspace.root.lock();
    let root = selected(root.as_deref(), &expected_root)?;
    let mut sessions = workspace.language_servers.lock();
    if !trusted {
        sessions.revoke();
    } else {
        let next = grant(&root)?;
        if sessions.trusted.as_ref() != Some(&next) {
            sessions.revoke();
            sessions.trusted = Some(next);
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn executable(server: &str) -> Result<(String, Vec<String>), String> {
    let (name, stdio) = match server {
        "pyright" => ("pyright-langserver", true),
        "typescript-language-server" => ("typescript-language-server", true),
        "rust-analyzer" => ("rust-analyzer", false),
        _ => return Err("Unknown language server.".into()),
    };
    for base in ["/usr/local/bin", "/usr/bin", "/bin"] {
        let path = Path::new(base).join(name);
        if installed_system_executable(&path) {
            return Ok((
                path.to_string_lossy().into_owned(),
                if stdio {
                    vec!["--stdio".into()]
                } else {
                    vec![]
                },
            ));
        }
    }
    Err(format!(
        "Install {name} in /usr/bin or /usr/local/bin and reopen the editor."
    ))
}

#[cfg(target_os = "linux")]
fn installed_system_executable(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;

    path.canonicalize().is_ok_and(|resolved| {
        (resolved.starts_with("/usr") || resolved.starts_with("/bin"))
            && path.ancestors().chain(resolved.ancestors()).all(|entry| {
                entry
                    .metadata()
                    .is_ok_and(|metadata| metadata.uid() == 0 && metadata.mode() & 0o022 == 0)
            })
            && path
                .symlink_metadata()
                .is_ok_and(|metadata| metadata.uid() == 0)
            && resolved
                .metadata()
                .is_ok_and(|metadata| metadata.is_file() && metadata.mode() & 0o111 != 0)
    })
}

async fn read_frame<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Option<String>, String> {
    let mut consumed = 0;
    let mut length = None;
    loop {
        let mut line = Vec::new();
        let n = (&mut *reader)
            .take((HEADER_LIMIT - consumed) as u64)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|e| e.to_string())?;
        if n == 0 && consumed == 0 {
            return Ok(None);
        }
        consumed += n;
        if !line.ends_with(b"\n") || consumed >= HEADER_LIMIT {
            return Err("Invalid language-server frame header.".into());
        }
        let line = std::str::from_utf8(&line)
            .map_err(|e| e.to_string())?
            .trim_end();
        if line.is_empty() {
            break;
        }
        let (name, value) = line
            .split_once(':')
            .ok_or("Invalid language-server header.")?;
        if name.eq_ignore_ascii_case("Content-Length") {
            let size = value.trim().parse::<usize>().map_err(|e| e.to_string())?;
            if length.is_some() || !(1..=FRAME_LIMIT).contains(&size) {
                return Err("Invalid language-server frame length.".into());
            }
            length = Some(size);
        }
    }
    let mut body = vec![0; length.ok_or("Missing language-server frame length.")?];
    reader
        .read_exact(&mut body)
        .await
        .map_err(|e| e.to_string())?;
    String::from_utf8(body).map(Some).map_err(|e| e.to_string())
}

fn outgoing(text: String, root: &Path) -> Result<String, String> {
    if text.len() > FRAME_LIMIT {
        return Err("Language-server message exceeds 4 MiB.".into());
    }
    let mut value: serde_json::Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    if !value.is_object() {
        return Err("Expected a JSON-RPC message.".into());
    }
    if value.get("method").and_then(|v| v.as_str()) != Some("initialize") {
        return Ok(text);
    }
    let uri = tauri::Url::from_file_path(root)
        .map_err(|_| "Invalid workspace URI.")?
        .to_string();
    let params = value
        .get_mut("params")
        .and_then(|v| v.as_object_mut())
        .ok_or("Missing initialize parameters.")?;
    params.insert("rootUri".into(), serde_json::json!(uri));
    params.insert("rootPath".into(), serde_json::json!(root));
    params.insert("workspaceFolders".into(), serde_json::json!([{"uri":uri, "name":root.file_name().and_then(|v|v.to_str()).unwrap_or("workspace")}]));
    let framed = value.to_string();
    if framed.len() > FRAME_LIMIT {
        return Err("Language-server message exceeds 4 MiB.".into());
    }
    Ok(framed)
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.len() != 36 || !id.bytes().all(|v| v.is_ascii_hexdigit() || v == b'-') {
        return Err("Invalid language-server session ID.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn lsp_open(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    expected_root: String,
    server: String,
    id: String,
) -> Result<(), String> {
    validate_id(&id)?;
    let (input, mut writes) = mpsc::channel::<String>(4);
    let (messages, output) = mpsc::channel(4);
    let (stop, mut stopped) = watch::channel(false);
    let entry = Arc::new(Session {
        server: server.clone(),
        stop,
        input,
        output: tokio::sync::Mutex::new(output),
        last_read: Mutex::new(Instant::now()),
    });
    let workspace = Arc::clone(workspace.inner());
    let grant = {
        let selected_root = workspace.root.lock();
        let root = selected(selected_root.as_deref(), &expected_root)?;
        let mut sessions = workspace.language_servers.lock();
        let grant = sessions.check(&root)?;
        if !matches!(
            server.as_str(),
            "pyright" | "typescript-language-server" | "rust-analyzer"
        ) {
            return Err("Unknown language server.".into());
        }
        if sessions.active.contains_key(&id) {
            return Err("This language-server session already exists.".into());
        }
        sessions.active.retain(|_, s| {
            if s.server != server {
                return true;
            }
            s.stop.send_replace(true);
            false
        });
        sessions.active.insert(id.clone(), entry.clone());
        grant
    };
    let prepared = {
        let pending = stopped.clone();
        tokio::task::spawn_blocking(move || prepare(&grant, &server, || *pending.borrow()))
            .await
            .map_err(|e| e.to_string())
            .and_then(|v| v)
    };
    let mut child = {
        let selected_root = workspace.root.lock();
        let mut sessions = workspace.language_servers.lock();
        if !sessions
            .active
            .get(&id)
            .is_some_and(|s| Arc::ptr_eq(s, &entry))
        {
            return Err("The language-server launch was cancelled.".into());
        }
        let launch = (|| {
            let active = selected(selected_root.as_deref(), &expected_root)?;
            sessions.check(&active)?;
            let mut command = tokio::process::Command::from(prepared?);
            command
                .kill_on_drop(true)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            #[cfg(unix)]
            command.process_group(0);
            command
                .spawn()
                .map_err(|e| format!("Could not launch isolated language server: {e}"))
        })();
        if launch.is_err() {
            sessions.active.remove(&id);
        }
        launch?
    };
    let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        workspace.language_servers.lock().active.remove(&id);
        let _ = child.kill().await;
        return Err("The isolated language server has no stdio transport.".into());
    };
    tokio::spawn(async move {
        let read = async {
            let mut reader = BufReader::new(stdout);
            let mut spoke = false;
            while let Some(body) = read_frame(&mut reader).await? {
                messages
                    .send(Ok(body))
                    .await
                    .map_err(|_| "Editor disconnected".to_string())?;
                spoke = true;
            }
            if !spoke {
                return Err(format!(
                    "Isolated {} exited before initialization. Check its system installation and reopen the editor.",
                    entry.server
                ));
            }
            Ok::<(), String>(())
        };
        let write = async {
            while let Some(body) = writes.recv().await {
                stdin
                    .write_all(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes())
                    .await?;
                stdin.write_all(body.as_bytes()).await?;
            }
            Ok::<(), std::io::Error>(())
        };
        let inactive = async {
            loop {
                tokio::time::sleep(Duration::from_secs(15)).await;
                if entry.last_read.lock().elapsed() > Duration::from_secs(60) {
                    return;
                }
            }
        };
        tokio::select! { biased;
            _ = stopped.changed() => {},
            _ = inactive => {},
            result = read => { if let Err(e) = result { let _ = messages.try_send(Err(e)); } },
            _ = write => {},
        }
        #[cfg(unix)]
        if let Some(pid) = child.id() {
            // Created as its own process-group leader above and still owned/unreaped.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
        let _ = child.kill().await;
        let _ = child.wait().await;
        // Dropping the channel wakes an outstanding read; only three fixed server
        // slots can survive an abandoned webview, and a new start replaces one.
    });
    Ok(())
}

#[cfg(target_os = "linux")]
fn prepare(
    grant: &Grant,
    server: &str,
    cancelled: impl FnMut() -> bool,
) -> Result<std::process::Command, String> {
    let (program, args) = executable(server)?;
    let file = open_granted_directory(grant)?;
    crate::command_sandbox::prepare_language_server(&grant.root, file, &program, &args, cancelled)
}

#[cfg(not(target_os = "linux"))]
fn prepare(
    _grant: &Grant,
    _server: &str,
    _cancelled: impl FnMut() -> bool,
) -> Result<std::process::Command, String> {
    Err("Isolated language services require Linux.".into())
}

fn current(workspace: &WorkspaceState, id: &str) -> Result<(Arc<Session>, PathBuf), String> {
    let bound = workspace.root.lock();
    let root = bound.as_deref().ok_or("No active workspace.")?;
    let sessions = workspace.language_servers.lock();
    sessions.check(root)?;
    let entry = sessions
        .active
        .get(id)
        .cloned()
        .ok_or("The language-server session ended.")?;
    Ok((entry, root.to_owned()))
}

#[tauri::command]
pub async fn lsp_write(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    id: String,
    message: String,
) -> Result<(), String> {
    let (entry, root) = current(&workspace, &id)?;
    let message = outgoing(message, &root)?;
    entry
        .input
        .try_send(message)
        .map_err(|_| "Language-server input queue is full or closed.".into())
}

// A timeout heartbeat gives the native supervisor an independent way to expire
// a dead webview. Only four frames can queue before stdout backpressures the child.
#[derive(serde::Serialize)]
#[serde(tag = "kind", content = "data", rename_all = "camelCase")]
pub enum Read {
    Message(String),
    Heartbeat,
    Closed,
}

#[tauri::command]
pub async fn lsp_read(
    workspace: tauri::State<'_, Arc<WorkspaceState>>,
    id: String,
) -> Result<Read, String> {
    let (entry, _) = current(&workspace, &id)?;
    *entry.last_read.lock() = Instant::now();
    let mut output = entry
        .output
        .try_lock()
        .map_err(|_| "A language-server read is already pending.")?;
    match tokio::time::timeout(Duration::from_secs(15), output.recv()).await {
        Err(_) => Ok(Read::Heartbeat),
        Ok(Some(Ok(body))) => {
            current(&workspace, &id)?;
            Ok(Read::Message(body))
        }
        Ok(Some(Err(reason))) => Err(reason),
        Ok(None) => Ok(Read::Closed),
    }
}

#[tauri::command]
pub fn lsp_close(workspace: tauri::State<'_, Arc<WorkspaceState>>, id: String) {
    if let Some(entry) = workspace.language_servers.lock().active.remove(&id) {
        entry.stop.send_replace(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changing_workspaces_revokes_consent_and_signals_owned_sessions() {
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let first = first.path().canonicalize().unwrap();
        let second = second.path().canonicalize().unwrap();
        let workspace = WorkspaceState::default();
        workspace.set(Some(first.clone()));
        let (stop, stopped) = watch::channel(false);
        let (input, _) = mpsc::channel(1);
        let (_, output) = mpsc::channel(1);
        {
            let mut sessions = workspace.language_servers.lock();
            sessions.trusted = Some(grant(&first).unwrap());
            sessions.active.insert(
                "pending-id".into(),
                Arc::new(Session {
                    server: "pyright".into(),
                    stop,
                    input,
                    output: tokio::sync::Mutex::new(output),
                    last_read: Mutex::new(Instant::now()),
                }),
            );
            assert!(sessions.check(&first).is_ok());
            assert!(sessions.check(&second).is_err());
        }
        workspace.set(Some(first.clone()));
        assert!(
            !*stopped.borrow(),
            "a rebind to the same root keeps its grant"
        );
        workspace.set(Some(second.clone()));
        assert!(*stopped.borrow());
        assert!(workspace.language_servers.lock().check(&second).is_err());
        assert!(workspace.language_servers.lock().active.is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn replacing_a_trusted_directory_requires_new_consent() {
        use std::os::unix::fs::MetadataExt;

        let tmp = tempfile::tempdir().unwrap();
        let approved = tmp.path().canonicalize().unwrap().join("selected");
        let moved = tmp.path().join("previous");
        std::fs::create_dir(&approved).unwrap();
        let permission = grant(&approved).unwrap();
        let open = open_granted_directory(&permission).unwrap();
        std::fs::rename(&approved, &moved).unwrap();
        std::fs::create_dir(&approved).unwrap();
        assert!(open_granted_directory(&permission).is_err());
        assert_eq!(
            open.metadata().unwrap().ino(),
            moved.metadata().unwrap().ino()
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_picker_alias_must_resolve_to_the_active_directory() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap().join("workspace");
        let alias = fixture.path().join("link");
        std::fs::create_dir(&root).unwrap();
        std::os::unix::fs::symlink(&root, &alias).unwrap();
        assert_eq!(
            selected(Some(&root), alias.to_str().unwrap()).unwrap(),
            root
        );
        std::fs::remove_file(&alias).unwrap();
        std::os::unix::fs::symlink(fixture.path(), &alias).unwrap();
        assert!(selected(Some(&root), alias.to_str().unwrap()).is_err());
    }

    #[tokio::test]
    async fn reader_rejects_unbounded_or_ambiguous_frames() {
        let body = "{\"value\":\"λ\"}";
        let message = format!("Content-Length: {}\r\n\r\n{body}", body.len());
        assert_eq!(
            read_frame(&mut message.as_bytes())
                .await
                .unwrap()
                .as_deref(),
            Some(body)
        );
        for invalid in [
            "Content-Length: 4194305\r\n\r\n",
            "Content-Length: 1\r\nContent-Length: 1\r\n\r\na",
            "Content-Length: 4\r\n\r\na",
            "Content-Type: application/json\r\n\r\n",
        ] {
            assert!(
                read_frame(&mut invalid.as_bytes()).await.is_err(),
                "{invalid:?}"
            );
        }
        let beyond_header = "x".repeat(HEADER_LIMIT + 1);
        assert!(read_frame(&mut beyond_header.as_bytes()).await.is_err());
    }

    #[test]
    fn initialization_uses_the_native_root_in_all_standard_fields() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let request = serde_json::json!({
            "jsonrpc": "2.0", "method": "initialize", "id": 1,
            "params": {"rootUri":"file:///other", "rootPath":"/other",
                       "workspaceFolders":[{"uri":"file:///elsewhere"}]},
        });
        let validated: serde_json::Value =
            serde_json::from_str(&outgoing(request.to_string(), &root).unwrap()).unwrap();
        let params = &validated["params"];
        let expected = tauri::Url::from_file_path(&root).unwrap();
        assert_eq!(params["rootPath"], root.to_string_lossy().as_ref());
        assert_eq!(params["rootUri"], expected.as_str());
        assert_eq!(params["workspaceFolders"][0]["uri"], expected.as_str());
    }
}
