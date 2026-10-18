# Deploying the demo to one VM

Target: any Linux VM with >= 2 vCPU / 4 GB RAM, ports 80 and 443 open, public IPv4.
The whole stack (Caddy, Postgres, API, worker + Chromium, demo ERP) runs under Docker Compose.

## 1. Install Docker and fetch the code
```sh
curl -fsSL https://get.docker.com | sh
git clone <your-repo-url> tranzact && cd tranzact     # or: scp/rsync the folder up
```

## 2. Configure
```sh
cp deploy/.env.example deploy/.env
for k in POSTGRES_PASSWORD SERVICE_TOKEN URL_SIGNING_SECRET DJANGO_SECRET_KEY; do
  sed -i "s|^$k=.*|$k=$(openssl rand -hex 32)|" deploy/.env; done
# no domain: dashes instead of dots in the VM's public IP + .nip.io
sed -i "s|^SITE_HOST=.*|SITE_HOST=203-0-113-7.nip.io|" deploy/.env     # <- your IP
```

## 3. Start
```sh
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml up -d --build
docker compose --env-file deploy/.env -f deploy/docker-compose.prod.yml ps
```
First build takes several minutes (Chromium download). Open `https://<SITE_HOST>`.
Caddy fetches the certificate on first request; it needs port 80 reachable.

## 4. Smoke test
```sh
curl -s https://$SITE_HOST/v1/verify/0000   # API via the proxy: 404 {"verdict":"unknown"}
curl -sI https://$SITE_HOST/ | head -1      # 200 from the ERP
```
Then in the UI: generate a single invoice, a bulk bundle, and run the tamper test.

## Operating notes
- Logs: `docker compose -f deploy/docker-compose.prod.yml logs -f worker`
- Reset all data: add `-v` to `down` (deletes Postgres and PDF volumes).
- The stress panel is public to anyone with the URL and can load the box. For a reviewer-only
  demo, enable the `basic_auth` block in `deploy/Caddyfile` and `docker compose restart caddy`.
- Numbers shown in the UI come from THIS VM; do not quote them as benchmarks (see docs/BENCHMARKS.md).
