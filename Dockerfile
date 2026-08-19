FROM node:22-alpine

WORKDIR /app

# No dependencies to install — the app runs on the Node standard library.
COPY package.json ./
COPY src ./src
COPY scripts ./scripts

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

USER node
CMD ["node", "src/index.js"]
