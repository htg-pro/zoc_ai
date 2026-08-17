//! Local-model hardware fit — zoc-agent-chat-rebuild R13.6.
//!
//! Answers one question for the model picker: will this GGUF actually load on
//! this machine? Nothing created this before, and both the panel shell (22.1)
//! and the model picker (22.2) consume it.
//!
//! [`plan_residency`] asks the same question of a *pool* — can this model be kept
//! resident alongside the ones already loaded (ui-rebuild UR10.5) — and answers it
//! through `classify_fit`, so both verdicts come from one piece of arithmetic.
//!
//! The command is a thin shell over [`classify_fit`], which is pure. That split
//! is the whole design: hardware probing cannot be exercised in a unit test, but
//! the arithmetic that turns three numbers into one of three states can be —
//! including the zero-VRAM CPU-only case, which is the one a developer with a
//! discrete GPU will never hit by hand.
//!
//! The probe reads hardware only. It carries no secret, touches no workspace
//! file, and makes no network call, so it is not a trust-boundary change.

use serde::Serialize;

/// Bytes in one binary gigabyte, matching `hardware-probe`'s convention.
const BYTES_PER_GB: f64 = 1_073_741_824.0;

/// Headroom a loaded model needs beyond its file size, as a multiplier.
///
/// A GGUF's weights are only part of its resident cost: the KV cache, the
/// compute buffers, and the allocator's slack all sit on top. 1.25 is the
/// conservative figure `llama.cpp` users converge on for a modest context; it is
/// named here rather than inlined so a future measurement can replace it in one
/// place.
const RESIDENT_OVERHEAD: f64 = 1.25;

/// Below this much free memory *after* the model loads, the fit is `tight`.
const TIGHT_HEADROOM_GB: f64 = 1.5;

/// The single fit verdict the picker renders (R13.6).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FitState {
    /// Loads with room to spare.
    Fits,
    /// Loads, but leaves little headroom — the user should expect swapping or a
    /// short context.
    Tight,
    /// Will not load. Offering this model without saying so produces a failed
    /// load the user cannot diagnose.
    Exceeds,
}

/// The full answer: a state, a short reason, and the figures behind them.
///
/// The figures are returned as well as the verdict because a user who is told
/// "tight" will reasonably ask "how tight", and a picker that has the numbers
/// can answer without a second round trip.
#[derive(Clone, Debug, Serialize)]
pub struct HardwareFit {
    pub state: FitState,
    /// One sentence, free of paths and identifiers, safe to render verbatim.
    pub reason: String,
    pub model_size_gb: f64,
    pub required_gb: f64,
    pub total_memory_gb: Option<f64>,
    pub available_memory_gb: Option<f64>,
    pub vram_gb: Option<f64>,
    /// Layers the caller intends to offload to the GPU. `0` means CPU-only.
    pub n_gpu_layers: u32,
    /// True when the offload target is the GPU and its VRAM was the binding
    /// constraint, so the picker can say *which* memory ran out.
    pub gpu_bound: bool,
}

/// Inputs to the pure classifier, so a test can state a machine exactly.
#[derive(Clone, Copy, Debug)]
pub struct FitInputs {
    pub model_size_bytes: u64,
    pub total_memory_gb: Option<f64>,
    pub available_memory_gb: Option<f64>,
    pub vram_gb: Option<f64>,
    pub n_gpu_layers: u32,
}

/// Reduce a machine and a model to one fit state.
///
/// Two decisions are worth stating because neither is forced:
///
/// - **An undetectable memory reading yields `tight`, not `fits` or `exceeds`.**
///   Claiming `fits` would be a guess presented as a fact, and `exceeds` would
///   hide a model that probably works on a machine whose OS simply did not
///   answer. `tight` is the honest verdict: it lets the user proceed and warns
///   them that we could not check.
/// - **GPU offload is judged against VRAM, not RAM.** With `n_gpu_layers > 0`
///   and a detected GPU, the weights land in VRAM; a machine with 64 GB of RAM
///   and 4 GB of VRAM cannot hold an 8 GB model on the GPU, and reporting `fits`
///   from the RAM figure is the exact mistake this function exists to prevent.
pub fn classify_fit(inputs: FitInputs) -> HardwareFit {
    let model_size_gb = inputs.model_size_bytes as f64 / BYTES_PER_GB;
    let required_gb = model_size_gb * RESIDENT_OVERHEAD;
    let offloading = inputs.n_gpu_layers > 0;

    // A zero-size model is not a small model, it is a missing or unreadable
    // file. Saying "fits" about a file we could not measure would send the user
    // into a load failure with no explanation.
    if inputs.model_size_bytes == 0 {
        return HardwareFit {
            state: FitState::Exceeds,
            reason: "The model file could not be measured.".to_string(),
            model_size_gb,
            required_gb,
            total_memory_gb: inputs.total_memory_gb,
            available_memory_gb: inputs.available_memory_gb,
            vram_gb: inputs.vram_gb,
            n_gpu_layers: inputs.n_gpu_layers,
            gpu_bound: false,
        };
    }

    let (budget_gb, gpu_bound, what) = match (offloading, inputs.vram_gb) {
        (true, Some(vram)) => (Some(vram), true, "video memory"),
        // Offload was requested but no GPU was detected: the layers fall back to
        // the CPU, so judge against RAM and say so in the reason.
        (true, None) => (
            inputs.available_memory_gb.or(inputs.total_memory_gb),
            false,
            "system memory",
        ),
        (false, _) => (
            inputs.available_memory_gb.or(inputs.total_memory_gb),
            false,
            "system memory",
        ),
    };

    let Some(budget) = budget_gb else {
        return HardwareFit {
            state: FitState::Tight,
            reason: format!("Available {what} could not be detected."),
            model_size_gb,
            required_gb,
            total_memory_gb: inputs.total_memory_gb,
            available_memory_gb: inputs.available_memory_gb,
            vram_gb: inputs.vram_gb,
            n_gpu_layers: inputs.n_gpu_layers,
            gpu_bound,
        };
    };

    let headroom = budget - required_gb;
    let (state, reason) = if headroom < 0.0 {
        (
            FitState::Exceeds,
            format!(
                "Needs about {required_gb:.1} GB of {what}, but only {budget:.1} GB is available."
            ),
        )
    } else if headroom < TIGHT_HEADROOM_GB {
        (
            FitState::Tight,
            format!("Fits with about {headroom:.1} GB of {what} to spare."),
        )
    } else {
        (
            FitState::Fits,
            format!("Fits comfortably in {budget:.1} GB of {what}."),
        )
    };

    HardwareFit {
        state,
        reason,
        model_size_gb,
        required_gb,
        total_memory_gb: inputs.total_memory_gb,
        available_memory_gb: inputs.available_memory_gb,
        vram_gb: inputs.vram_gb,
        n_gpu_layers: inputs.n_gpu_layers,
        gpu_bound,
    }
}

/// Whether one more model can be kept resident (ui-rebuild UR10.5).
///
/// `Refuse` carries the models that would have to be evicted, in the order they
/// would go, and its reason names them: a refusal the user cannot act on is a
/// failed load with extra steps.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResidencyPlan {
    Admit,
    Refuse { evict: Vec<String>, reason: String },
}

/// Decide whether `incoming` can join the models already resident (UR10.5).
///
/// `resident` pairs each *other* resident model's id with its weights on disk, in
/// load order — oldest first, which is the order they would be evicted in.
///
/// The arithmetic is delegated to [`classify_fit`] rather than repeated: the
/// residency question *is* the fit question asked about the sum of the weights, so
/// the overhead multiplier, the VRAM-vs-RAM rule and the "could not be detected"
/// verdict are inherited rather than re-derived. It also makes the refusal's
/// promise checkable — the eviction list stops at the first prefix `classify_fit`
/// no longer calls `Exceeds`, so "unload these and it fits" is that same
/// function's answer rather than this one's guess.
///
/// Two boundaries are deliberate:
///
/// - **Nothing else resident → always admit.** That is the single-model load, and
///   it must behave exactly as it did before the pool could hold more than one
///   model (UR10.6). A model too large for the machine on its own is the picker's
///   warning to give ([`local_model_hardware_fit`]), not a new refusal invented
///   here.
/// - **A model that will not fit even alone names nothing.** `evict` comes back
///   empty and the reason says so, because listing every resident model under an
///   instruction that would not help is worse than saying we cannot help.
///
/// ponytail: every resident model is charged against the *incoming* load's memory
/// target, so a CPU-only resident is counted against VRAM when the new load
/// offloads. Upgrade path if mixed offload becomes common: record each entry's
/// `n_gpu_layers` in the pool and sum the two budgets separately.
pub fn plan_residency(incoming: FitInputs, resident: &[(String, u64)]) -> ResidencyPlan {
    if resident.is_empty() {
        return ResidencyPlan::Admit;
    }

    let plus = |extra: u64| FitInputs {
        model_size_bytes: incoming.model_size_bytes.saturating_add(extra),
        ..incoming
    };
    let exceeds = |extra: u64| classify_fit(plus(extra)).state == FitState::Exceeds;

    let occupied = resident
        .iter()
        .fold(0u64, |acc, (_, bytes)| acc.saturating_add(*bytes));
    if !exceeds(occupied) {
        return ResidencyPlan::Admit;
    }

    let mut freed = 0u64;
    let mut evict: Vec<String> = Vec::new();
    let mut made_room = false;
    for (id, bytes) in resident {
        freed = freed.saturating_add(*bytes);
        evict.push(id.clone());
        if !exceeds(occupied.saturating_sub(freed)) {
            made_room = true;
            break;
        }
    }

    // The whole residency's verdict supplies the figures; only the instruction differs.
    let reason = classify_fit(plus(occupied)).reason;
    if !made_room {
        evict.clear();
        return ResidencyPlan::Refuse {
            evict,
            reason: format!("{reason} Unloading the other resident models would not free enough."),
        };
    }
    let named = evict.join(", ");
    ResidencyPlan::Refuse {
        reason: format!("{reason} Unload {named} to make room."),
        evict,
    }
}

/// Probe the machine and classify one local model file (R13.6).
///
/// `model` is a filesystem path to the GGUF. `n_gpu_layers` is the caller's
/// intended offload count; `0` asks for the CPU-only verdict.
#[tauri::command]
pub fn local_model_hardware_fit(model: String, n_gpu_layers: Option<u32>) -> HardwareFit {
    let profile = hardware_probe::probe();
    let model_size_bytes = std::fs::metadata(&model).map(|m| m.len()).unwrap_or(0);

    classify_fit(FitInputs {
        model_size_bytes,
        total_memory_gb: profile.system_memory_gb,
        available_memory_gb: profile.available_memory_gb,
        vram_gb: profile.gpu_memory_gb,
        n_gpu_layers: n_gpu_layers.unwrap_or(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn gb(n: f64) -> u64 {
        (n * BYTES_PER_GB) as u64
    }

    fn inputs(
        size_gb: f64,
        total: Option<f64>,
        avail: Option<f64>,
        vram: Option<f64>,
        layers: u32,
    ) -> FitInputs {
        FitInputs {
            model_size_bytes: gb(size_gb),
            total_memory_gb: total,
            available_memory_gb: avail,
            vram_gb: vram,
            n_gpu_layers: layers,
        }
    }

    #[test]
    fn a_small_model_on_a_large_machine_fits() {
        let fit = classify_fit(inputs(4.0, Some(32.0), Some(24.0), None, 0));
        assert_eq!(fit.state, FitState::Fits);
        assert!(!fit.gpu_bound);
    }

    #[test]
    fn a_model_just_under_the_budget_is_tight() {
        // 4 GB model → 5.0 GB required. 6.0 GB available leaves 1.0 GB, under
        // the 1.5 GB tight threshold.
        let fit = classify_fit(inputs(4.0, Some(16.0), Some(6.0), None, 0));
        assert_eq!(fit.state, FitState::Tight);
    }

    #[test]
    fn a_model_over_the_budget_exceeds() {
        let fit = classify_fit(inputs(16.0, Some(8.0), Some(6.0), None, 0));
        assert_eq!(fit.state, FitState::Exceeds);
        assert!(fit.reason.contains("system memory"));
    }

    #[test]
    fn zero_vram_cpu_only_is_judged_against_ram() {
        // The case a developer with a discrete GPU never reaches by hand: no
        // GPU detected at all, no offload requested.
        let fit = classify_fit(inputs(3.0, Some(16.0), Some(12.0), None, 0));
        assert_eq!(fit.state, FitState::Fits);
        assert_eq!(fit.vram_gb, None);
        assert!(!fit.gpu_bound);
        assert!(fit.reason.contains("system memory"));
    }

    #[test]
    fn offload_is_judged_against_vram_not_ram() {
        // 64 GB of RAM does not help an 8 GB model offloaded to a 4 GB GPU.
        let fit = classify_fit(inputs(8.0, Some(64.0), Some(60.0), Some(4.0), 35));
        assert_eq!(fit.state, FitState::Exceeds);
        assert!(fit.gpu_bound);
        assert!(fit.reason.contains("video memory"));
    }

    #[test]
    fn offload_without_a_detected_gpu_falls_back_to_ram() {
        let fit = classify_fit(inputs(2.0, Some(32.0), Some(28.0), None, 35));
        assert_eq!(fit.state, FitState::Fits);
        assert!(!fit.gpu_bound, "no GPU was detected, so RAM was the budget");
        assert!(fit.reason.contains("system memory"));
    }

    #[test]
    fn an_undetectable_machine_is_tight_not_fits() {
        let fit = classify_fit(inputs(4.0, None, None, None, 0));
        assert_eq!(fit.state, FitState::Tight);
        assert!(fit.reason.contains("could not be detected"));
    }

    #[test]
    fn an_unmeasurable_model_file_exceeds() {
        let fit = classify_fit(FitInputs {
            model_size_bytes: 0,
            total_memory_gb: Some(64.0),
            available_memory_gb: Some(60.0),
            vram_gb: Some(24.0),
            n_gpu_layers: 0,
        });
        assert_eq!(fit.state, FitState::Exceeds);
        assert!(fit.reason.contains("could not be measured"));
    }

    // ── Residency: can one more model be kept resident? (UR10.5, UR10.6) ──────

    /// `(id, bytes)` for a resident model of `size_gb`, in the shape the pool hands
    /// [`plan_residency`].
    fn resident(id: &str, size_gb: f64) -> (String, u64) {
        (id.to_string(), gb(size_gb))
    }

    #[test]
    fn a_residency_that_will_not_fit_is_refused_naming_the_model_to_evict() {
        // 8 GB free; a 6 GB model resident and a 4 GB one incoming needs 12.5 GB.
        // Unloading the resident one leaves 5.0 GB required against 8 GB, which fits.
        let plan = plan_residency(
            inputs(4.0, Some(16.0), Some(8.0), None, 0),
            &[resident("local:qwen3-8b", 6.0)],
        );
        match plan {
            ResidencyPlan::Refuse { evict, reason } => {
                assert_eq!(evict, vec!["local:qwen3-8b"]);
                // UR10.5's whole point: the refusal says *which* model is in the way.
                assert!(
                    reason.contains("local:qwen3-8b"),
                    "unnamed evictee: {reason}"
                );
                assert!(reason.contains("12.5 GB"), "no figures: {reason}");
            }
            ResidencyPlan::Admit => panic!("a 12.5 GB residency was admitted into 8 GB"),
        }
    }

    #[test]
    fn a_residency_with_room_is_admitted() {
        let plan = plan_residency(
            inputs(4.0, Some(64.0), Some(32.0), None, 0),
            &[resident("local:a", 4.0)],
        );
        assert_eq!(plan, ResidencyPlan::Admit);
    }

    #[test]
    fn the_single_model_load_is_never_refused() {
        // UR10.6: with nothing else resident this is the one-model load, which must
        // behave exactly as it did before the pool held more than one model — even
        // for a model far too large, whose warning is the picker's to give.
        let plan = plan_residency(inputs(70.0, Some(8.0), Some(4.0), None, 0), &[]);
        assert_eq!(plan, ResidencyPlan::Admit);
    }

    #[test]
    fn the_oldest_models_are_named_first_until_there_is_room() {
        // 10 GB free. Resident 5 + 5, incoming 4 → 17.5 GB required. Dropping the
        // oldest leaves 11.25 (still over); dropping both leaves 5.0.
        let plan = plan_residency(
            inputs(4.0, Some(32.0), Some(10.0), None, 0),
            &[resident("local:oldest", 5.0), resident("local:newer", 5.0)],
        );
        match plan {
            ResidencyPlan::Refuse { evict, reason } => {
                assert_eq!(evict, vec!["local:oldest", "local:newer"]);
                assert!(reason.contains("local:oldest, local:newer"), "{reason}");
            }
            ResidencyPlan::Admit => panic!("17.5 GB was admitted into 10 GB"),
        }
    }

    #[test]
    fn a_model_too_large_even_alone_names_nothing_to_evict() {
        // Incoming 30 GB into 8 GB free: no eviction makes room, so promising one
        // would be a lie. The refusal stands, the instruction does not.
        let plan = plan_residency(
            inputs(30.0, Some(16.0), Some(8.0), None, 0),
            &[resident("local:a", 4.0)],
        );
        match plan {
            ResidencyPlan::Refuse { evict, reason } => {
                assert!(evict.is_empty(), "named a pointless eviction: {evict:?}");
                assert!(!reason.contains("local:a"), "{reason}");
                assert!(reason.contains("would not free enough"), "{reason}");
            }
            ResidencyPlan::Admit => panic!("30 GB was admitted into 8 GB"),
        }
    }

    #[test]
    fn an_undetectable_machine_admits_rather_than_refusing() {
        // `classify_fit` answers `tight` when memory cannot be read; a refusal on a
        // machine we could not measure would block a load that probably works.
        let plan = plan_residency(
            inputs(8.0, None, None, None, 0),
            &[resident("local:a", 8.0)],
        );
        assert_eq!(plan, ResidencyPlan::Admit);
    }

    #[test]
    fn offloaded_residency_is_judged_against_vram() {
        // 24 GB of VRAM, 6 GB already resident on it, 16 GB incoming → 27.5 GB.
        // The 64 GB of system RAM is irrelevant, exactly as for a single model.
        let plan = plan_residency(
            inputs(16.0, Some(64.0), Some(60.0), Some(24.0), 99),
            &[resident("local:a", 6.0)],
        );
        match plan {
            ResidencyPlan::Refuse { reason, .. } => {
                assert!(reason.contains("video memory"), "{reason}");
            }
            ResidencyPlan::Admit => panic!("27.5 GB was admitted into 24 GB of VRAM"),
        }
    }

    proptest! {
        /// Feature: zoc-studio-ui-rebuild, task 11.10 (UR10.5, UR10.6): a refusal's
        /// instruction is always true.
        ///
        /// The named eviction must actually make room — a message that says "unload
        /// A" and then still would not fit is worse than no message, because the
        /// user acts on it and loses a model for nothing.
        #[test]
        fn prop_a_named_eviction_always_makes_room(
            incoming_gb in 0.5f64..40.0,
            sizes in prop::collection::vec(0.5f64..40.0, 0..5),
            avail in prop::option::of(1.0f64..64.0),
            vram in prop::option::of(0.0f64..24.0),
            layers in prop::sample::select(vec![0u32, 99]),
        ) {
            let pool: Vec<(String, u64)> = sizes
                .iter()
                .enumerate()
                .map(|(i, size)| resident(&format!("local:m{i}"), *size))
                .collect();
            let incoming = FitInputs {
                model_size_bytes: gb(incoming_gb),
                total_memory_gb: Some(64.0),
                available_memory_gb: avail,
                vram_gb: vram,
                n_gpu_layers: layers,
            };
            let occupied = pool.iter().fold(0u64, |acc, (_, bytes)| acc.saturating_add(*bytes));
            let footprint = |extra: u64| FitInputs {
                model_size_bytes: incoming.model_size_bytes.saturating_add(extra),
                ..incoming
            };

            match plan_residency(incoming, &pool) {
                ResidencyPlan::Admit => {
                    // Admitted means it fits — or that this is the single-model load,
                    // which is never refused (UR10.6).
                    prop_assert!(
                        pool.is_empty()
                            || classify_fit(footprint(occupied)).state != FitState::Exceeds
                    );
                }
                ResidencyPlan::Refuse { evict, .. } if evict.is_empty() => {
                    // Nothing to evict is only honest when the model does not fit alone.
                    prop_assert_eq!(classify_fit(incoming).state, FitState::Exceeds);
                }
                ResidencyPlan::Refuse { evict, .. } => {
                    // The evictions are a prefix of the pool, oldest first…
                    let ids: Vec<String> = pool.iter().map(|(id, _)| id.clone()).collect();
                    prop_assert_eq!(&evict[..], &ids[..evict.len()]);
                    // …and carrying them out leaves a residency that fits.
                    let kept: u64 = pool[evict.len()..]
                        .iter()
                        .fold(0u64, |acc, (_, bytes)| acc.saturating_add(*bytes));
                    prop_assert_ne!(classify_fit(footprint(kept)).state, FitState::Exceeds);
                }
            }
        }
    }

    #[test]
    fn available_memory_is_preferred_over_total() {
        // Same machine, same model: plenty of total RAM but little free.
        let fit = classify_fit(inputs(8.0, Some(64.0), Some(2.0), None, 0));
        assert_eq!(fit.state, FitState::Exceeds);
    }

    #[test]
    fn total_memory_is_used_when_available_is_unknown() {
        let fit = classify_fit(inputs(2.0, Some(32.0), None, None, 0));
        assert_eq!(fit.state, FitState::Fits);
    }

    #[test]
    fn the_three_states_serialise_lowercase() {
        assert_eq!(serde_json::to_string(&FitState::Fits).unwrap(), "\"fits\"");
        assert_eq!(
            serde_json::to_string(&FitState::Tight).unwrap(),
            "\"tight\""
        );
        assert_eq!(
            serde_json::to_string(&FitState::Exceeds).unwrap(),
            "\"exceeds\""
        );
    }

    #[test]
    fn the_reason_carries_no_path() {
        // R13.6's reason is rendered verbatim in the picker, so it must never
        // pick up a filesystem path from the inputs.
        for layers in [0u32, 35] {
            for vram in [None, Some(0.5), Some(24.0)] {
                let fit = classify_fit(inputs(7.0, Some(16.0), Some(9.0), vram, layers));
                assert!(
                    !fit.reason.contains('/'),
                    "reason leaked a path: {}",
                    fit.reason
                );
                assert!(!fit.reason.contains('\\'));
            }
        }
    }

    #[test]
    fn every_synthetic_triple_yields_exactly_one_state() {
        // Exhaustive over a small grid rather than sampled: three states over
        // three axes is 54 cases, so enumeration is both cheaper and stronger.
        let sizes = [0.5, 4.0, 8.0, 32.0];
        let totals = [None, Some(8.0), Some(64.0)];
        let vrams = [None, Some(0.0), Some(4.0), Some(24.0)];
        for size in sizes {
            for total in totals {
                for vram in vrams {
                    for layers in [0u32, 99] {
                        let fit = classify_fit(inputs(size, total, total, vram, layers));
                        assert!(matches!(
                            fit.state,
                            FitState::Fits | FitState::Tight | FitState::Exceeds
                        ));
                        assert!(fit.model_size_gb >= 0.0);
                        assert!(fit.required_gb >= fit.model_size_gb);
                    }
                }
            }
        }
    }
}
