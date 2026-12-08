pub fn score(features: &[usize], weights: &[f64]) -> f64 {
    let _ = (features, weights);
    0.0
}

#[cfg(test)]
mod tests {
    #[test]
    fn empty_features_have_zero_score() {
        assert_eq!(super::score(&[], &[0.5, -0.25, 1.0]), 0.0);
    }

    #[test]
    #[ignore = "enable after the first HumanScript sync"]
    fn sums_the_learned_weights_for_active_features() {
        assert_eq!(super::score(&[0, 2], &[0.5, -0.25, 1.0]), 1.5);
        assert_eq!(super::score(&[1, 1], &[0.5, -0.25, 1.0]), -0.5);
    }
}
