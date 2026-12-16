//! Hybrid Native Multi-Token Prediction (MTP) + Prompt-Lookup AST N-Gram Drafter (PLD).

use clap::ValueEnum;

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum SpecMode {
    /// Pure M=1 autoregressive greedy decode (used for bit-exact baseline & MLX parity verification).
    None,
    /// CPU Prompt-Lookup N-Gram speculative decoding only (M<=16 verify, 0 extra GPU MTP weight reads).
    Pld,
    /// Native Qwen3.5 MTP (1-step neural draft) + CPU Prompt-Lookup completion.
    MtpPld,
    /// Chained 2-step Native MTP + PLD completion.
    Mtp2Pld,
    /// Chained 3-step Native MTP + PLD completion.
    Mtp3Pld,
    /// Zero-Extra-Cost Dual-Branch Speculative Tree (Branch A: Top-1/PLD + Branch B: Top-2/Alt-PLD in BM=8 MMA tile, plus BM=16 deep PLD bursts).
    MtpTree,
}

#[inline]
pub fn is_eos_token(tok: u32, eos_a: u32, eos_b: u32) -> bool {
    tok == eos_a || tok == eos_b
}

pub struct PromptLookupDrafter {
    max_ngram: usize,
    min_ngram: usize,
    session_tokens: Vec<u32>,
}

impl PromptLookupDrafter {
    pub fn new() -> Self {
        Self {
            max_ngram: 8,
            min_ngram: 2,
            session_tokens: Vec::with_capacity(4096),
        }
    }

    /// Appends newly compiled method tokens into a bounded 4,096-token (16 KB) session ring
    /// so subsequent methods in the same `hs-cli` daemon session reuse sibling AST idioms!
    pub fn record_session_tokens(&mut self, tokens: &[u32]) {
        self.session_tokens.extend_from_slice(tokens);
        if self.session_tokens.len() > 4096 {
            let excess = self.session_tokens.len() - 4096;
            self.session_tokens.drain(..excess);
        }
    }

    fn search_corpus(
        &self,
        corpus: &[u32],
        exclude_tail: bool,
        suffix_source: &[u32],
        max_need: usize,
        min_n: usize,
        exclude_first: Option<u32>,
        eos_tokens: (u32, u32),
    ) -> (Vec<u32>, usize) {
        let s_len = suffix_source.len();
        let c_len = corpus.len();
        if max_need == 0 || s_len < min_n || c_len <= min_n {
            return (Vec::new(), 0);
        }
        let max_n = self.max_ngram.min(s_len).min(c_len - 1);
        for n in (min_n..=max_n).rev() {
            let needle = &suffix_source[s_len - n..s_len];
            let last_tok = needle[n - 1];
            let mut pos = if exclude_tail { c_len - n } else { c_len - 1 };
            // Scale draft horizon adaptively by n-gram confidence!
            let cap = if exclude_tail && n >= 4 {
                max_need
            } else if exclude_tail && n == 3 {
                max_need.min(9)
            } else if exclude_tail && n == 2 {
                max_need.min(5)
            } else {
                max_need.min(3)
            };
            while pos >= n {
                pos -= 1;
                if corpus[pos] == last_tok && &corpus[pos + 1 - n..=pos] == needle {
                    if pos + 1 >= c_len {
                        continue;
                    }
                    if exclude_first == Some(corpus[pos + 1]) {
                        continue;
                    }
                    let mut out = Vec::with_capacity(cap);
                    for k in 1..=cap {
                        let idx = pos + k;
                        if idx >= c_len {
                            break;
                        }
                        let cand = corpus[idx];
                        out.push(cand);
                        if is_eos_token(cand, eos_tokens.0, eos_tokens.1) {
                            break;
                        }
                    }
                    if !out.is_empty() {
                        return (out, n);
                    }
                }
            }
        }
        (Vec::new(), 0)
    }

    /// Returns `(draft_tokens, live_matched_ngram_len)` where `live_matched_ngram_len >= 3` indicates
    /// a high-confidence live AST/code suffix match (should take priority over 1-layer neural MTP!).
    pub fn draft_with_confidence(
        &self,
        history: &[u32],
        max_need: usize,
        eos_tokens: (u32, u32),
    ) -> (Vec<u32>, usize) {
        let (hit, n) = self.search_corpus(
            history,
            true,
            history,
            max_need,
            self.min_ngram,
            None,
            eos_tokens,
        );
        if n >= 3 && !hit.is_empty() {
            return (hit, n);
        }
        if !self.session_tokens.is_empty() {
            let (s_hit, s_n) = self.search_corpus(
                &self.session_tokens,
                false,
                history,
                max_need,
                3,
                None,
                eos_tokens,
            );
            if s_n >= 3 && !s_hit.is_empty() {
                return (s_hit, s_n);
            }
        }
        (hit, n)
    }

    /// Finds an alternate continuation in live `history` whose first token differs from `exclude_first`
    /// (used to populate Branch B when Branch A already covers `exclude_first`!).
    pub fn draft_alt_branch(
        &self,
        history: &[u32],
        max_need: usize,
        exclude_first: u32,
        eos_tokens: (u32, u32),
    ) -> (Vec<u32>, usize) {
        self.search_corpus(
            history,
            true,
            history,
            max_need,
            self.min_ngram,
            Some(exclude_first),
            eos_tokens,
        )
    }

    /// Only searches live `history` (`[prompt_tokens..., generated_tokens...]`) with `min_n` (`>= 2` or `>= 3`),
    /// never falling back to static prior tokens (prevents polluting neural MTP branches!).
    pub fn draft_live_only(
        &self,
        history: &[u32],
        max_need: usize,
        min_n: usize,
        eos_tokens: (u32, u32),
    ) -> (Vec<u32>, usize) {
        let (hit, n) = self.search_corpus(
            history,
            true,
            history,
            max_need,
            min_n,
            None,
            eos_tokens,
        );
        if n >= 3 && !hit.is_empty() {
            return (hit, n);
        }
        if !self.session_tokens.is_empty() {
            let (s_hit, s_n) = self.search_corpus(
                &self.session_tokens,
                false,
                history,
                max_need,
                min_n.max(3),
                None,
                eos_tokens,
            );
            if s_n >= 3 && !s_hit.is_empty() {
                return (s_hit, s_n);
            }
        }
        (hit, n)
    }

    /// Searches live `history` (`[prompt_tokens..., generated_tokens...]`) first (`n = 8..=2`),
    /// then falls back to `prior_tokens` (canonical Rust idiom corpus, `n = 5..=2`).
    pub fn draft(&self, history: &[u32], max_need: usize, eos_tokens: (u32, u32)) -> Vec<u32> {
        self.draft_with_confidence(history, max_need, eos_tokens).0
    }
}

#[derive(Clone, Debug)]
pub struct TreeVerifyResult {
    /// Bitmask (`1..=0xffff`) of accepted slots inside `batch[0..M]` (bit 0 is always set).
    pub accepted_mask: u32,
    /// Accepted draft tokens in causal order (`len = accepted_mask.count_ones() - 1`).
    pub confirmed: Vec<u32>,
    /// Greedy bonus token emitted by the last accepted position (may be `eos_token_id`).
    pub bonus_tok: u32,
    /// `> 0` iff Branch B (`batch[branch_split..]`) won over Branch A (`batch[branch_parent+1..branch_split]`).
    pub branch_b_accepted: usize,
}

/// Verifies either a linear draft batch (`branch_split == batch.len()`) or a 2-branch speculative tree
/// with shared stem `batch[0..=branch_parent]`, Branch A `batch[branch_parent+1..branch_split]`,
/// and Branch B `batch[branch_split..M]` forked causally off `batch[branch_parent]`.
pub fn verify_tree_drafts(
    batch: &[u32],
    branch_parent: usize,
    branch_split: usize,
    target_preds: &[u32],
    eos_tokens: (u32, u32),
) -> TreeVerifyResult {
    debug_assert_eq!(batch.len(), target_preds.len());
    debug_assert!(branch_split >= 1 && branch_split <= batch.len());
    debug_assert!(branch_parent < branch_split);

    let mut confirmed = Vec::with_capacity(batch.len());
    let mut mask = 1u32;

    // 1. Verify shared stem `m = 0 .. branch_parent`
    for m in 0..branch_parent {
        let tm = target_preds[m];
        if is_eos_token(tm, eos_tokens.0, eos_tokens.1) {
            return TreeVerifyResult {
                accepted_mask: mask,
                confirmed,
                bonus_tok: tm,
                branch_b_accepted: 0,
            };
        }
        if tm == batch[m + 1] {
            confirmed.push(batch[m + 1]);
            mask |= 1u32 << (m + 1);
        } else {
            return TreeVerifyResult {
                accepted_mask: mask,
                confirmed,
                bonus_tok: tm,
                branch_b_accepted: 0,
            };
        }
    }

    // 2. At fork node `m = branch_parent`, check `tp` against Branch A vs Branch B!
    let tp = target_preds[branch_parent];
    if is_eos_token(tp, eos_tokens.0, eos_tokens.1) {
        return TreeVerifyResult {
            accepted_mask: mask,
            confirmed,
            bonus_tok: tp,
            branch_b_accepted: 0,
        };
    }

    // Check Branch A (`batch[branch_parent + 1 .. branch_split]`)
    if branch_parent + 1 < branch_split && tp == batch[branch_parent + 1] {
        confirmed.push(batch[branch_parent + 1]);
        mask |= 1u32 << (branch_parent + 1);
        for m in (branch_parent + 1)..branch_split {
            let tm = target_preds[m];
            if is_eos_token(tm, eos_tokens.0, eos_tokens.1) {
                return TreeVerifyResult {
                    accepted_mask: mask,
                    confirmed,
                    bonus_tok: tm,
                    branch_b_accepted: 0,
                };
            }
            if m + 1 < branch_split && tm == batch[m + 1] {
                confirmed.push(batch[m + 1]);
                mask |= 1u32 << (m + 1);
            } else {
                return TreeVerifyResult {
                    accepted_mask: mask,
                    confirmed,
                    bonus_tok: tm,
                    branch_b_accepted: 0,
                };
            }
        }
        unreachable!()
    }

    // Check Branch B (`batch[branch_split .. batch.len()]`, forked causally off `m = branch_parent`!)
    if branch_split < batch.len() && tp == batch[branch_split] {
        let stem_len = confirmed.len();
        confirmed.push(batch[branch_split]);
        mask |= 1u32 << branch_split;
        for m in branch_split..batch.len() {
            let tm = target_preds[m];
            if is_eos_token(tm, eos_tokens.0, eos_tokens.1) {
                let b_len = confirmed.len() - stem_len;
                return TreeVerifyResult {
                    accepted_mask: mask,
                    confirmed,
                    bonus_tok: tm,
                    branch_b_accepted: b_len,
                };
            }
            if m + 1 < batch.len() && tm == batch[m + 1] {
                confirmed.push(batch[m + 1]);
                mask |= 1u32 << (m + 1);
            } else {
                let b_len = confirmed.len() - stem_len;
                return TreeVerifyResult {
                    accepted_mask: mask,
                    confirmed,
                    bonus_tok: tm,
                    branch_b_accepted: b_len,
                };
            }
        }
        unreachable!()
    }

    TreeVerifyResult {
        accepted_mask: mask,
        confirmed,
        bonus_tok: tp,
        branch_b_accepted: 0,
    }
}
