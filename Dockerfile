FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*
RUN npm ci --omit=dev --legacy-peer-deps
COPY index.js stt-fallbacks.js ./
CMD ["node", "index.js"]
