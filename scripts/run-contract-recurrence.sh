#!/usr/bin/env bash
# T-REC-5: trigger recurrence kontrak partner terjadwal untuk satu tenant.
# Dipakai Hermes cron (workdir ~, venv tidak relevan untuk skrip ini).
# Token TIDAK PERNAH ditanam di repo: sediakan lewat env file pribadi
# (chmod 600) di HOST_DEV_ENV_FILE atau env proses cron.
#
# Env wajib:
#   HUB_TENANT_ID      tenant yang diproses (satu run = satu tenant, pola run-transitions HR)
#   HUB_ACCESS_TOKEN   JWT hub-admin/anggota tenant dengan akses finance:write
# Env opsional:
#   HUB_API_URL        default http://localhost:3001
#   HOST_DEV_ENV_FILE  path env file yang di-source sebelum membaca token
set -euo pipefail

if [[ -n "${HOST_DEV_ENV_FILE:-}" && -f "$HOST_DEV_ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$HOST_DEV_ENV_FILE"
  set +a
fi

: "${HUB_TENANT_ID:?HUB_TENANT_ID wajib diisi}"
: "${HUB_ACCESS_TOKEN:?HUB_ACCESS_TOKEN wajib diisi}"
API="${HUB_API_URL:-http://localhost:3001}"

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
    print(f"run-recurrence: error: {data[\x27error\x27]}")
    sys.exit(1)
results = data.get("results", [])
created = sum(1 for r in results if r.get("ok"))
skipped = sum(1 for r in results if r.get("skipped"))
failed = len(results) - created - skipped
print(f"run-recurrence: processed={len(results)} created={created} skipped={skipped} failed={failed}")
for r in results:
    if r.get("ok"):
        print(f"  created contract={r[\x27id\x27]} invoice={r.get(\x27invoiceNumber\x27)} period={r.get(\x27periodDate\x27)} drift={r.get(\x27driftPeriods\x27)}")
    elif not r.get("skipped"):
        print(f"  FAILED contract={r[\x27id\x27]}: {r.get(\x27error\x27)}")
'
