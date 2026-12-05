operation="$1"
binding="$2"
name="$3"
digest="$4"
check_binding "$binding"
[[ "$name" =~ ^(web\.tar\.gz|(server|surrealdb|caddy|livekit|turn)\.tar)$ && "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
file="${artifact_dir:-$state/artifacts}/$name"
valid() {
  [[ -f "$1" ]] && printf '%s  %s\n' "${digest#sha256:}" "$1" | sha256sum --check --status
}

if [[ "$operation" == check ]]; then
  if valid "$file"; then printf 'SCK_ARTIFACT_V1 present\n'; else printf 'SCK_ARTIFACT_V1 missing\n'; fi
else
  [[ "$operation" == receive ]]
  trap 'rm -f -- "$file.part"' EXIT
  if [[ -n "${upgrade_id:-}" ]]; then
    within_window
    timeout --kill-after=3s "$((window_end - $(date +%s)))" cat > "$file.part"
    within_window
  else
    [[ ! -e "$state/installed" ]]
    cat > "$file.part"
  fi
  valid "$file.part"
  mv -T "$file.part" "$file"
  printf 'SCK_ARTIFACT_V1 present\n'
fi
