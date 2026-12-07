/** Kiểm thử ví dụ bằng HTTP service giả lập, không truy cập mạng. */
class Main {
    main {
        Tạo HttpService giả trả về "ok" cho URL https://google.com.
        Tạo GoogleService với HttpService trên.
        Kiểm tra connect trả về "ok", nếu sai thì throw AssertionError.
    }
}
