//! Engine registry — the downloadable `llama.cpp` builds, read from the project's own releases.
//!
//! ## No manifest of ours, and no hashes of ours
//!
//! The obvious shape for this is a JSON manifest on a server we run, listing builds and digests. We
//! do not run one, and inventing one would put an unaudited middleman between the user and the
//! binary that loads their weights. `ggml-org/llama.cpp` publishes a release per master commit
//! (`b10566`, `b10567`, …) whose assets already carry everything a registry needs: the exact
//! filename, the byte size, and — since GitHub started computing them in June 2025 — a
//! `sha256:` digest per asset. So the manifest *is* the release API, and the digest we verify
//! against is the publisher's, not a number we copied into this repo and let go stale.
//!
//! Two consequences worth stating plainly:
//!
//! * **The list is a request, not a page load.** Design §11's local-first rule ("no outbound
//!   request because someone opened Settings") applies here exactly as it does to the model
//!   catalog, so nothing in this module runs until the user asks for the list. The installed
//!   builds, which are on disk, need no network at all.
//! * **We do not offer what we cannot verify.** An asset whose digest GitHub did not compute is
//!   listed as unverifiable and [`engine_install`](crate::engine_install::engine_install) refuses
//!   it. That is a real refusal, not a warning: the whole reason to download an engine over the
//!   network is undone if the bytes are not checked.
//!
//! ## The asset grammar is parsed, not pattern-matched loosely
//!
//! `llama-<build>-bin-<os>[-<backend>[-<variant>]]-<arch>.<ext>` covers all 26 assets of a release,
//! and the interesting part is what it *excludes*: `cudart-llama-bin-win-cuda-12.4-x64.zip` is a
//! 391 MB CUDA redistributable and not an engine, `llama-b10566-ui.tar.gz` is the web UI, and
//! `llama-b10566-xcframework.zip` is an iOS framework. A loose "contains win-cuda" match would
//! offer all three. [`parse_asset_name`] returns `None` for anything that is not a server bundle
//! for a platform we can name, and the tests below pin every asset of a real release against it.

use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::net_guard::NetGuard;

/// One release page is enough to find the newest build with assets: the `b*` tags are cut per
/// commit, so the first entry is nearly always the one we want, and 20 covers a run of stable-line
/// `vX.Y.Z` tags (which carry no binaries) without a second page.
pub const RELEASES_URL: &str =
    "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20";

/// Hosts this feature may talk to (the same defence `model_catalog::host_is_allowed` gives the Hub).
///
/// `release-assets.githubusercontent.com` and `objects.githubusercontent.com` are where a
/// `browser_download_url` redirects; without them the download follows a 302 into a refusal.
const ALLOWED_HOSTS: &[&str] = &[
    "api.github.com",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

const USER_AGENT: &str = concat!("zoc-ai-desktop/", env!("CARGO_PKG_VERSION"));
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);

/// The inference backend a build was compiled against.
///
/// Mirrors `features/onboarding/store.ts`'s `RuntimeBackend` for the four the wizard names, plus the
/// three llama.cpp also ships. Unknown backend segments are not admitted — see [`parse_asset_name`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineBackend {
    Cpu,
    Vulkan,
    Cuda,
    Rocm,
    Sycl,
    Openvino,
    Opencl,
}

impl EngineBackend {
    fn parse(token: &str) -> Option<Self> {
        Some(match token {
            "cpu" => Self::Cpu,
            "vulkan" => Self::Vulkan,
            "cuda" => Self::Cuda,
            "rocm" | "hip" => Self::Rocm,
            "sycl" => Self::Sycl,
            "openvino" => Self::Openvino,
            "opencl" => Self::Opencl,
            _ => return None,
        })
    }

    /// Does this backend put layers on a GPU at all? The CPU build is the honest `false`.
    pub fn accelerated(self) -> bool {
        !matches!(self, Self::Cpu)
    }

    /// The wire and path spelling, identical to the serde rename above so an id and a serialized
    /// field can never disagree.
    pub fn slug(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Vulkan => "vulkan",
            Self::Cuda => "cuda",
            Self::Rocm => "rocm",
            Self::Sycl => "sycl",
            Self::Openvino => "openvino",
            Self::Opencl => "opencl",
        }
    }
}

/// How the asset is packed. Linux and macOS ship `.tar.gz`; Windows ships `.zip`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Archive {
    TarGz,
    Zip,
}

/// One downloadable build, as the renderer draws it.
///
/// `sha256` is `Option` because the digest is GitHub's and an asset uploaded before June 2025 has
/// none. It is carried rather than dropped so the row can say *why* it cannot be installed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EngineBuild {
    /// `b10566-vulkan-x64` — stable across releases of the same variant, and the install directory
    /// name. Derived from the asset, never from a renderer string.
    pub id: String,
    /// The release tag the asset belongs to (`b10566`).
    pub build: String,
    /// The asset filename, which is what [`crate::engine_install`] re-resolves against the API.
    pub asset: String,
    pub backend: EngineBackend,
    /// `12.4` for CUDA, `7.14` for ROCm, `fp16` for SYCL — whatever the name carried after the
    /// backend. `None` when the backend segment stood alone.
    pub backend_variant: Option<String>,
    /// `ubuntu` | `macos` | `win` | `android`, as the asset spells it.
    pub os: String,
    /// `x64` | `arm64` | `s390x`.
    pub arch: String,
    pub size_bytes: u64,
    pub sha256: Option<String>,
    pub url: String,
    pub archive: Archive,
}

/// What one asset name decomposed into, before it becomes an [`EngineBuild`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedAsset {
    pub build: String,
    pub os: String,
    pub arch: String,
    pub backend: EngineBackend,
    pub backend_variant: Option<String>,
    pub archive: Archive,
}

/// The operating systems the release names, as it spells them.
const KNOWN_OS: &[&str] = &["ubuntu", "macos", "win", "android"];
/// The architectures the release names. `s390x` is parsed so it can be filtered rather than
/// mistaken for a backend token.
const KNOWN_ARCH: &[&str] = &["x64", "arm64", "s390x"];

/// `llama-b10566-bin-ubuntu-vulkan-x64.tar.gz` → the six facts that identify a build.
///
/// `None` means "not an engine bundle", and every rejection is deliberate:
///
/// * no `llama-` prefix — `cudart-llama-bin-win-cuda-12.4-x64.zip`, a CUDA redistributable;
/// * no `-bin-` segment — `llama-b10566-ui.tar.gz`, `llama-b10566-xcframework.zip`;
/// * a build tag that is not `b<digits>` — the stable `vX.Y.Z` line, which ships no binaries;
/// * an unknown OS, arch, or backend token — offering a build we cannot name is how a user ends up
///   installing a SYCL bundle onto a machine with no oneAPI runtime and no way to know why.
pub fn parse_asset_name(name: &str) -> Option<ParsedAsset> {
    let (stem, archive) = if let Some(stem) = name.strip_suffix(".tar.gz") {
        (stem, Archive::TarGz)
    } else if let Some(stem) = name.strip_suffix(".zip") {
        (stem, Archive::Zip)
    } else {
        return None;
    };

    let (build, tail) = stem.strip_prefix("llama-")?.split_once("-bin-")?;
    // `b` + digits. The prefix alone would admit `bin`; the digit check is what makes this a tag.
    if !build.starts_with('b') || build.len() < 2 || !build[1..].bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }

    let tokens: Vec<&str> = tail.split('-').collect();
    let [os, middle @ .., arch] = tokens.as_slice() else {
        return None;
    };
    if !KNOWN_OS.contains(os) || !KNOWN_ARCH.contains(arch) {
        return None;
    }

    // No backend segment is the plain CPU build, which is how ubuntu, macOS and android spell it.
    // Windows writes `cpu` explicitly and parses through the same arm.
    let (backend, backend_variant) = match middle {
        [] => (EngineBackend::Cpu, None),
        [head, rest @ ..] => (
            EngineBackend::parse(head)?,
            (!rest.is_empty()).then(|| rest.join("-")),
        ),
    };

    Some(ParsedAsset {
        build: build.to_string(),
        os: (*os).to_string(),
        arch: (*arch).to_string(),
        backend,
        backend_variant,
        archive,
    })
}

/// `b10566-cuda-12.4-x64` — the install directory name and the row's key.
///
/// Built from the parse, never from anything a caller sent: it becomes a path component, and the
/// only characters it can contain are the ones the asset grammar above already accepted.
pub fn build_id(parsed: &ParsedAsset) -> String {
    let backend = parsed.backend.slug();
    match &parsed.backend_variant {
        Some(variant) => format!("{}-{}-{}-{}", parsed.build, backend, variant, parsed.arch),
        None => format!("{}-{}-{}", parsed.build, backend, parsed.arch),
    }
}

/// This build's own platform, in the release's vocabulary.
///
/// `linux` is spelled `ubuntu` because that is what the asset is called; the binaries are ordinary
/// glibc builds and the name is the publisher's, not a distribution claim we are making.
pub fn current_os() -> &'static str {
    if cfg!(target_os = "windows") {
        "win"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "ubuntu"
    }
}

pub fn current_arch() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "s390x") {
        "s390x"
    } else {
        "x64"
    }
}

/// Is `host` one of ours, or a subdomain of one? Same shape, and the same reasoning, as
/// `model_catalog::host_is_allowed` — a bare `ends_with` would admit `evilgithub.com`.
pub fn host_is_allowed(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    ALLOWED_HOSTS
        .iter()
        .any(|allowed| host == *allowed || host.ends_with(&format!(".{allowed}")))
}

// ── The release payload ───────────────────────────────────────────────────

/// The three release fields this feature reads. Everything else in a 40 KB release object —
/// author, reactions, body — is ignored rather than mirrored.
#[derive(Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

/// `digest` is the field GitHub added in June 2025, formatted `sha256:<hex>`. `default` rather than
/// required: an older asset predates it, and that must list as unverifiable rather than fail the
/// whole page to parse.
#[derive(Deserialize)]
struct GhAsset {
    name: String,
    size: u64,
    #[serde(default)]
    digest: Option<String>,
    browser_download_url: String,
}

/// `sha256:abc…` → `abc…`, lowercased, and only when it is a well-formed SHA-256.
///
/// A digest in another algorithm is dropped rather than stored: the verifier hashes with SHA-256,
/// so keeping a `sha512:` value would mean comparing two different functions' output.
fn parse_digest(raw: &str) -> Option<String> {
    let hex = raw.strip_prefix("sha256:")?.trim().to_ascii_lowercase();
    (hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit())).then_some(hex)
}

/// What the renderer draws: one release's builds for *this* machine, and the backend the probe says
/// it should prefer.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct EngineCatalog {
    /// The release tag the list came from (`b10566`).
    pub build: String,
    /// The backend this machine's GPU can actually use — from `hardware-probe`, not from a guess.
    pub recommended: EngineBackend,
    /// Whether that recommendation is present in the list, which is a fact about upstream's build
    /// matrix on the day it is read and not a constant. b10566 shipped no Ubuntu ROCm build, so an AMD
    /// Linux machine's recommendation was a backend nobody published; b10621 ships
    /// `llama-b10621-bin-ubuntu-rocm-7.14-x64.tar.gz` and the same machine now has its build. Nothing
    /// here hardcodes either state — CUDA on Linux is the gap that remains today — and the page says
    /// which it is rather than silently promoting Vulkan to "recommended".
    pub recommended_available: bool,
    pub os: String,
    pub arch: String,
    pub builds: Vec<EngineBuild>,
}

/// Order for the list: the recommended backend first, then Vulkan as the vendor-neutral accelerated
/// option, then any other accelerated build, then CPU.
pub fn rank_for(backend: EngineBackend, recommended: EngineBackend) -> u8 {
    if backend == recommended {
        0
    } else if backend == EngineBackend::Vulkan {
        1
    } else if backend.accelerated() {
        2
    } else {
        3
    }
}

/// The backend a probed machine should prefer — the Rust half of
/// `features/onboarding/store.ts`'s `recommendedRuntime`, and deliberately the same rules: the bound
/// driver outranks the vendor id, because an NVIDIA card on `nouveau` has no CUDA.
pub fn recommended_backend(profile: &hardware_probe::HardwareProfile) -> EngineBackend {
    let driver = profile
        .gpu_driver
        .as_deref()
        .unwrap_or("")
        .to_ascii_lowercase();
    if driver == "nvidia" || driver == "nvidia_drm" {
        return EngineBackend::Cuda;
    }
    if driver == "amdgpu" {
        return EngineBackend::Rocm;
    }
    match profile.gpu_count {
        Some(count) if count > 0 => EngineBackend::Vulkan,
        _ => EngineBackend::Cpu,
    }
}

/// Turn a `/releases` body into this machine's build list.
///
/// Pure, so the whole mapping — grammar, platform filter, digest handling, ordering — is tested
/// against a real release payload instead of a live request. The release chosen is the **first entry
/// that has at least one engine asset for this platform**, not the first entry: the stable `vX.Y.Z`
/// tags carry a single 7-byte text file, and picking one of those would show an empty list on a
/// machine whose builds are two entries down.
pub fn catalog_from_releases(
    body: &str,
    os: &str,
    arch: &str,
    recommended: EngineBackend,
) -> Result<EngineCatalog, String> {
    let releases: Vec<GhRelease> =
        serde_json::from_str(body).map_err(|e| format!("release list did not parse: {e}"))?;

    for release in &releases {
        let mut builds: Vec<EngineBuild> = release
            .assets
            .iter()
            .filter_map(|asset| {
                let parsed = parse_asset_name(&asset.name)?;
                (parsed.os == os && parsed.arch == arch).then(|| EngineBuild {
                    id: build_id(&parsed),
                    build: parsed.build.clone(),
                    asset: asset.name.clone(),
                    backend: parsed.backend,
                    backend_variant: parsed.backend_variant.clone(),
                    os: parsed.os.clone(),
                    arch: parsed.arch.clone(),
                    size_bytes: asset.size,
                    sha256: asset.digest.as_deref().and_then(parse_digest),
                    url: asset.browser_download_url.clone(),
                    archive: parsed.archive,
                })
            })
            .collect();
        if builds.is_empty() {
            continue;
        }
        builds.sort_by(|a, b| {
            rank_for(a.backend, recommended)
                .cmp(&rank_for(b.backend, recommended))
                // Newest toolkit first within a backend (`cuda-13.3` above `cuda-12.4`), then by
                // name so the order is stable across calls.
                .then_with(|| b.backend_variant.cmp(&a.backend_variant))
                .then_with(|| a.asset.cmp(&b.asset))
        });
        return Ok(EngineCatalog {
            build: release.tag_name.clone(),
            recommended,
            recommended_available: builds.iter().any(|b| b.backend == recommended),
            os: os.to_string(),
            arch: arch.to_string(),
            builds,
        });
    }

    Err(format!(
        "no llama.cpp release in the last {} publishes an engine for {os}-{arch}",
        releases.len()
    ))
}

// ── The one request this module makes ─────────────────────────────────────

/// Metadata client. A whole-request timeout is right here and wrong for the bytes stream — see
/// `engine_install::download_client`, which drops it for exactly that reason.
fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| format!("http client: {e}"))
}

/// Two gates before a socket exists: the central offline policy (UR8) and this feature's own host
/// allow-list. The order matters — the guard is the user's switch and must win.
pub fn require_engine_host(guard: &NetGuard, url: &str) -> Result<(), String> {
    guard.check_url(url)?;
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("engine url did not parse: {e}"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "engine url has no host".to_string())?;
    if !host_is_allowed(host) {
        return Err(format!(
            "refused an engine download from {host}: only the llama.cpp release hosts are allowed"
        ));
    }
    Ok(())
}

async fn get_text(guard: &NetGuard, url: &str) -> Result<String, String> {
    require_engine_host(guard, url)?;
    let resp = client()?
        .get(url)
        // Without this GitHub may answer with a different representation; asking for the documented
        // one is what keeps `digest` in the payload.
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("release request failed: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        // 403 here is nearly always the unauthenticated rate limit, which is a real thing a user
        // hits by pressing the button repeatedly, so it is named rather than folded into "failed".
        return Err(match status.as_u16() {
            403 | 429 => {
                "GitHub rate-limited this machine. Try again in a few minutes.".to_string()
            }
            404 => "That llama.cpp release no longer exists.".to_string(),
            other => format!("GitHub answered {other}"),
        });
    }
    resp.text()
        .await
        .map_err(|e| format!("reading release body: {e}"))
}

/// `b10566` and nothing else. A trust boundary: the tag arrives from the renderer and is
/// interpolated into a request path, so an allowlist of shape — not a `..` denylist — is what keeps
/// `/releases/tags/<tag>` from becoming a generic fetch.
pub fn validate_build_tag(tag: &str) -> Result<(), String> {
    let ok = tag.len() >= 2
        && tag.len() <= 16
        && tag.starts_with('b')
        && tag[1..].bytes().all(|b| b.is_ascii_digit());
    if ok {
        Ok(())
    } else {
        Err(format!("not a llama.cpp build tag: {tag:?}"))
    }
}

/// Re-resolve one asset against the API, and return what **GitHub** says about it.
///
/// The installer calls this instead of trusting an [`EngineBuild`] from the renderer, and that is
/// the whole point: if the renderer supplied the URL, a compromised or merely stale window could
/// point a verified-looking install at any host, and if it supplied the digest it could point it at
/// a digest that matches the wrong bytes. The renderer names a build and an asset; every fact used
/// to fetch and verify comes back over TLS from the publisher.
pub async fn resolve_asset(
    guard: &NetGuard,
    build: &str,
    asset: &str,
) -> Result<EngineBuild, String> {
    validate_build_tag(build)?;
    let url = format!("https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/{build}");
    let body = get_text(guard, &url).await?;
    let release: GhRelease =
        serde_json::from_str(&body).map_err(|e| format!("release did not parse: {e}"))?;

    let found = release
        .assets
        .iter()
        .find(|candidate| candidate.name == asset)
        .ok_or_else(|| format!("release {build} has no asset named {asset:?}"))?;
    let parsed = parse_asset_name(&found.name)
        .ok_or_else(|| format!("{asset:?} is not an engine bundle"))?;
    if parsed.os != current_os() || parsed.arch != current_arch() {
        return Err(format!(
            "{asset:?} is a {}-{} build; this machine is {}-{}",
            parsed.os,
            parsed.arch,
            current_os(),
            current_arch()
        ));
    }

    Ok(EngineBuild {
        id: build_id(&parsed),
        build: parsed.build.clone(),
        asset: found.name.clone(),
        backend: parsed.backend,
        backend_variant: parsed.backend_variant.clone(),
        os: parsed.os.clone(),
        arch: parsed.arch.clone(),
        size_bytes: found.size,
        sha256: found.digest.as_deref().and_then(parse_digest),
        url: found.browser_download_url.clone(),
        archive: parsed.archive,
    })
}

/// List the builds this machine can install. **Makes one outbound request**, and only when called:
/// design §11's local-first rule means the Runtime page draws its installed engines from disk and
/// asks for this list on a button press.
#[tauri::command]
pub async fn engine_registry_list(
    guard: tauri::State<'_, Arc<NetGuard>>,
) -> Result<EngineCatalog, String> {
    let body = get_text(&guard, RELEASES_URL).await?;
    let profile = hardware_probe::probe();
    catalog_from_releases(
        &body,
        current_os(),
        current_arch(),
        recommended_backend(&profile),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One asset object. The values are real — sizes and digests from release `b10566` — so the
    /// mapping is exercised against the payload shape GitHub actually serves rather than a
    /// simplification of it.
    fn asset(name: &str, size: u64, digest: Option<&str>) -> String {
        let digest = match digest {
            Some(value) => format!("\"{value}\""),
            None => "null".to_string(),
        };
        format!(
            r#"{{"name":"{name}","size":{size},"digest":{digest},
               "browser_download_url":"https://github.com/ggml-org/llama.cpp/releases/download/b10566/{name}",
               "state":"uploaded","download_count":7}}"#
        )
    }

    fn release(tag: &str, assets: &[String]) -> String {
        format!(
            r#"{{"tag_name":"{tag}","prerelease":true,"assets":[{}]}}"#,
            assets.join(",")
        )
    }

    const DIGEST_UBUNTU_CPU: &str =
        "sha256:0c34561d623299c113e46f9fdd97bff5b219b25554243a21a243aebc81253ea1";
    const DIGEST_UBUNTU_VULKAN: &str =
        "sha256:773b3445348b5527dfe1601a7a37d9cf0e144a1023eee115351334bdb851b164";

    /// One row of the grammar table: the asset name, and the six facts it must decompose into.
    /// A named alias rather than a bare tuple because the tuple is wide enough that clippy is right
    /// about it — and because the field order is easier to check against the table below with a name.
    type AssetCase = (
        &'static str,
        &'static str,
        &'static str,
        EngineBackend,
        Option<&'static str>,
        Archive,
    );

    /// Every distinct shape release `b10566` publishes, with the fact each one turns into.
    #[test]
    fn parses_every_asset_shape_the_release_publishes() {
        let cases: &[AssetCase] = &[
            // No backend segment is the plain CPU build.
            (
                "llama-b10566-bin-ubuntu-x64.tar.gz",
                "ubuntu",
                "x64",
                EngineBackend::Cpu,
                None,
                Archive::TarGz,
            ),
            (
                "llama-b10566-bin-ubuntu-arm64.tar.gz",
                "ubuntu",
                "arm64",
                EngineBackend::Cpu,
                None,
                Archive::TarGz,
            ),
            (
                "llama-b10566-bin-ubuntu-s390x.tar.gz",
                "ubuntu",
                "s390x",
                EngineBackend::Cpu,
                None,
                Archive::TarGz,
            ),
            (
                "llama-b10566-bin-macos-arm64.tar.gz",
                "macos",
                "arm64",
                EngineBackend::Cpu,
                None,
                Archive::TarGz,
            ),
            (
                "llama-b10566-bin-macos-x64.tar.gz",
                "macos",
                "x64",
                EngineBackend::Cpu,
                None,
                Archive::TarGz,
            ),
            (
                "llama-b10566-bin-android-arm64.tar.gz",
                "android",
                "arm64",
                EngineBackend::Cpu,
                None,
                Archive::TarGz,
            ),
            // Windows spells CPU out.
            (
                "llama-b10566-bin-win-cpu-x64.zip",
                "win",
                "x64",
                EngineBackend::Cpu,
                None,
                Archive::Zip,
            ),
            (
                "llama-b10566-bin-ubuntu-vulkan-x64.tar.gz",
                "ubuntu",
                "x64",
                EngineBackend::Vulkan,
                None,
                Archive::TarGz,
            ),
            (
                "llama-b10566-bin-win-vulkan-x64.zip",
                "win",
                "x64",
                EngineBackend::Vulkan,
                None,
                Archive::Zip,
            ),
            // A versioned toolkit keeps its version as the variant.
            (
                "llama-b10566-bin-win-cuda-12.4-x64.zip",
                "win",
                "x64",
                EngineBackend::Cuda,
                Some("12.4"),
                Archive::Zip,
            ),
            (
                "llama-b10566-bin-win-cuda-13.4-arm64.zip",
                "win",
                "arm64",
                EngineBackend::Cuda,
                Some("13.4"),
                Archive::Zip,
            ),
            (
                "llama-b10566-bin-win-rocm-7.14-x64.zip",
                "win",
                "x64",
                EngineBackend::Rocm,
                Some("7.14"),
                Archive::Zip,
            ),
            (
                "llama-b10566-bin-ubuntu-openvino-2026.3-x64.tar.gz",
                "ubuntu",
                "x64",
                EngineBackend::Openvino,
                Some("2026.3"),
                Archive::TarGz,
            ),
            // A two-token variant that is not a version.
            (
                "llama-b10566-bin-ubuntu-sycl-fp16-x64.tar.gz",
                "ubuntu",
                "x64",
                EngineBackend::Sycl,
                Some("fp16"),
                Archive::TarGz,
            ),
            (
                "llama-b10566-bin-win-opencl-adreno-arm64.zip",
                "win",
                "arm64",
                EngineBackend::Opencl,
                Some("adreno"),
                Archive::Zip,
            ),
        ];

        for (name, os, arch, backend, variant, archive) in cases {
            let parsed = parse_asset_name(name).unwrap_or_else(|| panic!("{name} did not parse"));
            assert_eq!(&parsed.os, os, "{name}");
            assert_eq!(&parsed.arch, arch, "{name}");
            assert_eq!(parsed.backend, *backend, "{name}");
            assert_eq!(parsed.backend_variant.as_deref(), *variant, "{name}");
            assert_eq!(parsed.archive, *archive, "{name}");
            assert_eq!(parsed.build, "b10566", "{name}");
        }
    }

    #[test]
    fn refuses_everything_in_the_release_that_is_not_an_engine() {
        for name in [
            // 391 MB of CUDA redistributable DLLs. The prefix is `cudart-llama-`, and a loose
            // "contains win-cuda" match is exactly how this ends up in the list.
            "cudart-llama-bin-win-cuda-12.4-x64.zip",
            // The web UI and the iOS framework: no `-bin-` segment.
            "llama-b10566-ui.tar.gz",
            "llama-b10566-xcframework.zip",
            // The stable line's only asset.
            "nightly-tag.txt",
            // A tag that is not `b<digits>`.
            "llama-v0.2.0-bin-ubuntu-x64.tar.gz",
            "llama-bin-bin-ubuntu-x64.tar.gz",
            // Backends, systems and architectures we cannot name.
            "llama-b10566-bin-ubuntu-quantum-x64.tar.gz",
            "llama-b10566-bin-plan9-x64.tar.gz",
            "llama-b10566-bin-ubuntu-riscv.tar.gz",
            // An archive format neither unpacker reads.
            "llama-b10566-bin-ubuntu-x64.tar.xz",
            "llama-b10566-bin-ubuntu-x64.7z",
            // Not enough segments to carry an os *and* an arch.
            "llama-b10566-bin-ubuntu.tar.gz",
        ] {
            assert!(parse_asset_name(name).is_none(), "{name} should not parse");
        }
    }

    #[test]
    fn build_id_is_derived_from_the_asset_not_from_a_caller() {
        let id = |name: &str| build_id(&parse_asset_name(name).unwrap());
        assert_eq!(id("llama-b10566-bin-ubuntu-x64.tar.gz"), "b10566-cpu-x64");
        assert_eq!(
            id("llama-b10566-bin-ubuntu-vulkan-arm64.tar.gz"),
            "b10566-vulkan-arm64"
        );
        assert_eq!(
            id("llama-b10566-bin-win-cuda-12.4-x64.zip"),
            "b10566-cuda-12.4-x64"
        );
        // Every character in an id comes from a segment the grammar admitted, which is what makes it
        // safe as a directory name.
        for name in [
            "llama-b10566-bin-ubuntu-sycl-fp16-x64.tar.gz",
            "llama-b10566-bin-win-opencl-adreno-arm64.zip",
        ] {
            let id = id(name);
            assert!(
                id.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.'),
                "{id}"
            );
            assert!(!id.contains(".."), "{id}");
        }
    }

    /// A `/releases` page shaped like the real one: the stable tag first, carrying nothing but its
    /// pointer file, then the nightly that actually has binaries.
    fn releases_page() -> String {
        let stable = release(
            "v0.2.0",
            &[asset("nightly-tag.txt", 7, Some("sha256:8638"))],
        );
        let nightly = release(
            "b10566",
            &[
                asset(
                    "llama-b10566-bin-ubuntu-x64.tar.gz",
                    16_677_356,
                    Some(DIGEST_UBUNTU_CPU),
                ),
                asset(
                    "llama-b10566-bin-ubuntu-vulkan-x64.tar.gz",
                    33_296_263,
                    Some(DIGEST_UBUNTU_VULKAN),
                ),
                asset("llama-b10566-bin-ubuntu-arm64.tar.gz", 13_538_511, None),
                asset("llama-b10566-bin-win-cuda-12.4-x64.zip", 250_963_000, None),
                asset("llama-b10566-bin-win-cuda-13.3-x64.zip", 146_890_631, None),
                asset("cudart-llama-bin-win-cuda-12.4-x64.zip", 391_443_627, None),
                asset("llama-b10566-ui.tar.gz", 3_081_744, None),
            ],
        );
        format!("[{stable},{nightly}]")
    }

    #[test]
    fn skips_the_stable_release_that_carries_no_binaries() {
        let catalog =
            catalog_from_releases(&releases_page(), "ubuntu", "x64", EngineBackend::Vulkan)
                .unwrap();
        // `v0.2.0` is first in the payload and has one 7-byte text asset. Picking it would draw an
        // empty list on a machine whose builds are one entry down.
        assert_eq!(catalog.build, "b10566");
    }

    #[test]
    fn lists_only_this_platform() {
        let catalog =
            catalog_from_releases(&releases_page(), "ubuntu", "x64", EngineBackend::Vulkan)
                .unwrap();
        let assets: Vec<&str> = catalog.builds.iter().map(|b| b.asset.as_str()).collect();
        assert_eq!(
            assets,
            vec![
                "llama-b10566-bin-ubuntu-vulkan-x64.tar.gz",
                "llama-b10566-bin-ubuntu-x64.tar.gz",
            ]
        );
        // A Windows machine gets the Windows pair, newest toolkit first, and never the redistributable.
        let win =
            catalog_from_releases(&releases_page(), "win", "x64", EngineBackend::Cuda).unwrap();
        let win_assets: Vec<&str> = win.builds.iter().map(|b| b.asset.as_str()).collect();
        assert_eq!(
            win_assets,
            vec![
                "llama-b10566-bin-win-cuda-13.3-x64.zip",
                "llama-b10566-bin-win-cuda-12.4-x64.zip",
            ]
        );
    }

    #[test]
    fn reports_a_recommendation_upstream_does_not_publish() {
        // The AMD Linux case, and it is not hypothetical: release b10566 lists the Ubuntu ROCm build
        // as DISABLED, so the backend this machine should use is one nobody ships. The list must say
        // that rather than quietly relabel Vulkan as recommended.
        let catalog =
            catalog_from_releases(&releases_page(), "ubuntu", "x64", EngineBackend::Rocm).unwrap();
        assert!(!catalog.recommended_available);
        assert_eq!(catalog.recommended, EngineBackend::Rocm);
        // Vulkan still sorts first, as the vendor-neutral accelerated option.
        assert_eq!(catalog.builds[0].backend, EngineBackend::Vulkan);
        assert_eq!(catalog.builds.last().unwrap().backend, EngineBackend::Cpu);
    }

    #[test]
    fn an_amd_linux_machine_is_offered_the_rocm_build_upstream_now_ships() {
        // The counterpart to the test above, and the machine this was last exercised on: two amdgpu
        // cards, so `recommended_backend` says ROCm. Release b10621 publishes
        // `llama-b10621-bin-ubuntu-rocm-7.14-x64.tar.gz`, which b10566 did not — the build matrix moves,
        // so the *recommendation* has to be data, and this is the case that says it is. ROCm sorts
        // first, Vulkan second, CPU last, and the "no build for your GPU" strip stays off.
        let page = release(
            "b10621",
            &[
                asset(
                    "llama-b10621-bin-ubuntu-x64.tar.gz",
                    15_000_000,
                    Some(DIGEST_UBUNTU_CPU),
                ),
                asset(
                    "llama-b10621-bin-ubuntu-vulkan-x64.tar.gz",
                    22_000_000,
                    Some(DIGEST_UBUNTU_VULKAN),
                ),
                asset(
                    "llama-b10621-bin-ubuntu-rocm-7.14-x64.tar.gz",
                    480_000_000,
                    None,
                ),
                // Not ours: a Windows asset and the CUDA redistributable must not reach an Ubuntu list.
                asset("llama-b10621-bin-win-cuda-13.3-x64.zip", 500_000_000, None),
                asset("cudart-llama-bin-win-cuda-13.3-x64.zip", 300_000_000, None),
            ],
        );
        let catalog =
            catalog_from_releases(&format!("[{page}]"), "ubuntu", "x64", EngineBackend::Rocm)
                .unwrap();
        assert!(catalog.recommended_available);
        assert_eq!(
            catalog.builds.iter().map(|b| b.backend).collect::<Vec<_>>(),
            vec![
                EngineBackend::Rocm,
                EngineBackend::Vulkan,
                EngineBackend::Cpu
            ]
        );
        assert_eq!(catalog.builds[0].backend_variant.as_deref(), Some("7.14"));
        // Published without a digest in this payload, so the row must refuse to install rather than
        // download 480 MB it cannot verify.
        assert!(catalog.builds[0].sha256.is_none());
    }

    #[test]
    fn orders_recommended_then_vulkan_then_accelerated_then_cpu() {
        use EngineBackend::*;
        let ranks = |recommended: EngineBackend| {
            [Cuda, Vulkan, Sycl, Cpu].map(|backend| rank_for(backend, recommended))
        };
        assert_eq!(ranks(Cuda), [0, 1, 2, 3]);
        assert_eq!(ranks(Vulkan), [2, 0, 2, 3]);
        // A CPU-only machine puts the CPU build first and the accelerated ones after it.
        assert_eq!(ranks(Cpu), [2, 1, 2, 0]);
    }

    #[test]
    fn carries_only_a_sha256_digest_and_says_when_there_is_none() {
        let catalog =
            catalog_from_releases(&releases_page(), "ubuntu", "x64", EngineBackend::Vulkan)
                .unwrap();
        let vulkan = &catalog.builds[0];
        assert_eq!(
            vulkan.sha256.as_deref(),
            Some("773b3445348b5527dfe1601a7a37d9cf0e144a1023eee115351334bdb851b164")
        );
        assert_eq!(vulkan.size_bytes, 33_296_263);

        // An asset GitHub never hashed keeps `None`, and the install path refuses it rather than
        // downloading 250 MB it cannot check.
        let win =
            catalog_from_releases(&releases_page(), "win", "x64", EngineBackend::Cuda).unwrap();
        assert!(win.builds.iter().all(|b| b.sha256.is_none()));

        // Only SHA-256, and only well-formed: another algorithm or a truncated hex string is dropped
        // rather than compared against a different function's output.
        assert!(parse_digest("sha256:8638").is_none());
        assert!(parse_digest(&format!("sha512:{}", "a".repeat(64))).is_none());
        assert!(
            parse_digest(&format!("sha256:{}", "A".repeat(64))).as_deref()
                == Some(&*"a".repeat(64))
        );
        assert!(parse_digest(&format!("sha256:{}", "g".repeat(64))).is_none());
    }

    #[test]
    fn refuses_a_build_tag_that_could_steer_the_request() {
        assert!(validate_build_tag("b10566").is_ok());
        assert!(validate_build_tag("b1").is_ok());
        for bad in [
            "",
            "b",
            "v0.2.0",
            "../../../etc/passwd",
            "b10566/../../secrets",
            "b10566?x=1",
            "b10566#frag",
            "latest",
            "b99999999999999999999",
        ] {
            assert!(validate_build_tag(bad).is_err(), "{bad} should be refused");
        }
    }

    #[test]
    fn host_allowlist_refuses_lookalikes() {
        for host in [
            "api.github.com",
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "API.GITHUB.COM",
            "github.com.",
        ] {
            assert!(host_is_allowed(host), "{host}");
        }
        for host in [
            "evilgithub.com",
            "github.com.evil.example",
            "githubusercontent.com.evil.example",
            "huggingface.co",
            "raw.githubusercontent.com.attacker.dev",
        ] {
            assert!(!host_is_allowed(host), "{host}");
        }
    }

    #[test]
    fn recommends_the_backend_the_bound_driver_can_load() {
        use hardware_probe::HardwareProfile;
        let with = |driver: Option<&str>, count: Option<usize>| {
            recommended_backend(&HardwareProfile {
                gpu_driver: driver.map(str::to_string),
                gpu_count: count,
                ..HardwareProfile::default()
            })
        };
        assert_eq!(with(Some("nvidia"), Some(1)), EngineBackend::Cuda);
        assert_eq!(with(Some("amdgpu"), Some(1)), EngineBackend::Rocm);
        // An NVIDIA card on nouveau has no CUDA; Vulkan is what remains. Same rule as the wizard's.
        assert_eq!(with(Some("nouveau"), Some(1)), EngineBackend::Vulkan);
        assert_eq!(with(Some("i915"), Some(1)), EngineBackend::Vulkan);
        assert_eq!(with(None, None), EngineBackend::Cpu);
        assert_eq!(with(None, Some(0)), EngineBackend::Cpu);
    }

    #[test]
    fn this_platform_is_one_the_grammar_names() {
        assert!(KNOWN_OS.contains(&current_os()));
        assert!(KNOWN_ARCH.contains(&current_arch()));
    }

    #[test]
    fn an_empty_release_list_is_an_error_not_an_empty_page() {
        // A silent empty list reads as "there are no builds", which is a claim about upstream we
        // cannot make from a payload that failed to contain any.
        assert!(catalog_from_releases("[]", "ubuntu", "x64", EngineBackend::Cpu).is_err());
        assert!(catalog_from_releases("not json", "ubuntu", "x64", EngineBackend::Cpu).is_err());
    }
}
