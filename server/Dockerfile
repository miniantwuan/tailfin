FROM node:24-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data
# ffmpeg: repackages MKV files into MP4 for iPhone downloads (off unless REMUX_PUBLIC_URL is set).
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
# The owner's genre corrections, read at start from next to dist/.
COPY genre-corrections.json ./
VOLUME /data
EXPOSE 8787
CMD ["npm", "start"]
