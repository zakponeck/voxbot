FROM node:22-slim

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --legacy-peer-deps
COPY index.js ./

CMD ["node", "index.js"]
