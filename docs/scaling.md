# Scaling and recovery

Treat replica counts as starting values. Size for peak requests per second by operation, concurrent uploads, bytes transferred, password verification CPU and database writes. Registered account count alone cannot predict capacity.

## Local load results

The mixed workload ran for eight scheduled minutes per test on one Windows laptop (Core i7-12700H, Docker Desktop with 20 logical CPUs and about 2 GiB of VM memory). Five API replicas shared the same physical CPU behind Nginx. Each run used up to 352 client connections. Windows used the published loopback port and the Docker client used the internal network.

| Simulated sessions | Client | Successful requests/s in steady window | Request p95 | Login 503s | Cycles over 10 s | Files verified by count |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1,600 | Docker | 1,600 | 100 ms | 0 | 0 | 76,800 |
| 1,600 | Windows | 1,601 | 636 ms | 0 | 3,067 | 76,800 |
| 2,000 | Docker | 1,989 | 1,481 ms | 16 | 64,704 | 95,984 |
| 2,000 | Windows | 1,636 | 1,432 ms | 0 | 96,000 | 96,000 |

Every cycle scheduled a fresh login, seven product reads, one database write and one 128 KiB PDF upload. All attempted uploads succeeded. The 16 Docker login failures stopped those cycles before upload. The password queue reached its 1.5-second deadline in each of those cases. The Windows run at 2,000 sessions took 592 seconds including the backlog. Only the 1,600-session Docker run in this set passed both the error and timing checks.

These measurements came from local runs before the disconnected-client cleanup change. That change received focused tests. GitHub Actions does not run this sustained benchmark. The disposable stack raised per-IP quotas, used local file storage and omitted external malware scanning. Production capacity depends on independent compute, database and storage headroom, traffic patterns and scaling response time. Validate those limits in staging before committing to a traffic target.

## Local checks

From the repository root, run `node scripts/test-load-balancer.mjs` and then `node scripts/test-scaling.mjs` with Docker Compose. Both create disposable stacks. The second exercises Redis Cluster routing, a real PostgreSQL standby, fallback to the primary and concurrent quote processing with a test mail transport. Neither models a multi-zone outage. Run backend Jest tests against a separate migrated SQLite file.

### Sustained mixed traffic

For a low-load check, run `npm test -- --runInBand tests/password-work.test.ts tests/session-policy.test.ts tests/web-policy.test.ts` from the backend directory with an isolated test configuration. These tests check queue and authentication behavior without measuring traffic capacity.

Monitor `password_queue_waiting` per replica and changes in `password_queue_cancelled_total`, `password_queue_full_total` and `password_queue_expired_total`. A disconnected client releases its queued slot immediately. A running verification still consumes a worker until completion. Compare verification time with queue wait time before increasing concurrency. For sustained CPU saturation, add capacity on independent hosts and verify database and Redis headroom before raising the autoscaling ceiling. Keep a bounded queue and the overload response even with autoscaling.

Run from the repository root with Docker Compose and the backend dependencies installed. The 480-second run stores about 9.4 GiB (1,600 sessions) or 11.7 GiB (2,000 sessions) of PDF data plus database files, images, logs and temporary files. Check free space on the Docker host first. The script creates an isolated stack on a random loopback port and removes its volumes on exit.

| Command | Path through Nginx |
| --- | --- |
| `node scripts/test-soak.mjs 480 352 host 3` | Host through the published Docker port |
| `node scripts/test-soak.mjs 480 352 docker 3` | Driver container through private Compose DNS |
| `node scripts/test-soak.mjs 480 352 host 4` | Host with one extra API replica |

The arguments are scheduled duration in seconds (30–600, multiples of ten), maximum driver connections (128–352), driver location, API replica count (3, 4, 5 or 6) and logical sessions (1600 or 2000). Defaults are 120, 352, host, 4 and 1600. Run one stack at a time. The Docker driver uses the backend image and a read-only mount of the workload module. Its synthetic credential is sent via standard input. It bypasses the published host port while exercising the same Nginx routes. That result only measures the private path.

For 2,000 sessions with five replicas, run `node scripts/test-soak.mjs 480 352 host 5 2000` and then `node scripts/test-soak.mjs 480 352 docker 5 2000`. Keep the same socket budget for comparisons. Each ten-second cycle uses a fresh synthetic account, one bcrypt login, seven public product reads, one category creation and one 128 KiB PDF upload. This keeps the login workload independent of existing sessions. There are no automatic retries or deadline resets. An incomplete or late cycle, failed request or inconsistent database or file count fails the test. The final cycle can finish after the scheduled duration.

The 30-second windows record cumulative errors and late cycles, completed requests per second during the interval, socket assignment wait and time from assignment to response. The first interval includes ramp-up. The final JSON includes the entire run, the steady rate after the first ten seconds through the scheduled end and the average rate including ramp-up and drain. Time after socket assignment includes transport and proxy overhead. Compare multiple runs and account for generator queueing before attributing delays to server code.

Only the disposable benchmark raises per-IP quotas to simulate many clients from one address. The synthetic fixture uses local storage and no external malware scanner. Keep normal security settings in deployments and run the separate authorization and rate-limit checks above. Deployment capacity requires testing with realistic storage, scanning, cache misses and geographically distributed clients.

## Runtime controls

Nginx balances /api/v1/auth/login by outstanding logins per replica. A busy login response (503) does not remove a replica from this pool. Compare password_queue_full_total and password_queue_expired_total on the private metrics endpoint to distinguish immediate saturation from queue timeouts. Increasing replicas on a CPU-bound host may still leave cycles late. Check the socket wait and schedule lag as well as response times.

Nginx tracks concurrent requests to `/api/v1/upload/` separately from the main API. Each edge routes uploads to a backend with the fewest active uploads. The edge caps this pool at 32 active upstream connections per backend, matching the default 16 active and 16 waiting slots. The process-wide gates still apply across all edges. Keep the route prefix, body size limit and per-client limits aligned with the main API when changing the Nginx configuration. Never replay a sent upload automatically.

The edge buffers small multipart bodies with a 144 KiB request buffer. The upload location has a shared 256-connection ceiling per virtual server in addition to the IP limit. Allow headroom for buffer allocation, connection overhead and temporary storage for larger uploads. The 6 MiB body limit still applies.

* Each process accepts up to 128 concurrent API requests by default. The global limit includes waiting requests. The upload router admits 16 active requests by default and queues at most one more batch (capped at 16) for up to one second after rate limiting and authentication, before Multer reads file data. Set `API_MAX_INFLIGHT` and `UPLOAD_MAX_INFLIGHT` within measured CPU, memory and connection budgets. A full queue or expired wait returns 503 with Retry-After. Respect 429 and 503, use backoff with jitter for safe reads and avoid automatically replaying writes.
* Compare per-pod deltas of `upload_queued_total`, `upload_capacity_rejected_total` and `upload_queue_expired_total`. The last counter is a subset of rejections. Sustained rejections merit checking CPU contention with login processing, storage latency and traffic distribution before adding replicas.
* Compose sets `API_UV_THREADPOOL_SIZE` to 6 by default for each backend. Native bcrypt and asynchronous file operations compete for these workers. A process admits up to `max(1, UV_THREADPOOL_SIZE - 1)` password operations at a time, including hash creation. This leaves room for I/O when the pool is large enough. At most 64 more operations may wait in arrival order for up to 1.5 seconds. Excess and expired requests fail with HTTP 503. Password verification, cost factors, IP limits and 2FA still apply. Recreate API containers after changes. Measure p95 latency and completed user cycles under a representative mix. A larger pool can increase CPU contention. For Kubernetes, tune `UV_THREADPOOL_SIZE` separately against actual pod CPU limits.
* Compare load tests under the same power source and thermal conditions. A run at 1,600 sessions requests 160 password checks per second when steady, in addition to all other work. On a laptop, record whether the power adapter is connected. Test results on mains power may not hold on battery. The test prints aggregate API and password timings for all replicas after the run. The password peak includes waiting requests and is the highest single-replica peak.
* Set `REDIS_URL` to a private Redis instance. For a cluster set `REDIS_CLUSTER=true` and ensure every advertised node is reachable. Reserve memory for rate limits, use noeviction and alert on memory pressure and rejected writes. Provide replicas for each shard. Check readiness after losing a node. The Compose default uses one Redis instance.
* Shared public catalog entries expire after `CATALOG_TTL_SECONDS` (default 15, range 1–60, zero disables caching). Creating a standalone brand or category rotates only its list revision. Product mutations, nested product writes, edits and deletions rotate all revisions because product responses embed brand and category data. A missed invalidation can leave cached data until expiry. Concurrent identical reads share a loader per process. Responses over 256 KiB bypass storage. Product list offsets above 100,000 are rejected. Use filtered queries for deep catalogs.
* For mixed workloads, compare the generator's socket wait and scheduling delay with the time after socket assignment. Track the delta of `api_duration_seconds_total` divided by the delta of `api_requests_total` for mean API processing time. Use the equivalent ratio of `password_check_seconds_total` and `password_checks_total` for mean password verification time, including worker queueing. These counters contain no account identifiers. Monitor cache hits and misses during writes and test a cold catalog separately. A successful response can still miss the user's deadline.
* Optionally give `CATALOG_DATABASE_URL` read-only access to a standby for product lists. Account for replication lag plus cache lifetime. Leave it unset for primary reads. Set short connection and query timeouts and explicit pool limits on both URLs. A read failure retries on the primary and pauses standby use for 15 seconds. Reserve primary capacity for failover.
* For each database budget the sum of maximum replicas including rolling surge multiplied by pool size for each client, plus maintenance and recovery headroom. Use a compatible pooler if needed. Measure slow queries and lock waits before partitioning. A shard design requires a routing key and a strategy for uniqueness and cross-shard transactions.

## Quote delivery

Apply the new schema before enabling the outbox. Set SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, EMAIL_FROM and ADMIN_EMAIL in a private environment. Start `docker compose --profile mail up --build -d --wait` with the project's environment file, then enable `QUOTE_OUTBOX=true` and recreate the API with that profile. With the flag off, delivery remains inline.

Each quote and its recipient jobs commit together. Workers run `node dist/quote-worker.js`. Monitor the age of the oldest due job and failed job count. Claims expire after 90 seconds. Six unsuccessful sends mark a job failed. Inspect the provider's delivery log before requeuing a failed job. A crash after SMTP acceptance can cause duplicate delivery. To roll back, disable new enqueueing first and let workers drain existing jobs before stopping them.

## Kubernetes rollout prerequisites

1. Render with `kubectl kustomize deploy/k8s`. Replace registry.invalid images with pinned builds. Use a dedicated namespace, network policy enforcement, metrics server, redundant nodes across zones and a TCP load balancer preserving source addresses. The edge terminates TLS using the esw-tls secret. Check the cluster DNS suffix and client IP forwarding.
2. Back up PostgreSQL and test a restore. Review the difference between the deployed schema and `backend/prisma/schema.postgres.prisma`. Apply additive changes once before rollout, building large indexes concurrently. SQLite migrations are separate. Keep automatic schema push disabled on pods. Configure managed primary failover and continuous WAL backup, then rehearse restoration against agreed recovery targets.
3. Supply esw-api with DATABASE_URL, REDIS_URL, JWT_SECRET, JWT_REFRESH_SECRET, COOKIE_SECRET, TWO_FACTOR_ENCRYPTION_KEY, CORS_ORIGIN and the application's storage and scanning settings. Configure private object storage with S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY. Verify a working malware scan provider before enabling uploads. Cache only public versioned assets at a CDN. Keep credentials and private files out of the CDN.
4. Supply esw-worker with its own database and SMTP credentials and independent random values for the four keys required by the shared production configuration. Start workers before API traffic. Check delivery to a test mailbox.
5. Verify TLS, readiness, termination and DNS updates during rolling changes. API autoscaling spans 3–12 pods and edge autoscaling 2–6. Two mail workers run separately. Check node capacity and adjust these limits after staging tests. CPU scaling can lag sudden spikes.
6. Scrape private port 9090 at /metrics from the monitoring namespace. Track api_in_flight, api_rejected_total, api_failures_total and catalog_cache_hits_total versus catalog_cache_misses_total. Measure p95 and p99 separately at the edge. Alert on sustained saturation, error rate, database pool exhaustion, replica lag and queue backlog.
7. Before increasing traffic, test realistic read, login, upload and write mixes from multiple generators with normal quotas. Compare scheduled and completed work, latency and errors during spikes, sustained traffic and loss of a zone. Roll back to the previous image if latency or errors exceed the agreed budget. Preserve pending jobs and the additive schema.
