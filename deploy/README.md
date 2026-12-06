# Deploying ParikshaHub on a shared VPS

ParikshaHub runs **isolated** next to other apps:

| What | How |
|---|---|
| Location | Its own folder: `/opt/parikshahub` |
| Docker | Its own project, network and volumes (all named `parikshahub*`) |
| Entry point | One, on `127.0.0.1:7200` |
| Resources | All its containers run inside `parikshahub.slice`, capped at 2.5 CPUs and 7 GB RAM in total |
| Web address | The host's nginx proxies the domain to it; certbot provides HTTPS; Cloudflare sits in front |

## First deployment (as root)

```bash
git clone https://github.com/Nurendra07/algohire-parikshahub.git /opt/parikshahub
cd /opt/parikshahub
cp deploy/parikshahub.slice /etc/systemd/system/ && systemctl daemon-reload
cp .env.example .env.prod && chmod 600 .env.prod     # then set every value (strong, random)
docker compose -p parikshahub -f compose.yml -f compose.prod.yml --env-file .env.prod up -d --build
docker compose -p parikshahub -f compose.yml -f compose.prod.yml --env-file .env.prod logs -f demo-seed
cp deploy/nginx-parikshahub.conf /etc/nginx/sites-available/parikshahub.conf
ln -s /etc/nginx/sites-available/parikshahub.conf /etc/nginx/sites-enabled/parikshahub.conf
nginx -t && systemctl reload nginx                   # only reload if the test passes
certbot --nginx -d parikshahub.vaskuriindustries.com
chmod +x deploy/*.sh && ln -sf /opt/parikshahub/deploy/ph.sh /usr/local/bin/ph   # operator commands, see below
```

## Operator commands: `ph`

Install once: `chmod +x /opt/parikshahub/deploy/ph.sh && ln -sf /opt/parikshahub/deploy/ph.sh /usr/local/bin/ph`. Then `ph help` lists every command.

| Command | What it does |
|---|---|
| `ph candidates` | Candidate logins (roll number + date of birth) |
| `ph cards` / `ph cards <release>` | Recent admit-card releases / who got cards in one, plus its no-gap, no-duplicate check |
| `ph results` | Result revisions (live, scheduled, superseded) |
| `ph notify <revision>` | Tell every candidate in that revision (SMS, WhatsApp fallback, never twice) |
| `ph campaigns` | Notification progress and what the SMS/WhatsApp vendors received |
| `ph departments` | Signed notices the department servers received |
| `ph invariants` | Check every invariant |
| `ph status` | Containers, CPU and memory against the cap |
| `ph logs [service]` | Follow logs, e.g. `ph logs demo-seed` |

It talks to the services inside Docker, so it needs no open port and no password. Without `.env.prod` it uses the local stack, so you can try it on a laptop: `bash deploy/ph.sh help`.

## Update, reset, remove

```bash
cd /opt/parikshahub && git pull && docker compose -p parikshahub -f compose.yml -f compose.prod.yml --env-file .env.prod up -d --build
bash deploy/reset-demo.sh                                  # wipe data, seed again
bash deploy/teardown.sh parikshahub.vaskuriindustries.com   # remove everything ParikshaHub
```

## Protection on the public URL

| What | Who can reach it |
|---|---|
| Web UI + `/api/gw/*` | Role logins. Rate-limited per IP: 20 requests/s, 10 logins/minute. |
| `/api/results/*` (lookups) | Public, read-only |
| Every other `/api/*` (raw service and simulator APIs, seeding, fault switches) | Operator login only (Caddy basic auth) |

On top of that:
- the live staff logins are **not** the public `-demo` ones (they're set in `.env.prod`);
- Cloudflare absorbs floods before they reach the server;
- the slice caps what ParikshaHub can use.
