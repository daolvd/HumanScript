mod classifier;

fn main() {
    let weights = [0.5, -0.25, 1.0];
    let active = [0, 2];
    let score = classifier::score(&active, &weights);
    println!("HumanScript verb model — sample feature score: {score:.2}");
}
