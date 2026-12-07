/// Bộ tính toán đơn giản: cộng, nhân, trung bình.
pub struct Calculator;

impl Calculator {
    pub fn add(&self, a: i32, b: i32) -> i32 {
        a + b
    }

    pub fn multiply(&self, a: i32, b: i32) -> i32 {
        a * b
    }

    /// Trung bình cộng; mảng rỗng trả về 0.0.
    pub fn average(&self, values: &[i32]) -> f64 {
        if values.is_empty() {
            return 0.0;
        }
        let sum: i32 = values.iter().sum();
        sum as f64 / values.len() as f64
    }
}

#[cfg(test)]
mod tests {
    use super::Calculator;

    #[test]
    fn add_multiply_average() {
        let c = Calculator;
        assert_eq!(c.add(2, 3), 5);
        assert_eq!(c.multiply(4, 5), 20);
        assert_eq!(c.average(&[1, 2, 3]), 2.0);
        assert_eq!(c.average(&[]), 0.0);
    }
}
