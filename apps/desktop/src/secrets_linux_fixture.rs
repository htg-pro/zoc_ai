//! Real Linux Secret Service qualification for the production credential store.

use std::io::Write as _;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use super::{
    decode_master, encode_master, keychain_set_verified, random_bytes, read_vault, vault_path,
    write_vault, KeyStore, SecretBackend, SecretVault, SystemKeyStore, VaultEntries,
    MASTER_KEY_NAME, MASTER_SECRET_BYTES,
};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

const PHASE: &str = "ZOC_TEST_PRIVATE_SECRET_PHASE";
const SESSION: &str = "ZOC_TEST_PRIVATE_SECRET_SESSION";
const MARKER: &str = ".zoc-private-secret-fixture";
const MARKER_CONTENTS: &[u8] = b"zoc-private-secret-fixture-v1";
const DIRECT: &str = "qualification.secret-service.direct";
const ENCRYPTED: &str = "qualification.secret-service.encrypted";
const DIRECT_VALUE: &str = "zoc-synthetic-os-store-canary";
const ENCRYPTED_VALUE: &str = "zoc-synthetic-encrypted-vault-canary";
const WORKER: &str = "secrets::linux_fixture::credential_fixture_worker";
const SECRET_DEST: &str = "org.freedesktop.secrets";
const SECRET_PATH: &str = "/org/freedesktop/secrets";

struct OwnedChild(Child);

impl Drop for OwnedChild {
    fn drop(&mut self) {
        // Only handles spawned by this fixture are signalled. Every D-Bus and
        // keyring phase runs in the foreground so its process is owned here.
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn bus_address(session: &Path) -> String {
    format!("unix:path={}", session.join("bus").display())
}

fn command(program: &Path, profile: &Path, session: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("HOME", profile)
        .env("XDG_DATA_HOME", profile.join("data"))
        .env("XDG_CONFIG_HOME", profile.join("config"))
        .env("XDG_CACHE_HOME", profile.join("cache"))
        .env("XDG_RUNTIME_DIR", session)
        .env("GNOME_KEYRING_CONTROL", session.join("control"))
        .env("DBUS_SESSION_BUS_ADDRESS", bus_address(session))
        .env(SESSION, session);
    command
}

fn wait_until(label: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if ready() {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    panic!("Private Secret Service fixture timed out: {label}");
}

struct PrivateService<'a> {
    profile: &'a Path,
    session: PathBuf,
    // The keyring is stopped before the bus, then another pair can reopen the
    // same private storage using the same fixture unlock password.
    _keyring: OwnedChild,
    _bus: OwnedChild,
}

fn start_service<'a>(profile: &'a Path, name: &str) -> PrivateService<'a> {
    let session = profile.join(name);
    super::ensure_dir_owner_only(&session.join("control")).expect("private service runtime");
    let address = bus_address(&session);
    let config = profile.join("bus.conf");
    let mut bus = OwnedChild(
        command(Path::new("/usr/bin/dbus-daemon"), profile, &session)
            .arg("--config-file")
            .arg(config)
            .arg("--nofork")
            .arg("--address")
            .arg(address)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .expect("start the fixture's private D-Bus daemon"),
    );
    wait_until("D-Bus socket", || {
        assert!(
            bus.0.try_wait().expect("poll private D-Bus").is_none(),
            "private D-Bus exited before its socket was ready"
        );
        std::fs::symlink_metadata(session.join("bus"))
            .is_ok_and(|stat| stat.file_type().is_socket())
    });

    let mut keyring = OwnedChild(
        command(
            Path::new("/usr/bin/gnome-keyring-daemon"),
            profile,
            &session,
        )
        .args(["--foreground", "--unlock", "--components=secrets"])
        .arg("--control-directory")
        .arg(session.join("control"))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .expect("start the fixture's private keyring"),
    );
    keyring
        .0
        .stdin
        .take()
        .expect("isolated keyring input")
        .write_all(b"zoc-private-fixture-unlock-only")
        .expect("unlock isolated fixture keyring");
    let owner = format!("(uint32 {},)", keyring.0.id());
    wait_until("owned Secret Service name", || {
        assert!(
            keyring
                .0
                .try_wait()
                .expect("poll private keyring")
                .is_none(),
            "private keyring exited before owning Secret Service"
        );
        command(Path::new("/usr/bin/gdbus"), profile, &session)
            .args([
                "call",
                "--session",
                "--timeout",
                "1",
                "--dest",
                "org.freedesktop.DBus",
                "--object-path",
                "/org/freedesktop/DBus",
                "--method",
                "org.freedesktop.DBus.GetConnectionUnixProcessID",
                SECRET_DEST,
            ])
            .stderr(Stdio::null())
            .output()
            .is_ok_and(|output| {
                output.status.success() && String::from_utf8_lossy(&output.stdout).trim() == owner
            })
    });
    let status = command(Path::new("/usr/bin/gdbus"), profile, &session)
        .args([
            "call",
            "--session",
            "--timeout",
            "3",
            "--dest",
            SECRET_DEST,
            "--object-path",
            SECRET_PATH,
            "--method",
            "org.freedesktop.Secret.Service.SetAlias",
            "default",
            "/org/freedesktop/secrets/collection/login",
        ])
        .stdout(Stdio::null())
        .status()
        .expect("select the private keyring's persistent login collection");
    assert!(status.success(), "private login collection is unavailable");
    PrivateService {
        profile,
        session,
        _keyring: keyring,
        _bus: bus,
    }
}

impl PrivateService<'_> {
    fn run_worker(&self, phase: &str) {
        let binary = std::env::current_exe().expect("desktop test executable");
        let mut worker = OwnedChild(
            command(&binary, self.profile, &self.session)
                .arg("--exact")
                .arg(WORKER)
                .arg("--ignored")
                .env(PHASE, phase)
                .spawn()
                .expect("run production credential store in a fresh process"),
        );
        wait_until(phase, || {
            worker
                .0
                .try_wait()
                .expect("poll native credential worker")
                .is_some_and(|status| {
                    assert!(status.success(), "credential fixture phase failed: {phase}");
                    true
                })
        });
    }
}

fn require_private_profile(profile: &Path, session: &Path, address: &str) {
    assert!(
        address == bus_address(session)
            && profile.is_absolute()
            && profile
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with("zoc-secret-fixture-"))
            && session.parent() == Some(profile)
            && session.file_name().is_some()
            && std::fs::symlink_metadata(profile)
                .is_ok_and(|stat| stat.is_dir() && stat.permissions().mode() & 0o077 == 0)
            && std::fs::read(profile.join(MARKER)).is_ok_and(|marker| marker == MARKER_CONTENTS)
            && std::fs::symlink_metadata(session)
                .is_ok_and(|stat| stat.is_dir() && stat.permissions().mode() & 0o077 == 0)
            && std::fs::symlink_metadata(session.join("bus"))
                .is_ok_and(|stat| stat.file_type().is_socket()),
        "credential fixture requires an owned private bus"
    );
}

#[test]
#[ignore = "internal worker, use integration_linux_secret_service_reopens_credentials"]
fn credential_fixture_worker() {
    let profile = std::env::var_os("HOME").expect("private fixture home");
    let profile = Path::new(&profile);
    let session = std::env::var_os(SESSION).expect("private fixture session");
    let address = std::env::var("DBUS_SESSION_BUS_ADDRESS").expect("private fixture address");
    require_private_profile(profile, Path::new(&session), &address);
    let phase = std::env::var(PHASE).expect("credential fixture phase");
    assert!(matches!(
        phase.as_str(),
        "seed" | "upgrade-seed" | "reopen" | "clear" | "empty"
    ));
    let path = vault_path();
    assert!(
        path.starts_with(profile),
        "encrypted fixture vault must be private"
    );

    let vault = SecretVault::system();
    assert_eq!(vault.backend(), SecretBackend::Keychain);
    let store = SystemKeyStore;
    match phase.as_str() {
        "seed" | "upgrade-seed" => {
            assert!(!vault.has(DIRECT) && !vault.has(ENCRYPTED) && !path.exists());
            let upgrade = phase == "upgrade-seed";
            let direct = if upgrade {
                encode_master(&random_bytes(MASTER_SECRET_BYTES).expect("fixture credential"))
            } else {
                Zeroizing::new(DIRECT_VALUE.to_owned())
            };
            let encrypted = if upgrade {
                encode_master(&random_bytes(MASTER_SECRET_BYTES).expect("fixture credential"))
            } else {
                Zeroizing::new(ENCRYPTED_VALUE.to_owned())
            };
            let write = vault.set(DIRECT, &direct).expect("durable key write");
            assert!(write.durable);
            assert_eq!(write.backend, SecretBackend::Keychain);

            // Build the same encrypted format used by the fallback. Its master
            // is retained by the real OS store, with no OS entry for its key.
            let master = random_bytes(MASTER_SECRET_BYTES).expect("fixture master");
            keychain_set_verified(&store, MASTER_KEY_NAME, &encode_master(&master))
                .expect("persist encrypted vault master in the real store");
            let entries = VaultEntries::from([(ENCRYPTED.to_owned(), encrypted)]);
            write_vault(&path, &master, &entries).expect("write encrypted fallback fixture");
            if upgrade {
                let digest = format!("{:x}", Sha256::digest(direct.as_bytes()));
                std::fs::write(profile.join("keyring-value.sha256"), digest)
                    .expect("retain only the synthetic credential digest");
            }
        }
        "reopen" => {
            assert!(store.get(DIRECT).expect("read direct entry").as_deref() == Some(DIRECT_VALUE));
            assert!(store
                .get(ENCRYPTED)
                .expect("read encrypted entry")
                .is_none());
            assert!(vault
                .get(DIRECT)
                .is_some_and(|value| value.as_str() == DIRECT_VALUE));
            assert!(
                vault
                    .get(ENCRYPTED)
                    .is_some_and(|value| value.as_str() == ENCRYPTED_VALUE),
                "new process could not open the encrypted fallback with its retained master"
            );
        }
        "clear" => {
            vault.clear(DIRECT).expect("clear direct credential");
            vault.clear(ENCRYPTED).expect("clear encrypted credential");
        }
        "empty" => {
            assert!(store.get(DIRECT).expect("read cleared entry").is_none());
            assert!(!vault.has(DIRECT) && !vault.has(ENCRYPTED));
            let master = Zeroizing::new(
                store
                    .get(MASTER_KEY_NAME)
                    .expect("read retained fixture master")
                    .expect("fixture master still exists"),
            );
            let decoded = decode_master(&master).expect("decode retained fixture master");
            assert!(read_vault(&path, &decoded)
                .expect("open cleared vault")
                .is_empty());
        }
        _ => unreachable!("validated fixture phase"),
    }
}

fn private_profile() -> tempfile::TempDir {
    tempfile::Builder::new()
        .prefix("zoc-secret-fixture-")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir_in("/tmp")
        .expect("private secret fixture directory")
}

#[test]
#[should_panic(expected = "credential fixture requires an owned private bus")]
fn refuses_socket_outside_the_private_fixture() {
    let profile = private_profile();
    require_private_profile(
        profile.path(),
        &profile.path().join("first"),
        "unix:path=/run/user/1000/bus",
    );
}

fn service_profile() -> tempfile::TempDir {
    let profile = private_profile();
    let home = profile.path();
    for folder in ["data", "config", "cache"] {
        super::ensure_dir_owner_only(&home.join(folder)).expect("private fixture directory");
    }
    std::fs::write(home.join(MARKER), MARKER_CONTENTS).unwrap();
    std::fs::write(
        home.join("bus.conf"),
        r#"<busconfig>
            <type>session</type>
            <listen>unix:tmpdir=/tmp</listen>
            <auth>EXTERNAL</auth>
            <policy context="default">
                <allow own="*"/>
                <allow send_destination="*" eavesdrop="false"/>
                <allow receive_sender="*" eavesdrop="false"/>
            </policy>
        </busconfig>"#,
    )
    .unwrap();
    profile
}

#[test]
#[ignore = "requires private Unix sockets, D-Bus, GNOME Keyring and gdbus"]
fn integration_linux_secret_service_reopens_credentials() {
    let profile = service_profile();
    let home = profile.path();
    {
        start_service(home, "first").run_worker("seed");
    }
    let encrypted_vault = home.join(".zoc-studio/secrets.vault");
    let encrypted = std::fs::read(&encrypted_vault).expect("the fixture wrote encrypted data");
    {
        let service = start_service(home, "reopened");
        service.run_worker("reopen");
        assert_eq!(
            std::fs::read(&encrypted_vault).unwrap(),
            encrypted,
            "reopening credentials must preserve the vault bytes"
        );
        service.run_worker("clear");
    }
    {
        start_service(home, "cleared").run_worker("empty");
    }
}

#[test]
#[ignore = "explicitly exports disposable upgrade seed data under /tmp"]
fn export_installed_upgrade_credential_fixture() {
    let profile = service_profile();
    start_service(profile.path(), "seed").run_worker("upgrade-seed");
    for directory in ["seed", "cache", "config"] {
        std::fs::remove_dir_all(profile.path().join(directory)).expect("remove fixture runtime");
    }
    for file in ["bus.conf", MARKER] {
        std::fs::remove_file(profile.path().join(file)).expect("remove fixture launch metadata");
    }
    let home = profile.keep();
    println!("Synthetic upgrade credential fixture: {}", home.display());
}
