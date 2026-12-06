#!/usr/bin/env bash
# ph: one-word operator commands for ParikshaHub.
#
# On the VPS (once):  ln -sf /opt/parikshahub/deploy/ph.sh /usr/local/bin/ph
# Then:               ph help
#
# It talks to the services INSIDE Docker (no open ports, no passwords on the
# command line). With .env.prod present it uses the production stack;
# without it, the local one (handy for trying it on a laptop).
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash on Windows: do not rewrite /api paths (no effect on Linux)

DIR="${PH_DIR:-$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)}"
cd "$DIR"
if [ -f .env.prod ]; then
  C=(docker compose -p parikshahub -f compose.yml -f compose.prod.yml --env-file .env.prod)
else
  C=(docker compose -p parikshahub -f compose.yml)
fi

# GET or POST a service's internal API from inside its own container; prints JSON.
#   call <service> <port> <path> [json-body]
call() {
  "${C[@]}" exec -T "$1" node -e '
    const [port, path, body] = process.argv.slice(1);
    fetch(`http://localhost:${port}${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body } : undefined)
      .then(async (r) => { const t = await r.text(); try { console.log(JSON.stringify(JSON.parse(t), null, 2)); } catch { console.log(t); } if (r.status >= 400) process.exit(1); })
      .catch((e) => { console.error(e.message); process.exit(1); });
  ' "$2" "$3" "${4:-}"
}
sql() { "${C[@]}" exec -T postgres psql -U parikshahub -d parikshahub -v ON_ERROR_STOP=1 "$@"; }

cmd="${1:-help}"
shift || true
case "$cmd" in
  candidates)  # demo candidate logins (roll number + date of birth)
    "${C[@]}" run --rm runner candidates ;;

  cards)       # ph cards [release-id prefix]: who got cards in a release, and its gap/duplicate check
    if [ -z "${1:-}" ]; then
      sql -c "select left(id::text, 8) as release, status, limit_n as asked, total, created_at from admitcards.card_runs order by created_at desc limit 10;"
      echo "Then: ph cards <release>   (the first characters are enough)"
      exit 0
    fi
    [[ "$1" =~ ^[0-9a-f-]+$ ]] || { echo "release id must be hex"; exit 1; }
    id=$(sql -At -c "select id from admitcards.card_runs where id::text like '$1%' order by created_at desc limit 1;")
    [ -n "$id" ] || { echo "no release starting with $1"; exit 1; }
    echo "Release $id: first 10 candidates with a ready card (their login is roll + dob)"
    sql -c "select c.application_no as roll, c.dob, c.shift, c.centre_name as centre, c.seat_no as seat
            from admitcards.cards c
            where c.card_run_id = '$id' and c.status = 'ready' order by c.application_no limit 10;"
    echo "Checks (no gaps, no duplicates, every PDF stored):"
    call admitcards 3000 "/admin/invariants?cardRunId=$id" ;;

  notify)      # ph notify <revision>: SMS (WhatsApp fallback) to everyone in that result revision
    [[ "${1:-}" =~ ^[0-9]+$ ]] || { echo "usage: ph notify <revision number>"; exit 1; }
    call notifications 3000 /admin/campaigns "{\"revision\":$1}" ;;

  campaigns)   # notification progress, and what the SMS/WhatsApp vendors received
    call notifications 3000 /admin/campaigns
    echo "Vendors:"; call sim-messaging 4000 /admin/stats ;;

  departments) # signed notices each department server received
    call sim-department 4000 /admin/received ;;

  results)     # result revisions (live, scheduled, superseded)
    call results 3000 /admin/publications ;;

  invariants)  # every invariant, across all services
    "${C[@]}" run --rm runner invariants ;;

  status)      # containers, and CPU/memory against the slice cap
    "${C[@]}" ps --format 'table {{.Service}}\t{{.Status}}'
    ids=$(docker ps -q --filter label=com.docker.compose.project=parikshahub)
    [ -n "$ids" ] && docker stats --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}' $ids
    if systemctl list-units --all parikshahub.slice 2>/dev/null | grep -q parikshahub.slice; then
      systemctl show parikshahub.slice -p MemoryCurrent -p MemoryMax -p CPUQuotaPerSecUSec
    fi ;;

  logs)        # ph logs [service]: follow logs (Ctrl+C to stop)
    "${C[@]}" logs -f --tail 100 "$@" ;;

  compose)     # ph compose <anything>: raw docker compose on this stack
    "${C[@]}" "$@" ;;

  help|*)
    cat <<'EOF'
ph: ParikshaHub operator commands

  ph candidates            demo candidate logins (roll number + date of birth)
  ph cards                 recent admit-card releases
  ph cards <release>       who got cards in that release + its no-gap/no-duplicate check
  ph results               result revisions (live / scheduled / superseded)
  ph notify <revision>     notify every candidate in that revision (SMS, WhatsApp fallback)
  ph campaigns             notification progress + what the vendors received
  ph departments           signed notices the department servers received
  ph invariants            check every invariant
  ph status                containers, CPU and memory (against the slice cap)
  ph logs [service]        follow logs, e.g. ph logs demo-seed
  ph compose <args>        raw docker compose on this stack, e.g. ph compose restart gateway
EOF
    ;;
esac
