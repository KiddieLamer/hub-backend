#!/usr/bin/env bash
# T-REC-5: trigger recurrence kontrak partner terjadwal untuk satu tenant.
# Dipakai Hermes cron (workdir ~, venv tidak relevan untuk skrip ini).
# Token TIDAK PERNAH ditanam di repo: sediakan lewat env file pribadi
# (chmod 600) di HOST_DEV_ENV_FILE atau env proses cron.
#
# Env wajib:
#   HUB_TENANT_ID      tenant yang diproses (satu run = satu tenant, pola run-transitions HR)
# Autentikasi (pilih salah satu; token statis berumur pendek sehingga
# jalur login per-run adalah jalur yang durable untuk cron):
#   HUB_ACCESS_TOKEN   JWT hub-admin/anggota tenant dengan akses finance:write, ATAU
#   HUB_EMAIL + HUB_PASSWORD  kredensial login API (skrip login dulu, ambil accessToken baru)
# Env opsional:
#   HUB_API_URL        default http://localhost:3001
#   HOST_DEV_ENV_FILE  path env file yang di-source sebelum membaca kredensial
set -euo pipefail

if [[ -n "${HOST_DEV_ENV_FILE:-}" && -f "$HOST_DEV_ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$HOST_DEV_ENV_FILE"
  set +a
fi

: "${HUB_TENANT_ID:?HUB_TENANT_ID wajib diisi}"
API="${HUB_API_URL:-http://localhost:3001}"

if [[ -z "${HUB_ACCESS_TOKEN:-}" && -n "${HUB_EMAIL:-}" && -n "${HUB_PASSWORD:-}" ]]; then
  login_response="$(curl -sS -m 30 -X POST "$API/api/auth/login" \
    -H 'Content-Type: application/json' \
    -d "{\"email\":\"$HUB_EMAIL\",\"password\":\"$HUB_PASSWORD\"}")"
  HUB_ACCESS_TOKEN="$(printf '%s' "$login_response" | python3 -c 'import json, sys; print(json.load(sys.stdin).get("accessToken", ""))')"
fi

: "${HUB_ACCESS_TOKEN:?HUB_ACCESS_TOKEN wajib diisi, atau isi HUB_EMAIL+HUB_PASSWORD untuk login per-run}"

response="$(curl -sS -m 60 -X POST "$API/api/finance/partner-contracts/run-recurrence" \
  -H "Authorization: Bearer $HUB_ACCESS_TOKEN" \
  -H "X-Tenant-ID: $HUB_TENANT_ID")"

printf '%s\n' "$response" | python3 -c '
import json, sys
raw = sys.stdin.read()
try:
    data = json.loads(raw)
except Exception:
    print(f"run-recurrence: respons bukan JSON: {raw[:200]}")
    sys.exit(1)
if "error" in data:
    print(f"run-recurrence: error: {data["error"]}")
    sys.exit(1)
results = data.get("results", [])
created = sum(1 for r in results if r.get("ok"))
skipped = sum(1 for r in results if r.get("skipped"))
failed = len(results) - created - skipped
print(f"run-recurrence: processed={len(results)} created={created} skipped={skipped} failed={failed}")
for r in results:
    if r.get("ok"):
        print(f"  created contract={r["id"]} invoice={r.get("invoiceNumber")} period={r.get("periodDate")} drift={r.get("driftPeriods")}")
    elif not r.get("skipped"):
        print(f"  FAILED contract={r["id"]}: {r.get("error")}")
'
