#!/usr/bin/env bash
# Backup básico: o jogo não tem banco; o que importa é o env, a chave da
# mini-API (sessões de visitante) e saber qual commit estava no ar.
# Uso: sudo bash backup.sh  (sugestão: cron semanal + baixar o arquivo)
set -euo pipefail

DEST=/var/backups/jogo
mkdir -p "$DEST"
STAMP=$(date +%Y%m%d-%H%M%S)
COMMIT=$(sudo -u jogo git -C /opt/jogo/app rev-parse HEAD 2>/dev/null || echo unknown)

tar -czf "$DEST/jogo-$STAMP.tgz" \
  /etc/jogo/env \
  /var/lib/jogo-api \
  /etc/caddy/Caddyfile \
  2>/dev/null
echo "$COMMIT" > "$DEST/jogo-$STAMP.commit"
chmod 600 "$DEST/jogo-$STAMP.tgz"

# Mantém os 8 mais recentes.
ls -1t "$DEST"/jogo-*.tgz | tail -n +9 | xargs -r rm -f
echo "backup: $DEST/jogo-$STAMP.tgz (commit $COMMIT)"
echo "Baixe com: scp ubuntu@IP:$DEST/jogo-$STAMP.tgz ."
