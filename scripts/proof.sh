#!/usr/bin/env bash
# The proof run: the real CLI, HTTP API and MCP against scratch installs. Part A: made-up claims from three producers
# that fuse into one trip. Part B: a second install with the contract fixtures of minnex.core (contracts/fixtures/user,
# copied into scripts/proof/contract; the photos.stays key renamed so it does not look like a secret) and the files in scripts/proof/b: homes, stays and places that fuse, the owner's
# person record, held corrections, and --data while another install's service runs.
# Usage (Git Bash or another POSIX shell, after pnpm build): bash scripts/proof.sh <empty scratch folder>
set -u
REPO=$(cd "$(dirname "$0")/.." && pwd)
cd "$REPO"
P=$(cygpath -m "$1" 2>/dev/null || echo "$1")
mkdir -p "$P/out" "$P/bin"
export MINNEX_HOME=$P/home MINNEX_APPS_DIR=$P/apps
# The state folder (token, locks) too, so the proof install leaves nothing in the real one.
export LOCALAPPDATA=$P/localappdata XDG_STATE_HOME=$P/state
unset MINNEX_USER_HOME MINNEX_USER_IDLE_EXIT
# minnex-user on PATH, as an installed copy has it (the app record's mcp command names it).
printf '@node "%s" %%*\r\n' "$(cygpath -w "$REPO/dist/bin.js" 2>/dev/null || echo "$REPO/dist/bin.js")" > "$P/bin/minnex-user.cmd"
printf '#!/bin/sh\nexec node "%s" "$@"\n' "$REPO/dist/bin.js" > "$P/bin/minnex-user"
chmod +x "$P/bin/minnex-user"
export PATH="$(cygpath -u "$P/bin" 2>/dev/null || echo "$P/bin"):$PATH"
U=minnex-user
D=scripts/proof
IDLE=6
step() { echo; echo "=== $*"; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const r=JSON.parse(s);console.log($1)})"; }
record() { cat "$MINNEX_APPS_DIR/user.json"; }
start() {
  $U serve --idle-exit $IDLE > "$P/out/serve-$1.log" 2>&1 &
  SERVE_PID=$!
  for _ in $(seq 1 100); do
    [ -f "$MINNEX_APPS_DIR/user.json" ] && record | json "r.running ? 'up' : ''" | grep -q up && break
    sleep 0.1
  done
  URL=$(record | json "r.running.url")
  TOKEN=$(cat "$(record | json "r.running.tokenFile")")
  cat "$P/out/serve-$1.log"
  record | json "'app record: '+r.format+' '+r.app+' kind '+r.kind+' pid '+r.running.pid+' url '+r.running.url+' mcp '+r.mcp.command+' '+r.mcp.args.join(' ')"
}
api() { curl -s -w '  [HTTP %{http_code}]\n' -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -X POST "$URL/api/v1/$1" --data-binary "@$2"; }
api_q() { curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -X POST "$URL/api/v1/$1" --data-binary "@$2"; }
wait_idle() {
  echo "waiting for the idle exit ($IDLE s without a call) ..."
  wait $SERVE_PID
  echo "serve exited with code $?"
  tail -1 "$P/out/serve-$1.log"
  record | json "'app record running: '+JSON.stringify(r.running)"
}

step "1. about and doctor on a new data folder (MINNEX_HOME/User)"
$U about | head -3
$U doctor | head -12

step "2. start the service (port 0, a new token, the app record) and check it against the surfaces contract"
start 1
curl -s "$URL/health"; echo
curl -s -o /dev/null -w 'no token: HTTP %{http_code}\n' -X POST "$URL/api/v1/user.trips.list" -H 'Content-Type: application/json' -d '{}'
node node_modules/@tjalve/minnex-surfaces/dist/bin.js check user | tail -4

step "3. three producers write their claims over HTTP: Photos trips and stays, Finance payments abroad, a Health workout in another city"
for f in photos-trips-1 photos-stays-1 finance-trips-1 health-trips-1; do
  echo "--- $f: $(node -e "const j=require('./$D/$f.json');console.log(j.scope+', generation '+j.generation+', '+j.claims.length+' claims')")"
  api user.claims.write "$D/$f.json"
done

step "4. one fused trip, with provenance per field (CLI, through the running service)"
$U trips
TRIP=$($U trips --from 2025-05-01 --to 2025-05-31 --json | json "r.items[0].id")
$U show "$TRIP"
FEED1=$($U changes --json | json "r.items.at(-1).cursor")
echo "change feed is at $FEED1"

step "5. the person corrects the title (CLI), then the producers write their claims again (generation 2, Photos with a new title)"
$U correct "$TRIP" --set "title=Lisbon and Sintra" --app photos --json > "$P/out/correct-1.json"
json "r.summary+'  '+JSON.stringify(r.results[0])" < "$P/out/correct-1.json"
json "JSON.stringify(r.corrections[0])" < "$P/out/correct-1.json" > "$P/out/correction.json"
CID=$(json "r.id" < "$P/out/correction.json")
for f in photos-trips-2 finance-trips-2 health-trips-2; do
  echo "--- $f"
  api user.claims.write "$D/$f.json"
done
$U show "$TRIP" | sed -n '1,4p;/alternatives/,$p'

step "6. the same correction again by its id: over HTTP, through MCP, and with the CLI"
node -e "console.log(JSON.stringify({corrections:[require('$P/out/correction.json')]}))" > "$P/out/correction-request.json"
api user.corrections.write "$P/out/correction-request.json"
node scripts/mcp-client.mjs "$P/out/correction.json"
$U correct "$TRIP" --set "title=Lisbon and Sintra" --app photos --id "$CID" --at "$(json "r.createdAt" < "$P/out/correction.json")"
$U corrections
$U show "$TRIP" | head -1

step "7. a late retry of generation 1 is refused (409), so it cannot replace newer claims"
api user.claims.write "$D/photos-trips-1.json"

step "8. idle exit"
VERSION1=$($U trips --from 2025-05-01 --to 2025-05-31 --json | json "r.items[0].version")
FEED2=$($U changes --json | json "r.items.at(-1).cursor")
echo "before the stop: trip version $VERSION1, feed at $FEED2"
wait_idle 1

step "9. a new start: a new port and token; the data and the feed versions continue"
OLD_URL=$URL
start 2
echo "old url $OLD_URL, new url $URL"
$U show "$TRIP" | head -2
echo "--- changes since $FEED2 (none until something changes):"
$U changes --since "$FEED2"
$U correct "$TRIP" --set 'countries=["PT","ES"]' --app photos | head -2
echo "--- changes since $FEED2 after a new correction:"
$U changes --since "$FEED2"
api user.claims.write "$D/photos-trips-2.json"
$U corrections export --out "$P/out/corrections.jsonl"
wc -l < "$P/out/corrections.jsonl"
wait_idle 2

step "10. the CLI without a running service runs the call itself"
$U show "$TRIP" | head -3

# ---------------------------------------------------------------------------------------------- part B
B=$P/homeB
mk() { node -e "$1" > "$2"; }
claims_of() { node -e "const j=require('$1');console.log(j.scope+(j.partition?'/'+j.partition:'')+', generation '+(j.generation??j.claims[0].generation)+', '+j.claims.length+' claims'+(j.dryRun?', dry run':''))"; }
C=scripts/proof/contract
DB=scripts/proof/b

step "11. part B: a new install (MINNEX_HOME=homeB); the service starts on it"
export MINNEX_HOME=$B
start 3

step "12. claims from five producers over HTTP, the minnex.core fixtures first; every claim is listed with its record"
for f in $C/claims-write $C/stays-claims-write $C/health-claims-write $C/finance-claims-write $C/contacts-claims-write; do
  echo "--- $(basename $f): $(claims_of ./$f.request.json)"
  api user.claims.write "$f.request.json"
done
echo "--- the stays fixture again without dryRun, so it is stored"
mk "const j=require('./$C/stays-claims-write.request.json');delete j.dryRun;console.log(JSON.stringify(j))" "$P/out/stays-stored.json"
api user.claims.write "$P/out/stays-stored.json"
for f in health-stays-belem health-places-1 contacts-persons-1; do
  echo "--- $f: $(claims_of ./$DB/$f.json)"
  api user.claims.write "$DB/$f.json"
done

step "13. the person's corrections over HTTP: the minnex.core fixture (a home and a milestone made in apps, three for records this install does not know)"
api user.corrections.write "$C/corrections-write.request.json"
echo "--- the home create sent again with a new id (fixture corrections-create-repeat)"
api user.corrections.write "$C/corrections-create-repeat.request.json"
echo "--- a named place that the person enters in Photos"
api user.corrections.write "$DB/place-create.json"

step "14. what fused: the home (Photos create, Finance and Contacts claims), the stay (Photos and Health), the place (Health claim and Photos create)"
HOME_ID=$($U homes --json | json "r.items.find(h=>h.fields.label==='Bergen flat').id")
$U homes
$U show "$HOME_ID"
$U stays
STAY_ID=$($U stays --json | json "r.items.find(x=>x.claims.length===2).id")
$U show "$STAY_ID"
$U places
PLACE_ID=$($U places --json | json "r.items[0].id")
$U show "$PLACE_ID"
$U milestones

step "15. one person record, the owner: the Contacts card, Photos links 'me', a second owner create in a mixed call"
OWNER=$($U persons --json | json "r.items[0].id")
$U persons
TRIP_B=$($U trips --from 2025-05-01 --to 2025-05-31 --json | json "r.items[0].id")
mk "console.log(JSON.stringify({corrections:[{id:'cor_019a1b2c3d4e7f80a1b2c3d4e5f60801',op:'set',record:'$OWNER',fields:{contact:{app:'contacts',kind:'person',id:'ct_alex'}},app:'photos',createdAt:'2026-10-25T09:40:00Z'}]}))" "$P/out/link-me.json"
echo "--- Photos links 'me' (set contact on the owner)"
api user.corrections.write "$P/out/link-me.json"
mk "console.log(JSON.stringify({corrections:[
  {id:'cor_019a1b2c3d4e7f80a1b2c3d4e5f60802',op:'create',kind:'person',fields:{name:'Alex E.',role:'owner'},sources:[{app:'health',kind:'profile',id:'me'}],app:'health',createdAt:'2026-10-25T09:41:00Z'},
  {id:'cor_019a1b2c3d4e7f80a1b2c3d4e5f60803',op:'set',record:'$TRIP_B',fields:{title:'Lisbon week'},app:'photos',createdAt:'2026-10-25T09:42:00Z'}]}))" "$P/out/mixed.json"
echo "--- one call: a Health create of the owner and a trip title from Photos (both stored, nothing refused)"
api user.corrections.write "$P/out/mixed.json"
mk "const j=require('$P/out/mixed.json');j.corrections=[{...j.corrections[0],id:'cor_019a1b2c3d4e7f80a1b2c3d4e5f60804',fields:{role:'owner',name:'Alex E.'}}];console.log(JSON.stringify(j))" "$P/out/create-again.json"
echo "--- the same Health create with a new id and its fields in another order: a repeat"
api user.corrections.write "$P/out/create-again.json"
$U persons
$U show "$OWNER"
$U show "$TRIP_B" | sed -n '1,3p'

step "16. held corrections: a clear of the milestone's required title, which no app claims (required-field), and a set for an unknown id (unknown-record)"
MILESTONE=$($U milestones --json | json "r.items[0].id")
mk "console.log(JSON.stringify({corrections:[
  {id:'cor_019a1b2c3d4e7f80a1b2c3d4e5f60805',op:'clear',record:'$MILESTONE',names:['title'],app:'workspace',createdAt:'2026-10-25T09:43:00Z'},
  {id:'cor_019a1b2c3d4e7f80a1b2c3d4e5f60806',op:'set',record:'place_00000000000000000000000000000abc',fields:{name:'Nowhere'},app:'photos',createdAt:'2026-10-25T09:44:00Z'}]}))" "$P/out/held.json"
api user.corrections.write "$P/out/held.json"

step "17. the person filter: the owner's own Contacts person reads as the owner, and the owner's id lists the same trip"
$U trips --person '{"app":"contacts","kind":"person","id":"ct_alex"}'
$U trips --person "$OWNER"
$U trips --person '{"app":"contacts","kind":"person","id":"ct_sam"}'
$U show "$TRIP_B" | grep -A3 participants

step "17b. an assistant over MCP sets a title with createdAt 2099: User stores the present, so the person's next correction wins"
mk "console.log(JSON.stringify({id:'cor_019a1b2c3d4e7f80a1b2c3d4e5f60807',op:'set',record:'$TRIP_B',fields:{title:'Set by an assistant'},app:'photos',createdAt:'2099-01-01T00:00:00Z'}))" "$P/out/agent.json"
node scripts/mcp-client.mjs - "$P/out/agent.json" | grep "createdAt sent"
$U correct "$TRIP_B" --set "title=Lisbon week with Sam" --app photos | tail -1
$U show "$TRIP_B" | sed -n '2p'

step "18. the owner's card comes again under a new Contacts id: the owner keeps its id and the 'link me' correction"
api user.claims.write "$DB/contacts-persons-2.json"
$U persons
$U show "$OWNER" | sed -n '1,5p'
$U changes --kinds person

step "19. --data names install A while the service of install B runs: the CLI runs the call itself, on A"
$U --data "$P/home/User" trips
$U --data "$P/home/User" correct "$TRIP" --set "title=Lisbon and Sintra, May" --app photos | head -2
$U --data "$P/home/User" show "$TRIP" | sed -n '1,3p'
echo "--- install B through its service is unchanged:"
$U trips

step "20. idle exit, a new start on B, and every producer writes its claims again (the trips fixture has an idempotencyKey, so User returns its first result)"
VB=$($U show "$HOME_ID" --json | json "r.record.version")
PB=$($U show "$PLACE_ID" --json | json "r.record.version")
FEEDB=$($U changes --json | json "r.items.at(-1).cursor")
echo "before the stop: home version $VB, place version $PB, feed at $FEEDB"
wait_idle 3
start 4
for f in $C/claims-write.request.json $P/out/stays-stored.json $C/health-claims-write.request.json $C/finance-claims-write.request.json $C/contacts-claims-write.request.json $DB/health-stays-belem.json $DB/health-places-1.json $DB/contacts-persons-2.json; do
  echo "--- $(basename $f): $(api_q user.claims.write "$f" | json "r.summary")"
done
echo "--- changes since $FEEDB:"
$U changes --since "$FEEDB"
$U show "$HOME_ID" | sed -n '1,2p;/alternatives/,/claims/p'
$U show "$PLACE_ID" | sed -n '1,3p'
$U show "$OWNER" | sed -n '1,5p'
$U show "$TRIP_B" | sed -n '1,3p'
$U corrections

step "21. every claim of install B, with the record that holds it"
for s in photos.trips photos.stays health.stays health.places finance.homes contacts.homes contacts.persons; do
  echo "--- $s"
  $U claims list "$s"
done
wait_idle 4
