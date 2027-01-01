set -euo pipefail
cd prompt-src
cat >> native-client/src/collaboration/history/vault.rs <<'RS'
pub(crate) fn preview_errors() -> Vec<String> {
    [KeychainFailure::from_status(-128),KeychainFailure::Timeout,KeychainFailure::Missing,KeychainFailure::Unavailable].into_iter().map(|r| restore_error(&r.error())).collect()
}
RS
echo 'pub(crate) use vault::preview_errors;' >> native-client/src/collaboration/history.rs
cat >>native-client/src/lib.rs <<'RS'
#[component]
pub fn KeyPreview() -> impl IntoElement {
    apply_theme();
    let tag=std::env::var("QA_LANG").unwrap();
    collaboration::history::set_keychain_locale(&tag);
    let mut v=ui::card().child(text(if tag=="en-US" {"Keychain • simulated responses"}else{"钥匙串 · 模拟系统返回"}))
       .child(ui::note(|| collaboration::history::keychain_notice().into()));
    for msg in collaboration::history::preview_errors(){
        v=v.child(ui::card().child(ui::note(move ||msg.clone())));
    }
    v
}
RS
cat > native-client/examples/key_preview.rs <<'RS'
use nsh_platform_macos as platform;
fn main() -> impl std::process::Termination {
    platform::run_app(platform::AppSource::Rust(platform::Root::of::<nsh_app_native_client::KeyPreview>()),
        platform::AppOptions{title:"吉吉 · #1484 QA".into(),size:(740,620),..Default::default()})
}
RS
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
cargo build --locked --manifest-path native-client/Cargo.toml --features desktop,experimental-enterprise-files --example key_preview
mkdir -p ../localized
for lang in zh-CN en-US; do
  QA_LANG="$lang" native-client/target/debug/examples/key_preview &
  pid=$!
  sleep 8
  kill -0 "$pid"
  screencapture -x "../localized/$lang.png"
  kill "$pid"
  wait "$pid" || true
done
