#!/bin/bash
set -euo pipefail
set +x
umask 077
test "$RUNNER_ENVIRONMENT" = github-hosted
work=$(mktemp -d "$RUNNER_TEMP/identity.XXXXXXXX")
kc="$work/test.keychain-db"
cleanup() {
  if declare -F restore_search >/dev/null;then restore_search || true;fi
  if [[ -f "$work/trust.log" ]];then sudo security remove-trusted-cert -d "$work/cert" >/dev/null 2>&1 || true;fi
  security delete-keychain "$kc" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
export CARGO_PROFILE_RELEASE_DEBUG=0
export CARGO_PROFILE_RELEASE_OPT_LEVEL=1
export CARGO_PROFILE_RELEASE_LTO=false
export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
openssl="$(brew --prefix openssl@3)/bin/openssl"
pass=$("$openssl" rand -hex 32)
security create-keychain -p "$pass" "$kc"
security unlock-keychain -p "$pass" "$kc"
security set-keychain-settings -lut 3600 "$kc"
"$openssl" req -newkey rsa:3072 -x509 -nodes -days 2 -sha256 -subj '/CN=Jiji Disposable QA' \
  -addext 'extendedKeyUsage=critical,codeSigning' -addext 'keyUsage=critical,digitalSignature' \
  -addext 'basicConstraints=critical,CA:FALSE' -keyout "$work/key" -out "$work/cert" >/dev/null 2>&1
"$openssl" pkcs12 -export -legacy -inkey "$work/key" -in "$work/cert" -out "$work/id.p12" -passout stdin <<<"$pass"
security import "$work/id.p12" -k "$kc" -P "$pass" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$pass" "$kc" >/dev/null
unset pass
identity=$("$openssl" x509 -in "$work/cert" -fingerprint -sha1 -noout|cut -d= -f2|tr -d :)
test "${#identity}" = 40
echo 'Ephemeral signing identity created, no trust settings changed'
# Keep the temporary signing identity out of the application's search list.
original=()
while IFS= read -r item;do original+=("$item");done < <(security list-keychains -d user | sed -E 's/^ *"//;s/"$//')
test "${#original[@]}" -gt 0
restore_search() { security list-keychains -d user -s "${original[@]}"; }
sign_test_bundle() {
  local outcome=0
  security list-keychains -d user -s "$kc" "${original[@]}"
  codesign --force --sign "$identity" --timestamp=none "$1" >"$work/sign.err" 2>&1 || outcome=$?
  restore_search
  if [[ $outcome != 0 ]];then
    for reason in errSecInternalComponent 'not found' 'no identity' 'unable to build chain' 'not trusted' 'not valid' 'user interaction' 'ambiguous' 'unsealed contents' 'resource fork' 'invalid signature' 'CSSMERR' 'bundle format';do
      if grep -qi "$reason" "$work/sign.err";then echo "Signing diagnostic: $reason";fi
    done
    echo "Signing returned $outcome"
    return 1
  fi
}
printf 'int main(void){return 0;}\n' | clang -x c - -o "$work/probe"
if ! sign_test_bundle "$work/probe"; then
  echo 'Retry only on disposable signing host, with temporary code-signing trust'
  # Only the disposable certificate, only while signing. Restore trust before
  # verifying and running the binaries as on a separate end-user Mac.
  function build_sign {
    local outcome=0
    sudo security add-trusted-cert -d -r trustRoot -p codeSign -k "$kc" "$work/cert" >"$work/trust.log" 2>&1 || return 1
    sign_test_bundle "$1" || outcome=$?
    sudo security remove-trusted-cert -d "$work/cert" >>"$work/trust.log" 2>&1 || exit 1
    return "$outcome"
  }
  build_sign "$work/probe"
else
  function build_sign { sign_test_bundle "$1"; }
fi
codesign --verify --strict "$work/probe"
echo 'Signing preflight OK'
export QA_ROOT="$work/profile"
mkdir "$QA_ROOT"
cat scripts/candidate38/mac-reopen.rs >> native-client/src/lib.rs
python3 - <<'PY'
from pathlib import Path
p=Path("native-client/src/main.rs")
s=p.read_text()
i=s.index("    // helper")
p.write_text(s[:i]+'''    if let Ok(root)=std::env::var("QA_ROOT") {
        #[link(name="Security",kind="framework")]
        unsafe extern "C" {fn SecKeychainSetUserInteractionAllowed(state:u8)->i32;}
        assert_eq!(unsafe {SecKeychainSetUserInteractionAllowed(0)},0);
        let n=env!("QA_BUILD").parse::<u64>().unwrap();
        tokio::runtime::Runtime::new().unwrap().block_on(nsh_app_native_client::verify_reopen(root,n));
        std::process::exit(0);
    }
'''+s[i:])
PY
app="$work/吉吉.app"
for n in 1 2 3;do
  QA_BUILD=$n cargo build --locked --release --manifest-path native-client/Cargo.toml --features desktop,github-manual-updates,experimental-enterprise-meeting,experimental-enterprise-files,experimental-macos-video --bin surreal-collaboration
  python3 scripts/native-client/bundle-workspace.py native-client/target/release/surreal-collaboration "$work/next.app"
  plutil -replace CFBundleVersion -string "$n" "$work/next.app/Contents/Info.plist"
  build_sign "$work/next.app"
  codesign --verify --deep --strict "$work/next.app"
  codesign -dr - "$work/next.app" >"$work/dr$n" 2>&1
  test -s "$work/dr$n"
  if [[ $n != 1 ]];then cmp -s "$work/dr1" "$work/dr$n";fi
  ditto "$work/next.app" "$app"
  rm -rf "$work/next.app"
  codesign --verify --deep --strict "$app"
  codesign -dv --verbose=4 "$app" 2>&1|grep '^CDHash=' >>"$work/hashes"
  test "$(sort -u "$work/hashes"|wc -l|tr -d ' ')" = "$n"
  echo "build $n distinct code hash; matching designated requirement"
  "$app/Contents/MacOS/surreal-collaboration" "$n"
  if [[ $n = 1 ]];then cp "$QA_ROOT/chat/.vault" "$work/ref";fi
  cmp -s "$work/ref" "$QA_ROOT/chat/.vault"
  echo "build $n unchanged key reference"
done
