#!/usr/bin/env node
// Mini-API própria do nosso deploy (arquivo novo, não é código do jogo).
//
// Por que ela existe: em produção o jogo exige JWT assinado pela "API"
// (issuer https://api.<DOMAIN>, JWKS em /.well-known/jwks.json) para entrar
// em partida e criar jogo privado, e pergunta a essa API coisas como
// /join_verify (Turnstile + nome), /users/@me, /cosmetics.json etc.
// Essa API é o serviço fechado do upstream; sem uma nossa, ninguém entra
// no multiplayer. Esta mini-API implementa só o mínimo, sem dependências:
//
//   GET  /.well-known/jwks.json   chave pública Ed25519
//   POST /auth/refresh            sessão de visitante (cookie) -> {jwt, expiresIn}
//   POST /auth/logout             limpa o cookie
//   POST /join_verify             aprova (com Turnstile real se houver secret)
//   GET  /users/@me               perfil mínimo do visitante
//   GET  /cosmetics.json          vazio válido
//   GET  /reserved_clan_tags      []
//   POST /custom_tribes           {tribes: []}
//   GET  /map_weights             {maps: {}}
//   POST /matchmaking/checkin     {} (sem ranked/clanwars por enquanto)
//   POST /game/:id                aceita e descarta o arquivo da partida
//   GET  /cluster.json            lista com o nosso único servidor
//   GET  /health                  {status:"ok"}
//
// Variáveis: DOMAIN (obrigatória), PORT (8787), DATA_DIR (chave persistida),
// TURNSTILE_SECRET_KEY (opcional; sem ela o join_verify aprova direto —
// use a chave de teste do Turnstile no jogo só até criar a sua),
// GIT_COMMIT (opcional, entra no /cluster.json).
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const DOMAIN = process.env.DOMAIN;
if (!DOMAIN) {
  console.error("DOMAIN não definida");
  process.exit(1);
}
const PORT = Number(process.env.PORT ?? 8787);
const DATA_DIR = process.env.DATA_DIR ?? "/var/lib/jogo-api";
const ISSUER = DOMAIN === "localhost" ? `http://localhost:${PORT}` : `https://api.${DOMAIN}`;
const JWT_TTL_SECONDS = 6 * 60 * 60;

// --- chave Ed25519 persistida (sobrevive a restart; entra no backup) ---
fs.mkdirSync(DATA_DIR, { recursive: true });
const keyPath = path.join(DATA_DIR, "ed25519-private.pem");
let privateKey;
if (fs.existsSync(keyPath)) {
  privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath, "utf8"));
} else {
  const pair = crypto.generateKeyPairSync("ed25519");
  privateKey = pair.privateKey;
  fs.writeFileSync(
    keyPath,
    privateKey.export({ type: "pkcs8", format: "pem" }),
    { mode: 0o600 },
  );
  console.log(`chave nova gerada em ${keyPath}`);
}
const publicJwk = crypto.createPublicKey(privateKey).export({ format: "jwk" });

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const uuidToB64url = (uuid) =>
  b64url(Buffer.from(uuid.replaceAll("-", ""), "hex"));
const b64urlToUuid = (s) => {
  const hex = Buffer.from(s, "base64url").toString("hex");
  if (hex.length !== 32) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

function signJwt(guestUuid) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "EdDSA", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      jti: crypto.randomUUID(),
      sub: uuidToB64url(guestUuid),
      iat: now,
      iss: ISSUER,
      aud: DOMAIN,
      exp: now + JWT_TTL_SECONDS,
      provider: "guest",
    }),
  );
  const data = `${header}.${payload}`;
  const sig = crypto.sign(null, Buffer.from(data), privateKey);
  return `${data}.${b64url(sig)}`;
}

function verifyJwt(token) {
  try {
    const [header, payload, sig] = token.split(".");
    const ok = crypto.verify(
      null,
      Buffer.from(`${header}.${payload}`),
      crypto.createPublicKey(privateKey),
      Buffer.from(sig, "base64url"),
    );
    if (!ok) return null;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (claims.exp < Math.floor(Date.now() / 1000)) return null;
    if (claims.iss !== ISSUER || claims.aud !== DOMAIN) return null;
    return { ...claims, uuid: b64urlToUuid(claims.sub) };
  } catch {
    return null;
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size < 5 * 1024 * 1024) chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function guestFromCookie(req) {
  const cookie = req.headers.cookie ?? "";
  const match = /(?:^|;\s*)jogo_guest=([0-9a-f-]{36})/.exec(cookie);
  return match ? match[1] : null;
}

async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true; // sem secret configurado: aprova (documentado)
  if (!token) return false;
  try {
    const res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret, response: token, remoteip: ip }),
        signal: AbortSignal.timeout(5000),
      },
    );
    const data = await res.json();
    return data.success === true;
  } catch {
    return true; // fail-open, igual ao comportamento do jogo sem API
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const origin = req.headers.origin ?? "";
  const corsOrigin =
    origin === `https://${DOMAIN}` ||
    origin === `http://localhost:9000` ||
    origin === `http://localhost:3000`
      ? origin
      : `https://${DOMAIN}`;
  res.setHeader("Access-Control-Allow-Origin", corsOrigin);
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Headers", "authorization, content-type, x-api-key");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  const json = (status, obj, extraHeaders = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
    res.end(JSON.stringify(obj));
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  try {
    switch (`${req.method} ${url.pathname}`) {
      case "GET /health":
        return json(200, { status: "ok" });
      case "GET /.well-known/jwks.json":
        return json(200, {
          keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", x: publicJwk.x }],
        });
      case "POST /auth/refresh": {
        await readBody(req);
        let guest = guestFromCookie(req);
        const headers = {};
        if (!guest) {
          guest = crypto.randomUUID();
          headers["Set-Cookie"] =
            `jogo_guest=${guest}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${365 * 24 * 3600}`;
        }
        return json(
          200,
          { jwt: signJwt(guest), expiresIn: JWT_TTL_SECONDS },
          headers,
        );
      }
      case "POST /auth/logout":
        return json(
          200,
          { ok: true },
          { "Set-Cookie": "jogo_guest=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0" },
        );
      case "POST /join_verify": {
        const body = await readBody(req);
        const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ?? body.ip;
        const ok = await verifyTurnstile(body.token, ip);
        if (!ok) {
          return json(200, { status: "rejected", reason: "turnstile_failed" });
        }
        return json(200, {
          status: "approved",
          username: body.username ?? "Jogador",
          clanTag: body.clanTag ?? null,
        });
      }
      case "GET /users/@me": {
        const auth = req.headers.authorization ?? "";
        const claims = auth.startsWith("Bearer ")
          ? verifyJwt(auth.slice(7))
          : null;
        if (!claims?.uuid) return json(401, { error: "unauthorized" });
        return json(200, {
          user: {},
          ban: null,
          pendingWarnings: [],
          player: {
            publicId: claims.uuid,
            adfree: true,
            canCreatePublicLobbies: false,
            achievements: { singleplayerMap: [], player: [] },
            friends: [],
            subscription: null,
          },
        });
      }
      case "GET /cosmetics.json":
        return json(200, { patterns: {}, flags: {} });
      case "GET /reserved_clan_tags":
        return json(200, []);
      case "POST /custom_tribes":
        await readBody(req);
        return json(200, { tribes: [] });
      case "GET /map_weights":
        return json(200, { maps: {} });
      case "POST /matchmaking/checkin":
        await readBody(req);
        // Sem ranked/clanwars: responde sem assignment. O jogo repete o
        // poll no intervalo dele; um respiro curto evita loop apertado.
        await new Promise((r) => setTimeout(r, 2000));
        return json(200, {});
      case "GET /cluster.json":
        return json(200, {
          ...(process.env.GIT_COMMIT
            ? { latest: process.env.GIT_COMMIT }
            : {}),
          servers: {
            a: {
              host: DOMAIN,
              numWorkers: Number(process.env.NUM_WORKERS ?? 2),
              version: process.env.GIT_COMMIT ?? "unknown",
              state: "open",
            },
          },
        });
      default:
        if (req.method === "POST" && /^\/game\/[A-Za-z0-9_-]+$/.test(url.pathname)) {
          await readBody(req); // arquivo da partida: aceita e descarta
          return json(200, { ok: true });
        }
        return json(404, { error: "not_found", path: url.pathname });
    }
  } catch (e) {
    console.error(e);
    return json(500, { error: "internal" });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mini-api em 127.0.0.1:${PORT} issuer=${ISSUER}`);
});
