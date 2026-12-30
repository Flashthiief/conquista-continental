#!/usr/bin/env bash
# Atualiza o jogo na VM: pull, instala deps, build de produção, restart
# e healthcheck. Se o healthcheck falhar, volta pro commit anterior.
# Uso: sudo bash /opt/jogo/app/deploy/update.sh [--no-pull]
set -euo pipefail

APP_DIR=/opt/jogo/app
ENV_FILE=/etc/jogo/env
cd "$APP_DIR"

# shellcheck disable=SC1090
set -a; . "$ENV_FILE"; set +a
export HUSKY=0

PREV_COMMIT=$(sudo -u jogo git rev-parse HEAD)
if [ "${1:-}" != "--no-pull" ]; then
  sudo -u jogo git fetch --all --prune
  sudo -u jogo git pull --ff-only
fi
NEW_COMMIT=$(sudo -u jogo git rev-parse HEAD)
echo "commit: $PREV_COMMIT -> $NEW_COMMIT"

build_and_restart() {
  local commit="$1"
  sudo -u jogo env HUSKY=0 npm ci --ignore-scripts
  # DOMAIN no build: o cliente embute o domínio da API (api.<DOMAIN>).
  sudo -u jogo env HUSKY=0 DOMAIN="$DOMAIN" GIT_COMMIT="$commit" npm run build-prod
  # GIT_COMMIT do runtime precisa bater com o do build (join rejeita
  # cliente de outra versão).
  sed -i "s/^GIT_COMMIT=.*/GIT_COMMIT=$commit/" "$ENV_FILE"
  systemctl restart jogo-api jogo
}

healthcheck() {
  for _ in $(seq 1 30); do
    if curl -sf http://127.0.0.1:3000/api/health >/dev/null \
       && curl -sf http://127.0.0.1:8787/health >/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}

build_and_restart "$NEW_COMMIT"
if healthcheck; then
  echo "ok: $(curl -s http://127.0.0.1:3000/api/health)"
  # Unidades/Caddy podem ter mudado no repo; sincroniza sem reiniciar à toa.
  cp deploy/jogo.service deploy/jogo-api.service /etc/systemd/system/
  cp deploy/Caddyfile /etc/caddy/Caddyfile
  systemctl daemon-reload
  systemctl reload caddy || systemctl restart caddy
  exit 0
fi

echo "healthcheck falhou; voltando para $PREV_COMMIT" >&2
journalctl -u jogo -u jogo-api --no-pager -n 50 >&2 || true
sudo -u jogo git checkout --force "$PREV_COMMIT"
build_and_restart "$PREV_COMMIT"
if healthcheck; then
  echo "rollback ok em $PREV_COMMIT" >&2
else
  echo "rollback TAMBÉM falhou; olhar journalctl -u jogo" >&2
fi
exit 1
