package top.maplayer.collaboration.auth;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.content.pm.verify.domain.DomainVerificationManager;
import android.content.pm.verify.domain.DomainVerificationUserState;
/** Launch only an authorization URL supplied by the bound Rust LoginAttempt. */
public final class AuthBridge {
    private AuthBridge() {}
    static boolean verified(Context context) {
        if (Build.VERSION.SDK_INT < 31 || !"top.maplayer.collaboration".equals(context.getPackageName()))
            return false;
        try {
            DomainVerificationManager manager = context.getSystemService(DomainVerificationManager.class);
            if (manager == null) return false;
            DomainVerificationUserState state = manager.getDomainVerificationUserState(context.getPackageName());
            return state != null && state.isLinkHandlingAllowed()
                && Integer.valueOf(DomainVerificationUserState.DOMAIN_STATE_VERIFIED)
                    .equals(state.getHostToStateMap().get("l.maplayer.top"));
        } catch (android.content.pm.PackageManager.NameNotFoundException | RuntimeException unavailable) {
            return false;
        }
    }
    public static void open(Context context, String authorization) {
        if (!verified(context)) throw new IllegalStateException("App Link unavailable");
        Uri uri = Uri.parse(authorization);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || uri.getFragment() != null)
            throw new IllegalArgumentException("Invalid authorization endpoint");
        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
        intent.addCategory(Intent.CATEGORY_BROWSABLE);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(intent);
    }
    static native boolean callback(String uri);
}
