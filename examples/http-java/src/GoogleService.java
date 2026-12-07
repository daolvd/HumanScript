final class GoogleService {
    private final HttpService http;
    GoogleService(HttpService http) { this.http = http; }
    String connect() {
        return http.get("https://google.com");
    }
}
