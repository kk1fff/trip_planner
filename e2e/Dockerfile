# Test runner: Playwright + pinned Chromium on a pinned OS, so screenshots are identical everywhere.
# NOTE: never name the app host "app"/"dev" - Chromium HSTS-preloads those TLDs and forces https.
# Keep the tag in lock-step with @playwright/test in package.json.
FROM mcr.microsoft.com/playwright:v1.65.2-noble
WORKDIR /work
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json playwright.config.ts ./
COPY tests ./tests
ENV CI=1
CMD ["npx", "playwright", "test"]
