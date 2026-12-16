use anyhow::Result;
use std::collections::{BTreeSet, HashSet};
use std::path::Path;
use tokenizers::Tokenizer;

#[derive(Clone, Copy, Debug)]
pub enum ActiveVocabFilter {
    /// All pure-ASCII + Latin/Vietnamese + special tokens (~142.5K of 248.3K, 100% lossless for HS/Rust/EN/VI).
    AsciiVi,
    /// Capped active vocab: all special tokens + lowest-ID `limit` ASCII/Vietnamese tokens (e.g. 40,960 or 65,536).
    Capped(usize),
    /// Full model vocabulary (no slicing).
    Full,
}

#[inline]
fn is_ascii_or_vietnamese_char(c: char) -> bool {
    let u = c as u32;
    // Basic ASCII (0x00..=0x7F), Latin-1 + Latin Extended-A/B (0x80..=0x024F, covers đ/Đ, ơ/Ơ, ư/Ư, â, ê, ô, ă),
    // Latin Extended Additional (0x1E00..=0x1EFF, covers all precomposed Vietnamese tone characters ệ, ậ, ắ, ử, ...),
    // Combining Diacritical Marks (0x0300..=0x036F), and common punctuation/arrows used in docs/comments.
    u < 0x0250
        || (0x0300..=0x036F).contains(&u)
        || (0x1E00..=0x1EFF).contains(&u)
        || matches!(c, '–' | '—' | '…' | '“' | '”' | '‘' | '’' | '•' | '→' | '←' | '≥' | '≤' | '≠' | '×')
}

/// Builds the sorted list of active Qwen3.5 token IDs (`active_idx -> full_token_id`)
/// from `tokenizer.json`.
pub fn build_active_vocab(
    tokenizer_json: &Path,
    model_vocab_size: usize,
    filter: ActiveVocabFilter,
) -> Result<(Tokenizer, Vec<u32>)> {
    let tokenizer = Tokenizer::from_file(tokenizer_json)
        .map_err(|e| anyhow::anyhow!("failed to load tokenizer {}: {e}", tokenizer_json.display()))?;

    if let ActiveVocabFilter::Full = filter {
        let ids: Vec<u32> = (0..model_vocab_size as u32).collect();
        return Ok((tokenizer, ids));
    }

    let tok_vocab_size = tokenizer.get_vocab_size(true).min(model_vocab_size);
    let mut special_ids = BTreeSet::new();
    for (&id, _added) in tokenizer.get_added_tokens_decoder().iter() {
        if (id as usize) < model_vocab_size {
            special_ids.insert(id);
        }
    }
    // Dynamically pin chat, thinking, tool-calling, and EOS special tokens by symbol lookup (no hardcoded token ID range)
    for sym in [
        "<|endoftext|>",
        "<|im_start|>",
        "<|im_end|>",
        "<think>",
        "</think>",
        "<tool_call>",
        "</tool_call>",
        "<tool_response>",
        "</tool_response>",
    ] {
        if let Some(id) = tokenizer.token_to_id(sym) {
            if (id as usize) < model_vocab_size {
                special_ids.insert(id);
            }
        }
    }

    let mut ascii_candidates = Vec::new();
    let mut vi_candidates = Vec::new();

    for tid in 0..(tok_vocab_size as u32) {
        if special_ids.contains(&tid) {
            continue;
        }
        if let Ok(decoded) = tokenizer.decode(&[tid], false) {
            if !decoded.is_empty() && !decoded.contains('\u{FFFD}') {
                if decoded.is_ascii() {
                    ascii_candidates.push(tid);
                } else if decoded.chars().all(is_ascii_or_vietnamese_char) {
                    vi_candidates.push(tid);
                }
            } else if decoded.is_empty() {
                ascii_candidates.push(tid);
            }
        }
    }

    let mut seen = HashSet::new();
    let mut ids: Vec<u32> = Vec::new();
    let push_id = |ids: &mut Vec<u32>, seen: &mut HashSet<u32>, id: u32| {
        if (id as usize) < model_vocab_size && seen.insert(id) {
            ids.push(id);
        }
    };

    // 1. Always place special / chat / vision / EOS tokens at the VERY FRONT (`rows 0..~50`)
    //    so truncated `MTP_FAST_VOCAB` slices can always emit `<|im_end|>` and structural tokens!
    for id in special_ids {
        push_id(&mut ids, &mut seen, id);
    }

    match filter {
        ActiveVocabFilter::AsciiVi => {
            for id in ascii_candidates {
                push_id(&mut ids, &mut seen, id);
            }
            for id in vi_candidates {
                push_id(&mut ids, &mut seen, id);
            }
        }
        ActiveVocabFilter::Capped(limit) => {
            // 2. Pin generic code / Rust / Python / 3D CAD tokens into the front of `active_lm_head`
            //    so both main active-vocab and `MTP_FAST_VOCAB` cover high-frequency syntax even when
            //    their raw BPE IDs sit above `limit`.
            const GENERIC_CODE_SEED: &str = "<<<RUST>>> <<<END_RUST>>> <<<CODE>>> <<<END_CODE>>> \
                <<<AMBIGUOUS>>> <<<END_AMBIGUOUS>>> \
                .unwrap() .expect( .clamp( .is_none() .is_some() .is_empty() .iter() .iter_mut() \
                .into_iter() .enumerate() .collect() .map( .filter( .fold( .saturating_sub( \
                .saturating_add( .checked_add( .checked_sub( .div_ceil( .len() .push( .pop( \
                .clone() .copied() .as_str() .as_slice() .as_ref() .as_mut() .to_string() .to_vec() \
                .ok_or( .map_err( .and_then( .unwrap_or( .unwrap_or_default() .unwrap_or_else( \
                usize isize u8 u16 u32 u64 u128 i8 i16 i32 i64 i128 f32 f64 bool char str String \
                Vec Option Some None Result Ok Err Box Arc Rc HashMap BTreeMap HashSet BTreeSet \
                PartialEq Eq Clone Copy Debug Default Serialize Deserialize \
                import sand3d as s3d def return for in range append math sin cos pi radians degrees \
                s3d.box s3d.cylinder s3d.sphere s3d.cone s3d.torus s3d.poly s3d.extrude s3d.revolve \
                s3d.loft s3d.sweep s3d.at s3d.transform s3d.copy s3d.group s3d.assembly s3d.material \
                s3d.union s3d.subtract s3d.intersect s3d.fillet s3d.chamfer s3d.tube s3d.prism \
                mirror= color= metallic= roughness= radius= height= width= depth= length= diameter= \
                thickness= angle= offset= scale= rx= ry= rz= =w =h =d =r =x =y =z \
                wood wooden walnut oak pine brass steel iron bronze copper gold silver chrome glass \
                ceramic porcelain leather fabric plastic rubber matte glossy dark light \
                base body lid top bottom side front back left right center middle inner outer \
                band _band strap rim rail frame panel leg legs handle knob lock hinge clasp \
                shade stem neck arm stand shelf drawer door roof wall wing tail fuselage wheel \
                lens barrel dial button pot trunk branch foliage leaf leaves lantern lamp chest";
            if let Ok(enc) = tokenizer.encode(GENERIC_CODE_SEED, false) {
                for &id in enc.get_ids() {
                    push_id(&mut ids, &mut seen, id);
                }
            }
            // 3. Fill remaining capacity with lowest-ID pure-ASCII tokens (highest BPE frequency),
            //    then Vietnamese/Latin tokens up to `limit`.
            for id in ascii_candidates {
                if ids.len() >= limit {
                    break;
                }
                push_id(&mut ids, &mut seen, id);
            }
            for id in vi_candidates {
                if ids.len() >= limit {
                    break;
                }
                push_id(&mut ids, &mut seen, id);
            }
        }
        ActiveVocabFilter::Full => unreachable!(),
    }

    anyhow::ensure!(
        !ids.is_empty(),
        "active vocabulary cannot be empty (check tokenizer.json)"
    );
    Ok((tokenizer, ids))
}
