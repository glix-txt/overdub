# Build the site, then ship only dist/ + the small Node server (no ML packages at runtime).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
# This image runs its own relay, so build the WebSocket transport instead of peer-to-peer.
ENV VITE_TRANSPORT=relay
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production TRUST_PROXY=1 PORT=8080
RUN npm install --no-save --ignore-scripts ws@8 && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY server ./server
USER node
EXPOSE 8080
CMD ["node", "server/serve.mjs"]
