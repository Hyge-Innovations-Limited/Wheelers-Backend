# Moving Wheelers to a new server

Everything on the old AWS box, moved to a new Ubuntu 24.04 machine, with the database from the backup.
The domain stays the same (app., mcp., turn.wheelersng.com), so WhatsApp, the apps and the ride page need no change.
Downtime: about 30 to 60 minutes, while the last backup is restored and DNS moves.

## What the new machine needs

- Ubuntu 24.04, at least 4 vCPU and 8 GB RAM (16 GB is comfortable: the gateway, face check, Kafka, Postgres and the
  router all run on it), 80 GB disk.
- One fixed public IP.
- Ports open to the internet: 22 (ssh), 80 and 443 (Caddy), 3478 udp and tcp, 5349 tcp (TURN), 49152 to 65535 udp
  (call audio). Nothing else: Postgres, Redis, Kafka and the router stay on 127.0.0.1.

## What must be carried over (lose these and money or wallets are lost)

| File on the old server | Why |
|---|---|
| `~/Wheelers-Backend/.env` | every key: Paystack, WhatsApp, TomTom, R2, BACKUP_R2_*, JWT_SECRET, TURN_SHARED_SECRET, **STELLAR_MASTER_SEED**, **STELLAR_MAINNET_SEED** (if set) |
| `~/Wheelers-Backend/.env.compose` | Postgres and Redis passwords |
| `/etc/caddy/Caddyfile` | app. → 3001, mcp. → 3020, turn. (certificate only) |
| `/etc/turnserver.conf`, `/etc/coturn/secret`, `/etc/cron.daily/coturn-cert` | the call relay |
| `crontab -l` (ubuntu) | the 3am backup |

The Stellar seeds are the wallets: on 24 Oct 2026 the testnet seed was lost with the GCP disk and every wallet had to be
opened again. Copy `.env` server to server, never through chat or email.

Driver papers, KYC and face photos are in R2 (`wheelers-storage`), not on the server: nothing to move.

## 1. On the old server: everything into one file

```bash
set +H && cd ~ && sudo tar czf ~/move.tgz -C / home/ubuntu/Wheelers-Backend/.env home/ubuntu/Wheelers-Backend/.env.compose etc/caddy/Caddyfile etc/turnserver.conf etc/coturn/secret etc/cron.daily/coturn-cert && crontab -l > ~/crontab.txt && sudo chown ubuntu ~/move.tgz && ls -l ~/move.tgz ~/crontab.txt && node -v
```

Write down the `node -v` it prints: the new server gets the same.

## 2. From the laptop: old server to new, straight through (nothing kept on the laptop)

Set the two addresses once in this terminal (the old one is 16.192.138.30), then copy:

```bash
set +H && OLD=16.192.138.30 && NEW=203.0.113.10 && scp -3 ubuntu@$OLD:~/move.tgz ubuntu@$OLD:~/crontab.txt ubuntu@$NEW:~/
```

`203.0.113.10` is only an example: put the new server's IP there before running it. Use `-i` with your key files if your
ssh config does not already have them.

## 3. On the new server: install

```bash
set +H && sudo apt-get update && sudo apt-get install -y git curl ca-certificates osmium-tool coturn debian-keyring debian-archive-keyring apt-transport-https && curl -fsSL https://get.docker.com | sudo sh && sudo usermod -aG docker ubuntu && curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs && sudo npm install -g pm2 && curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg && curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list && sudo apt-get update && sudo apt-get install -y caddy
```

If the old server's `node -v` was not 22, change `setup_22.x` to its major version. Log out and back in once (docker group).

## 4. On the new server: the code and the files

```bash
set +H && cd ~ && git clone https://github.com/Hyge-Innovations-Limited/Wheelers-Backend.git && cd ~/Wheelers-Backend && git checkout rider-app && sudo tar xzf ~/move.tgz -C / && sudo chown ubuntu:ubuntu ~/Wheelers-Backend/.env ~/Wheelers-Backend/.env.compose && crontab ~/crontab.txt && npm ci && npm run infra:up && npm run infra:ps
```

(If the clone asks for a login, use the same GitHub access as the old server.)

## 5. Stop the old server, take the last backup

Nothing must be written to the old database after this backup. On the **old** server:

```bash
set +H && cd ~/Wheelers-Backend && pm2 stop all && npm run db:backup && npm run db:backup:list | tail -3
```

Note the newest key it lists (`daily/wheelers-2026-…​.dump`).

## 6. On the new server: restore it

Put the key from step 5 in `KEY`, then:

```bash
set +H && cd ~/Wheelers-Backend && KEY=daily/wheelers-2026-12-16T0300Z.dump && npm run db:backup -- --fetch $KEY && F=$(ls -t ~/backups/fetched/*.dump | head -1) && docker cp "$F" infra-postgres-1:/tmp/restore.dump && docker exec infra-postgres-1 sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists --no-owner /tmp/restore.dump' ; docker exec infra-postgres-1 sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "select count(*) as users from \"User\";"'
```

The key above is an example: use the one step 5 printed. `pg_restore` may print a few "does not exist" notes on a fresh
database; the user count at the end is what matters (compare it with the old server's).

## 7. On the new server: build and start

```bash
set +H && cd ~/Wheelers-Backend && npm run db:generate && npm run db:migrate:deploy && npm run build && npm run osrm:build && npm run osrm:start && npm run pm2:start && pm2 save && sudo env PATH=$PATH pm2 startup systemd -u ubuntu --hp /home/ubuntu && curl -s localhost:3001/health
```

## 8. Point the domain at the new server

In the DNS (Cloudflare or wherever wheelersng.com is), change the A records of `app`, `mcp` and `turn` to the new IP.
Then on the new server:

```bash
set +H && sudo systemctl restart caddy && sleep 60 && sudo /etc/cron.daily/coturn-cert && sudo systemctl enable --now coturn && sudo systemctl restart coturn && curl -sI https://app.wheelersng.com/health | head -1
```

`HTTP/2 200` means it is live. Then: a test ride on WhatsApp, a call in the app (TURN), and the admin Health page.

## 9. Afterwards

- Keep the old server **stopped, not deleted**, for 3 days, in case something was missed.
- Then terminate it and **release its Elastic IP** (AWS charges for an IP even when the server is off).
- Check the backup ran the next morning: `tail ~/backups/backup.log` on the new server.
