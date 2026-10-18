# Benchmark / runtime image. Node and Chrome versions are pinned: reproducibility is
# a design goal (see .claude/plan/04 C7). Puppeteer 24.1.0 downloads its matching
# Chrome for Testing at install time into PUPPETEER_CACHE_DIR.
FROM node:22.13.1-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates fonts-liberation fonts-noto-core \
      libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdbus-1-3 \
      libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 \
      libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
      libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/*

ENV PUPPETEER_CACHE_DIR=/app/.cache/puppeteer
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
COPY bench ./bench
COPY db ./db
COPY test ./test
COPY scripts ./scripts

CMD ["npx", "tsx", "bench/run.ts", "--help"]
