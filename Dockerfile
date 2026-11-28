# ---- build ---------------------------------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime: poppler (pdftotext/pdftoppm) + tesseract (OCR) ---------------------------------------
FROM node:22-bookworm-slim AS runtime
# Extra OCR languages: add e.g. "tesseract-ocr-deu" here (or via the OCR_PACKAGES build arg), then set OCR_LANGUAGES=eng+deu
ARG OCR_PACKAGES="tesseract-ocr-eng tesseract-ocr-ces"
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr ${OCR_PACKAGES} tini \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server.js"]
