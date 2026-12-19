FROM node:22-slim

RUN mkdir -p /app && chown node:node /app
WORKDIR /app

USER node

COPY --chown=node:node package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY --chown=node:node server.mjs ./

ENV PORT=7860
EXPOSE 7860

CMD ["node", "server.mjs"]
