//! Descriptor-relative Linux transactions for reviewed changes (Part 7.2, R10.15).
//!
//! Every ancestor is opened without following symlinks. Staging, replacement, deletion,
//! cleanup and rollback use that pinned parent descriptor, never a re-resolved target path.

use super::{temp_path, CommitResult, FileOp, TransactionError};
use std::collections::BTreeSet;
use std::ffi::{CStr, CString, OsStr};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{FileExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

const MAX_FILE: u64 = 20_000_000;
const MAX_TOTAL: usize = 256 * 1024 * 1024;
const MAX_OPS: usize = 1000;

#[derive(Clone, Debug, PartialEq, Eq)]
struct Identity {
    device: u64,
    inode: u64,
    mode: u32,
    size: u64,
    modified: (i64, i64),
    changed: (i64, i64),
}

impl Identity {
    fn metadata(value: &fs::Metadata) -> Self {
        Self {
            device: value.dev(),
            inode: value.ino(),
            mode: value.mode(),
            size: value.len(),
            modified: (value.mtime(), value.mtime_nsec()),
            changed: (value.ctime(), value.ctime_nsec()),
        }
    }

    fn same_object(&self, other: &Self) -> bool {
        self.device == other.device && self.inode == other.inode
    }
}

struct State {
    bytes: Vec<u8>,
    identity: Identity,
}

struct Parent {
    directory: File,
    name: CString,
}

struct CreatedDirectory {
    parent: File,
    name: CString,
    identity: Identity,
}

struct Stage {
    name: CString,
    identity: Identity,
    linked: bool,
    /// Retain the inode until commit or cleanup, even if its staging name is removed.
    file: File,
}

struct Entry<'a> {
    operation: &'a FileOp,
    path: PathBuf,
    parent: Option<Parent>,
    original: Option<State>,
    stage: Option<Stage>,
    applied: bool,
}

struct Preparation<'a> {
    entries: Vec<Entry<'a>>,
    directories: Vec<CreatedDirectory>,
    committed: bool,
}

impl Drop for Preparation<'_> {
    fn drop(&mut self) {
        for entry in &self.entries {
            if let (Some(parent), Some(stage)) = (&entry.parent, &entry.stage) {
                // A private staging name may have been replaced externally. Do not remove its
                // replacement or follow a link merely to clean up our own temporary file.
                cleanup_stage(&parent.directory, stage);
            }
        }
        if !self.committed {
            for directory in self.directories.iter().rev() {
                if leaf_identity(&directory.parent, &directory.name)
                    .ok()
                    .flatten()
                    .is_some_and(|current| directory.identity.same_object(&current))
                {
                    // AT_REMOVEDIR removes only an empty directory. Concurrent unrelated files
                    // remain intact, and a replaced parent path cannot redirect this operation.
                    let _ = unlink(&directory.parent, &directory.name, true);
                    let _ = directory.parent.sync_all();
                }
            }
        }
    }
}

fn name(value: &OsStr) -> io::Result<CString> {
    CString::new(value.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains a NUL byte"))
}

fn absolute(path: &Path) -> io::Result<PathBuf> {
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut result = PathBuf::from("/");
    for component in path.components() {
        match component {
            Component::RootDir | Component::CurDir => {}
            Component::Normal(value) => result.push(value),
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "transaction paths must not contain parent traversal",
                ))
            }
        }
    }
    if result.file_name().is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "target is a root directory",
        ));
    }
    Ok(result)
}

fn open_at(parent: &File, name: &CStr, flags: i32, mode: u32) -> io::Result<File> {
    // SAFETY: the descriptor and NUL-terminated name remain live during the call. On success
    // openat transfers a new owned descriptor, consumed exactly once by File::from_raw_fd.
    let descriptor = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            flags | libc::O_CLOEXEC,
            mode,
        )
    };
    if descriptor < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { File::from_raw_fd(descriptor) })
    }
}

fn leaf_identity(parent: &File, name: &CString) -> io::Result<Option<Identity>> {
    let mut status = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: status is valid output storage and neither descriptor nor CString is borrowed
    // beyond this call. AT_SYMLINK_NOFOLLOW ensures even cleanup never follows leaf links.
    let result = unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            name.as_ptr(),
            status.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result < 0 {
        let error = io::Error::last_os_error();
        return if error.kind() == io::ErrorKind::NotFound {
            Ok(None)
        } else {
            Err(error)
        };
    }
    let status = unsafe { status.assume_init() };
    Ok(Some(Identity {
        device: status.st_dev,
        inode: status.st_ino,
        mode: status.st_mode,
        size: status.st_size.max(0) as u64,
        modified: (status.st_mtime, status.st_mtime_nsec),
        changed: (status.st_ctime, status.st_ctime_nsec),
    }))
}

fn open_parent(
    path: &Path,
    create: bool,
    created: &mut Vec<CreatedDirectory>,
) -> io::Result<Option<Parent>> {
    let parent_path = path
        .parent()
        .ok_or_else(|| io::Error::other("target has no parent"))?;
    let mut directory = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open("/")?;
    for component in parent_path.components() {
        let Component::Normal(component) = component else {
            continue;
        };
        let component = name(component)?;
        let next = match open_at(
            &directory,
            &component,
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
            0,
        ) {
            Ok(next) => next,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                // SAFETY: valid owned directory descriptor and NUL-terminated single component.
                if unsafe { libc::mkdirat(directory.as_raw_fd(), component.as_ptr(), 0o755) } < 0 {
                    return Err(io::Error::last_os_error());
                }
                let next = open_at(
                    &directory,
                    &component,
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW,
                    0,
                )?;
                created.push(CreatedDirectory {
                    parent: directory.try_clone()?,
                    name: component,
                    identity: Identity::metadata(&next.metadata()?),
                });
                directory.sync_all()?;
                next
            }
            Err(error) => return Err(error),
        };
        directory = next;
    }
    Ok(Some(Parent {
        directory,
        name: name(
            path.file_name()
                .ok_or_else(|| io::Error::other("target has no filename"))?,
        )?,
    }))
}

/// Read an existing leaf through the same no-follow ancestor walk as a write.
pub(crate) fn open_for_snapshot(path: &Path) -> io::Result<File> {
    let parent = open_parent(&absolute(path)?, false, &mut Vec::new())?
        .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
    open_at(
        &parent.directory,
        &parent.name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
        0,
    )
}

fn capture(parent: &File, name: &CString, remaining: usize) -> io::Result<Option<State>> {
    let Some(before) = leaf_identity(parent, name)? else {
        return Ok(None);
    };
    if before.mode & libc::S_IFMT != libc::S_IFREG
        || before.size > MAX_FILE
        || before.size > remaining as u64
    {
        return Err(io::Error::other(
            "transaction requires regular files within the 20 MB/file and 256 MiB total limits",
        ));
    }
    let mut file = open_at(
        parent,
        name,
        libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK,
        0,
    )?;
    if Identity::metadata(&file.metadata()?) != before {
        return Err(io::Error::other(
            "transaction file identity changed before reading",
        ));
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(MAX_FILE.min(remaining as u64) + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 != before.size || Identity::metadata(&file.metadata()?) != before {
        return Err(io::Error::other(
            "transaction file changed or exceeded its read limit",
        ));
    }
    Ok(Some(State {
        bytes,
        identity: before,
    }))
}

fn rename(parent: &File, from: &CString, to: &CString) -> io::Result<()> {
    // SAFETY: all names and the pinned descriptor remain live. renameat replaces a regular leaf
    // atomically on Linux, so removing the destination as a retry would be unsafe and unnecessary.
    if unsafe {
        libc::renameat(
            parent.as_raw_fd(),
            from.as_ptr(),
            parent.as_raw_fd(),
            to.as_ptr(),
        )
    } < 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn unlink(parent: &File, name: &CString, directory: bool) -> io::Result<()> {
    // SAFETY: valid descriptor and name; AT_REMOVEDIR never recursively deletes contents.
    if unsafe {
        libc::unlinkat(
            parent.as_raw_fd(),
            name.as_ptr(),
            if directory { libc::AT_REMOVEDIR } else { 0 },
        )
    } < 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn stage(parent: &Parent, bytes: &[u8], mode: u32) -> io::Result<Stage> {
    let temporary = name(temp_path(Path::new("transaction")).as_os_str())?;
    match open_at(
        &parent.directory,
        c".",
        libc::O_TMPFILE | libc::O_RDWR,
        0o600,
    ) {
        Ok(file) if descriptor_path_available(&file) => {
            prepare_stage(parent, temporary, file, false, bytes, mode)
        }
        Ok(_) => stage_named(parent, temporary, bytes, mode),
        Err(error)
            if matches!(
                error.raw_os_error(),
                Some(libc::EOPNOTSUPP | libc::EINVAL | libc::EISDIR | libc::ENOSYS | libc::ENOENT)
            ) =>
        {
            stage_named(parent, temporary, bytes, mode)
        }
        Err(error) => Err(error),
    }
}

fn descriptor_path(file: &File) -> String {
    format!("/proc/self/fd/{}", file.as_raw_fd())
}

fn descriptor_path_available(file: &File) -> bool {
    match (file.metadata(), fs::metadata(descriptor_path(file))) {
        (Ok(expected), Ok(actual)) => {
            Identity::metadata(&expected).same_object(&Identity::metadata(&actual))
        }
        _ => false,
    }
}

fn stage_named(parent: &Parent, name: CString, bytes: &[u8], mode: u32) -> io::Result<Stage> {
    let file = open_at(
        &parent.directory,
        &name,
        libc::O_RDWR | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW,
        0o600,
    )?;
    prepare_stage(parent, name, file, true, bytes, mode)
}

fn prepare_stage(
    parent: &Parent,
    name: CString,
    mut file: File,
    linked: bool,
    bytes: &[u8],
    mode: u32,
) -> io::Result<Stage> {
    let owned_identity = Identity::metadata(&file.metadata()?);
    let result = (|| {
        file.write_all(bytes)?;
        file.set_permissions(fs::Permissions::from_mode(mode & 0o7777))?;
        file.sync_all()?;
        Ok(Identity::metadata(&file.metadata()?))
    })();
    match result {
        Ok(identity) => Ok(Stage {
            name,
            identity,
            linked,
            file,
        }),
        Err(error) => {
            if linked {
                cleanup_owned_stage(&parent.directory, &name, &owned_identity);
            }
            Err(error)
        }
    }
}

impl Stage {
    fn verify(&self, parent: &Parent, content: &[u8]) -> io::Result<()> {
        let changed = || io::Error::other("transaction staging file changed");
        if self.identity.size != content.len() as u64
            || Identity::metadata(&self.file.metadata()?) != self.identity
        {
            return Err(changed());
        }
        let mut bytes = vec![0; content.len()];
        self.file.read_exact_at(&mut bytes, 0)?;
        if bytes != content
            || Identity::metadata(&self.file.metadata()?) != self.identity
            || (self.linked
                && leaf_identity(&parent.directory, &self.name)?.as_ref() != Some(&self.identity))
        {
            return Err(changed());
        }
        Ok(())
    }

    fn link(&self, parent: &Parent, target: &CStr) -> io::Result<()> {
        // SAFETY: both descriptors and the target name remain live. linkat fails if the
        // destination exists. The procfs fallback names only this process's held descriptor.
        let result = unsafe {
            libc::linkat(
                self.file.as_raw_fd(),
                c"".as_ptr(),
                parent.directory.as_raw_fd(),
                target.as_ptr(),
                libc::AT_EMPTY_PATH,
            )
        };
        if result == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if !matches!(
            error.raw_os_error(),
            Some(libc::ENOENT | libc::EPERM | libc::EACCES | libc::EINVAL)
        ) {
            return Err(error);
        }
        let descriptor =
            CString::new(descriptor_path(&self.file)).expect("numeric descriptor path");
        let result = unsafe {
            libc::linkat(
                libc::AT_FDCWD,
                descriptor.as_ptr(),
                parent.directory.as_raw_fd(),
                target.as_ptr(),
                libc::AT_SYMLINK_FOLLOW,
            )
        };
        if result == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }

    fn install(
        &mut self,
        parent: &Parent,
        content: &[u8],
        expected_target: Option<&Identity>,
    ) -> io::Result<()> {
        if !self.linked {
            if expected_target.is_none() {
                return self.link(parent, &parent.name);
            }
            self.link(parent, &self.name)?;
            self.linked = true;
            let linked = Identity::metadata(&self.file.metadata()?);
            if linked.mode != self.identity.mode
                || linked.modified != self.identity.modified
                || linked.size != self.identity.size
            {
                return Err(io::Error::other(
                    "transaction staging file changed while linking",
                ));
            }
            // Linking changes ctime. Recheck the bytes and name against the held inode.
            self.identity = linked;
            self.verify(parent, content)?;
        }
        if leaf_identity(&parent.directory, &parent.name)?.as_ref() != expected_target {
            return Err(io::Error::other(
                "transaction target changed before publication",
            ));
        }
        rename(&parent.directory, &self.name, &parent.name)?;
        self.linked = false;
        Ok(())
    }
}

fn cleanup_stage(parent: &File, stage: &Stage) {
    if stage.linked {
        cleanup_owned_stage(parent, &stage.name, &stage.identity);
    }
}

fn cleanup_owned_stage(parent: &File, name: &CString, identity: &Identity) {
    if leaf_identity(parent, name)
        .ok()
        .flatten()
        .is_some_and(|current| identity.same_object(&current))
    {
        let _ = unlink(parent, name, false);
    }
}

fn current_matches(entry: &Entry<'_>) -> io::Result<()> {
    let mut ignored = Vec::new();
    let refreshed = open_parent(&entry.path, false, &mut ignored)?;
    match (&entry.parent, refreshed) {
        (Some(parent), Some(refreshed)) => {
            if !Identity::metadata(&parent.directory.metadata()?)
                .same_object(&Identity::metadata(&refreshed.directory.metadata()?))
            {
                return Err(io::Error::other(
                    "transaction parent directory changed during staging",
                ));
            }
            let current = capture(&parent.directory, &parent.name, MAX_TOTAL)?;
            match (&entry.original, current) {
                (Some(before), Some(current))
                    if before.identity == current.identity && before.bytes == current.bytes => {}
                (None, None) => {}
                _ => {
                    return Err(io::Error::other(
                        "transaction target changed during staging",
                    ))
                }
            }
            if let Some(stage) = &entry.stage {
                let FileOp::Write { content, .. } = entry.operation else {
                    unreachable!()
                };
                stage.verify(parent, content)?;
            }
            Ok(())
        }
        (None, None) => Ok(()),
        _ => Err(io::Error::other("transaction parent availability changed")),
    }
}

fn rollback(preparation: &mut Preparation<'_>) -> Vec<String> {
    let mut failures = Vec::new();
    for entry in preparation
        .entries
        .iter_mut()
        .rev()
        .filter(|entry| entry.applied)
    {
        let Some(parent) = &entry.parent else {
            continue;
        };
        let result = (|| {
            let current = capture(&parent.directory, &parent.name, MAX_TOTAL)?;
            match entry.operation {
                FileOp::Write { content, .. } => {
                    let installed = entry
                        .stage
                        .as_ref()
                        .ok_or_else(|| io::Error::other("applied staging identity missing"))?;
                    if !current.as_ref().is_some_and(|current| {
                        installed.identity.same_object(&current.identity)
                            && installed.identity.mode == current.identity.mode
                            && current.bytes == *content
                    }) {
                        return Err(io::Error::other(
                            "rollback conflict: applied file was changed externally",
                        ));
                    }
                }
                FileOp::Delete { .. } if current.is_some() => {
                    return Err(io::Error::other(
                        "rollback conflict: deleted path was recreated externally",
                    ));
                }
                FileOp::Delete { .. } => {}
            }
            if let Some(original) = &entry.original {
                let mut restored = stage(parent, &original.bytes, original.identity.mode)?;
                if let Err(error) = restored.verify(parent, &original.bytes).and_then(|()| {
                    restored.install(
                        parent,
                        &original.bytes,
                        current.as_ref().map(|state| &state.identity),
                    )
                }) {
                    cleanup_stage(&parent.directory, &restored);
                    return Err(error);
                }
            } else if matches!(entry.operation, FileOp::Write { .. }) {
                unlink(&parent.directory, &parent.name, false)?;
            }
            parent.directory.sync_all()
        })();
        if let Err(error) = result {
            failures.push(format!("{}: {error}", entry.path.display()));
        }
    }
    failures
}

pub(super) fn commit(
    operations: &[FileOp],
    validate: impl FnOnce() -> Result<(), TransactionError>,
) -> Result<CommitResult, TransactionError> {
    commit_with_observer(operations, validate, || {}, stage)
}

fn commit_with_observer(
    operations: &[FileOp],
    validate: impl FnOnce() -> Result<(), TransactionError>,
    mut after_file_sync: impl FnMut(),
    stage_write: impl Fn(&Parent, &[u8], u32) -> io::Result<Stage>,
) -> Result<CommitResult, TransactionError> {
    let mut preparation = Preparation {
        entries: Vec::new(),
        directories: Vec::new(),
        committed: false,
    };
    let error = |path: &Path, source| TransactionError {
        path: path.to_path_buf(),
        source,
    };
    if operations.len() > MAX_OPS {
        return Err(error(
            Path::new("."),
            io::Error::other("transaction exceeds 1000 operations"),
        ));
    }
    let mut seen = BTreeSet::new();
    let mut output_size = 0usize;
    for operation in operations {
        let path = absolute(operation.path()).map_err(|source| error(operation.path(), source))?;
        if !seen.insert(path.clone()) {
            return Err(error(
                &path,
                io::Error::other("transaction contains duplicate target paths"),
            ));
        }
        if let FileOp::Write { content, .. } = operation {
            output_size = output_size.saturating_add(content.len());
            if content.len() as u64 > MAX_FILE || output_size > MAX_TOTAL {
                return Err(error(
                    &path,
                    io::Error::other("transaction output exceeds its file or total byte limit"),
                ));
            }
        }
    }
    let mut backup_size = 0usize;
    for operation in operations {
        let path = absolute(operation.path()).map_err(|source| error(operation.path(), source))?;
        let parent = open_parent(
            &path,
            matches!(operation, FileOp::Write { .. }),
            &mut preparation.directories,
        )
        .map_err(|source| error(&path, source))?;
        let original = parent
            .as_ref()
            .map(|parent| capture(&parent.directory, &parent.name, MAX_TOTAL - backup_size))
            .transpose()
            .map_err(|source| error(&path, source))?
            .flatten();
        backup_size += original.as_ref().map_or(0, |state| state.bytes.len());
        preparation.entries.push(Entry {
            operation,
            path,
            parent,
            original,
            stage: None,
            applied: false,
        });
    }
    for entry in &mut preparation.entries {
        if let FileOp::Write { content, mode, .. } = entry.operation {
            let parent = entry
                .parent
                .as_ref()
                .ok_or_else(|| error(&entry.path, io::Error::other("write parent is missing")))?;
            let permissions = mode.unwrap_or_else(|| {
                entry
                    .original
                    .as_ref()
                    .map_or(0o644, |state| state.identity.mode)
            });
            entry.stage = Some(
                stage_write(parent, content, permissions)
                    .map_err(|source| error(&entry.path, source))?,
            );
        }
    }
    validate()?;
    for entry in &preparation.entries {
        current_matches(entry).map_err(|source| error(&entry.path, source))?;
    }
    let mut outcome = CommitResult {
        written: 0,
        deleted: 0,
    };
    for index in 0..preparation.entries.len() {
        let entry = &mut preparation.entries[index];
        let result = (|| {
            current_matches(entry)?;
            if let Some(parent) = &entry.parent {
                match entry.operation {
                    FileOp::Write { content, .. } => {
                        let staged = entry
                            .stage
                            .as_mut()
                            .ok_or_else(|| io::Error::other("write staging is missing"))?;
                        staged.install(
                            parent,
                            content,
                            entry.original.as_ref().map(|state| &state.identity),
                        )?;
                        entry.applied = true;
                        outcome.written += 1;
                    }
                    FileOp::Delete { .. } if entry.original.is_some() => {
                        unlink(&parent.directory, &parent.name, false)?;
                        entry.applied = true;
                        outcome.deleted += 1;
                    }
                    FileOp::Delete { .. } => {}
                }
                if entry.applied {
                    parent.directory.sync_all()?;
                    after_file_sync();
                }
            }
            Ok(())
        })();
        if let Err(source) = result {
            let path = entry.path.clone();
            let failures = rollback(&mut preparation);
            return Err(error(
                &path,
                if failures.is_empty() {
                    source
                } else {
                    io::Error::new(
                        source.kind(),
                        format!(
                            "{source}; checkpoint recovery required: {}",
                            failures.join("; ")
                        ),
                    )
                },
            ));
        }
    }
    preparation.committed = true;
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_multi_file_apply_can_restore_its_durable_checkpoint() {
        use crate::checkpoint::{CheckpointStore, PlannedChange};
        use std::process::Command;

        const CHILD_ROOT: &str = "ZOC_TEST_INTERRUPTED_APPLY_ROOT";
        const EXITED_MID_COMMIT: i32 = 91;
        if let Some(base) = std::env::var_os(CHILD_ROOT) {
            let base = PathBuf::from(base);
            let workspace = base.join("workspace");
            let store = CheckpointStore::new(base.join("checkpoints"));
            let changes = ["a.txt", "b.txt"].map(|path| PlannedChange {
                path: path.to_string(),
                action: "modify".into(),
                source_path: None,
            });
            store
                .capture(&workspace, "crashed-run", "Apply two files", None, &changes)
                .unwrap();
            let mut transaction = Transaction::new();
            transaction.add_write(workspace.join("a.txt"), b"applied a\n");
            transaction.add_write(workspace.join("b.txt"), b"applied b\n");
            commit_with_observer(
                &transaction.ops,
                || Ok(()),
                || {
                    // Exit the child after one durable rename, without running rollback or Drop.
                    std::process::exit(EXITED_MID_COMMIT);
                },
                stage,
            )
            .unwrap();
            panic!("the child did not stop during commit");
        }

        let base = tempfile::tempdir().unwrap();
        let workspace = base.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let first = workspace.join("a.txt");
        let second = workspace.join("b.txt");
        fs::write(&first, b"original a\n").unwrap();
        fs::write(&second, b"original b\n").unwrap();
        let parent = open_parent(&first, false, &mut Vec::new())
            .unwrap()
            .unwrap();
        let probe = stage(&parent, b"probe", 0o644).unwrap();
        let anonymous = !probe.linked;
        cleanup_stage(&parent.directory, &probe);
        drop(probe);
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                concat!(
                    module_path!(),
                    "::interrupted_multi_file_apply_can_restore_its_durable_checkpoint"
                )
                .strip_prefix("zoc_studio_hotpath::")
                .unwrap(),
                "--nocapture",
            ])
            .env(CHILD_ROOT, base.path())
            .output()
            .unwrap();
        assert_eq!(
            output.status.code(),
            Some(EXITED_MID_COMMIT),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(fs::read(&first).unwrap(), b"applied a\n");
        assert_eq!(fs::read(&second).unwrap(), b"original b\n");
        if anonymous {
            assert_eq!(fs::read_dir(&workspace).unwrap().count(), 2);
        }

        let store = CheckpointStore::new(base.path().join("checkpoints"));
        let checkpoints = store.list(&workspace).unwrap();
        assert_eq!(checkpoints.len(), 1);
        let id = &checkpoints[0].id;
        let preview = store.preview(id, &workspace).unwrap();
        fs::write(&second, b"later user edit\n").unwrap();
        assert!(store
            .rollback_checked(id, &workspace, &preview.token)
            .is_err());
        assert_eq!(fs::read(&first).unwrap(), b"applied a\n");
        assert_eq!(fs::read(&second).unwrap(), b"later user edit\n");

        let reviewed = store.preview(id, &workspace).unwrap();
        store
            .rollback_checked(id, &workspace, &reviewed.token)
            .unwrap();
        assert_eq!(fs::read(&first).unwrap(), b"original a\n");
        assert_eq!(fs::read(&second).unwrap(), b"original b\n");
    }
    use crate::transaction::Transaction;
    use std::os::unix::fs::symlink;

    #[test]
    fn a_prepared_create_cannot_replace_a_file_that_appears_before_publication() {
        let folder = tempfile::tempdir().unwrap();
        let target = folder.path().join("created");
        let parent = open_parent(&target, false, &mut Vec::new())
            .unwrap()
            .unwrap();
        let mut prepared = stage(&parent, b"proposed", 0o644).unwrap();
        if !prepared.linked {
            assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 0);
        }
        prepared.verify(&parent, b"proposed").unwrap();
        fs::write(&target, b"external create").unwrap();
        assert!(prepared.install(&parent, b"proposed", None).is_err());
        cleanup_stage(&parent.directory, &prepared);
        assert_eq!(fs::read(&target).unwrap(), b"external create");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
    }

    #[test]
    fn replacement_rechecks_the_target_after_materializing_the_stage() {
        let folder = tempfile::tempdir().unwrap();
        let target = folder.path().join("existing");
        fs::write(&target, b"old").unwrap();
        let parent = open_parent(&target, false, &mut Vec::new())
            .unwrap()
            .unwrap();
        let mut prepared = stage(&parent, b"proposed", 0o644).unwrap();
        let expected = leaf_identity(&parent.directory, &parent.name)
            .unwrap()
            .unwrap();
        fs::write(&target, b"external change").unwrap();
        let error = prepared
            .install(&parent, b"proposed", Some(&expected))
            .unwrap_err();
        assert!(error.to_string().contains("target changed"));
        cleanup_stage(&parent.directory, &prepared);
        assert_eq!(fs::read(&target).unwrap(), b"external change");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
    }

    #[test]
    fn long_file_names_can_be_replaced_without_reusing_the_target_as_a_stage_name() {
        let folder = tempfile::tempdir().unwrap();
        let target = folder.path().join("a".repeat(250));
        fs::write(&target, b"old").unwrap();
        let mut transaction = Transaction::new();
        transaction.add_write(&target, b"reviewed");
        transaction.commit().unwrap();
        assert_eq!(fs::read(target).unwrap(), b"reviewed");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
    }

    #[test]
    fn named_staging_fallback_can_publish_a_complete_batch() {
        let folder = tempfile::tempdir().unwrap();
        let existing = folder.path().join("existing");
        let created = folder.path().join("created");
        fs::write(&existing, b"original").unwrap();
        let mut transaction = Transaction::new();
        transaction.add_write(&existing, b"reviewed replacement");
        transaction.add_write(&created, b"reviewed creation");
        let outcome = commit_with_observer(
            &transaction.ops,
            || Ok(()),
            || {},
            |parent, bytes, mode| {
                let temporary = name(temp_path(Path::new("transaction")).as_os_str())?;
                stage_named(parent, temporary, bytes, mode)
            },
        )
        .unwrap();
        assert_eq!(outcome.written, 2);
        assert_eq!(fs::read(&existing).unwrap(), b"reviewed replacement");
        assert_eq!(fs::read(&created).unwrap(), b"reviewed creation");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 2);
    }

    #[test]
    fn ancestor_and_leaf_symlinks_cannot_redirect_writes_or_deletes() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("target"), b"outside").unwrap();
        symlink(outside.path(), root.path().join("link")).unwrap();
        symlink(outside.path().join("target"), root.path().join("leaf")).unwrap();
        for target in [root.path().join("link/target"), root.path().join("leaf")] {
            let mut transaction = Transaction::new();
            transaction.add_write(&target, b"changed".to_vec());
            assert!(transaction.commit().is_err());
            let mut deletion = Transaction::new();
            deletion.add_delete(target);
            assert!(deletion.commit().is_err());
            assert_eq!(fs::read(outside.path().join("target")).unwrap(), b"outside");
        }
        assert!(root.path().join("leaf").is_symlink());
    }

    #[test]
    fn swapped_parent_is_refused_and_cleanup_uses_the_original_directory() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let parent = root.path().join("parent");
        fs::create_dir(&parent).unwrap();
        fs::write(parent.join("target"), b"original").unwrap();
        fs::write(outside.path().join("target"), b"outside").unwrap();
        let mut transaction = Transaction::new();
        transaction.add_write(parent.join("target"), b"changed".to_vec());
        assert!(transaction
            .commit_checked(|| {
                fs::rename(&parent, root.path().join("moved")).unwrap();
                symlink(outside.path(), &parent).unwrap();
                Ok(())
            })
            .is_err());
        assert_eq!(fs::read(outside.path().join("target")).unwrap(), b"outside");
        assert_eq!(
            fs::read(root.path().join("moved/target")).unwrap(),
            b"original"
        );
        assert_eq!(fs::read_dir(root.path().join("moved")).unwrap().count(), 1);
        assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 1);
    }

    #[test]
    fn default_transaction_guard_rejects_late_external_edits() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        fs::write(&target, b"original").unwrap();
        let mut transaction = Transaction::new();
        transaction.add_write(&target, b"changed".to_vec());
        let error = transaction
            .commit_checked(|| {
                fs::write(&target, b"external edit").unwrap();
                Ok(())
            })
            .unwrap_err();
        assert!(error.to_string().contains("target changed"));
        assert_eq!(fs::read(&target).unwrap(), b"external edit");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn tampered_staging_is_never_published() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        fs::write(&target, b"original").unwrap();
        let mut transaction = Transaction::new();
        transaction.add_write(&target, b"approved".to_vec());
        let staging_name = ".named.zoc_tmp_1";
        let error = commit_with_observer(
            &transaction.ops,
            || {
                fs::write(root.path().join(staging_name), b"tampered").unwrap();
                Ok(())
            },
            || {},
            |parent, bytes, mode| {
                stage_named(parent, CString::new(staging_name).unwrap(), bytes, mode)
            },
        )
        .unwrap_err();
        assert!(error.to_string().contains("staging file changed"));
        assert_eq!(fs::read(&target).unwrap(), b"original");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn oversized_sparse_preimages_and_special_files_refuse_before_staging() {
        let root = tempfile::tempdir().unwrap();
        let sparse = root.path().join("sparse");
        File::create(&sparse)
            .unwrap()
            .set_len(MAX_FILE + 1)
            .unwrap();
        let fifo = root.path().join("fifo");
        let fifo_name = name(fifo.as_os_str()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo_name.as_ptr(), 0o600) }, 0);
        for target in [&sparse, &fifo] {
            let mut transaction = Transaction::new();
            transaction.add_write(target, b"changed".to_vec());
            assert!(transaction.commit().is_err());
        }
        assert_eq!(fs::metadata(sparse).unwrap().len(), MAX_FILE + 1);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[test]
    fn duplicate_targets_refuse_before_creating_directories() {
        let root = tempfile::tempdir().unwrap();
        let mut transaction = Transaction::new();
        transaction.add_write(root.path().join("new/file"), b"first".to_vec());
        transaction.add_delete(root.path().join("new/file"));
        assert!(transaction
            .commit()
            .unwrap_err()
            .to_string()
            .contains("duplicate"));
        assert!(!root.path().join("new").exists());
    }

    fn partially_applied<'a>(root: &Path, operations: &'a [FileOp]) -> Preparation<'a> {
        let mut preparation = Preparation {
            entries: Vec::new(),
            directories: Vec::new(),
            committed: false,
        };
        for operation in operations {
            let path = absolute(operation.path()).unwrap();
            let parent = open_parent(&path, true, &mut preparation.directories)
                .unwrap()
                .unwrap();
            let original = capture(&parent.directory, &parent.name, MAX_TOTAL).unwrap();
            let FileOp::Write { content, .. } = operation else {
                panic!("test requires writes")
            };
            let staged = stage(&parent, content, 0o644).unwrap();
            preparation.entries.push(Entry {
                operation,
                path,
                parent: Some(parent),
                original,
                stage: Some(staged),
                applied: false,
            });
        }
        let first = &mut preparation.entries[0];
        let parent = first.parent.as_ref().unwrap();
        let FileOp::Write { content, .. } = first.operation else {
            unreachable!();
        };
        first
            .stage
            .as_mut()
            .unwrap()
            .install(
                parent,
                content,
                first.original.as_ref().map(|state| &state.identity),
            )
            .unwrap();
        first.applied = true;
        assert_eq!(fs::read(root.join("first")).unwrap(), b"applied");
        preparation
    }

    #[test]
    fn rollback_restores_only_applied_files_and_preserves_untouched_external_edits() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("first"), b"first original").unwrap();
        fs::write(root.path().join("second"), b"second original").unwrap();
        let operations = [
            FileOp::Write {
                path: root.path().join("first"),
                content: b"applied".to_vec(),
                mode: None,
            },
            FileOp::Write {
                path: root.path().join("second"),
                content: b"pending".to_vec(),
                mode: None,
            },
        ];
        let mut preparation = partially_applied(root.path(), &operations);
        fs::write(root.path().join("second"), b"external edit").unwrap();
        assert!(rollback(&mut preparation).is_empty());
        drop(preparation);
        assert_eq!(
            fs::read(root.path().join("first")).unwrap(),
            b"first original"
        );
        assert_eq!(
            fs::read(root.path().join("second")).unwrap(),
            b"external edit"
        );
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
    }

    #[test]
    fn rollback_conflict_preserves_external_edit_and_requires_checkpoint_recovery() {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join("first"), b"original").unwrap();
        let operations = [FileOp::Write {
            path: root.path().join("first"),
            content: b"applied".to_vec(),
            mode: None,
        }];
        let mut preparation = partially_applied(root.path(), &operations);
        fs::write(root.path().join("first"), b"external edit").unwrap();
        let conflicts = rollback(&mut preparation);
        assert_eq!(conflicts.len(), 1);
        assert!(conflicts[0].contains("rollback conflict"));
        drop(preparation);
        assert_eq!(
            fs::read(root.path().join("first")).unwrap(),
            b"external edit"
        );
    }

    #[test]
    fn inherited_and_explicit_executable_modes_survive_atomic_replacement() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("script");
        fs::write(&target, b"original").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o750)).unwrap();
        let mut transaction = Transaction::new();
        transaction.add_write(&target, b"changed".to_vec());
        transaction.commit().unwrap();
        assert_eq!(fs::metadata(&target).unwrap().mode() & 0o7777, 0o750);
        let mut restore = Transaction::new();
        restore.add_write_with_mode(&target, b"restored".to_vec(), Some(0o755));
        restore.commit().unwrap();
        assert_eq!(fs::metadata(target).unwrap().mode() & 0o7777, 0o755);
    }

    #[test]
    fn failed_stage_cleanup_preserves_a_replacement_inode() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        let parent = open_parent(&target, true, &mut Vec::new())
            .unwrap()
            .unwrap();
        let staged = stage_named(
            &parent,
            CString::new(".named.zoc_tmp_1").unwrap(),
            b"staged",
            0o644,
        )
        .unwrap();
        let staged_path = root.path().join(OsStr::from_bytes(staged.name.as_bytes()));
        // Retaining the old inode prevents immediate inode-number reuse in this regression.
        let held = File::open(&staged_path).unwrap();
        fs::remove_file(&staged_path).unwrap();
        fs::write(&staged_path, b"external replacement").unwrap();
        cleanup_stage(&parent.directory, &staged);
        assert_eq!(fs::read(&staged_path).unwrap(), b"external replacement");
        drop(held);
    }
}
