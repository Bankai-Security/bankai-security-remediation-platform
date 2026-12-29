#!/usr/bin/env bash
# Starts a backend image with the start command from Railway's settings, a Redis and made-up values, and waits for
# /healthz as Railway does. Usage: railway-start.sh IMAGE
set -euo pipefail
export MSYS_NO_PATHCONV=1
image=$1
name=bankai-railway-start-$$
trap 'docker rm -f "$name-api" "$name-redis" >/dev/null 2>&1; docker network rm "$name" >/dev/null' EXIT
docker network create "$name" >/dev/null
docker run -d --name "$name-redis" --network "$name" --network-alias redis redis:7.2.5-alpine >/dev/null
docker run -d --name "$name-api" --network "$name" \
  -e NODE_ENV=production -e APP_ENV=production -e SUPABASE_ENV=production -e PORT=4000 \
  -e SUPABASE_URL=https://example.supabase.co -e SUPABASE_ANON_KEY=x -e SUPABASE_SERVICE_ROLE_KEY=x -e ARCJET_KEY=x \
  -e TOKEN_ENC_KEY=CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk= -e FRONTEND_ORIGIN=http://localhost:5173 \
  -e GITHUB_OAUTH_CLIENT_ID=x -e GITHUB_OAUTH_CLIENT_SECRET=x -e AI_PROVIDER=gemini -e GEMINI_API_KEY=x \
  -e REDIS_URL=redis://redis:6379 -e KIDO_URL=http://kido.railway.internal:8080 -e KIDO_SERVICE_TOKEN=made-up-kido-token \
  "$image" node --input-type=module -e "await import('./dist/worker.js'); await import('./dist/server.js')" >/dev/null
for _ in $(seq 30); do
  if docker exec "$name-api" node -e "fetch('http://127.0.0.1:4000/healthz').then(async r=>{console.log(r.status, await r.text()); process.exit(r.ok?0:1)}).catch(()=>process.exit(1))" 2>/dev/null; then
    logs=$(docker logs "$name-api" 2>&1)
    grep -q "Bankai worker process starting" <<<"$logs" && grep -q "Bankai backend listening" <<<"$logs"
    echo "The worker and the API started."
    exit 0
  fi
  sleep 1
done
docker logs "$name-api" 2>&1 | tail -30
exit 1
