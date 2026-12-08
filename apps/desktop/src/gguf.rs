//! Minimal GGUF header reader — the four metadata facts a load decision needs.
//!
//! ## Why parse the file at all
//!
//! Two numbers are only in the model, and both were being guessed:
//!
//! * **`block_count`** — the real transformer-layer count. `hardware_fit::gpu_share` divides
//!   `n_gpu_layers` by a hardcoded 99 because nothing here could read the actual number, and that
//!   `ponytail:` note says to replace the denominator when a reader exists. This is that reader.
//! * **`expert_count`** — whether this is a Mixture-of-Experts model. A MoE model has a placement
//!   option no dense model does: `--cpu-moe` keeps the expert FFN tensors in system RAM while
//!   attention and the shared tensors stay on the card. On a 30B-A3B at 12 GB of VRAM that is the
//!   difference between a model that does not fit and one that runs, and the UI cannot offer the
//!   control without knowing the model is MoE.
//!
//! ## Parsing an untrusted file
//!
//! A `.gguf` is user-supplied and may be truncated, corrupt or hostile, so every read here is
//! bounded and nothing is allocated from an unchecked length:
//!
//! * the whole metadata block is capped at [`MAX_METADATA_BYTES`];
//! * a string length is capped at [`MAX_STRING_BYTES`] before any allocation;
//! * an array's element count is multiplied against its element size and *skipped* rather than
//!   materialised — a tokenizer vocabulary is an array of 150 000 strings and none of it is wanted;
//! * every arithmetic step is checked, and a malformed field is an `Err`, never a panic.
//!
//! Only the header is read. The tensor data — gigabytes of it — is never touched.

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use serde::Serialize;

/// `"GGUF"` little-endian, the first four bytes of every GGUF file.
const MAGIC: u32 = 0x4655_4747;

/// Metadata blocks larger than this are refused rather than walked. Real files are well under a
/// megabyte plus their tokenizer arrays; 64 MiB is generous and still bounds the work.
const MAX_METADATA_BYTES: u64 = 64 * 1024 * 1024;

/// Longest single string this will allocate. Keys and short values are tens of bytes; a chat
/// template is a few kilobytes.
const MAX_STRING_BYTES: u64 = 1024 * 1024;

/// More key/value pairs than any real model carries, as a guard against a corrupt count.
const MAX_KV_COUNT: u64 = 100_000;

/// What the header says about the model, as the renderer reads it.
///
/// Every field is `Option` because a GGUF is only required to carry `general.architecture`; a
/// converter that omitted a count must leave the reading absent rather than have this invent one.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct GgufMetadata {
    /// `qwen3moe`, `llama`, `gemma3` — `general.architecture`, and the prefix the other keys carry.
    pub architecture: Option<String>,
    /// Transformer blocks. The honest denominator for a partial-offload fraction.
    pub block_count: Option<u32>,
    /// Experts per MoE layer. `Some(n)` with `n > 1` is what makes a model MoE; a dense model either
    /// omits the key or carries 0.
    pub expert_count: Option<u32>,
    /// Experts actually routed per token (`3` of `128` on a 30B-A3B) — the reason a MoE model's
    /// *active* parameters are a fraction of its total, and why hosting the rest is affordable.
    pub expert_used_count: Option<u32>,
    pub context_length: Option<u32>,
    pub embedding_length: Option<u32>,
    pub attention_head_count: Option<u32>,
    pub attention_head_count_kv: Option<u32>,
    pub attention_key_length: Option<u32>,
    pub attention_value_length: Option<u32>,
    pub split_no: Option<u32>,
    pub split_count: Option<u32>,
    pub split_tensor_count: Option<u64>,
    #[serde(skip)]
    alignment: Option<u32>,
    #[serde(skip)]
    header_bytes: u64,
    #[serde(skip)]
    tensors: Vec<TensorInfo>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct TensorInfo {
    name: String,
    offset: u64,
    bytes: u64,
}

/// GGML's on-disk block sizes, from the pinned ggml-common.h. Reject unknown
/// layouts before eviction rather than letting invalid descriptors reach a load.
fn tensor_block(kind: u32) -> Result<(u64, u64), String> {
    Ok(match kind {
        0 | 26 => (1, 4),
        1 | 25 | 30 => (1, 2),
        24 => (1, 1),
        27 | 28 => (1, 8),
        2 | 20 => (32, 18),
        3 => (32, 20),
        6 => (32, 22),
        7 => (32, 24),
        8 => (32, 34),
        9 => (32, 36),
        10 => (256, 84),
        11 => (256, 110),
        12 => (256, 144),
        13 => (256, 176),
        14 => (256, 210),
        15 => (256, 292),
        16 => (256, 66),
        17 => (256, 74),
        18 => (256, 98),
        19 => (256, 50),
        21 => (256, 110),
        22 => (256, 82),
        23 => (256, 136),
        29 => (256, 56),
        34 => (256, 54),
        35 => (256, 66),
        39 => (32, 17),
        40 => (64, 36),
        41 => (128, 18),
        42 => (64, 18),
        _ => return Err(format!("unsupported GGUF tensor type {kind}")),
    })
}

impl GgufMetadata {
    /// Is this a Mixture-of-Experts model, and therefore a candidate for `--cpu-moe`?
    ///
    /// `> 1`, not `> 0`: a converter that writes `expert_count: 1` has described a model with one
    /// expert per layer, which is a dense FFN wearing a MoE key and has nothing to route.
    pub fn is_moe(&self) -> bool {
        self.expert_count.is_some_and(|count| count > 1)
    }
}

/// A bounded cursor over the header. Every read goes through it, so the byte cap cannot be bypassed
/// by adding a field later.
struct Cursor<R: Read> {
    inner: R,
    read: u64,
}

impl<R: Read> Cursor<R> {
    fn new(inner: R) -> Self {
        Self { inner, read: 0 }
    }

    fn take(&mut self, n: u64) -> Result<(), String> {
        self.read = self
            .read
            .checked_add(n)
            .ok_or_else(|| "gguf header length overflowed".to_string())?;
        if self.read > MAX_METADATA_BYTES {
            return Err(format!(
                "gguf metadata exceeds {} MiB; refusing to walk it",
                MAX_METADATA_BYTES / (1024 * 1024)
            ));
        }
        Ok(())
    }

    fn bytes(&mut self, n: u64) -> Result<Vec<u8>, String> {
        self.take(n)?;
        let mut buf = vec![0u8; usize::try_from(n).map_err(|_| "length too large".to_string())?];
        self.inner
            .read_exact(&mut buf)
            .map_err(|e| format!("gguf truncated: {e}"))?;
        Ok(buf)
    }

    /// Advance without allocating — how a tokenizer vocabulary costs nothing here.
    fn skip(&mut self, n: u64) -> Result<(), String> {
        self.take(n)?;
        let mut sink = std::io::sink();
        let copied = std::io::copy(&mut self.inner.by_ref().take(n), &mut sink)
            .map_err(|e| format!("gguf truncated: {e}"))?;
        if copied != n {
            return Err("gguf truncated while skipping a value".to_string());
        }
        Ok(())
    }

    fn u32(&mut self) -> Result<u32, String> {
        let b = self.bytes(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn u64(&mut self) -> Result<u64, String> {
        let b = self.bytes(8)?;
        Ok(u64::from_le_bytes([
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
        ]))
    }

    /// A GGUF string: `u64` length then raw UTF-8. Lossy on decode — a key this cares about is
    /// ASCII, and a mangled unrelated value must not fail the whole read.
    fn string(&mut self) -> Result<String, String> {
        let len = self.u64()?;
        if len > MAX_STRING_BYTES {
            return Err(format!("gguf string of {len} bytes is implausible"));
        }
        Ok(String::from_utf8_lossy(&self.bytes(len)?).into_owned())
    }
}

/// Fixed width of a scalar GGUF value type, or `None` for the two that are variable-length.
///
/// The type ids are the `gguf_metadata_value_type` enum, in its own order — 8 is a string and 9 an
/// array, and both need the reader rather than a byte count.
fn scalar_width(kind: u32) -> Option<u64> {
    Some(match kind {
        0..=1 | 7 => 1, // UINT8, INT8, BOOL
        2..=3 => 2,     // UINT16, INT16
        4..=6 => 4,     // UINT32, INT32, FLOAT32
        10..=12 => 8,   // UINT64, INT64, FLOAT64
        _ => return None,
    })
}

/// Read one value, keeping it only when `want` says the key matters.
///
/// Everything else is skipped in place. That is what keeps the whole pass cheap on a file whose
/// metadata is mostly a 150 000-entry tokenizer.
fn read_value<R: Read>(cur: &mut Cursor<R>, kind: u32, want: bool) -> Result<Option<u64>, String> {
    if let Some(width) = scalar_width(kind) {
        if !want {
            cur.skip(width)?;
            return Ok(None);
        }
        // Widened to u64 so one branch covers every integer width. A float or a bool reaching a
        // count key is a malformed file, and returning `None` leaves the field absent.
        let raw = cur.bytes(width)?;
        return Ok(match kind {
            0 | 7 => Some(u64::from(raw[0])),
            2 => Some(u64::from(u16::from_le_bytes([raw[0], raw[1]]))),
            4 => Some(u64::from(u32::from_le_bytes([
                raw[0], raw[1], raw[2], raw[3],
            ]))),
            10 => Some(u64::from_le_bytes([
                raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
            ])),
            // Signed forms: a negative count is not a count, so a high bit means "no reading".
            1 => u64::try_from(i8::from_le_bytes([raw[0]])).ok(),
            3 => u64::try_from(i16::from_le_bytes([raw[0], raw[1]])).ok(),
            5 => u64::try_from(i32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]])).ok(),
            11 => u64::try_from(i64::from_le_bytes([
                raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
            ]))
            .ok(),
            _ => None,
        });
    }
    match kind {
        // STRING — read it so the cursor stays aligned. The one string this cares about
        // (`general.architecture`) is handled by the caller, which reads it directly.
        8 => {
            let _ = cur.string()?;
            Ok(None)
        }
        // ARRAY: element type, count, then the payload — skipped wholesale.
        9 => {
            let elem = cur.u32()?;
            let count = cur.u64()?;
            if let Some(width) = scalar_width(elem) {
                let total = width
                    .checked_mul(count)
                    .ok_or_else(|| "gguf array size overflowed".to_string())?;
                cur.skip(total)?;
            } else if elem == 8 {
                // An array of strings has no stride; each one has to be walked.
                if count > MAX_KV_COUNT * 10 {
                    return Err(format!("gguf string array of {count} is implausible"));
                }
                for _ in 0..count {
                    let _ = cur.string()?;
                }
            } else {
                // Nested arrays are not in the spec; refusing beats guessing a stride.
                return Err(format!("unsupported gguf array element type {elem}"));
            }
            Ok(None)
        }
        _ => Err(format!("unknown gguf value type {kind}")),
    }
}

/// Parse a GGUF header from any reader. Split from [`read_gguf_metadata`] so the whole grammar —
/// magic, version, every value type, the skip paths and each malformed case — is asserted against
/// bytes built in the tests rather than against a multi-gigabyte file on disk.
pub fn parse_gguf_header<R: Read>(reader: R) -> Result<GgufMetadata, String> {
    let mut cur = Cursor::new(reader);
    if cur.u32()? != MAGIC {
        return Err("not a GGUF file (bad magic)".to_string());
    }
    // v1 put the counts in u32s and is long gone from every distribution channel; refusing it is
    // honest, because reading it with v2 offsets would silently return nonsense.
    let version = cur.u32()?;
    if !(2..=3).contains(&version) {
        return Err(format!("unsupported GGUF version {version}"));
    }
    let tensor_count = cur.u64()?;
    if tensor_count > MAX_KV_COUNT {
        return Err("gguf declares too many tensors".to_string());
    }
    let kv_count = cur.u64()?;
    if kv_count > MAX_KV_COUNT {
        return Err(format!("gguf declares {kv_count} metadata keys; refusing"));
    }

    let mut out = GgufMetadata::default();
    for _ in 0..kv_count {
        let key = cur.string()?;
        let kind = cur.u32()?;

        // `general.architecture` is the only string wanted, and it is read here so `read_value`
        // stays a numbers-only path.
        if key == "general.architecture" && kind == 8 {
            out.architecture = Some(cur.string()?);
            continue;
        }

        // Matched on the suffix, not on `<arch>.block_count`: the prefix is the architecture and
        // there are dozens of them, while the suffix is fixed by the GGUF key conventions. It also
        // means the reader works on an architecture that did not exist when this was written.
        if key == "split.tensors.count" {
            out.split_tensor_count = read_value(&mut cur, kind, true)?;
            continue;
        }
        let field = if key == "split.no" {
            Some(&mut out.split_no)
        } else if key == "split.count" {
            Some(&mut out.split_count)
        } else if key == "general.alignment" {
            Some(&mut out.alignment)
        } else if key.ends_with(".context_length") {
            Some(&mut out.context_length)
        } else if key.ends_with(".embedding_length") {
            Some(&mut out.embedding_length)
        } else if key.ends_with(".attention.head_count_kv") {
            Some(&mut out.attention_head_count_kv)
        } else if key.ends_with(".attention.head_count") {
            Some(&mut out.attention_head_count)
        } else if key.ends_with(".attention.key_length") {
            Some(&mut out.attention_key_length)
        } else if key.ends_with(".attention.value_length") {
            Some(&mut out.attention_value_length)
        } else if key.ends_with(".block_count") {
            Some(&mut out.block_count)
        } else if key.ends_with(".expert_count") {
            Some(&mut out.expert_count)
        } else if key.ends_with(".expert_used_count") {
            Some(&mut out.expert_used_count)
        } else {
            None
        };

        let value = read_value(&mut cur, kind, field.is_some())?;
        if let (Some(slot), Some(raw)) = (field, value) {
            // A count that does not fit u32 is not a count. Left absent rather than truncated.
            *slot = u32::try_from(raw).ok();
        }
    }
    // Tensor descriptors are still header data. Their offsets give conservative
    // byte spans without reading or allocating the weights themselves.
    for _ in 0..tensor_count {
        let name = cur.string()?;
        let dims = cur.u32()?;
        if !(1..=4).contains(&dims) {
            return Err("invalid gguf tensor dimensions".to_string());
        }
        let mut elements = 1u64;
        let mut row = 0;
        for i in 0..dims {
            let dim = cur.u64()?;
            if dim == 0 {
                return Err("zero gguf tensor dimension".to_string());
            }
            if i == 0 {
                row = dim;
            }
            elements = elements
                .checked_mul(dim)
                .ok_or("gguf tensor dimensions overflowed")?;
        }
        let (block, block_bytes) = tensor_block(cur.u32()?)?;
        if row % block != 0 {
            return Err("invalid GGUF quantized tensor row".to_string());
        }
        let bytes = elements
            .checked_div(block)
            .and_then(|n| n.checked_mul(block_bytes))
            .ok_or("GGUF tensor size overflowed")?;
        out.tensors.push(TensorInfo {
            name,
            offset: cur.u64()?,
            bytes,
        });
    }
    out.header_bytes = cur.read;
    Ok(out)
}

/// Validated files and tensor placement for one model. All shards must agree
/// with the first shard's identity; unrelated neighbouring files are never summed.
#[derive(Clone, Debug)]
pub struct ModelLayout {
    pub metadata: GgufMetadata,
    pub size_bytes: u64,
    // (layer, byte span, expert tensor). None is an embedding/output tensor.
    tensor_spans: Vec<(Option<u32>, u64, bool)>,
}

impl ModelLayout {
    /// Byte span actually selected by llama.cpp's last-N-layer offload, with
    /// first-N MoE expert overrides applied only where those ranges overlap.
    pub fn gpu_weight_bytes(&self, ngl: u32, cpu_moe: u32) -> Option<u64> {
        let blocks = self.metadata.block_count.filter(|n| *n > 0)?;
        if self.tensor_spans.is_empty() {
            return None;
        }
        let first_gpu = blocks.saturating_sub(ngl);
        Some(
            self.tensor_spans
                .iter()
                .filter(|(layer, _, expert)| {
                    match layer {
                        Some(layer) => {
                            *layer >= first_gpu
                                && ngl > 0
                                && (*layer < blocks || ngl > blocks)
                                && !(*expert && *layer < cpu_moe)
                        }
                        // The output layer offloads only above block_count. Keep other
                        // non-block weights in RAM; tensor names are classified below.
                        None => false,
                    }
                })
                .map(|(_, bytes, _)| *bytes)
                .sum(),
        )
    }

    /// Standard attention KV cache; unsupported/recurrent/MLA layouts retain
    /// an explicit uncertainty instead of inventing dimensions.
    pub fn kv_bytes(&self, context: Option<u32>, kind: Option<&str>) -> Option<u64> {
        let meta = &self.metadata;
        let architecture = meta.architecture.as_deref()?;
        if !matches!(
            architecture,
            "llama"
                | "qwen2"
                | "qwen2moe"
                | "qwen3"
                | "qwen3moe"
                | "mistral"
                | "gemma"
                | "gemma2"
                | "gemma3"
                | "phi3"
        ) {
            return None;
        }
        let heads = meta.attention_head_count.filter(|n| *n > 0)?;
        let kv_heads = meta.attention_head_count_kv.unwrap_or(heads);
        if kv_heads == 0 {
            return None;
        }
        let head_dim = meta.embedding_length?.checked_div(heads)?;
        let key = u64::from(meta.attention_key_length.unwrap_or(head_dim));
        let value = u64::from(meta.attention_value_length.unwrap_or(head_dim));
        let context = context.filter(|n| *n > 0).or(meta.context_length)?;
        // llama.cpp pads KV cells to 256 when flash attention is enabled.
        let cells = u64::from(context).checked_add(255)? / 256 * 256;
        let (block, bytes) = match kind.unwrap_or("f16").to_ascii_lowercase().as_str() {
            "f32" => (1, 4),
            "f16" | "bf16" => (1, 2),
            "q8_0" => (32, 34),
            "q4_0" => (32, 18),
            "q4_1" => (32, 20),
            "q5_0" => (32, 22),
            "q5_1" => (32, 24),
            _ => return None,
        };
        let row = |dim: u64| {
            dim.checked_mul(u64::from(kv_heads))?
                .checked_add(block - 1)?
                .checked_div(block)?
                .checked_mul(bytes)
        };
        row(key)?
            .checked_add(row(value)?)?
            .checked_mul(cells)?
            .checked_mul(u64::from(meta.block_count?))
    }
}

pub fn read_model_layout(path: &Path) -> Result<ModelLayout, String> {
    let metadata = read_gguf_metadata(path)?;
    if metadata.tensors.is_empty() {
        return Err("GGUF model contains no tensors".to_string());
    }
    let count = metadata.split_count.unwrap_or(1);
    if count == 0 || count > 1024 {
        return Err("invalid GGUF shard count".to_string());
    }
    if metadata.split_no.unwrap_or(0) != 0 {
        return Err("choose the first GGUF shard".to_string());
    }
    let mut paths = vec![path.to_path_buf()];
    if count > 1 {
        let filename = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("invalid GGUF shard filename")?;
        let suffix = format!("-00001-of-{count:05}.gguf");
        let prefix = filename
            .strip_suffix(&suffix)
            .ok_or("GGUF shard filename does not match its header")?;
        paths = (1..=count)
            .map(|i| path.with_file_name(format!("{prefix}-{i:05}-of-{count:05}.gguf")))
            .collect();
    }
    let mut size_bytes = 0u64;
    let mut tensor_spans = Vec::new();
    let mut names = std::collections::HashSet::new();
    for (i, shard) in paths.iter().enumerate() {
        let header = if i == 0 {
            metadata.clone()
        } else {
            read_gguf_metadata(shard)?
        };
        if count > 1
            && (header.split_no != Some(i as u32)
                || header.split_count != Some(count)
                || (header.architecture.is_some() && header.architecture != metadata.architecture)
                || (header.block_count.is_some() && header.block_count != metadata.block_count))
        {
            return Err("inconsistent GGUF shard headers".to_string());
        }
        let file = std::fs::metadata(shard).map_err(|e| format!("GGUF shard unavailable: {e}"))?;
        if !file.is_file() || file.len() == 0 {
            return Err("GGUF shard is not a nonempty file".to_string());
        }
        size_bytes = size_bytes
            .checked_add(file.len())
            .ok_or("GGUF shard size overflowed")?;
        let align = u64::from(header.alignment.unwrap_or(32));
        if align == 0 || !align.is_power_of_two() || align > 1024 * 1024 {
            return Err("invalid GGUF alignment".to_string());
        }
        let start = header
            .header_bytes
            .checked_add(align - 1)
            .ok_or("GGUF offset overflowed")?
            / align
            * align;
        let mut tensors = header.tensors;
        tensors.sort_by_key(|t| t.offset);
        let data_len = if tensors.is_empty() {
            0
        } else {
            file.len()
                .checked_sub(start)
                .ok_or("truncated GGUF tensor data")?
        };
        for (j, tensor) in tensors.iter().enumerate() {
            if names.len() >= MAX_KV_COUNT as usize {
                return Err("GGUF shard set contains too many tensors".to_string());
            }
            if !names.insert(tensor.name.clone()) {
                return Err("duplicated GGUF tensor name".to_string());
            }
            let end = tensors.get(j + 1).map_or(data_len, |t| t.offset);
            if tensor.offset % align != 0
                || end <= tensor.offset
                || end > data_len
                || tensor
                    .offset
                    .checked_add(tensor.bytes)
                    .map_or(true, |last| last > end)
            {
                return Err("invalid GGUF tensor offsets".to_string());
            }
            let mut layer = tensor
                .name
                .strip_prefix("blk.")
                .and_then(|s| s.split_once('.'))
                .and_then(|(n, _)| n.parse().ok());
            if tensor.name.starts_with("output.") {
                layer = metadata.block_count;
            } else if layer.is_some_and(|n| metadata.block_count.is_some_and(|blocks| n >= blocks))
            {
                return Err("GGUF tensor block exceeds model depth".to_string());
            }
            let expert = [
                "ffn_up_exps",
                "ffn_down_exps",
                "ffn_gate_exps",
                "ffn_gate_up_exps",
                "ffn_up_chexps",
                "ffn_down_chexps",
                "ffn_gate_chexps",
                "ffn_gate_up_chexps",
            ]
            .iter()
            .any(|name| tensor.name.contains(name));
            tensor_spans.push((layer, end - tensor.offset, expert));
        }
    }
    if metadata
        .split_tensor_count
        .is_some_and(|n| n != names.len() as u64)
    {
        return Err("GGUF shard tensor count mismatch".to_string());
    }
    Ok(ModelLayout {
        metadata,
        size_bytes,
        tensor_spans,
    })
}

/// Read one `.gguf`'s header from disk.
///
/// Buffered because the walk is thousands of small reads; only the header is touched, so this costs
/// milliseconds on a 20 GB file.
pub fn read_gguf_metadata(path: &Path) -> Result<GgufMetadata, String> {
    let file = File::open(path).map_err(|e| format!("could not open {}: {e}", path.display()))?;
    parse_gguf_header(BufReader::with_capacity(64 * 1024, file))
}

/// The header facts for a model the renderer holds a path to.
///
/// Its own command rather than a field on the fit probe: the Hardware page needs it to decide
/// whether to *offer* the MoE control at all, which is a question asked once per model and not per
/// layer-count change.
#[tauri::command]
pub fn gguf_metadata(path: String) -> Result<GgufMetadata, String> {
    read_gguf_metadata(Path::new(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Builder for a synthetic header, so every grammar case is exercised against bytes rather than
    /// against a model file nobody can commit.
    #[derive(Default)]
    struct Header {
        kv: Vec<u8>,
        count: u64,
        tensors: Vec<(String, u64)>,
    }

    fn gguf_str(s: &str) -> Vec<u8> {
        let mut out = (s.len() as u64).to_le_bytes().to_vec();
        out.extend_from_slice(s.as_bytes());
        out
    }

    impl Header {
        fn tensor(mut self, name: &str, bytes: u64) -> Self {
            self.tensors.push((name.to_string(), bytes));
            self
        }
        fn u32_kv(mut self, key: &str, value: u32) -> Self {
            self.kv.extend(gguf_str(key));
            self.kv.extend(4u32.to_le_bytes()); // UINT32
            self.kv.extend(value.to_le_bytes());
            self.count += 1;
            self
        }

        fn u64_kv(mut self, key: &str, value: u64) -> Self {
            self.kv.extend(gguf_str(key));
            self.kv.extend(10u32.to_le_bytes()); // UINT64
            self.kv.extend(value.to_le_bytes());
            self.count += 1;
            self
        }

        fn i32_kv(mut self, key: &str, value: i32) -> Self {
            self.kv.extend(gguf_str(key));
            self.kv.extend(5u32.to_le_bytes()); // INT32
            self.kv.extend(value.to_le_bytes());
            self.count += 1;
            self
        }

        fn str_kv(mut self, key: &str, value: &str) -> Self {
            self.kv.extend(gguf_str(key));
            self.kv.extend(8u32.to_le_bytes()); // STRING
            self.kv.extend(gguf_str(value));
            self.count += 1;
            self
        }

        /// A tokenizer-shaped array of strings — the payload that makes real metadata large and
        /// that the reader has to walk past without keeping.
        fn str_array_kv(mut self, key: &str, items: &[&str]) -> Self {
            self.kv.extend(gguf_str(key));
            self.kv.extend(9u32.to_le_bytes()); // ARRAY
            self.kv.extend(8u32.to_le_bytes()); // of STRING
            self.kv.extend((items.len() as u64).to_le_bytes());
            for item in items {
                self.kv.extend(gguf_str(item));
            }
            self.count += 1;
            self
        }

        fn f32_array_kv(mut self, key: &str, len: u64) -> Self {
            self.kv.extend(gguf_str(key));
            self.kv.extend(9u32.to_le_bytes()); // ARRAY
            self.kv.extend(6u32.to_le_bytes()); // of FLOAT32
            self.kv.extend(len.to_le_bytes());
            self.kv.extend(vec![0u8; (len * 4) as usize]);
            self.count += 1;
            self
        }

        fn build(&self) -> Vec<u8> {
            self.build_with(MAGIC, 3, self.tensors.len() as u64)
        }

        fn build_with(&self, magic: u32, version: u32, tensors: u64) -> Vec<u8> {
            let mut out = magic.to_le_bytes().to_vec();
            out.extend(version.to_le_bytes());
            out.extend(tensors.to_le_bytes());
            out.extend(self.count.to_le_bytes());
            out.extend_from_slice(&self.kv);
            let mut offset = 0u64;
            for (name, bytes) in &self.tensors {
                out.extend(gguf_str(name));
                out.extend(1u32.to_le_bytes());
                out.extend((bytes / 4).to_le_bytes());
                out.extend(0u32.to_le_bytes()); // f32
                out.extend(offset.to_le_bytes());
                offset += bytes;
            }
            if !self.tensors.is_empty() {
                out.resize(out.len().div_ceil(32) * 32 + offset as usize, 0);
            }
            out
        }
    }

    #[test]
    fn reads_a_moe_model_the_way_the_hardware_page_needs_it() {
        // Shaped after Qwen3-30B-A3B, the model this was written for: 48 blocks, 128 experts, 8
        // routed per token. The tokenizer array sits between the keys, as it does in the real file.
        let bytes = Header::default()
            .str_kv("general.architecture", "qwen3moe")
            .str_array_kv("tokenizer.ggml.tokens", &["<|im_start|>", "hello", "world"])
            .u32_kv("qwen3moe.block_count", 48)
            .u32_kv("qwen3moe.expert_count", 128)
            .u32_kv("qwen3moe.expert_used_count", 8)
            .build();
        let meta = parse_gguf_header(&bytes[..]).expect("header parses");
        assert_eq!(meta.architecture.as_deref(), Some("qwen3moe"));
        assert_eq!(meta.block_count, Some(48));
        assert_eq!(meta.expert_count, Some(128));
        assert_eq!(meta.expert_used_count, Some(8));
        assert!(meta.is_moe(), "128 experts is a MoE model");
    }

    #[test]
    fn a_dense_model_is_not_offered_the_moe_control() {
        let bytes = Header::default()
            .str_kv("general.architecture", "llama")
            .u32_kv("llama.block_count", 32)
            .build();
        let meta = parse_gguf_header(&bytes[..]).expect("header parses");
        assert_eq!(meta.block_count, Some(32));
        assert_eq!(meta.expert_count, None);
        assert!(!meta.is_moe());

        // And one expert per layer is a dense FFN wearing a MoE key — nothing to route, so still no.
        let one = Header::default()
            .str_kv("general.architecture", "llama")
            .u32_kv("llama.expert_count", 1)
            .build();
        assert!(!parse_gguf_header(&one[..]).unwrap().is_moe());
        // Zero is how most converters spell "dense".
        let zero = Header::default().u32_kv("llama.expert_count", 0).build();
        assert!(!parse_gguf_header(&zero[..]).unwrap().is_moe());
    }

    #[test]
    fn the_suffix_match_survives_an_architecture_nobody_has_named_yet() {
        // The prefix is the architecture and there are dozens; the suffix is the convention.
        let bytes = Header::default()
            .str_kv("general.architecture", "some-future-arch-v9")
            .u32_kv("some-future-arch-v9.block_count", 61)
            .u32_kv("some-future-arch-v9.expert_count", 256)
            .build();
        let meta = parse_gguf_header(&bytes[..]).expect("header parses");
        assert_eq!(meta.block_count, Some(61));
        assert!(meta.is_moe());
    }

    #[test]
    fn every_integer_width_reaches_the_same_field() {
        // Converters disagree about the width they write a count in, and a reader that handled only
        // UINT32 would report "no block count" for a file that plainly carries one.
        for bytes in [
            Header::default().u64_kv("x.block_count", 48).build(),
            Header::default().i32_kv("x.block_count", 48).build(),
        ] {
            assert_eq!(parse_gguf_header(&bytes[..]).unwrap().block_count, Some(48));
        }
        // A negative count is not a count: absent beats a wrapped 4294967248.
        let negative = Header::default().i32_kv("x.block_count", -8).build();
        assert_eq!(parse_gguf_header(&negative[..]).unwrap().block_count, None);
    }

    #[test]
    fn a_large_array_is_skipped_rather_than_materialised() {
        // The reason arrays are skipped in place: a real tokenizer is 150 000 entries and none of it
        // is wanted. 200 000 floats here would be 800 KB of allocation if it were kept.
        let bytes = Header::default()
            .f32_array_kv("some.rope_freqs", 200_000)
            .u32_kv("x.block_count", 80)
            .build();
        let meta = parse_gguf_header(&bytes[..]).expect("header parses");
        assert_eq!(
            meta.block_count,
            Some(80),
            "the key after the array was still reached"
        );
    }

    // ── A .gguf is a user-supplied file: every malformed shape is an Err, never a panic ──

    #[test]
    fn refuses_a_file_that_is_not_gguf() {
        assert!(parse_gguf_header(&b"not a model at all"[..]).is_err());
        assert!(parse_gguf_header(&[][..]).is_err());
        let wrong_magic = Header::default().build_with(0xDEAD_BEEF, 3, 0);
        assert!(parse_gguf_header(&wrong_magic[..]).is_err());
    }

    #[test]
    fn refuses_a_version_whose_offsets_it_does_not_know() {
        // v1 put the counts in u32s. Reading it with v2 offsets would return confident nonsense,
        // which is worse than refusing.
        for version in [0u32, 1, 4, 99] {
            let bytes = Header::default().build_with(MAGIC, version, 0);
            assert!(
                parse_gguf_header(&bytes[..]).is_err(),
                "version {version} should be refused"
            );
        }
    }

    #[test]
    fn refuses_counts_and_lengths_that_could_exhaust_memory() {
        // A corrupt kv_count, before any allocation happens.
        let mut absurd_kv = MAGIC.to_le_bytes().to_vec();
        absurd_kv.extend(3u32.to_le_bytes());
        absurd_kv.extend(0u64.to_le_bytes());
        absurd_kv.extend(u64::MAX.to_le_bytes());
        assert!(parse_gguf_header(&absurd_kv[..]).is_err());

        // A string length larger than any real value, likewise pre-allocation.
        let mut absurd_str = MAGIC.to_le_bytes().to_vec();
        absurd_str.extend(3u32.to_le_bytes());
        absurd_str.extend(0u64.to_le_bytes());
        absurd_str.extend(1u64.to_le_bytes());
        absurd_str.extend(u64::MAX.to_le_bytes());
        assert!(parse_gguf_header(&absurd_str[..]).is_err());

        // An array whose element count × stride overflows.
        let mut overflow = MAGIC.to_le_bytes().to_vec();
        overflow.extend(3u32.to_le_bytes());
        overflow.extend(0u64.to_le_bytes());
        overflow.extend(1u64.to_le_bytes());
        overflow.extend(gguf_str("x.arr"));
        overflow.extend(9u32.to_le_bytes()); // ARRAY
        overflow.extend(12u32.to_le_bytes()); // of FLOAT64 (stride 8)
        overflow.extend(u64::MAX.to_le_bytes());
        assert!(parse_gguf_header(&overflow[..]).is_err());
    }

    #[test]
    fn a_truncated_file_is_an_error_not_a_panic() {
        // Every prefix of a valid header — an interrupted download, a bad copy.
        let full = Header::default()
            .str_kv("general.architecture", "qwen3moe")
            .u32_kv("qwen3moe.block_count", 48)
            .u32_kv("qwen3moe.expert_count", 128)
            .build();
        for cut in 0..full.len() {
            // The assertion is that it returns at all: a panic here would take the load down.
            let _ = parse_gguf_header(&full[..cut]);
        }
        assert!(parse_gguf_header(&full[..full.len() - 1]).is_err());
    }

    #[test]
    fn an_unknown_value_type_stops_the_walk_instead_of_desynchronising() {
        // Without the stride for a type, every following key is read from the wrong offset — so the
        // honest answer is to stop rather than report whatever the misalignment produced.
        let mut bytes = MAGIC.to_le_bytes().to_vec();
        bytes.extend(3u32.to_le_bytes());
        bytes.extend(0u64.to_le_bytes());
        bytes.extend(1u64.to_le_bytes());
        bytes.extend(gguf_str("x.mystery"));
        bytes.extend(4242u32.to_le_bytes());
        assert!(parse_gguf_header(&bytes[..]).is_err());
    }

    #[test]
    fn reads_a_header_off_disk() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("m.gguf");
        let bytes = Header::default()
            .str_kv("general.architecture", "qwen3moe")
            .u32_kv("qwen3moe.expert_count", 128)
            .build();
        std::fs::write(&path, &bytes).expect("write");
        let meta = read_gguf_metadata(&path).expect("reads");
        assert!(meta.is_moe());
        // A path that is not there is an error rather than a default-shaped answer.
        assert!(read_gguf_metadata(&dir.path().join("absent.gguf")).is_err());
    }

    fn attention_header() -> Header {
        Header::default()
            .str_kv("general.architecture", "qwen3moe")
            .u32_kv("qwen3moe.block_count", 4)
            .u32_kv("qwen3moe.context_length", 256)
            .u32_kv("qwen3moe.embedding_length", 64)
            .u32_kv("qwen3moe.attention.head_count", 2)
            .u32_kv("qwen3moe.attention.head_count_kv", 1)
    }

    #[test]
    fn context_and_cache_type_change_the_measured_kv_requirement() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.gguf");
        std::fs::write(
            &path,
            attention_header().tensor("blk.0.attn_q.weight", 32).build(),
        )
        .unwrap();
        let layout = read_model_layout(&path).unwrap();
        assert_eq!(layout.kv_bytes(None, None), Some(131_072));
        assert_eq!(layout.kv_bytes(Some(512), Some("f32")), Some(524_288));
        assert_eq!(layout.kv_bytes(Some(256), Some("q8_0")), Some(69_632));
        assert!(layout.kv_bytes(None, Some("unknown")).is_none());
    }

    #[test]
    fn moe_cpu_overrides_only_move_experts_in_the_offloaded_layer_range() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.gguf");
        let mut header = attention_header();
        for layer in 0..4 {
            header = header
                .tensor(&format!("blk.{layer}.attn_q.weight"), 32)
                .tensor(&format!("blk.{layer}.ffn_up_exps.weight"), 64);
        }
        std::fs::write(&path, header.build()).unwrap();
        let layout = read_model_layout(&path).unwrap();
        assert_eq!(layout.gpu_weight_bytes(2, 0), Some(192));
        assert_eq!(layout.gpu_weight_bytes(2, 2), Some(192));
        assert_eq!(layout.gpu_weight_bytes(2, 3), Some(128));
        assert_eq!(layout.gpu_weight_bytes(4, 4), Some(128));
    }

    #[test]
    fn shard_size_requires_a_complete_consistent_set() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("m-00001-of-00002.gguf");
        let second = dir.path().join("m-00002-of-00002.gguf");
        let shard = |index, layer| {
            attention_header()
                .u32_kv("split.no", index)
                .u32_kv("split.count", 2)
                .u64_kv("split.tensors.count", 2)
                .tensor(&format!("blk.{layer}.attn_q.weight"), 64)
                .build()
        };
        let a = shard(0, 0);
        let b = shard(1, 1);
        std::fs::write(&first, &a).unwrap();
        assert!(read_model_layout(&first).is_err());
        std::fs::write(&second, &b).unwrap();
        assert_eq!(
            read_model_layout(&first).unwrap().size_bytes,
            (a.len() + b.len()) as u64
        );
        assert!(read_model_layout(&second).is_err());
        std::fs::write(&second, shard(0, 1)).unwrap();
        assert!(read_model_layout(&first).is_err());
        std::fs::write(&second, shard(1, 0)).unwrap();
        assert!(
            read_model_layout(&first).is_err(),
            "duplicate tensor names are rejected"
        );
    }

    #[test]
    fn model_validation_rejects_missing_and_truncated_tensor_payloads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.gguf");
        std::fs::write(&path, attention_header().build()).unwrap();
        assert!(read_model_layout(&path).is_err());
        let bytes = attention_header().tensor("blk.0.attn_q.weight", 32).build();
        std::fs::write(&path, &bytes[..bytes.len() - 1]).unwrap();
        assert!(read_model_layout(&path).is_err());
        std::fs::write(&path, &bytes).unwrap();
        assert!(read_model_layout(&path).is_ok());
        assert_eq!(tensor_block(16).unwrap(), (256, 66), "IQ2_XXS block size");
        assert!(tensor_block(4).is_err(), "removed formats are rejected");
    }
}

#[cfg(test)]
mod real_file_probe {
    //! Opt-in check against a model on this machine: `ZOC_GGUF_PROBE=/path/to/model.gguf cargo test`.
    //! Ignored by default because it needs a multi-gigabyte file no repository can carry.
    use super::*;

    #[test]
    #[ignore = "needs ZOC_GGUF_PROBE=/path/to/a/real/model.gguf"]
    fn reads_a_real_model_header() {
        let Ok(path) = std::env::var("ZOC_GGUF_PROBE") else {
            return;
        };
        let meta = read_gguf_metadata(Path::new(&path)).expect("real header parses");
        println!("{path}\n  {meta:#?}\n  is_moe = {}", meta.is_moe());
        assert!(
            meta.architecture.is_some(),
            "every GGUF carries general.architecture"
        );
        assert!(
            meta.block_count.is_some(),
            "every model carries a block count"
        );
    }
}
