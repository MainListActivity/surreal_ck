[[ "$upgrade_id" =~ ^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$ ]]
within_window() {
  local now
  now=$(date +%s)
  (( window_start <= now && now < window_end ))
}

upgrade_dir="$state/upgrades/$upgrade_id"
artifact_dir="$upgrade_dir/artifacts"
within_window
[[ -f "$state/installed" ]]
if [[ "$transport" == ssh ]]; then
  [[ ! -e "$state/access/$upgrade_id/closed" ]]
  [[ "$(cat "$state/access/$upgrade_id/grant")" == "$window_start $window_end $ssh_source $ssh_user $key_blob" ]]
else
  [[ "$transport" == pull ]]
fi
install -d -m 0700 "$artifact_dir"
