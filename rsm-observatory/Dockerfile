FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY . .

# Enforce SHA-256 integrity of all 28 vendored canonical RSM L0/L1 files at build time
RUN node scripts/verify-vendor.mjs

RUN useradd -m -u 1001 rsmobs && chown -R rsmobs:rsmobs /app
USER rsmobs

ENV NODE_ENV=production \
    PORT=8090

EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8090/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.js"]
