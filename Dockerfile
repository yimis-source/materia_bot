# Official image: Chromium + xvfb already installed (version must match package.json).
FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY bot.mjs solver.mjs config.json ./
ENV TZ=America/Bogota
# Visible (non-headless) browser on a virtual screen: the university firewall blocks headless.
CMD ["xvfb-run", "-a", "node", "bot.mjs"]
