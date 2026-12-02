#!/bin/bash
# Repository copy (tools/prod-host/) of /root/v2-forget-stale.sh on the prod host, taken
# from the host on 28.11.2026. sha256 of the host original:
#   0c99e30a796d1ecd475662e18c8328719d122cd45005753073f2ae18f0a3e3be
# Since 28.11.2026 this file is the source; docs/prod-hybrid-deploy.md,
# «Скрипты хоста в репозитории», says how a copy gets to the host. The copy
# differs from the host original by these comment lines and by three lines of its own (Qwen2API-skb):
# the mask takes an account address with a local part of one or two characters too.
# The browser profiles left in the worker by accounts that were removed from the application on
# 21–22.11 (Qwen2API-2l0, item 8, way 1: POST /forget with the worker's secret; the flag
# SIGNIN_FORGET_DELETES_PROFILE is on, so the profile folder goes). Nothing here reaches qwen.ai:
# a forget closes a page that is not open and removes a folder.
# The emails are read from the application's old data backups on the host; an email is a candidate
# only if the worker has a profile folder for it AND the application has no such account now.
# Addresses are printed masked. The temp file with them is mode 600 and is removed at the end.
#   bash /root/v2-forget-stale.sh            plan only — what would be forgotten
#   CONFIRM=forget bash /root/v2-forget-stale.sh apply   do it, one account at a time
set -u
S=m04skwsg8kck8ckwkc04ssss
MODE=${1:-plan}
A=/data/coolify/applications/$S
PV=/var/lib/docker/volumes/${S}_signin-profiles/_data
Q=$(docker ps --format '{{.Names}}' | grep "$S" | grep -v -E 'signin-worker|dnsproxy')
W=$(docker ps --format '{{.Names}}' | grep "$S" | grep signin-worker)
date -u +"%Y-%m-%dT%H:%M:%SZ"
# Since Qwen2API-fsp (2026-12-03): cut -c counts bytes, not characters (Qwen2API-jva, in v2-read.sh; Qwen2API-c8x,
# in v2-abort.sh): a line of the logs with a Cyrillic letter or a Chinese character over the byte of the cut ended
# in half of it. The two cuts of text — the end of the mask, the worker's health — go through cutc: characters, by
# a UTF-8 locale, in GNU sed — which the tests of the repository run in the gate's container and in Git Bash. The
# two others count bytes as before: the sum of sha256sum and the date of stat are ASCII.
cutc() { LC_ALL=C.UTF-8 sed -E "s/^(.{${1}}).*/\1/"; }
mask() { sed -E 's/eyJ[A-Za-z0-9_.-]+/<jwt>/g; s/[A-Za-z0-9+\/]{80,}/{redacted}/g' | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/g' | cutc 300; }

TMP=$(mktemp /root/.v2-stale.XXXXXX); chmod 600 "$TMP"
find "$A/data" -maxdepth 1 -type f -name 'data.json.bak*' 2>/dev/null | while IFS= read -r f; do
  grep -a -o -E '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' "$f" 2>/dev/null
done | sort -u > "$TMP.all"
touch "$TMP"; chmod 600 "$TMP"
while IFS= read -r e; do
  # The sum of sha256sum is hexadecimal, ASCII: cut -c counts characters here as it counts bytes.
  id="account-$(printf '%s' "$e" | sha256sum | cut -c1-32)"
  [ -d "$PV/$id" ] && printf '%s\t%s\n' "$e" "$id" >> "$TMP"
done < "$TMP.all"
# The accounts the application has now: their profile ids are left alone.
docker exec "$Q" bun -e 'const c=require("node:crypto");(await (await fetch("http://127.0.0.1:3000/api/getAllAccounts",{headers:{Authorization:"Bearer "+process.env.API_KEY}})).json()).data.forEach(a=>console.log("account-"+c.createHash("sha256").update(a.email).digest("hex").slice(0,32)))' 2>/dev/null | tr -d '\r' | sort -u > "$TMP.now"; chmod 600 "$TMP.now"
: > "$TMP.todo"; chmod 600 "$TMP.todo"
while IFS=$'\t' read -r e id; do grep -q -x -F "$id" "$TMP.now" || printf '%s\t%s\n' "$e" "$id" >> "$TMP.todo"; done < "$TMP"
echo "profile folders in the worker: $(ls -d "$PV"/account-* 2>/dev/null | wc -l) | of the application's accounts: $(wc -l < "$TMP.now") | left by removed accounts: $(wc -l < "$TMP.todo")"
echo "--- left by removed accounts (masked address, folder, date):"
while IFS=$'\t' read -r e id; do
  # The date of stat is ASCII — digits, a dash, a space, a colon, a dot —, so cut -c counts characters here as it counts bytes.
  printf '  %s  %s  %s\n' "$(printf '%s' "$e" | sed -E 's/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/\1***@\2/')" "$id" "$(stat -c '%y' "$PV/$id" | cut -c1-16)"
done < "$TMP.todo"

if [ "$MODE" = apply ]; then
  if [ "${CONFIRM:-}" != forget ]; then echo "REFUSED: CONFIRM=forget is not set — nothing is forgotten"; rm -f "$TMP" "$TMP.all" "$TMP.now" "$TMP.todo"; exit 3; fi
  echo "--- forgetting them, one at a time:"
  cut -f1 "$TMP.todo" | docker exec -i "$Q" bun -e "$(cat <<'JS'
const mask = s => String(s).replace(/eyJ[A-Za-z0-9_.-]+/g, "<jwt>").replace(/([A-Za-z0-9._%+-]{1,3})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)/g, "$1***@$2")
const input = (await Bun.stdin.text()).replace(/\r/g, "").split("\n").map(s => s.trim()).filter(Boolean)
for (const email of input) {
  const t = Date.now()
  const r = await fetch("http://signin-worker:3100/forget", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + process.env.SIGNIN_WORKER_TOKEN }, body: JSON.stringify({ email }) })
  const text = await r.text()
  console.log(mask(email) + " -> forget " + r.status + " | " + (Date.now() - t) + " ms | " + mask(text).slice(0, 200))
  await new Promise(resolve => setTimeout(resolve, 1500))
}
JS
)" 2>&1 | mask
  echo "--- after: profile folders in the worker: $(ls -d "$PV"/account-* 2>/dev/null | wc -l)"
  for id in $(cut -f2 "$TMP.todo"); do [ -d "$PV/$id" ] && echo "  STILL THERE: $id"; done
  echo "--- worker log (3m)"; docker logs --since 3m "$W" 2>&1 | grep -a -E 'forget|resident-close|request POST /forget' | mask | tail -n 40
  echo "--- worker health: $(docker exec "$Q" bun -e 'fetch("http://signin-worker:3100/health").then(async r=>console.log(r.status,await r.text()))' 2>&1 | cutc 200)"
fi
rm -f "$TMP" "$TMP.all" "$TMP.now" "$TMP.todo"
