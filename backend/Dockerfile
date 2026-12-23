# Backend image: API, worker and mock gateways share it; compose picks the command.
FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
# Run as the unprivileged user that ships with the node image; the code stays root-owned and read-only.
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
