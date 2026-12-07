public class Main {
    public static void main(String[] args) {
        HttpService fake = url -> {
            if (!url.equals("https://google.com")) throw new AssertionError(url);
            return "ok";
        };
        String body = new GoogleService(fake).connect();
        if (!body.equals("ok")) throw new AssertionError(body);
        System.out.println("HTTP fixture PASS");
    }
}
