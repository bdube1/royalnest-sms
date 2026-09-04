FROM node:22-alpine

WORKDIR /app

# Install dependencies first (separate layer, only rebuilds when
# package.json actually changes - keeps rebuilds fast). npm ci uses
# the exact locked versions from package-lock.json, not just
# "whatever satisfies the version range" - safer for production.
COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# Uploaded documents live outside the image itself, in a mounted
# volume (see docker-compose.yml) so they survive a container rebuild.
RUN mkdir -p /app/uploads

EXPOSE 3000

CMD ["node", "src/server.js"]
