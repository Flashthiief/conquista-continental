#!/usr/bin/env bash
# Provisionamento idempotente da VM Oracle (Ubuntu 24.04 ARM64).
# Rodar como root (sudo) numa VM nova. Pode rodar de novo sem quebrar.
#
# Uso:
#   sudo DOMAIN=seu-dominio REPO_URL=https://github.com/voce/fork.git \
#        bash provision.sh
# DOMAIN e REPO_URL são obrigatórios na primeira vez; depois ficam
# gravados em /etc/jogo/env e no clone em /opt/jogo/app.
set -euo pipefail

APP_DIR=/opt/jogo/app
ENV_FILE=/etc/jogo/env

if [ "$(id -u)" -ne 0 ]; then echo "rode com sudo"; exit 1; fi

# --- pacotes base ---
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl git ufw fail2ban unattended-upgrades \
  ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https

# --- Node 24 (NodeSource) + npm 12 (o projeto exige npm >=12.1 <13) ---
if ! node -v 2>/dev/null | grep -q '^v24\.'; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi
npm install --global --ignore-scripts npm@12.1.0
echo "node $(node -v) / npm $(npm -v)"

# --- Caddy (repo oficial; HTTPS automático via Let's Encrypt) ---
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  apt-get update -y
  apt-get install -y caddy
fi

# --- usuário e diretórios ---
id jogo >/dev/null 2>&1 || useradd --system --home /opt/jogo --shell /usr/sbin/nologin jogo
mkdir -p /opt/jogo /etc/jogo /var/lib/jogo-api /var/backups/jogo
chown -R jogo:jogo /opt/jogo /var/lib/jogo-api

# --- env ---
if [ ! -f "$ENV_FILE" ]; then
  : "${DOMAIN:?defina DOMAIN=seu-dominio na primeira vez}"
  cat > "$ENV_FILE" <<EOF
DOMAIN=$DOMAIN
GAME_ENV=prod
NUM_WORKERS=2
INSTANCE_LETTER=a
GIT_COMMIT=unknown
TURNSTILE_SITE_KEY=1x00000000000000000000AA
TURNSTILE_SECRET_KEY=
LOBBY_COORDINATOR=off
EOF
  chmod 600 "$ENV_FILE"
  echo "env criado em $ENV_FILE (troque as chaves do Turnstile depois)"
fi
# shellcheck disable=SC1090
set -a; . "$ENV_FILE"; set +a

# --- código ---
if [ ! -d "$APP_DIR/.git" ]; then
  : "${REPO_URL:?defina REPO_URL=https://github.com/voce/fork.git na primeira vez}"
  sudo -u jogo git clone "$REPO_URL" "$APP_DIR"
fi

# --- build + start (update.sh faz pull/build/restart/healthcheck) ---
bash "$APP_DIR/deploy/update.sh" --no-pull

# --- systemd ---
cp "$APP_DIR/deploy/jogo.service" "$APP_DIR/deploy/jogo-api.service" /etc/systemd/system/
# Caddy lê o DOMAIN do mesmo env
mkdir -p /etc/systemd/system/caddy.service.d
cat > /etc/systemd/system/caddy.service.d/env.conf <<EOF
[Service]
EnvironmentFile=$ENV_FILE
EOF
cp "$APP_DIR/deploy/Caddyfile" /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now jogo-api jogo caddy fail2ban

# --- firewall local ---
# Oracle: além da Security List no painel (liberar 22/80/443), a imagem
# Ubuntu da Oracle traz iptables com REJECT no fim da INPUT. Inserir os
# ACCEPT antes dele e persistir.
for port in 22 80 443; do
  iptables -C INPUT -p tcp --dport "$port" -j ACCEPT 2>/dev/null \
    || iptables -I INPUT -p tcp --dport "$port" -j ACCEPT
done
apt-get install -y iptables-persistent >/dev/null 2>&1 || true
netfilter-persistent save 2>/dev/null || iptables-save > /etc/iptables/rules.v4 2>/dev/null || true

ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

# --- atualizações de segurança automáticas ---
dpkg-reconfigure -f noninteractive unattended-upgrades >/dev/null 2>&1 || true

echo
echo "Pronto. Confira:"
echo "  systemctl status jogo jogo-api caddy --no-pager"
echo "  curl -s http://127.0.0.1:3000/api/health"
echo "  curl -s https://$DOMAIN/api/health   (depois do DNS apontar)"
echo "Lembrete: no painel Oracle, Security List com ingress 22/80/443."
