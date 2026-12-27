package top.maplayer.collaboration.auth;
/** Boundary-only tests. A matching URI is not a validated login. */
public final class AuthUriTest {
    private AuthUriTest() {}
    public static void main(String[] args) {
        String good = "https://l.maplayer.top/native/android/callback?state=example&code=example";
        if (!AuthUri.accepts(good)) throw new AssertionError();
        String[] bad = {null, "", good + "#fragment", good.replace("https:", "http:"),
            good.replace("l.maplayer.top", "l.maplayer.top.evil.test"),
            good.replace("callback?", "callback/extra?"), good.replace("/native/", "/%6eative/"),
            good.replace(".top/", ".top:443/"), "top.maplayer.collaboration:/auth/callback?state=x",
            good.split("[?]")[0], good + new String(new char[16384])};
        for (String raw : bad) if (AuthUri.accepts(raw)) throw new AssertionError("Untrusted URI accepted");
        System.out.println("PASS: exact OAuth URI ingress boundaries; state remains Rust-validated");
    }
}
