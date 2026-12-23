# Build stage
FROM node:22-alpine AS builder

RUN apk add --no-cache openssl

WORKDIR /app

# Copy package files
COPY package*.json ./
COPY prisma ./prisma/

# Install dependencies
RUN npm ci --include=dev && \
    npm cache clean --force

# Generate Prisma Client
RUN npx --no-install prisma generate --schema prisma/schema.postgres.prisma

# Copy source code
COPY . .

# Build TypeScript
RUN npm run build && npm prune --omit=dev --ignore-scripts

# Production stage
FROM alpine:3.25 AS production

WORKDIR /app

# Install dumb-init for proper signal handling
RUN apk upgrade --no-cache && apk add --no-cache dumb-init openssl libstdc++
# Runtime uses node and the local Prisma binary, not npm or npx.
COPY --from=builder /usr/local/bin/node /usr/local/bin/node

# Create non-root user
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001

# Copy built files and dependencies from builder
COPY --from=builder --chown=nodejs:nodejs /app/dist ./dist
COPY --from=builder --chown=nodejs:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=nodejs:nodejs /app/prisma ./prisma
COPY --from=builder --chown=nodejs:nodejs /app/package*.json ./

# Entrypoint script (db bootstrap + start)
COPY --chown=nodejs:nodejs docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh

# Create uploads directory
RUN mkdir -p /app/uploads && chown -R nodejs:nodejs /app/uploads

# Switch to non-root user
USER nodejs

# Expose port
EXPOSE 5000

# Health check
HEALTHCHECK --interval=30s --timeout=3s --start-period=40s --retries=3 \
    CMD node -e "require('http').get('http://localhost:5000/health', (r) => process.exit(r.statusCode === 200 ? 0 : 1))"

# Use dumb-init to handle signals properly
ENTRYPOINT ["dumb-init", "--"]

# Start application
CMD ["./docker-entrypoint.sh"]
