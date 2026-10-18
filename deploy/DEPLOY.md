# Deploying the demo to one VM

Target: any Linux VM with >= 2 vCPU / 4 GB RAM, ports 80 and 443 open (and 22 for SSH),
public IPv4. The whole stack (Caddy, Postgres, API, worker + Chromium, demo ERP) runs under
Docker Compose. Everything is behind one shared login.

## 1. Install Docker and fetch the code
```sh
curl -fsSL https://get.docker.com | sh
```

The repo is private, so the VM needs read access. Use a read-only **deploy key**:
```sh
ssh-keygen -t ed25519 -N "" -f ~/.ssh/tz_deploy && cat ~/.ssh/tz_deploy.pub
```
On GitHub: repo -> Settings -> Deploy keys -> Add deploy key, paste the public key, leave
"Allow write access" OFF. Then on the VM:
```sh
GIT_SSH_COMMAND="ssh -i ~/.ssh/tz_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" \
  git clone git@github.com:<you>/<repo>.git tranzact && cd tranzact
```
(Alternative without a key: `scp`/`rsync` the folder up, excluding `node_modules` and `.git`.)

## 2. Configure
```sh
cp deploy/.env.example deploy/.env
for k in POSTGRES_PASSWORD SERVICE_TOKEN URL_SIGNING_SECRET DJANGO_SECRET_KEY; do
  sed -i "s|^$k=.*|$k=$(openssl rand -hex 32)|" deploy/.env; done
# no domain: dashes instead of dots in the VM's public IP + .nip.io
sed -i "s|^SITE_HOST=.*|SITE_HOST=203-0-113-7.nip.io|" deploy/.env     # <- your IP
```

## 3. Turn on the login (do this BEFORE starting)
```sh
mkdir -p deploy/auth
PASS=$(openssl rand -base64 15 | tr -d '/+=')            # or choose your own
HASH=$(docker run --rm caddy:2 caddy hash-password --plaintext "$PASS")
printf 'basic_auth {\n\treviewer %s\n}\n' "$HASH" > deploy/auth/basic.caddy
echo "username: reviewer   password: $PASS"              # copy this into the submission
```
`deploy/auth/` is git-ignored, so the hash never reaches the repo. With no file there the
site is open; with one, every path (the ERP, the stress panel, `/v1/*`) asks for the login.
To change the password, rerun this step and `docker compose ... restart caddy`.

## 4. Start
```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d --build
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml ps
```
First build takes several minutes (Chromium download). Open `https://<SITE_HOST>`; the
browser asks for the login. Caddy fetches the certificate on first request and needs port 80
reachable.

## 5. Smoke test
```sh
curl -s -o /dev/null -w "%{http_code}\n" https://$SITE_HOST/                       # 401 without login
curl -s -o /dev/null -w "%{http_code}\n" -u reviewer:$PASS https://$SITE_HOST/      # 200
curl -s -u reviewer:$PASS https://$SITE_HOST/v1/verify/0000                         # {"verdict":"unknown"}
```
Then in the UI: generate a single invoice, a bulk bundle, and run the tamper test.

## Operating notes
- Logs: `docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml logs -f worker`
- Reset all data: add `-v` to `down` (deletes Postgres and PDF volumes).
- Update after a `git pull`: rerun the `up -d --build` command.
- If `nip.io` certificates are rate-limited (shared by everyone using nip.io), use your own
  domain or a free DuckDNS name pointing at the VM and set `SITE_HOST` to it.
- Footer QR codes on PDFs point at this site's `/v1/verify/...`, so scanning one also asks
  for the login. Fine for a review; a real deployment would leave that path public.
- Numbers shown in the UI come from THIS VM; do not quote them as benchmarks (see docs/BENCHMARKS.md).
