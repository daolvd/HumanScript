import HttpService;
/** Lấy nội dung trang Google thông qua HTTP service đã cung cấp. */
class GoogleService {
    HttpService http;
    String connect() {
        return http.get("https://google.com")
    }
}
