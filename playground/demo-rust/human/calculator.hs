/** Mirror của src/calculator.rs. Viết lại logic bằng văn xuôi; `->` trả về giá trị. */
class Calculator {
    purpose("Bộ tính toán đơn giản: cộng, nhân, trung bình.")

    int add(int a, int b) {
        purpose("Cộng hai số nguyên.")
        -> a + b
    }

    int multiply(int a, int b) {
        purpose("Nhân hai số nguyên.")
        -> a * b
    }

    double average(int[] values) {
        purpose {
            Trung bình cộng của mảng số nguyên. Mảng rỗng trả về 0.0.
        }
        if (values.length == 0) {
            -> 0.0
        }
        -> sum(values) / values.length
    }
}
