set -euo pipefail
python3 scripts/diag/seed.py
SHA=$(curl -fsS http://127.0.0.1:18099/capabilities | python3 -c 'import sys,json;print(json.load(sys.stdin)["build"]["git_sha"])'); echo $SHA >/tmp/w/sha
timeout 600 python3 -I scripts/deploy/surrealdb-offsite-backup.py backup --git-sha $SHA --endpoint http://127.0.0.1:18099 --backend tikv --credentials /tmp/w/creds.json --scratch /tmp/w/scratch --certificate /tmp/w/cert.pem --rclone-config /tmp/w/rclone.conf --remote offsite:bucket/surrealdb --receipt-dir /tmp/w/receipts > /tmp/w/b.json || { echo "E2E backup FAILED"; exit 1; }
echo "E2E backup $(cat /tmp/w/b.json)"
sudo mount -o remount,size=12G /run; sudo install -d -m 0700 /run/sck-trial-import; sudo cp /tmp/w/creds.json /root/creds.json
sudo env PATH="$PATH" timeout 900 python3 scripts/deploy/host-rebuild/sck-trial-import.py --endpoint http://127.0.0.1:18099 --credentials /root/creds.json --scratch /run/sck-trial-import --image localhost/fork:v6 --trial-port 19300 --prod-ports 8000 --db-pause 1 --host-network --pd-bin $PD_BINARY --tikv-bin $TIKV_BINARY --report /tmp/w/t.json --state /tmp/w/s.json 2>&1 | sed 's/^/E2E trial /' || echo "E2E trial nonzero"
