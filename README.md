# tvbox-bridge (self-built fork)

Source snapshot recovered from the public Docker image `mtvdkr/tvbox-bridge:1.0.2`
(upstream git repo is not public). `companion/dist/*` is not stored in git: the
Dockerfile copies it from the original image with `COPY --from=`.

Memory optimizations applied 2026-12-15 (container had been pinned at ~970 MB
with peaks of 2.7 GB, caused by unbounded fan-out over all ~694 sites in a
single aggregate search):

- `server.js`: companion JVM `-Xmx768m` -> `-Xmx192m`, `MaxMetaspaceSize` 128m -> 96m,
  added `-XX:MaxHeapFreeRatio=50 -XX:MinHeapFreeRatio=20` so an idle heap shrinks.
- `lib/search.js`: aggregate search runs through a bounded pool
  (`SEARCH_CONCURRENCY`, default 48) with a per-site timeout
  (`SEARCH_SITE_TIMEOUT_MS`, default 8000 ms) instead of firing one request for
  every site at once.
- `lib/python.js`: python worker pool capped at `PY_MAX_WORKERS` (default 12)
  and the worker idle-recycle timer is `PY_IDLE_MS` (default 60000 ms, was 300000).
