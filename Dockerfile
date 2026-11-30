FROM node:22-slim
WORKDIR /app
COPY package.json ./
RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*
RUN npm install --omit=dev --legacy-peer-deps
COPY index.js ./
CMD ["node", "index.js"]
