# Cloudflare Pages — jogo solo (sem multiplayer)

Hospedagem estática do cliente pra jogar **sozinho contra bots** durante os
testes, enquanto o multiplayer não existe. Nada aqui publica sozinho.

## Como funciona

- `build-solo.sh` gera `static/` (build de produção + `index.html`
  renderizado sem servidor + `_headers`/`_redirects`) e remove arquivos
  acima de 25 MiB, limite por arquivo do Pages. Hoje sai só o mapa
  `world10000` (48 MB); todos os outros mapas ficam.
- O modo solo roda 100% no navegador (LocalServer + bots). Sem backend,
  o que quebra é só o multiplayer: lobbies públicos, criar/entrar em
  lobby, ranked, login/conta, loja, clãs e leaderboard mostram erro de
  conexão ou ficam vazios. A home abre, o botão SOLO funciona.
- `wrangler.toml` aponta o output pra `../../static`. Sem credenciais:
  o login é do wrangler na conta do dono.

## Deploy automático via repositório (caminho aprovado)

Igual ao sistema da Viva: código em repositório público, Cloudflare Pages
conectado ao repo, cada push publica sozinho. Configuração no Pages:

- Framework preset: None
- Build command: `bash deploy/cloudflare-pages/build-solo.sh`
- Build output directory: `static`
- Variável de ambiente: `NODE_VERSION=24` (o `.nvmrc` do repo também fixa 24)
- Branch de produção: `main`

O script roda o build de produção, renderiza o `index.html` estático,
remove arquivos acima de 25 MiB (mapa `world10000`) e copia
`_headers`/`_redirects`. Sem credenciais no repo.

## Publicar manual (alternativa, só com aprovação do Matheus)

```bash
DOMAIN=conquista-continental.pages.dev ./deploy/cloudflare-pages/build-solo.sh
npx wrangler login            # uma vez, na conta dele
npx wrangler pages deploy static --project-name conquista-continental
```

Upload pelo painel (arrastar pasta) tem teto de 1.000 arquivos e o build
tem ~2.600: usar o wrangler, não o arrastar-e-soltar.

## Limites do plano grátis relevantes

- Banda e requisições estáticas: ilimitadas, sem cartão.
- 20.000 arquivos por site (build tem ~2.600), 25 MiB por arquivo.
- 500 builds/mês se conectar repo Git (upload via wrangler não conta
  como build). Domínio próprio opcional; o `*.pages.dev` já serve.

## AGPL — antes de divulgar o link

O jogo é fork AGPL v3 do OpenFront: hospedar publicamente exige o
código-fonte correspondente acessível a quem joga (repo público do fork
com as modificações, link visível no site), preservando copyrights e a
licença. Assets de `resources/` são CC BY-SA 4.0 com atribuição a
"OpenFront"; assets proprietários não vão. Nome/marca próprios, sem se
apresentar como OpenFront oficial. Orientação prática, não parecer
jurídico.
