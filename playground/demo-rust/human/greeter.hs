/** Mirror của src/greeter.rs. */
class Greeter {
    purpose("Chào hỏi với tiền tố cố định.")

    Greeter new(String prefix) {
        purpose("Tạo một Greeter với tiền tố cho trước.")
        return một Greeter có prefix bằng prefix
    }

    String greet(String name) {
        purpose("Trả về tiền tố, dấu phẩy, tên, và dấu chấm than.")
        return prefix + ", " + name + "!"
    }
}
