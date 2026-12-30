# deploy/

Arquivos novos do nosso deploy (não são código do jogo). Guia completo:
`~/workspace/openfront-variantes/DEPLOY-ORACLE.md`.

- `provision.sh` — prepara a VM Oracle Ubuntu ARM (idempotente, root).
- `update.sh` — pull + build + restart + healthcheck, com rollback.
- `backup.sh` — env + chave da mini-API + commit no ar.
- `mini-api.mjs` — API mínima própria (login de visitante/JWKS/join_verify);
  sem ela o multiplayer em produção não aceita ninguém.
- `Caddyfile` — HTTPS automático; /w0,/w1 → workers, resto → master,
  `api.<DOMAIN>` → mini-API. NUM_WORKERS fixo em 2.
- `jogo.service`, `jogo-api.service` — systemd, restart automático.
- `env.example` — modelo de `/etc/jogo/env`.
