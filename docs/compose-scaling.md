# Scaling the Compose deployment

Nginx serves the built frontend and proxies same-origin API and upload requests to the least busy API replica. Docker DNS refreshes every two seconds. Connection failures and selected gateway errors allow up to two retries. Nginx does not retry a POST after sending it upstream. An interrupted write can still have an unknown outcome.

## Running locally

Copy the missing settings from `.env.docker.example` into the root `.env`. Keep existing database credentials and provision independent random secrets. All replicas must use the same persistent 2FA key. Migrate legacy enrollments before switching keys. Use URL-safe database passwords for the Compose connection string.

Run from the repository root with Docker Compose v2 or newer.

```sh
docker compose up -d --build --wait
docker compose ps
docker compose up -d --no-deps --scale backend=5 backend
```

Set `API_REPLICAS` to persist a replica count on later starts. The default is four. Allow CPU and memory for each replica. See the [mixed load test](scaling.md#sustained-mixed-traffic) to compare three and four on your hardware. Only Nginx publishes a port. Use `HTTP_BIND=127.0.0.1:8080` and `CORS_ORIGIN=http://localhost:8080` for loopback development. The default binding is port 80. Serve over HTTPS for production cookies. With another proxy in front, configure trusted proxy addresses and scheme forwarding explicitly before rollout. The current edge uses the direct peer IP and scheme and overwrites forwarding headers.

The one-shot schema service runs Prisma db push once per stack startup when enabled. Set `RUN_DB_PUSH_ON_START=false` on a managed database and apply reviewed schema changes separately. Back up existing data before any upgrade. Keep the existing volume prefix when upgrading. Check for old containers using the same volumes before starting.

## Capacity and verification

Run `node scripts/test-load-balancer.mjs` to create an isolated Compose project on a random loopback port. The test checks static reads, real category queries, replica loss and recovery, and the shared rate limit. It removes its own containers and volumes afterward.

Start the database connection budget at `API_REPLICAS × DB_POOL_SIZE` (20 by default), plus headroom for migrations, operations and other clients. Nginx caps regular API connections at 128 and upload connections at 32 per replica. The application caps their combined active and waiting requests at 128 by default. Tune this and the per-client burst limit against measured latency and error rates. The application still enforces its own shared Redis quotas. Monitor 429 and 5xx responses, pool waits, CPU and p95/p99 latency before scaling.

The edge health endpoint is `/health`. Container readiness uses the internal backend `/ready`. Nginx uses passive failure detection. Compose health status alone does not remove a running replica from DNS.

This is a single-host configuration. Host or edge loss, a PostgreSQL or Redis outage, or loss of the shared upload volume can still interrupt service. Multi-host operation needs redundant ingress, shared object storage, database and Redis failover, and capacity tests with representative data. Serve static assets through a CDN for larger deployments.
