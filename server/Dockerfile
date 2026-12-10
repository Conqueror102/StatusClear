# StatusClear HD+ server. ffmpeg/ffprobe are needed to check clips and make thumbnails.
FROM node:24-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src ./src
# Run as the image's unprivileged "node" user: ffmpeg/ffprobe read uploaded files.
# ./auth holds the WhatsApp login when there is no DATABASE_URL (local runs only).
RUN mkdir -p auth && chown node:node auth
USER node
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "src/index.js"]
