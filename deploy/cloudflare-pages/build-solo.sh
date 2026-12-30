#!/usr/bin/env bash
# Build SOLO pra Cloudflare Pages: cliente estático, sem servidor de jogo.
# Uso: DOMAIN=conquista-continental.pages.dev ./deploy/cloudflare-pages/build-solo.sh
# Não publica nada: só gera static/ pronto pro upload (wrangler pages deploy).
set -euo pipefail
cd "$(dirname "$0")/../.."

DOMAIN="${DOMAIN:-conquista-continental.pages.dev}"
export GAME_ENV=prod
export DOMAIN
# Chave de teste pública do Turnstile (sempre passa). Solo não usa anti-robô;
# trocar pela chave real só quando houver conta/domínio próprio.
export TURNSTILE_SITE_KEY="${TURNSTILE_SITE_KEY:-1x00000000000000000000AA}"
export GIT_COMMIT="${GIT_COMMIT:-$(git rev-parse --short HEAD 2>/dev/null || echo SOLO)}"

echo "== build de produção =="
npm run build-prod

echo "== renderizando index.html estático (sem servidor) =="
npx tsx src/server/RenderStaticIndex.ts --environment-only > static/index.html.rendered
mv static/index.html.rendered static/index.html
if grep -q "<%" static/index.html; then
  echo "ERRO: sobrou placeholder EJS no index.html" >&2
  exit 1
fi

echo "== removendo arquivos acima de 25 MiB (limite do Pages) =="
# Hoje é só o mapa world10000 (48 MB). Ele sai do pacote solo; os demais
# mapas ficam. Pra incluí-lo, servir via R2/CDN_BASE (ver README).
find static -type f -size +25M -print -delete

echo "== headers/redirects do Pages =="
cp deploy/cloudflare-pages/_headers static/_headers
cp deploy/cloudflare-pages/_redirects static/_redirects

echo "== resultado =="
du -sh static
echo "arquivos: $(find static -type f | wc -l)"
echo "maior arquivo: $(find static -type f -exec du -h {} + | sort -rh | head -1)"
echo "Pronto. Publicar (só com aprovação): npx wrangler pages deploy static --project-name conquista-continental"
