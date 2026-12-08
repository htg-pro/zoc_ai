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

/// llama.cpp's "offload every layer" sentinel, and the fallback denominator when a model's real depth
/// could not be read.
///
/// 99 is not a layer count — it is the convention for "all of them", which llama.cpp accepts as any
/// number at or above the block count. Using it as a *divisor* was a stated approximation and a
/// measurably wrong one: the model on the machine this was written on has **65** blocks, so an offload
/// of 48 layers was computed as 48/99 = 48.5% of the weights in VRAM when the truth is 48/65 = 73.8%.
/// The fit check understated video memory by a third, in the one direction that matters — a load the UI
/// called `fits` failing inside the engine.
///
/// [`GgufMetadata::block_count`](crate::gguf::GgufMetadata::block_count) supplies the real number now.
/// This constant survives for the case it was always honest about: a header that would not parse, where
/// erring high on VRAM is the safer guess.
const ALL_LAYERS: u32 = 99;

/// The fraction of a model's weights a given offload count puts in video memory.
///
/// `block_count` is the model's real depth when the GGUF header gave one. Exact at both ends whatever
/// the denominator — `0` is all RAM, and anything at or above the depth is all VRAM, which is what
/// llama.cpp itself does with `-ngl 99` on a 65-block model.
fn gpu_share(n_gpu_layers: u32, block_count: Option<u32>) -> f64 {
    let total = block_count.filter(|count| *count > 0).unwrap_or(ALL_LAYERS);
    if n_gpu_layers == 0 {
        0.0
    } else if n_gpu_layers >= total {
        1.0
    } else {
        f64::from(n_gpu_layers) / f64::from(total)
    }
}

/// One memory pool's verdict: how much of the model it must hold, and what it has.
fn headroom_state(need_gb: f64, budget_gb: f64) -> FitState {
    let headroom = budget_gb - need_gb;
    if headroom < 0.0 {
        FitState::Exceeds
    } else if headroom < TIGHT_HEADROOM_GB {
        FitState::Tight
    } else {
        FitState::Fits
    }
}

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
#[derive(Clone, Copy, Debug, Default)]
pub struct FitInputs {
    pub model_size_bytes: u64,
    pub total_memory_gb: Option<f64>,
    pub available_memory_gb: Option<f64>,
    pub vram_gb: Option<f64>,
    pub n_gpu_layers: u32,
    /// The model's real transformer depth, from its GGUF header. `None` for a header that would not
    /// parse, where [`ALL_LAYERS`] stands in and errs high on VRAM.
    ///
    /// This is the difference between a hybrid verdict that is arithmetic and one that is a guess: the
    /// share of the weights a partial offload puts on the card is `n_gpu_layers / block_count`, and
    /// before this field the divisor was a constant that matched no real model.
    pub block_count: Option<u32>,
    /// Explicit placement, including cache and MoE overrides, when the file is local.
    pub demand: Option<MemoryDemand>,
    /// Engine-reported free VRAM already includes all resident allocations.
    pub vram_is_available: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct MemoryDemand {
    pub ram_gb: f64,
    pub vram_gb: f64,
    pub uncertain: bool,
}

pub fn model_demand(
    layout: &crate::gguf::ModelLayout,
    n_gpu_layers: u32,
    n_ctx: Option<u32>,
    kv_offload: bool,
    cpu_moe: u32,
    cache_type: Option<&str>,
) -> MemoryDemand {
    let gpu_bytes = layout.gpu_weight_bytes(n_gpu_layers, cpu_moe);
    let gpu_weights = gpu_bytes
        .map(|n| n as f64 / BYTES_PER_GB)
        .unwrap_or_else(|| {
            layout.size_bytes as f64 / BYTES_PER_GB
                * gpu_share(n_gpu_layers, layout.metadata.block_count)
        });
    let weights = layout.size_bytes as f64 / BYTES_PER_GB;
    let kv = layout.kv_bytes(n_ctx, cache_type);
    let kv_gb = kv.unwrap_or(0) as f64 / BYTES_PER_GB;
    let kv_gpu_share = if kv_offload {
        gpu_share(n_gpu_layers, layout.metadata.block_count)
    } else {
        0.0
    };
    MemoryDemand {
        ram_gb: (weights - gpu_weights).max(0.0) * RESIDENT_OVERHEAD + kv_gb * (1.0 - kv_gpu_share),
        vram_gb: gpu_weights * RESIDENT_OVERHEAD + kv_gb * kv_gpu_share,
        // Unknown layouts retain the old overhead allowance, but are never
        // presented as a measured comfortable fit.
        uncertain: kv.is_none() || gpu_bytes.is_none(),
    }
}

fn memory_demand(inputs: FitInputs) -> MemoryDemand {
    inputs.demand.unwrap_or_else(|| {
        let required = inputs.model_size_bytes as f64 / BYTES_PER_GB * RESIDENT_OVERHEAD;
        let share = if inputs.vram_gb.is_some() {
            gpu_share(inputs.n_gpu_layers, inputs.block_count)
        } else {
            0.0
        };
        MemoryDemand {
            ram_gb: required * (1.0 - share),
            vram_gb: required * share,
            uncertain: false,
        }
    })
}

/// The worse of two pool verdicts — a split load is only as good as its tightest half.
fn worst_of(a: FitState, b: FitState) -> FitState {
    if fit_rank(a) >= fit_rank(b) {
        a
    } else {
        b
    }
}

/// How bad a verdict is: `Fits` 0, `Tight` 1, `Exceeds` 2.
fn fit_rank(state: FitState) -> u8 {
    match state {
        FitState::Fits => 0,
        FitState::Tight => 1,
        FitState::Exceeds => 2,
    }
}

/// The better of two verdicts — the answer when a model has more than one place it could run.
///
/// Used at browse time, where the question is "could this machine run this model" and no placement has
/// been chosen yet. A model that exceeds system RAM but fits on the card *fits*: reporting the worse of
/// the two would tell a user a model is too large for a machine that runs it happily.
pub fn best_of(a: FitState, b: FitState) -> FitState {
    if fit_rank(a) <= fit_rank(b) {
        a
    } else {
        b
    }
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
/// - **GPU offload is judged against VRAM, not RAM.** With `n_gpu_layers >= 99` and a detected GPU,
///   every layer lands in VRAM; a machine with 64 GB of RAM and 4 GB of VRAM cannot hold an 8 GB model
///   on the GPU, and reporting `fits` from the RAM figure is the exact mistake this function exists to
///   prevent.
/// - **A partial offload is judged against both, split.** `n_gpu_layers` between 1 and 98 is the
///   Hardware page's Hybrid mode — "use CPU RAM *and* GPU VRAM" — and charging the whole model to VRAM
///   made that mode unreachable: a 20 GB model at 48 layers reported `exceeds` on a 12 GB card, so the
///   picker disabled it and onboarding filtered it out, even though llama.cpp would have loaded roughly
///   half of it into VRAM and the rest into 32 GB of free RAM. Each pool is checked against its own
///   share and the worse of the two verdicts wins.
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

    if inputs.demand.is_some() {
        let demand = memory_demand(inputs);
        let ram_budget = inputs.available_memory_gb.or(inputs.total_memory_gb);
        let state_for = |need: f64, budget: Option<f64>| {
            if need <= 0.0 {
                FitState::Fits
            } else {
                budget.map_or(FitState::Tight, |n| headroom_state(need, n))
            }
        };
        let ram_state = state_for(demand.ram_gb, ram_budget);
        let gpu_state = state_for(demand.vram_gb, inputs.vram_gb);
        let mut state = worst_of(ram_state, gpu_state);
        if demand.uncertain && state == FitState::Fits {
            state = FitState::Tight;
        }
        let gpu_bound = demand.vram_gb > 0.0 && fit_rank(gpu_state) >= fit_rank(ram_state);
        let mut reason = format!("Estimated {:.1} GB in system memory and {:.1} GB in video memory, including cache and runtime headroom.", demand.ram_gb, demand.vram_gb);
        if state == FitState::Exceeds {
            let (need, budget, pool) = if gpu_state == FitState::Exceeds {
                (
                    demand.vram_gb,
                    inputs.vram_gb.unwrap_or(0.0),
                    "video memory",
                )
            } else {
                (demand.ram_gb, ram_budget.unwrap_or(0.0), "system memory")
            };
            reason = format!(
                "Needs about {need:.1} GB of {pool}, but only {budget:.1} GB is available."
            );
        } else if demand.uncertain {
            reason.push_str(" Some model memory dimensions could not be verified.");
        }
        return HardwareFit {
            state,
            reason,
            model_size_gb,
            required_gb: demand.ram_gb + demand.vram_gb,
            total_memory_gb: inputs.total_memory_gb,
            available_memory_gb: inputs.available_memory_gb,
            vram_gb: inputs.vram_gb,
            n_gpu_layers: inputs.n_gpu_layers,
            gpu_bound,
        };
    }

    let share = gpu_share(inputs.n_gpu_layers, inputs.block_count);
    // Hybrid: some layers on the card, the rest in system memory. Only reachable with a VRAM reading
    // — without one the offload falls back to the CPU entirely and the RAM-only arm below is right.
    if let (Some(vram), true) = (inputs.vram_gb, share > 0.0 && share < 1.0) {
        let vram_need = required_gb * share;
        let ram_need = required_gb - vram_need;
        let ram_budget = inputs.available_memory_gb.or(inputs.total_memory_gb);
        let vram_state = headroom_state(vram_need, vram);
        // An unreadable RAM figure is `Tight` for the same reason the whole-machine case is: a guess
        // presented as a measurement is what this probe exists to remove.
        let ram_state =
            ram_budget.map_or(FitState::Tight, |budget| headroom_state(ram_need, budget));
        let state = worst_of(vram_state, ram_state);
        let reason = if vram_state == FitState::Exceeds {
            format!(
                "About {vram_need:.1} GB of {required_gb:.1} GB would go to video memory, but only {vram:.1} GB is there. Lower the layer count or pick CPU."
            )
        } else if ram_state == FitState::Exceeds {
            let budget = ram_budget.unwrap_or(0.0);
            format!(
                "About {ram_need:.1} GB of {required_gb:.1} GB would stay in system memory, but only {budget:.1} GB is available. Raise the layer count or free memory."
            )
        } else {
            match ram_budget {
                Some(budget) => format!(
                    "Splits about {vram_need:.1} GB into {vram:.1} GB of video memory and {ram_need:.1} GB into {budget:.1} GB of system memory."
                ),
                None => format!(
                    "About {vram_need:.1} GB in video memory; available system memory could not be detected."
                ),
            }
        };
        return HardwareFit {
            state,
            reason,
            model_size_gb,
            required_gb,
            total_memory_gb: inputs.total_memory_gb,
            available_memory_gb: inputs.available_memory_gb,
            vram_gb: inputs.vram_gb,
            n_gpu_layers: inputs.n_gpu_layers,
            // The card is what binds only when it is the pool that ran short.
            gpu_bound: vram_state == state,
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
/// Three outcomes, and the middle one is the point. This used to be a two-way `Admit` / `Refuse`, and
/// `Refuse` meant the load failed with a sentence telling the user to go and unload something —
/// "Unload qwen-30b to make room." A user who asked for model B while model A was resident had stated
/// their intent; making them state it twice is not a safety property, it is a chore, and the second
/// step is one they perform from a different page.
///
/// So the plan now separates *"this needs room and here is exactly what to free"* from *"nothing will
/// help"*. The load path acts on the first and only reports the second. Modelled on
/// `gpu_arbiter.py`'s LRU admission in the unsloth tree, which evicts to fit rather than refusing to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResidencyPlan {
    /// Room already. Nothing is disturbed.
    Admit,
    /// Evicting these — oldest first, and only as many as needed — makes room. The load proceeds.
    ///
    /// `evict` is never empty in this variant: an empty list would mean "free nothing and it fits",
    /// which is [`Admit`](Self::Admit).
    Evict { evict: Vec<String>, reason: String },
    /// Even with every other model gone this will not fit. Nothing is evicted, because evicting to
    /// fail is worse than failing: the user loses the model they had *and* the one they asked for.
    Refuse { reason: String },
}

/// One model already resident, as the residency planner needs to weigh it.
///
/// Carries its **own** offload settings, not the incoming load's. That is the whole reason this is a
/// struct rather than the `(String, u64)` pair it replaced: the old planner inflated the incoming
/// model's size by each resident's bytes, which made every resident inherit the incoming load's
/// share ratio. A CPU-only resident holding 6 GB of system RAM was charged against **VRAM** whenever
/// the new load offloaded — and since eviction became automatic, that arithmetic decides which of the
/// user's models get unloaded, not just what a message says.
#[derive(Clone, Debug, PartialEq)]
pub struct ResidentModel {
    pub id: String,
    pub size_bytes: u64,
    /// What the engine actually placed on the card for this model, not what was requested.
    pub n_gpu_layers: u32,
    /// Its own transformer depth, so its share is arithmetic for the same reason the incoming load's is.
    pub block_count: Option<u32>,
    pub demand: Option<MemoryDemand>,
}

/// What the resident set costs, split by the pool it actually occupies: `(vram_gb, ram_gb)`.
///
/// Each model's share is computed from its own `n_gpu_layers` and `block_count`, so a CPU-only resident
/// contributes entirely to RAM, a fully-offloaded one entirely to VRAM, and a hybrid one to both in the
/// proportion it is actually split.
fn resident_demand(resident: &[ResidentModel]) -> (f64, f64) {
    resident.iter().fold((0.0, 0.0), |(vram, ram), model| {
        let demand = model.demand.unwrap_or_else(|| {
            let required = (model.size_bytes as f64 / BYTES_PER_GB) * RESIDENT_OVERHEAD;
            let share = gpu_share(model.n_gpu_layers, model.block_count);
            MemoryDemand {
                ram_gb: required * (1.0 - share),
                vram_gb: required * share,
                uncertain: false,
            }
        });
        (vram + demand.vram_gb, ram + demand.ram_gb)
    })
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
/// Known single-model overcommit is refused too. Unknown readings remain
/// `Tight`; they cannot justify destroying a working model. Simulated reclaim
/// is an estimate, so the load path reprobes after each actual eviction.
fn residency_inputs(
    incoming: FitInputs,
    all: &[ResidentModel],
    remaining: &[ResidentModel],
) -> FitInputs {
    let (all_vram, all_ram) = resident_demand(all);
    let (vram, ram) = resident_demand(remaining);
    FitInputs {
        vram_gb: incoming.vram_gb.map(|n| {
            if incoming.vram_is_available {
                n + all_vram - vram
            } else {
                n - vram
            }
        }),
        // OS available memory already excludes residents. Only simulated
        // eviction adds their estimated allocation back, capped by physical RAM.
        available_memory_gb: incoming.available_memory_gb.map(|n| {
            let reclaimed = n + all_ram - ram;
            incoming
                .total_memory_gb
                .map_or(reclaimed, |total| reclaimed.min(total))
        }),
        total_memory_gb: incoming.total_memory_gb.map(|total| total - ram),
        ..incoming
    }
}

pub fn plan_residency(incoming: FitInputs, resident: &[ResidentModel]) -> ResidencyPlan {
    // Current free readings already include all allocations; total readings
    // still need resident demand subtracted. Never mix those conventions.
    let with_residents = |models: &[ResidentModel]| residency_inputs(incoming, resident, models);
    let exceeds =
        |models: &[ResidentModel]| classify_fit(with_residents(models)).state == FitState::Exceeds;

    if !exceeds(resident) {
        return ResidencyPlan::Admit;
    }

    // Oldest first, stopping at the first prefix that leaves room — the promise the plan makes is that
    // carrying out exactly this list is enough, so it is derived from the same classifier that judged it.
    let mut evict: Vec<String> = Vec::new();
    let mut remaining = resident.to_vec();
    let mut made_room = false;
    for model in resident {
        let adjusted = with_residents(&remaining);
        let need = memory_demand(adjusted);
        let ram_short = adjusted
            .available_memory_gb
            .or(adjusted.total_memory_gb)
            .is_some_and(|n| need.ram_gb > n);
        let gpu_short = adjusted.vram_gb.is_some_and(|n| need.vram_gb > n);
        let (gpu, ram) = resident_demand(std::slice::from_ref(model));
        // Releasing either currently-short pool helps; ignoring a secondary
        // shortage could wrongly refuse a mixed pool after the primary clears.
        if !(gpu_short && gpu > 0.0 || ram_short && ram > 0.0) {
            continue;
        }
        evict.push(model.id.clone());
        remaining.retain(|r| r.id != model.id);
        if !exceeds(&remaining) {
            made_room = true;
            break;
        }
    }

    // The whole residency's verdict supplies the figures; only the instruction differs.
    let reason = classify_fit(with_residents(resident)).reason;
    if !made_room {
        // Nothing is named, and nothing is evicted. Freeing every other model and *still* failing
        // would cost the user the models they had for a load that was never going to work.
        return ResidencyPlan::Refuse {
            reason: format!("{reason} Unloading the other resident models would not free enough."),
        };
    }
    let named = evict.join(", ");
    ResidencyPlan::Evict {
        reason: format!("{reason} Evicting {named} to make room."),
        evict,
    }
}

/// The machine's own figures, with no model in hand — 03-onboarding.md §3.2.
///
/// Onboarding's hardware step runs *before* a model is chosen, so
/// [`local_model_hardware_fit`] cannot serve it: that command needs a GGUF path to
/// weigh. This one answers "what is this machine" and nothing else.
///
/// `hardware_probe::HardwareProfile` is re-exposed rather than wrapped in a richer
/// shape because it is already the repo's hardware reading, and its
/// `Option`-means-undetected convention is exactly what the renderer's `—` rule
/// wants. Three numbers is all it has: there is no GPU model name, no CPU brand and
/// no core count in it, so the step draws `—` for those rather than inventing them.
#[tauri::command]
pub fn probe_hardware() -> hardware_probe::HardwareProfile {
    hardware_probe::probe()
}

/// Probe the machine and classify one local model file (R13.6).
///
/// `model` is a filesystem path to the GGUF. `n_gpu_layers` is the caller's
/// intended offload count; `0` asks for the CPU-only verdict.
///
/// The header is read for one number — the block count — because a hybrid verdict is meaningless
/// without it: the share of the weights that lands on the card is `n_gpu_layers / block_count`, and a
/// constant divisor gave the wrong answer for every model. Cheap enough to do per call (only the header
/// is read, never the tensor data), and a file that will not parse falls back to the old estimate rather
/// than failing the probe.
#[tauri::command]
pub fn local_model_hardware_fit(model: String, n_gpu_layers: Option<u32>) -> HardwareFit {
    let profile = hardware_probe::probe();
    let layout = crate::gguf::read_model_layout(std::path::Path::new(&model)).ok();
    let model_size_bytes = layout.as_ref().map_or(0, |l| l.size_bytes);
    let block_count = layout.as_ref().and_then(|l| l.metadata.block_count);

    classify_fit(FitInputs {
        model_size_bytes,
        total_memory_gb: profile.system_memory_gb,
        available_memory_gb: profile.available_memory_gb,
        vram_gb: profile.gpu_memory_gb,
        n_gpu_layers: n_gpu_layers.unwrap_or(0),
        block_count,
        demand: layout
            .as_ref()
            .map(|l| model_demand(l, n_gpu_layers.unwrap_or(0), None, true, 0, None)),
        vram_is_available: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn gb(n: f64) -> u64 {
        (n * BYTES_PER_GB) as u64
    }

    /// A machine and a model, with the model's depth unknown — the pre-GGUF-reader case, which still
    /// has to work because a header that will not parse lands here.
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
            block_count: None,
            ..FitInputs::default()
        }
    }

    /// The same, with the model's real transformer depth from its GGUF header.
    fn inputs_with_depth(
        size_gb: f64,
        total: Option<f64>,
        avail: Option<f64>,
        vram: Option<f64>,
        layers: u32,
        block_count: u32,
    ) -> FitInputs {
        FitInputs {
            block_count: Some(block_count),
            ..inputs(size_gb, total, avail, vram, layers)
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
    fn full_offload_is_judged_against_vram_not_ram() {
        // 64 GB of RAM does not help an 8 GB model whose *every* layer is asked onto a 4 GB GPU.
        let fit = classify_fit(inputs(8.0, Some(64.0), Some(60.0), Some(4.0), 99));
        assert_eq!(fit.state, FitState::Exceeds);
        assert!(fit.gpu_bound);
        assert!(fit.reason.contains("video memory"));
    }

    #[test]
    fn a_partial_offload_spends_both_pools() {
        // Hybrid is the mode this split exists for. 16 GB model → 20 GB required; 48 of 99 layers is
        // ~9.7 GB into a 12 GB card and ~10.3 GB into 32 GB of free RAM. Both fit, so the model the
        // whole-model-against-VRAM rule used to call `exceeds` is loadable — which it is.
        let fit = classify_fit(inputs(16.0, Some(64.0), Some(32.0), Some(12.0), 48));
        assert_eq!(fit.state, FitState::Fits);
        assert!(fit.reason.contains("video memory"));
        assert!(fit.reason.contains("system memory"));
        // Same machine, every layer on the card: 20 GB does not fit in 12 GB.
        assert_eq!(
            classify_fit(inputs(16.0, Some(64.0), Some(32.0), Some(12.0), 99)).state,
            FitState::Exceeds
        );
    }

    #[test]
    fn a_partial_offload_names_the_pool_that_ran_short() {
        // VRAM-bound: 90 of 99 layers of a 16 GB model is ~18.2 GB into a 4 GB card.
        let gpu = classify_fit(inputs(16.0, Some(64.0), Some(60.0), Some(4.0), 90));
        assert_eq!(gpu.state, FitState::Exceeds);
        assert!(gpu.gpu_bound, "the card was the binding pool");
        assert!(
            gpu.reason.contains("Lower the layer count"),
            "{}",
            gpu.reason
        );

        // RAM-bound: 10 of 99 layers leaves ~18 GB in a machine with 2 GB free.
        let ram = classify_fit(inputs(16.0, Some(64.0), Some(2.0), Some(24.0), 10));
        assert_eq!(ram.state, FitState::Exceeds);
        assert!(!ram.gpu_bound, "system memory was the binding pool");
        assert!(
            ram.reason.contains("Raise the layer count"),
            "{}",
            ram.reason
        );
    }

    #[test]
    fn the_offload_share_is_exact_at_both_ends() {
        // Both ends are exact whatever the denominator: nothing offloaded is all RAM, and anything at
        // or above the depth is all VRAM — which is what llama.cpp does with `-ngl 99` on 65 blocks.
        for depth in [None, Some(65), Some(28)] {
            assert_eq!(gpu_share(0, depth), 0.0);
            assert_eq!(gpu_share(999, depth), 1.0);
        }
        assert_eq!(gpu_share(99, None), 1.0);
        assert_eq!(gpu_share(65, Some(65)), 1.0);

        // The middle is where the constant was wrong. Qwen3.8-27B is 65 blocks: 48 layers is 73.8% of
        // the weights on the card, not the 48.5% that dividing by 99 produced. Understating VRAM by a
        // third is the direction that fails a load the UI called `fits`.
        let real = gpu_share(48, Some(65));
        assert!(real > 0.73 && real < 0.74, "got {real}");
        let old = gpu_share(48, None);
        assert!(old > 0.48 && old < 0.49, "got {old}");

        // A zero depth is a header that carried the key without a value; it must not divide by zero.
        assert_eq!(gpu_share(48, Some(0)), gpu_share(48, None));
    }

    #[test]
    fn the_real_block_count_changes_the_verdict_not_just_the_number() {
        // The bug, end to end. A 12 GB model at 48 of 65 layers needs 15 GB resident; 73.8% of that is
        // 11.1 GB of VRAM, which does not fit an 11.98 GB card once the 1.5 GB tightness floor applies —
        // and 48.5% is 7.3 GB, which fits with room. Same machine, same model, same request: the old
        // divisor called this comfortable and the engine would have failed the load.
        let machine = |depth: Option<u32>| FitInputs {
            block_count: depth,
            ..inputs(12.0, Some(64.0), Some(40.0), Some(11.98), 48)
        };
        assert_eq!(classify_fit(machine(None)).state, FitState::Fits);
        assert_eq!(classify_fit(machine(Some(65))).state, FitState::Tight);

        // And it moves the reason's figures, which is what a user reads.
        let honest = classify_fit(machine(Some(65)));
        assert!(honest.reason.contains("11.1 GB"), "{}", honest.reason);
    }

    #[test]
    fn a_shallow_model_is_charged_more_vram_per_layer_not_less() {
        // Mellum2-12B-A2.5B is 28 blocks. 14 layers is half the model, where the old divisor said
        // 14/99 = 14%. The shallower the model, the worse the constant was.
        let share = gpu_share(14, Some(28));
        assert!((share - 0.5).abs() < 1e-9, "got {share}");
        let fit = inputs_with_depth(8.0, Some(64.0), Some(40.0), Some(6.0), 14, 28);
        // 10 GB required, half of it (5 GB) on a 6 GB card → under the 1.5 GB floor, so `tight`.
        assert_eq!(classify_fit(fit).state, FitState::Tight);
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
            block_count: None,
            ..FitInputs::default()
        });
        assert_eq!(fit.state, FitState::Exceeds);
        assert!(fit.reason.contains("could not be measured"));
    }

    // ── Residency: can one more model be kept resident? (UR10.5, UR10.6) ──────

    /// `(id, bytes)` for a resident model of `size_gb`, in the shape the pool hands
    /// [`plan_residency`].
    /// A resident model with the *same* offload posture as the incoming load, which is what the old
    /// `(id, bytes)` pair implicitly assumed. Kept as the default so the existing cases read unchanged.
    fn resident(id: &str, size_gb: f64) -> ResidentModel {
        resident_offloading(id, size_gb, 0)
    }

    /// A resident model with its own offload count — the case the old planner could not express.
    fn resident_offloading(id: &str, size_gb: f64, n_gpu_layers: u32) -> ResidentModel {
        ResidentModel {
            id: id.to_string(),
            size_bytes: gb(size_gb),
            n_gpu_layers,
            block_count: None,
            demand: None,
        }
    }

    #[test]
    fn a_residency_that_will_not_fit_evicts_the_model_in_the_way() {
        // 8 GB free; a 6 GB model resident and a 4 GB one incoming needs 12.5 GB.
        // Unloading the resident one leaves 5.0 GB required against 8 GB, which fits — so the plan is
        // to evict it, not to refuse and ask the user to do it from another page.
        let plan = plan_residency(
            inputs(4.0, Some(16.0), Some(0.5), None, 0),
            &[resident("local:qwen3-8b", 6.0)],
        );
        match plan {
            ResidencyPlan::Evict { evict, reason } => {
                assert_eq!(evict, vec!["local:qwen3-8b"]);
                // UR10.5's whole point: the plan says *which* model is in the way.
                assert!(
                    reason.contains("local:qwen3-8b"),
                    "unnamed evictee: {reason}"
                );
                // The figures are the incoming model's own requirement against what is left after the
                // resident is accounted for — 5.0 GB wanted, 0.5 GB free of 8.0. That is more useful
                // than the combined 12.5 GB the old planner reported, because it names the model the
                // user asked for rather than a total they did not request.
                assert!(reason.contains("5.0 GB"), "no figures: {reason}");
                assert!(reason.contains("0.5 GB"), "no remaining budget: {reason}");
            }
            other => panic!("a 12.5 GB residency into 8 GB should evict, got {other:?}"),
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
    fn a_single_model_that_cannot_fit_is_refused_before_spawn() {
        // Do not spawn a model that known physical memory cannot hold.
        let plan = plan_residency(inputs(70.0, Some(8.0), Some(4.0), None, 0), &[]);
        assert!(matches!(plan, ResidencyPlan::Refuse { .. }));
    }

    #[test]
    fn the_oldest_models_are_named_first_until_there_is_room() {
        // 10 GB free. Resident 5 + 5, incoming 4 → 17.5 GB required. Dropping the
        // oldest leaves 11.25 (still over); dropping both leaves 5.0.
        let plan = plan_residency(
            inputs(7.0, Some(32.0), Some(0.5), None, 0),
            &[resident("local:oldest", 5.0), resident("local:newer", 5.0)],
        );
        match plan {
            ResidencyPlan::Evict { evict, reason } => {
                assert_eq!(evict, vec!["local:oldest", "local:newer"]);
                assert!(reason.contains("local:oldest, local:newer"), "{reason}");
            }
            other => panic!("17.5 GB into 10 GB should evict both, got {other:?}"),
        }
    }

    #[test]
    fn a_model_too_large_even_alone_evicts_nothing() {
        // Incoming 30 GB into 8 GB free: no eviction makes room. Evicting anyway would cost the user
        // the model they had *as well as* the one they asked for, so `Refuse` carries no list at all —
        // the variant has no `evict` field, which is the guarantee rather than an empty vec.
        let plan = plan_residency(
            inputs(30.0, Some(16.0), Some(8.0), None, 0),
            &[resident("local:a", 4.0)],
        );
        match plan {
            ResidencyPlan::Refuse { reason } => {
                assert!(
                    !reason.contains("local:a"),
                    "named a pointless eviction: {reason}"
                );
                assert!(reason.contains("would not free enough"), "{reason}");
            }
            other => panic!("30 GB into 8 GB should refuse outright, got {other:?}"),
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
    fn an_offloaded_resident_is_charged_against_vram() {
        // 24 GB of VRAM. The incoming 16 GB model wants all 20 GB of its resident cost there, and the
        // 6 GB model already on the card wants 7.5 — 27.5 GB against 24, so something has to go. The
        // 64 GB of system RAM is irrelevant, exactly as for a single model.
        let plan = plan_residency(
            inputs(16.0, Some(64.0), Some(60.0), Some(24.0), 99),
            &[resident_offloading("local:a", 6.0, 99)],
        );
        match plan {
            ResidencyPlan::Evict { evict, reason } => {
                assert_eq!(evict, vec!["local:a"]);
                assert!(reason.contains("video memory"), "{reason}");
            }
            other => panic!("27.5 GB into 24 GB of VRAM should evict, got {other:?}"),
        }
    }

    #[test]
    fn a_cpu_only_resident_is_not_charged_against_vram() {
        // The bug this change exists for, and the case that used to be refused. Same machine, same
        // incoming model, same 6 GB resident — but the resident runs on the CPU, so it occupies system
        // RAM and nothing on the card. 20 GB fits in 24 GB of VRAM with room to spare.
        //
        // The old planner added the resident's bytes to the *incoming* model's size, which made it
        // inherit the incoming load's `-ngl 99` and be charged against VRAM: 27.5 GB against 24, refused.
        // A user with a CPU-only model resident could not load a GPU model that fit perfectly well, and
        // once eviction became automatic this would have unloaded that model to make room it never needed.
        let plan = plan_residency(
            inputs(16.0, Some(64.0), Some(60.0), Some(24.0), 99),
            &[resident_offloading("local:cpu-only", 6.0, 0)],
        );
        assert_eq!(
            plan,
            ResidencyPlan::Admit,
            "a RAM-resident model does not occupy VRAM"
        );
    }

    #[test]
    fn a_mixed_pool_charges_each_model_to_the_pool_it_occupies() {
        // One resident on the card, one in RAM. Only the first competes for VRAM.
        //
        // VRAM: incoming 20.0 + offloaded 7.5 = 27.5 against 24 → over. Evicting the offloaded one
        // leaves 20.0 against 24 → fits. So exactly one goes, and it is the one that was in the way —
        // not the RAM-resident model that happened to be older.
        let plan = plan_residency(
            inputs(16.0, Some(64.0), Some(60.0), Some(24.0), 99),
            &[
                resident_offloading("local:on-card", 6.0, 99),
                resident_offloading("local:in-ram", 20.0, 0),
            ],
        );
        match plan {
            ResidencyPlan::Evict { evict, .. } => assert_eq!(evict, vec!["local:on-card"]),
            other => panic!("expected the on-card resident to be evicted, got {other:?}"),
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
            // Each resident gets its own posture, so the property covers a mixed pool — a CPU-only
            // model beside an offloaded one, which is exactly what the old planner could not weigh.
            resident_layers in prop::collection::vec(prop::sample::select(vec![0u32, 48, 99]), 0..5),
        ) {
            let pool: Vec<ResidentModel> = sizes
                .iter()
                .enumerate()
                .map(|(i, size)| {
                    let ngl = resident_layers.get(i).copied().unwrap_or(0);
                    resident_offloading(&format!("local:m{i}"), *size, ngl)
                })
                .collect();
            let incoming = FitInputs {
                model_size_bytes: gb(incoming_gb),
                total_memory_gb: Some(64.0),
                available_memory_gb: avail,
                vram_gb: vram,
                n_gpu_layers: layers,
                block_count: None,
                ..FitInputs::default()
            };
            // Verify the allocation semantics: free RAM already includes residents,
            // while total VRAM must have remaining allocations subtracted.
            let with_pool = |models: &[ResidentModel]| {
                let (vram_used, ram_used) = resident_demand(models);
                let (_, all_ram) = resident_demand(&pool);
                FitInputs {
                    vram_gb: incoming.vram_gb.map(|t| t - vram_used),
                    available_memory_gb: incoming.available_memory_gb.map(|f| (f + all_ram - ram_used).min(64.0)),
                    total_memory_gb: incoming.total_memory_gb.map(|t| t - ram_used),
                    ..incoming
                }
            };

            match plan_residency(incoming, &pool) {
                ResidencyPlan::Admit => {
                    // Admitted means it fits — or that this is the single-model load,
                    // which is never refused (UR10.6).
                    prop_assert!(
                        classify_fit(with_pool(&pool)).state != FitState::Exceeds
                    );
                }
                ResidencyPlan::Refuse { .. } => {
                    // Refusing without a list is only honest when the model does not fit alone. The
                    // variant carries no `evict` field at all, so "refused and evicted something
                    // anyway" is unrepresentable rather than merely untested.
                    prop_assert_eq!(classify_fit(with_pool(&[])).state, FitState::Exceeds);
                }
                ResidencyPlan::Evict { evict, .. } => {
                    // Never empty: an empty list would mean "free nothing and it fits", i.e. Admit.
                    prop_assert!(!evict.is_empty());
                    // Relevant models retain their original LRU ordering.
                    let order: Vec<usize> = evict.iter().map(|id| pool.iter().position(|m| m.id == *id).unwrap()).collect();
                    prop_assert!(order.windows(2).all(|pair| pair[0] < pair[1]));
                    let remaining: Vec<ResidentModel> = pool.iter().filter(|m| !evict.contains(&m.id)).cloned().collect();
                    // …and carrying them out leaves a residency that fits, which is what makes the
                    // load path's automatic eviction safe rather than hopeful.
                    prop_assert_ne!(
                        classify_fit(with_pool(&remaining)).state,
                        FitState::Exceeds
                    );
                }
            }
        }
    }

    #[test]
    fn eviction_stops_at_the_first_prefix_that_fits() {
        // Three resident, oldest first. 10 GB free; incoming 4 GB needs 5.0 GB alone.
        // occupied 12 GB → 20.0 required (over); drop the 6 GB oldest → 12.5 (over);
        // drop the 4 GB next → 7.5 (fits). So exactly two go and the newest survives — the point of
        // evicting *to fit* rather than clearing the pool.
        let plan = plan_residency(
            inputs(7.0, Some(64.0), Some(0.0), None, 0),
            &[
                resident("local:oldest", 6.0),
                resident("local:middle", 4.0),
                resident("local:newest", 2.0),
            ],
        );
        match plan {
            ResidencyPlan::Evict { evict, .. } => {
                assert_eq!(evict, vec!["local:oldest", "local:middle"]);
            }
            other => panic!("expected a two-model eviction, got {other:?}"),
        }
    }

    #[test]
    fn a_refusal_cannot_carry_an_eviction_list_at_all() {
        // Not "the list is empty" — the variant has no list. Evicting and then failing would cost the
        // user the model they had as well as the one they asked for, and this is the type-level
        // guarantee that the load path cannot do it.
        let refusal = ResidencyPlan::Refuse {
            reason: "nothing would help".to_string(),
        };
        // Compiles only because `Refuse` has exactly one field. A future `evict` on it breaks here
        // before it can break a user's session.
        let ResidencyPlan::Refuse { reason } = refusal else {
            panic!("constructed a Refuse and did not get one back");
        };
        assert_eq!(reason, "nothing would help");
    }

    #[test]
    fn available_memory_is_preferred_over_total() {
        // Same machine, same model: plenty of total RAM but little free.
        let fit = classify_fit(inputs(8.0, Some(64.0), Some(2.0), None, 0));
        assert_eq!(fit.state, FitState::Exceeds);
    }

    #[test]
    fn current_free_memory_does_not_double_count_residents() {
        assert_eq!(
            plan_residency(
                inputs(4.0, Some(16.0), Some(8.0), None, 0),
                &[resident("loaded", 6.0)]
            ),
            ResidencyPlan::Admit
        );
        let incoming = FitInputs {
            vram_is_available: true,
            ..inputs(4.0, Some(16.0), Some(8.0), Some(8.0), 99)
        };
        assert_eq!(
            plan_residency(incoming, &[resident_offloading("gpu", 6.0, 99)]),
            ResidencyPlan::Admit
        );
    }

    #[test]
    fn irrelevant_cpu_residents_survive_gpu_pressure_even_when_older() {
        let plan = plan_residency(
            inputs(16.0, Some(64.0), Some(40.0), Some(24.0), 99),
            &[
                resident("old-cpu", 10.0),
                resident_offloading("new-gpu", 6.0, 99),
            ],
        );
        assert!(matches!(plan, ResidencyPlan::Evict { evict, .. } if evict == ["new-gpu"]));
    }

    #[test]
    fn explicit_cache_demand_checks_ram_even_when_all_weights_offload() {
        let base = inputs(4.0, Some(16.0), Some(1.0), Some(12.0), 99);
        let fit = classify_fit(FitInputs {
            demand: Some(MemoryDemand {
                ram_gb: 2.0,
                vram_gb: 5.0,
                uncertain: false,
            }),
            ..base
        });
        assert_eq!(fit.state, FitState::Exceeds);
        assert!(!fit.gpu_bound);
        let fit = classify_fit(FitInputs {
            demand: Some(MemoryDemand {
                ram_gb: 0.0,
                vram_gb: 7.0,
                uncertain: false,
            }),
            ..base
        });
        assert_eq!(fit.state, FitState::Fits);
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
