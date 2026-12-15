FROM node:22-bookworm-slim

ARG BRIDGE_VERSION=1.0.2

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    BRIDGE_VERSION=${BRIDGE_VERSION} \
    BRIDGE_REQUIRE_TOKEN=1 \
    HOST=0.0.0.0 \
    PORT=8787 \
    PYTHON_BIN=/opt/tvbox-python/bin/python \
    JAR_CACHE_DIR=/data/jars \
    COMPANION_HOME=/data

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      openjdk-17-jre-headless \
      ca-certificates \
      tini \
      python3 \
      python3-venv \
 && rm -rf /var/lib/apt/lists/* \
 && java -version 2>&1 | head -n 1

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY python/requirements.txt ./python/requirements.txt
RUN python3 -m venv /opt/tvbox-python \
 && /opt/tvbox-python/bin/pip install --no-cache-dir -r python/requirements.txt \
 && node --version \
 && npm --version \
 && /opt/tvbox-python/bin/python -c "import sys, requests, lxml.etree, bs4, Crypto, httpx, pyquery; print(sys.version)"

COPY server.js ./
COPY lib ./lib
COPY python ./python
COPY public ./public

# companion/dist (38MB jar + deps) 不在 git 里，直接从原版镜像取
COPY --from=mtvdkr/tvbox-bridge:1.0.2 /app/companion/dist ./companion/dist

RUN mkdir -p /data/jars && chown -R node:node /data

VOLUME /data
USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD node -e "const token=String(process.env.BRIDGE_TOKENS||process.env.BRIDGE_TOKEN||'').split(',').map(t=>t.trim()).find(Boolean);if(!token)process.exit(1);fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health',{headers:{Authorization:'Bearer '+token}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]
