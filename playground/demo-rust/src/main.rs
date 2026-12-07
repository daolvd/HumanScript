mod calculator;
mod greeter;

use calculator::Calculator;
use greeter::Greeter;

fn main() {
    let calc = Calculator;
    assert_eq!(calc.add(2, 3), 5, "add");
    assert_eq!(calc.multiply(4, 5), 20, "multiply");
    assert_eq!(calc.average(&[1, 2, 3]), 2.0, "average");
    let msg = Greeter::new("Hello").greet("World");
    assert_eq!(msg, "Hello, World!", "greet");
    println!("DEMO PASS");
}
