set -euo pipefail
umask 077
test "$RUNNER_ENVIRONMENT" = github-hosted
git diff --exit-code e6bbfca761ddae5512a35f3eef09d45ba2ad42d9 04ee3420678e22b855b0994bd15b26a8ad0228fe -- native-client/src/{collaboration.rs,collaboration,first_screen.rs}
export QA_ROOT=$(mktemp -d)
vault=native-client/src/collaboration/history/vault.rs
python3 - "$vault" <<'PY'
import sys,pathlib
p=pathlib.Path(sys.argv[1])
s=p.read_text()
anchor='let (secret, _) = platform(Some(&reference)).map_err(platform_error)?;'
assert s.count(anchor)==1
p.write_text(s.replace(anchor,'''match std::env::var("QA_DECISION").as_deref() {
            Ok("deny")=>return Err(KeychainFailure::from_status(-128).error()),
            Ok("timeout")=>return Err(platform_error(io::ErrorKind::TimedOut.into())),
            Ok("delay")=>std::thread::sleep(std::time::Duration::from_secs(21)),
            _=>{}
        }
        '''+anchor))
PY
cat scripts/key38/test.rs >>"$vault"
export CARGO_PROFILE_TEST_DEBUG=0
grep '^SURREAL_CK_' native-client/config/enterprise-public.env > "$RUNNER_TEMP/public"
set -a;source "$RUNNER_TEMP/public";set +a
snapshot() { (cd "$QA_ROOT/chat"; find . -type f -exec shasum -a 256 {} + | sort); }
for mode in seed deny timeout delay retry;do
  QA_DECISION="$mode" cargo test --locked --manifest-path native-client/Cargo.toml --features desktop,experimental-enterprise-files --lib mac_keychain_upgrade_probe -- --nocapture --test-threads=1
  snapshot > "$RUNNER_TEMP/$mode.digest"
  if [[ "$mode" == seed ]];then
    test "$(wc -c < "$QA_ROOT/chat/.vault")" -eq 64
    test "$(find "$QA_ROOT/chat" -name '*.json'|wc -l)" -eq 2
  else
    cmp "$RUNNER_TEMP/seed.digest" "$RUNNER_TEMP/$mode.digest"
    echo "$mode: reference and all encrypted files byte-identical"
  fi
done
