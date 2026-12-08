//! `hardware-probe` — deterministic, low-latency hardware introspection for the
//! Zoc AI `Model_Allocator`.
//!
//! The allocator must pick a Model_Tier within a hard 500 ms budget (R1.2) using,
//! among other signals, a hardware profile of available GPU memory and system
//! memory expressed in gigabytes. This crate produces that [`HardwareProfile`]
//! synchronously and cheaply:
//!
//! * **System memory** is read via the portable [`sysinfo`] crate (memory feature
//!   only), which works across Linux, macOS, and Windows.
//! * **GPU memory** is a best-effort, dependency-free probe. On Linux it reads the
//!   kernel's DRM sysfs `mem_info_vram_total` files; on other platforms (or when no
//!   GPU is discoverable) it reports `None`.
//!
//! ## Missing-detection convention
//!
//! A `None` value means "could not be detected". Downstream allocator logic (and the
//! Python fallback wired up in a later task) maps a missing reading to the Local SLM
//! fallback path (R1.6). GPU memory is therefore `None` rather than `0.0` when no GPU
//! is found, so "no GPU" and "an undetectable GPU" are not conflated with a real 0 GB
//! reading.
//!
//! The crate is intentionally free of PyO3 bindings; [`probe`] is a plain synchronous
//! function so a binding can wrap it cleanly in a later task.

use serde::{Deserialize, Serialize};
use sysinfo::System;

/// Number of bytes in one gigabyte (binary, 1024^3). Memory and VRAM totals are
/// reported by the OS in bytes, so we convert with the binary gigabyte used
/// throughout the allocator's tier thresholds.
const BYTES_PER_GB: f64 = 1_073_741_824.0;

/// A snapshot of detected hardware resources.
///
/// `None` values represent an undetectable resource, which downstream allocator
/// logic treats as a signal to fall back to the Local SLM tier (R1.6).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct HardwareProfile {
    /// Detected GPU memory in gigabytes, if a GPU is present and probeable.
    pub gpu_memory_gb: Option<f64>,
    /// Detected system memory in gigabytes, if probeable.
    pub system_memory_gb: Option<f64>,
    /// Currently *available* system memory in gigabytes, if probeable.
    ///
    /// Distinct from `system_memory_gb` and not derivable from it: a model that
    /// fits in total RAM can still fail to load on a machine that is already
    /// using most of it, which is exactly the case the model picker's fit state
    /// exists to warn about (R13.6).
    pub available_memory_gb: Option<f64>,

    /* ── Which GPU, and therefore which inference runtime ────────────────────
     *
     * The probe used to report a VRAM total and nothing else, which left the app unable to answer the one
     * question onboarding §3.2 asks — "ZOC picked a runtime that matches your GPU". With only a byte count
     * it recommended CUDA on every machine, including the AMD one this was written on. These three fields
     * are what make that recommendation a reading instead of a guess.
     *
     * All three come from the *same* DRM card as `gpu_memory_gb`: a laptop with an integrated and a
     * discrete GPU exposes two cards, and pairing one card's vendor with the other's VRAM would describe a
     * machine that does not exist. */
    /// `"nvidia"`, `"amd"`, `"intel"`, or the raw PCI vendor id when unrecognised.
    pub gpu_vendor: Option<String>,
    /// The kernel driver bound to the card — `amdgpu`, `nvidia`, `i915`, `xe`.
    pub gpu_driver: Option<String>,
    /// How many DRM cards were found, so a UI can say "2 GPUs detected" honestly.
    pub gpu_count: Option<usize>,
    /// Every DRM card that was read, in `card0..cardN` order.
    ///
    /// The scalar fields above describe *one* card — the largest, because that is the one a
    /// single-number VRAM reading has to be about. This is the list they were collapsed from, and the
    /// reason it exists is that the collapse hides the card that breaks loads: a machine with a
    /// 512 MB integrated GPU beside a 12 GB discrete one reports 12 GB here and nothing at all about
    /// the small one, while `llama-server` enumerates *both* and offloads to both by default. A
    /// Settings page cannot explain that, and a fit check cannot account for it, from one number.
    ///
    /// Ordered rather than as found: `read_dir` yields no order, and this list is read beside
    /// llama.cpp's own device list — which is in PCI order — so an unordered one would pair the wrong
    /// rows.
    pub gpus: Vec<GpuCard>,

    /* ── CPU ────────────────────────────────────────────────────────────────
     *
     * §3.2 draws a CPU tile with a model name and a thread count, and §5.10 draws core/thread/AVX rows.
     * `sysinfo` already answers the first two on every platform it supports; the vector-extension flags it
     * does not, and those stay unreported rather than guessed. */
    /// The brand string the OS reports, e.g. `"AMD Ryzen 7 5800H with Radeon Graphics"`.
    pub cpu_model: Option<String>,
    /// Logical processors — the number `llama-server`'s `--threads` is chosen against.
    pub cpu_threads: Option<usize>,
    /// Physical cores, when the OS distinguishes them from threads.
    pub cpu_cores: Option<usize>,
}

impl HardwareProfile {
    /// Construct an empty profile (nothing detected). Useful as an explicit
    /// "undetectable hardware" signal for the allocator's fallback path.
    pub fn empty() -> Self {
        Self::default()
    }
}

/// One DRM card, as the probe read it.
///
/// `memory_gb` is `None` when the driver exposes no `mem_info_vram_total` node — which is normal, not
/// exceptional: `i915`/`xe` do not publish one, and neither does the proprietary NVIDIA driver. A card
/// with no reading is still a card the engine will enumerate, so it is listed rather than dropped.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GpuCard {
    /// The `N` in `cardN`, which is also the PCI order llama.cpp enumerates devices in.
    pub index: usize,
    /// `"nvidia"`, `"amd"`, `"intel"`, or the raw PCI vendor id when unrecognised.
    pub vendor: Option<String>,
    /// The kernel driver bound to this card — `amdgpu`, `nvidia`, `i915`, `xe`.
    pub driver: Option<String>,
    pub memory_gb: Option<f64>,
}

/// Probe the local machine for GPU and system memory.
///
/// This is synchronous and fast by design: it performs a single memory refresh
/// plus a small, bounded directory scan, completing well within the allocator's
/// 500 ms tier-selection budget (R1.2). Any resource that cannot be determined is
/// reported as `None`.
pub fn probe() -> HardwareProfile {
    // One refresh feeds both memory readings; probing them separately would
    // sample the machine twice and could report an available figure larger than
    // the total it is compared against.
    let mut system = System::new();
    system.refresh_memory();
    system.refresh_cpu_list(sysinfo::CpuRefreshKind::nothing());
    let total_bytes = system.total_memory();
    let available_bytes = system.available_memory();

    let gpu = probe_gpu();
    let cpus = system.cpus();
    let brand = cpus.first().map(|cpu| cpu.brand().trim().to_string());

    HardwareProfile {
        gpu_memory_gb: gpu.as_ref().and_then(|g| g.memory_gb),
        system_memory_gb: (total_bytes > 0).then(|| bytes_to_gb(total_bytes)),
        available_memory_gb: (available_bytes > 0).then(|| bytes_to_gb(available_bytes)),
        gpu_vendor: gpu.as_ref().and_then(|g| g.vendor.clone()),
        gpu_driver: gpu.as_ref().and_then(|g| g.driver.clone()),
        gpu_count: gpu.as_ref().map(|g| g.count),
        gpus: gpu.as_ref().map(|g| g.cards.clone()).unwrap_or_default(),
        // An empty brand string is what a container with no `/proc/cpuinfo` reports; `None` says so.
        cpu_model: brand.filter(|value| !value.is_empty()),
        cpu_threads: (!cpus.is_empty()).then_some(cpus.len()),
        cpu_cores: system.physical_core_count(),
    }
}

/// One DRM card's readings, plus how many cards were seen.
struct GpuReading {
    memory_gb: Option<f64>,
    vendor: Option<String>,
    driver: Option<String>,
    count: usize,
    /// Every card, in `cardN` order. The three fields above are the largest card's.
    cards: Vec<GpuCard>,
}

/// Convert a raw byte count to gigabytes.
fn bytes_to_gb(bytes: u64) -> f64 {
    bytes as f64 / BYTES_PER_GB
}

/// Free space in gigabytes on the filesystem holding `path`, if it can be determined.
///
/// Preflight's disk check (P3 item 18) needs this, and it lives here rather than in the desktop crate
/// because this is the crate that already owns `sysinfo` and the byte-to-gigabyte convention.
///
/// **The longest mount point that is a prefix of `path` wins**, which is the whole difference between a
/// useful answer and a misleading one: `/` and `/home` are both prefixes of `/home/u/.zoc-studio`, and
/// reporting `/`'s free space for a model that lands on a separate `/home` would clear a download that
/// cannot fit. `None` when no mount matches — a path on a filesystem `sysinfo` does not enumerate is
/// unknown, and preflight says so rather than guessing.
pub fn free_disk_gb(path: &std::path::Path) -> Option<f64> {
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let mut best: Option<(usize, u64)> = None;
    for disk in disks.list() {
        let mount = disk.mount_point();
        if !path.starts_with(mount) {
            continue;
        }
        let depth = mount.components().count();
        // `map_or(true, …)` rather than `is_none_or`, which is stable only since 1.82 and this
        // workspace's MSRV is 1.77.2.
        if best.map_or(true, |(seen, _)| depth > seen) {
            best = Some((depth, disk.available_space()));
        }
    }
    best.map(|(_, available)| bytes_to_gb(available))
}

/// Best-effort GPU memory probe.
///
/// On Linux this reads the DRM sysfs VRAM totals; on every other platform it
/// reports `None` so the allocator deterministically takes the Local SLM fallback.
fn probe_gpu() -> Option<GpuReading> {
    #[cfg(target_os = "linux")]
    {
        gpu_from_drm_sysfs()
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// A PCI vendor id as the name the runtime picker keys off.
///
/// Three ids because three runtimes: CUDA needs NVIDIA, ROCm needs AMD, and everything else is Vulkan or
/// the CPU. An unknown id is returned verbatim rather than mapped to a guess — a UI that said "amd" for
/// an unrecognised card would recommend a runtime that cannot load.
fn vendor_name(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "0x10de" => "nvidia".to_string(),
        "0x1002" => "amd".to_string(),
        "0x8086" => "intel".to_string(),
        other => other.to_string(),
    }
}

/// Scan `/sys/class/drm/card*/device/mem_info_vram_total` for the largest reported
/// VRAM total and return it in gigabytes.
///
/// The `mem_info_vram_total` node is exposed by the amdgpu and other DRM drivers
/// and contains the total VRAM in bytes. Connector sub-nodes (e.g. `card0-DP-1`)
/// are skipped. Returns `None` when no readable VRAM total is found, which covers
/// machines with no discrete GPU or drivers that do not expose the node.
#[cfg(target_os = "linux")]
fn gpu_from_drm_sysfs() -> Option<GpuReading> {
    use std::fs;

    let entries = fs::read_dir("/sys/class/drm").ok()?;
    let mut cards: Vec<GpuCard> = Vec::new();

    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        // Match GPU device nodes like `card0`, but skip connector sub-nodes such
        // as `card0-DP-1` or non-card entries like `renderD128`.
        if !name.starts_with("card") || name.contains('-') {
            continue;
        }
        // `card` + digits. A node whose suffix is not a number is not one of the devices llama.cpp
        // will enumerate, and it has no place in an ordered list.
        let Ok(index) = name["card".len()..].parse::<usize>() else {
            continue;
        };
        let device = entry.path().join("device");

        let vendor = fs::read_to_string(device.join("vendor"))
            .ok()
            .map(|raw| vendor_name(&raw));
        // The `driver` entry is a symlink into `/sys/bus/pci/drivers/<name>`; its final component is the
        // module actually bound, which is a stronger signal than the vendor id — an NVIDIA card on `nouveau`
        // cannot run CUDA, and this is the field that says so.
        let driver = fs::read_link(device.join("driver")).ok().and_then(|path| {
            path.file_name()
                .map(|name| name.to_string_lossy().to_string())
        });
        let memory_gb = fs::read_to_string(device.join("mem_info_vram_total"))
            .ok()
            .and_then(|contents| contents.trim().parse::<u64>().ok())
            .filter(|bytes| *bytes > 0)
            .map(bytes_to_gb);

        cards.push(GpuCard {
            index,
            vendor,
            driver,
            memory_gb,
        });
    }

    if cards.is_empty() {
        return None;
    }
    cards.sort_by_key(|card| card.index);

    // The scalar fields describe the largest card, falling back to the first when no driver published a
    // VRAM node — a machine whose only reading is a vendor still gets that vendor.
    let largest = cards
        .iter()
        .filter(|card| card.memory_gb.is_some())
        .max_by(|a, b| {
            a.memory_gb
                .unwrap_or(0.0)
                .total_cmp(&b.memory_gb.unwrap_or(0.0))
        })
        .or_else(|| cards.first())?
        .clone();

    Some(GpuReading {
        memory_gb: largest.memory_gb,
        vendor: largest.vendor,
        driver: largest.driver,
        count: cards.len(),
        cards,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn empty_profile_has_no_readings() {
        let profile = HardwareProfile::empty();
        assert_eq!(profile.gpu_memory_gb, None);
        assert_eq!(profile.system_memory_gb, None);
    }

    #[test]
    fn bytes_to_gb_converts_using_binary_gigabyte() {
        assert_eq!(bytes_to_gb(0), 0.0);
        assert_eq!(bytes_to_gb(1_073_741_824), 1.0);
        assert_eq!(bytes_to_gb(8 * 1_073_741_824), 8.0);
    }

    #[test]
    fn vendor_ids_map_to_the_three_runtimes() {
        // The three ids that decide CUDA / ROCm / Vulkan. Case and whitespace are what sysfs actually
        // hands over ("0x1002\n"), so both are exercised.
        assert_eq!(vendor_name("0x10DE\n"), "nvidia");
        assert_eq!(vendor_name("0x1002"), "amd");
        assert_eq!(vendor_name(" 0x8086 "), "intel");
        // An unknown card keeps its id rather than being mapped to a vendor it is not.
        assert_eq!(vendor_name("0x1234"), "0x1234");
    }

    #[test]
    fn cpu_readings_are_present_or_absent_together_with_their_meaning() {
        let profile = probe();
        // Every machine that can run this test has at least one logical processor.
        assert!(profile.cpu_threads.unwrap_or(0) >= 1);
        // Cores never exceed threads. This is the invariant a "16 cores · 32 threads" line depends on.
        if let (Some(cores), Some(threads)) = (profile.cpu_cores, profile.cpu_threads) {
            assert!(cores <= threads, "cores {cores} exceeded threads {threads}");
        }
    }

    #[test]
    fn gpu_vendor_and_memory_describe_the_same_card() {
        let profile = probe();
        // A vendor without a card count would mean the reading came from nowhere.
        if profile.gpu_vendor.is_some() || profile.gpu_memory_gb.is_some() {
            assert!(profile.gpu_count.unwrap_or(0) >= 1);
        }
        // And a VRAM figure is never zero: `None` is how "no reading" is spelled.
        assert_ne!(profile.gpu_memory_gb, Some(0.0));
    }

    #[test]
    fn the_card_list_agrees_with_the_scalars_it_was_collapsed_from() {
        let profile = probe();
        // One entry per counted card, in `cardN` order, because the list is read beside llama.cpp's own
        // PCI-ordered device list.
        assert_eq!(profile.gpus.len(), profile.gpu_count.unwrap_or(0));
        let indices: Vec<usize> = profile.gpus.iter().map(|card| card.index).collect();
        let mut sorted = indices.clone();
        sorted.sort_unstable();
        assert_eq!(indices, sorted, "cards came back out of order");

        // The scalar VRAM figure is the largest card's, which is the claim the Hardware page's single
        // VRAM row makes. On a machine with an iGPU beside a discrete card this is the difference
        // between reporting 12 GB and reporting 0.5 GB.
        let largest = profile
            .gpus
            .iter()
            .filter_map(|card| card.memory_gb)
            .max_by(f64::total_cmp);
        assert_eq!(profile.gpu_memory_gb, largest);
        // No card is listed with a zero reading; `None` is how "no node" is spelled, here as above.
        assert!(profile.gpus.iter().all(|card| card.memory_gb != Some(0.0)));
    }

    #[test]
    fn probe_detects_positive_system_memory() {
        // Any real machine running this test has detectable, positive RAM.
        let profile = probe();
        let system_gb = profile
            .system_memory_gb
            .expect("system memory should be detectable on the test host");
        assert!(
            system_gb.is_finite() && system_gb > 0.0,
            "system memory should be a positive finite GB value, got {system_gb}"
        );
    }

    #[test]
    fn gpu_reading_is_none_or_positive() {
        // GPU detection is best-effort: either absent (None) or a positive, finite GB.
        let profile = probe();
        if let Some(gpu_gb) = profile.gpu_memory_gb {
            assert!(
                gpu_gb.is_finite() && gpu_gb > 0.0,
                "a detected GPU should report positive finite GB, got {gpu_gb}"
            );
        }
    }

    #[test]
    fn probe_completes_within_allocator_budget() {
        // R1.2: probing must fit comfortably inside the 500 ms tier-selection budget.
        let start = Instant::now();
        let _ = probe();
        let elapsed = start.elapsed();
        assert!(
            elapsed.as_millis() < 500,
            "probe took {} ms, exceeding the 500 ms allocator budget",
            elapsed.as_millis()
        );
    }
}
