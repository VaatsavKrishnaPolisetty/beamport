FROM node:20-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src

ENV NODE_ENV=production
USER node
EXPOSE 4000

# Render, Koyeb, and other hosts inject PORT. The process reads it at startup.
CMD ["node", "src/index.js"]
