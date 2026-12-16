# tvbox-bridge

TVBox / CatVod 配置与 Spider 解析链路的 Web 桥接服务：读 TVBox 配置（JSON / Base64 / 多仓 urls），CMS(type 0/1) 站点直接 HTTP 拉取，Spider(type 3 / `csp_` / `.js`) 站点交给内置的 Java companion 服务（CatVod 运行时）解析，浏览器里浏览分类/列表/详情/搜索，播放地址经 `/api/stream` 代理。

本仓库是**自建维护版**：上游无公开 git 仓库，源码是从公开镜像 `mtvdkr/tvbox-bridge:1.0.2` 还原出来的快照（`companion/dist/*` 不在 git 里，`Dockerfile` 用 `COPY --from=mtvdkr/tvbox-bridge:1.0.2` 从原镜像取）。在此基础上做了内存优化与站点健康治理，镜像发布到 GHCR：`ghcr.io/zues0077/tvbox-bridge`。

## 相对原版的改动

### 1. 内存优化（2026-12-15）

原版容器常驻约 970 MB、峰值到过 2.7 GB，根因是聚合搜索时对全部 ~694 个站点一次性无界扇出。改动：

- `server.js`：companion JVM 参数 `-Xmx768m` → `-Xmx192m`，`MaxMetaspaceSize` 128m → 96m，并加 `-XX:MaxHeapFreeRatio=50 -XX:MinHeapFreeRatio=20` 让空闲堆回缩。
- `lib/search.js`：聚合搜索改走有界并发池 `SEARCH_CONCURRENCY`（默认 48）+ 单站超时 `SEARCH_SITE_TIMEOUT_MS`（默认 8000 ms）。
- `lib/python.js`：Python worker 池上限 `PY_MAX_WORKERS`（默认 12），worker 空闲回收周期 `PY_IDLE_MS`（默认 60000 ms，原 300000）。

### 1b. companion 空闲回收（2026-12-16）

JVM companion 一被拉起就常驻约 240 MB（heap 上限 192m + metaspace），哪怕之后几小时没有任何搜索/浏览调用也不退出。改动：

- `server.js`：所有对 companion 的调用（`companionCall` / `companionGet` / 直播代理整条流）都包一层使用计数 `beginCompanionUse` / `endCompanionUse`；计数归零后按 `COMPANION_IDLE_MS`（默认 **600000 ms = 10 分钟**，设 `0` 关闭）排期回收。
- 空闲到点后 `stopCompanion()` 杀掉 JVM，并清掉 `loadedSites` 里 Java 站点的缓存（载荷在 JVM 内存里，进程没了要重载）；Python worker 是独立进程，不受影响。下次调用 `startCompanion()` 会重新拉起（冷启动 + 首次加载站点约 5~15 s）。
- `stopCompanion()` 立即把 `port` 清零并标 `exited`，避免 kill 到 exit 事件之间到达的请求复用即将退出的端口；`startCompanion()` 不会复用已退出进程的 `ready`。

### 2. 站点健康标记（2026-12-16）

`lib/site-health.js`（`SiteHealthStore`，持久化到 `${COMPANION_HOME}/site-health.json`）：

- 聚合搜索失败 / 超时的站点进后台复测队列（`RETEST_CONCURRENCY` 默认 12、`RETEST_SITE_TIMEOUT_MS` 默认 12 s、`RETEST_TOTAL_TIMEOUT_MS` 默认 180 s、`RETEST_PASS_SIZE` 默认 120 一批）。
- 复测成功清掉记录、连续失败计数归零；失败则 `strikes+1`，**连续 3 次**（`SITE_HEALTH_STRIKES`）才标记 `disabled`。
- `disabled` 的站点在后续聚合搜索里跳过，但**配置原样保留**（不删 `config.json`），可手动恢复或单站复测。
- 接口：`GET /api/sites/health` 查看（含 `disabled` 列表、`strikesThreshold`、逐站 record），也支持 `POST` 手动操作 `{key, disabled:true|false}` / `{reset:true}` / `{resetAll:true}` / `{retest:[keys]}` / `{retestAll:true}`。

## 路由

| 路径 | 说明 |
|---|---|
| `/` | 内置管理/浏览页面（`public/`） |
| `/api/health` | 健康检查（容器 healthcheck 用 Bearer 打这里） |
| `/api/search`、`/api/search/aggregate` | 单站搜索 / 聚合搜索（受并发池与单站超时约束） |
| `/api/resolve`、`/api/play`、`/api/stream` | 解析播放地址、取流（`/api/stream?…` 代理转发） |
| `/api/home`、`/api/category`、`/api/detail`、`/api/action` | TVBox 配置首页、分类、详情、动作 |
| `/api/sites`、`/api/sites/health`、`/api/site/load` | 站点列表、站点健康、加载配置 |
| `/api/lives`、`/api/live/proxy` | 直播列表与直播代理 |
| `/api/img` | 图片代理 |
| `/api/config`、`/api/status`、`/api/logs`、`/api/ui/events`、`/api/ui/input` | 配置读写、状态、日志、SSE 事件、模拟输入 |
| `/api/credentials/bili`、`/api/credentials/netdisk` | B站 / 网盘凭据 |
| `/debug`、`/vendor/mpegts.js` | 调试页、前端播放器依赖 |
| `/local/jar/*`、`/local/js/*`、`/local/python/*`、`/proxy`、`/spider/*` | companion jar/JS/Python 静态资源、通用代理、Spider 调用 |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | 源码运行 `127.0.0.1`，镜像 `0.0.0.0` | 监听地址 |
| `BRIDGE_TOKEN` | 空 | 对外访问令牌（Bearer） |
| `BRIDGE_TOKENS` | 空 | 多个令牌，逗号分隔（优先于 `BRIDGE_TOKEN`） |
| `BRIDGE_REQUIRE_TOKEN` | 镜像内 `1` | `1` 或处在 Docker（`/.dockerenv`）时强制鉴权，未配置令牌则拒绝外部访问 |
| `BRIDGE_VERSION` | 镜像构建参数 `1.0.2` | 版本号 |
| `COMPANION_HOME` | `./companion`（镜像 `/data`） | 运行时数据目录：`credentials.json`、`config.json`、`site-health.json`、`scripts/`、`python/` |
| `JAR_CACHE_DIR` | `./companion/jars`（镜像 `/data/jars`） | jar 缓存目录 |
| `PUBLIC_BASE_URL` | 空 | 生成对外绝对地址（`/api/img`、`/api/stream` 等）用的基地址，留空则按请求头推断 |
| `PYTHON_BIN` | 系统 python | Python 解释器路径（镜像 `/opt/tvbox-python/bin/python`） |
| `PY_MAX_WORKERS` | `12` | Python worker 池上限 |
| `PY_IDLE_MS` | `60000` | Python worker 空闲回收 |
| `COMPANION_IDLE_MS` | `600000` | companion JVM 空闲多久后回收（`0` 关闭） |
| `SEARCH_CONCURRENCY` | `48` | 聚合搜索并发 |
| `SEARCH_SITE_TIMEOUT_MS` | `8000` | 聚合搜索单站超时 |
| `RETEST_CONCURRENCY` | `12` | 站点复测并发 |
| `RETEST_SITE_TIMEOUT_MS` | `12000` | 复测单站超时 |
| `RETEST_TOTAL_TIMEOUT_MS` | `180000` | 复测总预算 |
| `RETEST_PASS_SIZE` | `120` | 复测分批大小 |
| `RETEST_COMPANION_TIMEOUT_MS` | `90000` | 复测走 companion（Java）站点时的超时 |
| `SITE_HEALTH_STRIKES` | `3` | 连续失败多少次标记 disabled |
| `HTTP_PROXY` / `HTTPS_PROXY`（及小写） | 空 | 出站代理 |

## 部署

```bash
docker run -d --name tvbox-bridge --restart unless-stopped \
  -p 8787:8787 \
  -e BRIDGE_TOKEN='<你的令牌>' \
  -v /vol1/1000/docker/tvbox-bridge/data:/data \
  ghcr.io/zues0077/tvbox-bridge:latest
```

- 镜像基于 `node:22-bookworm-slim`，装 `openjdk-17-jre-headless`（跑 companion jar）与 `python3-venv`（`/opt/tvbox-python`，含 requests / lxml / bs4 / pycryptodome / httpx / pyquery），以 `node` 用户运行，数据卷 `/data`。
- 数据卷目录需对容器内用户（uid 1000）可写，如挂宿主机目录请先 `chown -R 1000:1000 <目录>`。
- 健康检查：`GET /api/health` 带 `Authorization: Bearer <BRIDGE_TOKENS 或 BRIDGE_TOKEN 中的第一个>`。
- 自建镜像工作流：`.github/workflows/docker-image.yml`（push main 或手动触发），推 `ghcr.io/zues0077/tvbox-bridge:latest` 与 `:v1.0.2-mem`；`Dockerfile` 里 `COPY --from=mtvdkr/tvbox-bridge:1.0.2` 需要构建环境能拉 Docker Hub 原镜像。

## 目录结构

```
server.js             HTTP 服务主体（路由、鉴权、companion 管理、聚合与复测）
lib/search.js         搜索与聚合搜索（SEARCH_CONCURRENCY / SEARCH_SITE_TIMEOUT_MS）
lib/site-health.js    站点健康记录（strikes、disabled、原子写）
lib/python.js         Python worker 池（PY_MAX_WORKERS / PY_IDLE_MS）
lib/bili.js、lib/cms.js、lib/config-store.js、lib/credentials.js、lib/drpy.js、
lib/live.js、lib/live-proxy.js、lib/catalogue.js、lib/shared-task.js
python/               Python 爬虫运行器（worker.py、base/spider.py、requirements.txt）
public/               内置前端页面（index.html、js/app.js、js/live-playlist.js、css、vendor/hls.min.js）
Dockerfile            运行时镜像（companion/dist 取自原版镜像）
README.md             本文档
```

## 说明

- `companion/dist`（约 38 MB 的 jar 与依赖）不入 git，镜像构建时从原镜像拷入；本地直接 `node server.js` 运行需自行准备 `companion/dist`。
- 上游镜像 `mtvdkr/tvbox-bridge:1.0.2` 为该项目的基线，本仓库所有改动都在上面「相对原版的改动」两节里列出。
