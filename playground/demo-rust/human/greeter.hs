/** Mirror của src/greeter.rs. */
class Greeter {
    purpose("Chào hỏi với tiền tố cố định.")

    String greet(String name) {
        purpose("Trả về tiền tố, dấu phẩy, tên, và dấu chấm than.")
        -> prefix + ", " + name + "!"
    }
}
