set -eu
probe() {
  local label=$1 url=$2
  shift 2
  curl --http1.1 --silent --max-time 25 --output /dev/null --write-out "$label %{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}\n" "$@" "$url" || true
}
for i in 1 2 3 4 5; do
 date -u
 probe discovery https://o.maplayer.top/t/ck/.well-known/openid-configuration
 probe login https://auth.maplayer.top/login/ck
 probe workspaces https://l.maplayer.top/api/session/workspaces
 probe switch https://l.maplayer.top/api/session/switch-workspace -H 'Content-Type: application/json' --data '{"workspaceSlug":"qa-jiji-observe-1230-a"}'
 probe ice https://l.maplayer.top/api/meeting/ice-servers -H 'Content-Type: application/json' --data '{}'
 sleep 2
done
