# Backend image: API, worker and mock gateways share it; compose picks the command.
# Stage 1 installs production dependencies; the runtime stage carries no npm (its bundled packages were the scanner's findings) and gets the latest OS fixes.
FROM node:26-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

FROM node:26-alpine
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn*
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Run as the unprivileged user that ships with the node image; the code stays root-owned and read-only.
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
