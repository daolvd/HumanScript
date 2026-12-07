/// Chào hỏi với tiền tố cố định.
pub struct Greeter {
    prefix: String,
}

impl Greeter {
    pub fn new(prefix: &str) -> Self {
        Greeter { prefix: prefix.to_string() }
    }

    /// Trả về `tiền tố, tên!`.
    pub fn greet(&self, name: &str) -> String {
        format!("{}, {}!", self.prefix, name)
    }
}

#[cfg(test)]
mod tests {
    use super::Greeter;

    #[test]
    fn greet_uses_prefix() {
        assert_eq!(Greeter::new("Hello").greet("World"), "Hello, World!");
    }
}
