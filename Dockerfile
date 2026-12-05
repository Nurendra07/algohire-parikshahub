# One image for every Node component (services, workers, simulators, runner,
# tests). Compose picks what to run with `command:`. One build, many roles,
# and each role still scales and restarts on its own.
FROM node:22-alpine
ENV NODE_ENV=production NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app
RUN chown node:node /app
USER node
COPY --chown=node:node . .
RUN --mount=type=cache,target=/home/node/.npm,uid=1000,gid=1000 npm ci --include=dev --no-audit --no-fund
# The web UI (React + Vite) is built into web/dist and served by the gateway.
RUN npm run build -w web
CMD ["node", "-e", "console.log('set a command in compose.yml')"]
