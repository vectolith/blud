# blud on Oracle Cloud Always Free (12 GB, always on, local Chromium)

Render free (512 MB, sleeps, ephemeral disk) is the no-card route —
see [docs/FREE-DEPLOY.md](../docs/FREE-DEPLOY.md). This is the other
free route: an Oracle Cloud **Always Free Ampere A1** instance with
**2 OCPU / 12 GB RAM** and a persistent disk, running blud in Docker
with a **local headless Chromium**. It fixes, in one move, the three
things 512 MB cannot do:

- **Real browser automation** — `BLUD_CHROMIUM_PATH=/usr/bin/chromium`
  in the image; no remote-browser free-lane quotas (the
  `BLUD_BROWSER_CHAIN` lanes still work as fallback).
- **Dev servers that stay up** — Code-mode dev servers, terminals
  and `npm install` share 12 GB instead of fighting the runtime for
  512 MB, and nothing sleeps.
- **Always-on proactivity** — heartbeat, cron schedules and
  reminders fire on time because the process never spins down.
  State lives on a real disk (Docker volumes), so the encrypted
  GitHub snapshot becomes an off-box backup instead of the only
  copy.

## The honest caveats first

- **A payment card is required to sign up.** Oracle verifies the
  card with a temporary authorization hold (typically ~$1, released;
  Always Free resources themselves bill $0). There is no way around
  this: if you have no card at all, stay on Render free + the remote
  browser chain. Nothing in this guide spends money, but the card
  check is real, and Oracle can convert an account to paid only if
  *you* upgrade it — Always Free resources do not silently start
  billing. Still, set a billing alert ($1) after signup, and never
  create resources outside the Always Free shapes below.
- **Capacity is the hard part.** Ampere A1 free capacity is scarce
  in popular regions; "Out of capacity" at instance creation is
  normal, not a rejection of you. Tips below.
- **You are the operator.** OS updates, Docker updates, disk
  monitoring and backups are yours. The instance can be reclaimed
  if Oracle deems it idle under their Always Free policy (in
  practice: near-zero CPU/network/disk for a week on a free-tier
  account) — blud's heartbeat/backup traffic plus actually using it
  keeps it clearly non-idle, but do not treat it as guaranteed
  forever. Keep the snapshot backup enabled.
- **ARM64.** The A1 is Arm; this repo's image is multi-arch-clean
  (Node slim + Debian packages), and Chromium comes from Debian's
  arm64 build. Anything you `npm install` in Code mode must have
  arm64 builds or compile from source.

## 1. Create the Oracle account and instance

1. Sign up at <https://www.oracle.com/cloud/free/>. Pick your home
   region carefully — Always Free resources only exist there, and
   it cannot be changed later. Less crowded regions have better A1
   capacity; a region near you has better latency. Check current
   region availability at signup.
2. Complete the card verification. Then immediately set a budget
   alert: Billing → Budgets → create a $1 alert on the tenancy.
3. Compute → Instances → **Create instance**:
   - Image: **Canonical Ubuntu 24.04** (the aarch64 build; the
     console selects it automatically for the A1 shape).
   - Shape: **VM.Standard.A1.Flex**, **2 OCPU / 12 GB** memory.
     (Always Free allows up to 4 OCPU / 24 GB total across A1
     instances; 2/12 leaves headroom and is what this guide is
     sized for. Taking all 4/24 for one instance also works and
     is still Always Free — adjust the heap/soft-limit numbers in
     the compose file if you do.)
   - Boot volume: default (50 GB) is within the 200 GB Always Free
     block-storage allowance.
   - Networking: default VCN/subnet, **assign a public IPv4**.
   - SSH keys: generate/upload a key pair and keep the private key
     safe; password login is off.
4. **"Out of capacity" retry tips** (expected, keep trying):
   - Try each availability domain in the region (AD-1/2/3) — they
     have separate capacity pools.
   - Try 1 OCPU / 6 GB first (smaller shapes fit in leftover
     capacity), then resize to 2/12 later from the console
     (Edit shape; a reboot, data kept).
   - Retry at off-peak hours for the region; capacity frees up as
     other free instances are reclaimed.
   - Do not create a paid shape "temporarily" — it bills.
5. Note the instance's public IP.

## 2. Open only the ports blud needs

Two firewalls must agree: Oracle's **security list** (cloud side)
and Ubuntu's **iptables/nftables** (host side; Oracle's Ubuntu
images ship with restrictive iptables rules preloaded — this is the
step everyone misses).

In the Oracle console: Networking → Virtual Cloud Networks → your
VCN → Security Lists → Default → Ingress rules. Ensure exactly:

| Port | Source | Why |
|---|---|---|
| 22/tcp | your IP `/32` if you can, else `0.0.0.0/0` | SSH |
| 80/tcp | `0.0.0.0/0` | Caddy ACME challenge + HTTP→HTTPS |
| 443/tcp | `0.0.0.0/0` | HTTPS (Caddy profile) |

Do **not** open 8080: blud binds loopback and Caddy proxies to it.

On the host, after SSHing in (next step), allow 80/443 through the
preloaded rules and persist them:

```sh
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
sudo netfilter-persistent save
```

(Insert position 6 puts the rules before Oracle's default REJECT;
if your image uses `ufw` instead, `sudo ufw allow 80,443/tcp`.)

## 3. Install Docker

```sh
ssh ubuntu@<public-ip>
sudo apt-get update && sudo apt-get upgrade -y
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker ubuntu
# log out and back in so the docker group applies
docker --version && docker compose version
```

Also enable unattended security updates if you like
(`sudo apt-get install -y unattended-upgrades`), and consider
`fail2ban` if SSH is open to the world. Keep the host patched;
blud's container is not a substitute.

## 4. Clone blud and configure

```sh
git clone https://github.com/vectolith/blud.git
cd blud
cp .env.example .env
nano .env
```

Set at minimum the same things the Render deployment uses. If you
are migrating from Render, copy the values from Render →
Environment tab — **carry the backup trio over unchanged**
(`BLUD_BACKUP_GITHUB_REPO/TOKEN/KEY`): with the same key, the first
boot on Oracle restores accounts/sessions/workspace files from the
last Render snapshot into the empty volumes, so users keep their
accounts. That is the migration path; there is no export/import
dance.

- `BLUD_API_KEY` — operator key (reuse the Render one or generate:
  `openssl rand -hex 32`).
- Model chain: `BLUD_MODEL_PROVIDER=openai`,
  `BLUD_MODEL_BASE_URL`, `BLUD_MODEL`, `BLUD_MODEL_API_KEY`,
  `BLUD_MODEL_CHAIN`, `BLUD_MAX_CONTEXT_TOKENS=5500`,
  `BLUD_MODEL_MAX_TOKENS=1000` (same as `render.yaml`).
- `BLUD_TZ` — your IANA timezone.
- `BLUD_SMTP_*` (Brevo) and `GITHUB_CLIENT_ID` if you use them.
  Google sign-in: add the new public origin (below) to the
  Supabase project's redirect allowlist, or Google sign-in fails
  at the redirect on the new domain.
- `BLUD_BACKUP_GITHUB_REPO/TOKEN/KEY` — keep enabled even with a
  real disk; it is now your off-box backup.
- `BLUD_HEARTBEAT_MINUTES=360`, `BLUD_EXEC_NETWORK=1` (Code mode),
  `BLUD_PUBLIC_URL=https://<your-domain>` once you have one.
- Browser: nothing required — local Chromium is built in. Adding
  `BLUD_BROWSER_CHAIN` free lanes as fallback is optional; see
  `.env.example`.

You do **not** need to set `BLUD_CHROMIUM_PATH`,
`BLUD_MEMORY_SOFT_LIMIT_MB` or `NODE_OPTIONS` in `.env`:
`deploy/oracle/docker-compose.yml` pins them for this host
(Chromium at `/usr/bin/chromium`, 2 GB heap, 6 GB RSS soft limit
for dev-server/browser starts).

## 5. Build and start

```sh
docker compose -f deploy/oracle/docker-compose.yml up -d --build
curl -s localhost:8080/healthz
# Deep health is operator-only: pass BLUD_API_KEY from your .env
# (export it in this shell first; 403 without the header is expected).
curl -s -H "x-blud-key: $BLUD_API_KEY" "localhost:8080/healthz?deep=1"
docker compose -f deploy/oracle/docker-compose.yml logs -f blud
```

First build takes a few minutes (Chromium is a big apt install).
The image is the repo-root `Dockerfile` built with
`BLUD_INSTALL_CHROMIUM=1` — deliberately the same Dockerfile as
Render, so the two deployments cannot drift; Render just leaves
the arg off because Chromium does not fit in 512 MB.

Verify the browser actually launches: sign in to the console (next
step) and ask blud to open a JS-heavy page, or check the operator
health output for the browser lane. If Chromium fails to start in
the container, the usual causes are `/dev/shm` (the compose file
sets `shm_size: 1gb`) and sandbox restrictions under
`cap_drop: ALL` (the runtime launches Chromium with container-safe
flags; if your host policy still blocks it, that error surfaces in
the tool result rather than hanging).

## 6. Public HTTPS

Point a DNS `A` record for your domain at the instance's public
IP, then start the bundled Caddy profile (automatic Let's Encrypt
certificates, renewal included):

```sh
BLUD_DOMAIN=blud.example.com docker compose \
  -f deploy/oracle/docker-compose.yml --profile https up -d
curl -s https://blud.example.com/healthz
```

No domain? A free DuckDNS/No-IP hostname works with Caddy the same
way. Without any public name you can still use blud over an SSH
tunnel (`ssh -L 8080:127.0.0.1:8080 ubuntu@<ip>`), but sign-in
links, push and the phone app want a real HTTPS origin. Any other
TLS reverse proxy in front of `127.0.0.1:8080` is equally fine;
keep 8080 itself unpublished.

Then: update the phone app's server URL (Settings, or
`EXPO_PUBLIC_BLUD_BASE_URL` at build time), and add the new origin
to the Supabase redirect allowlist for Google sign-in.

## 7. Day-2 operations

- **Update blud:**
  ```sh
  cd ~/blud && git pull
  docker compose -f deploy/oracle/docker-compose.yml up -d --build
  docker image prune -f
  ```
  Volumes persist across rebuilds; a snapshot is taken on shutdown
  and every 5 minutes while running (if backup is configured).
- **Logs:** `docker compose -f deploy/oracle/docker-compose.yml
  logs -f blud` (rotated at 10 MB × 3 by the compose file).
- **Disk:** `df -h`, `docker system df`. Code-mode workspaces and
  `node_modules` are the growth; the 50 GB boot volume is roomy
  but not infinite.
- **Host updates:** `sudo apt-get update && sudo apt-get upgrade`
  periodically; reboot when the kernel updates
  (`docker compose ... up -d` after — `restart: unless-stopped`
  brings blud back on its own).
- **Backups:** verify the snapshot line in the logs
  (`backup: snapshot uploaded …`) and deep health's backup check.
  The volumes are the primary copy now; the snapshot is the
  disaster copy if Oracle reclaims the instance.
- **Capacity/shape changes:** resizing OCPU/RAM is a console edit
  + reboot; volumes and IP survive.

## What this does not fix

Model quotas are unchanged (Groq free chain, ~300 requests/day) —
12 GB of RAM does not make the brain bigger, and a local model
worth using still does not fit alongside Chromium + dev servers
comfortably. Wallet payments, phone calls and proprietary
connectors remain platform/service gaps. And if
the card verification is a hard blocker, this whole page is moot:
Render free + `BLUD_BROWSER_CHAIN` remote browsers is the no-card
route, with the quotas documented in
[docs/FREE-DEPLOY.md](../docs/FREE-DEPLOY.md).
