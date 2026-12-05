check_binding "$binding"
receipt="$upgrade_dir/result.json"
if [[ -s "$receipt" ]]; then
  printf 'SCK_UPGRADE_V1 %s\n' "$(cat "$receipt")"
else
  backup=null images=null
  if [[ -s "$upgrade_dir/backup.json" ]]; then backup=$(cat "$upgrade_dir/backup.json"); fi
  if [[ -s "$upgrade_dir/previous/image-ids.json" ]]; then images=$(cat "$upgrade_dir/previous/image-ids.json"); fi
  printf 'SCK_UPGRADE_V1 %s\n' "$(jq -cn --argjson images "$images" --argjson backup "$backup" '
    {status: "manual_confirmation", reason: "interrupted", previousImages: $images, backup: $backup}
      | with_entries(select(.value != null))
  ')"
fi
