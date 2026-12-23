const SUITS = ["♠", "♥", "♦", "♣"];
const RANKS = ["7", "8", "9", "10", "J", "Q", "K", "A"];
const BOT_NAMES = ["Бот Болд", "Бот Сарнай", "Бот Тэмүүжин", "Бот Ану"];

function makeDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANKS) deck.push({ s, r, id: r + s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

async function hashPassword(password, salt = "muushig-salt") {
  const data = new TextEncoder().encode(`${salt}:${password}`);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function normUser(u) {
  return String(u || "").trim().toLowerCase().replace(/[^a-z0-9_а-яөүё-]/gi, "").slice(0, 20);
}

async function addToLobby(kv, room) {
  const raw = await kv.get("lobby:rooms");
  let list = raw ? JSON.parse(raw) : [];
  list = list.filter((r) => r.code !== room.code && Date.now() - r.updatedAt < 86400000);
  list.unshift({
    code: room.code,
    title: room.title || `Ширээ ${room.code}`,
    state: room.state,
    maxPlayers: room.maxPlayers || 5,
    playerCount: room.players.length,
    botCount: room.players.filter((p) => p.isBot).length,
    locked: Boolean(room.pin),
    updatedAt: room.updatedAt,
  });
  await kv.put("lobby:rooms", JSON.stringify(list.slice(0, 50)), { expirationTtl: 86400 });
}

async function runBotsIfNeeded(kv, room, key) {
  let guard = 0;
  while (room.state === "playing" && room.players.length > 0 && guard < 12) {
    const current = room.players[room.turnIndex];
    if (!current || !current.isBot) break;
    guard++;

    if (!current.hand.length) {
      room.turnIndex = (room.turnIndex + 1) % room.players.length;
      continue;
    }

    const leadSuit = room.table[0]?.card?.s;
    const sameSuitIdx = leadSuit ? current.hand.findIndex((c) => c.s === leadSuit) : -1;
    const cIdx = sameSuitIdx >= 0 ? sameSuitIdx : 0;
    const [card] = current.hand.splice(cIdx, 1);

    room.table.push({ pid: current.id, name: current.name, card, isBot: true });
    room.turnIndex = (room.turnIndex + 1) % room.players.length;
    if (room.table.length >= room.players.length) {
      room.lastRound = room.table;
      room.table = [];
    }
    room.updatedAt = Date.now();
  }
  await kv.put(key, JSON.stringify(room), { expirationTtl: 86400 });
  await addToLobby(kv, room);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const json = (d, s = 200) =>
      new Response(JSON.stringify(d), {
        status: s,
        headers: { "content-type": "application/json; charset=utf-8" },
      });

    if (!env.MUUSHIG_DB) {
      return new Response("MUUSHIG_DB KV binding дутуу байна. Settings -> Bindings дээр холбоно уу.", { status: 500 });
    }

    if (url.pathname === "/api/auth/register" && request.method === "POST") {
      const { username, password } = await request.json().catch(() => ({}));
      const uname = normUser(username);
      if (uname.length < 2 || String(password || "").length < 4) {
        return json({ error: "Нэр (2+ тэмдэгт) болон нууц үг (4+ тэмдэгт) оруулна уу" }, 400);
      }
      const key = `user:${uname}`;
      if (await env.MUUSHIG_DB.get(key)) return json({ error: "Энэ нэр бүртгэлтэй байна" }, 409);
      const token = crypto.randomUUID();
      const uid = String(Math.floor(100000 + Math.random() * 900000));
      const user = {
        username: uname,
        uid,
        passwordHash: await hashPassword(password),
        token,
        played: 0,
        wins: 0,
        points: 0,
        createdAt: Date.now(),
      };
      await env.MUUSHIG_DB.put(key, JSON.stringify(user));
      await env.MUUSHIG_DB.put(`session:${token}`, uname, { expirationTtl: 604800 });
      return json({ username: uname, uid, token, played: 0, wins: 0, points: 0 });
    }

    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      const { username, password } = await request.json().catch(() => ({}));
      const uname = normUser(username);
      const raw = await env.MUUSHIG_DB.get(`user:${uname}`);
      if (!raw) return json({ error: "Хэрэглэгч олдсонгүй" }, 404);
      const user = JSON.parse(raw);
      if (user.passwordHash !== (await hashPassword(password))) return json({ error: "Нууц үг буруу байна" }, 401);
      const token = crypto.randomUUID();
      user.token = token;
      await env.MUUSHIG_DB.put(`user:${uname}`, JSON.stringify(user));
      await env.MUUSHIG_DB.put(`session:${token}`, uname, { expirationTtl: 604800 });
      return json({
        username: user.username,
        uid: user.uid || "100001",
        token,
        played: user.played || 0,
        wins: user.wins || 0,
        points: user.points || 0,
      });
    }

    if (url.pathname === "/api/lobby" && request.method === "GET") {
      const raw = await env.MUUSHIG_DB.get("lobby:rooms");
      return json({ rooms: raw ? JSON.parse(raw) : [] });
    }

    if (url.pathname === "/api/room/create" && request.method === "POST") {
      const { name, title, pin, maxPlayers, withBots } = await request.json().catch(() => ({}));
      const code = Math.random().toString(36).slice(2, 6).toUpperCase();
      const pid = crypto.randomUUID().slice(0, 8);
      const cap = Math.min(5, Math.max(2, Number(maxPlayers) || 5));
      const cleanPin = String(pin || "").trim().slice(0, 6);
      const hostName = String(name || "Тоглогч").slice(0, 20);
      const players = [{ id: pid, name: hostName, score: 15, hand: [], isBot: false, action: null }];
      if (withBots) {
        for (let i = 1; i < cap; i++) {
          players.push({
            id: `bot_${crypto.randomUUID().slice(0, 6)}`,
            name: BOT_NAMES[(i - 1) % BOT_NAMES.length],
            score: 15,
            hand: [],
            isBot: true,
            action: "Орно",
          });
        }
      }
      const room = {
        code,
        title: String(title || `Ширээ ${code}`).slice(0, 30),
        pin: cleanPin,
        maxPlayers: cap,
        state: "lobby",
        players,
        deckCount: 32,
        trump: null,
        table: [],
        turnIndex: 0,
        updatedAt: Date.now(),
      };
      const key = `room:${code}`;
      await env.MUUSHIG_DB.put(key, JSON.stringify(room), { expirationTtl: 86400 });
      await addToLobby(env.MUUSHIG_DB, room);
      return json({ code, pid, room: sanitize(room, pid) });
    }

    if (url.pathname === "/api/room/join" && request.method === "POST") {
      const { code, name, pin } = await request.json().catch(() => ({}));
      const key = `room:${String(code || "").toUpperCase()}`;
      const raw = await env.MUUSHIG_DB.get(key);
      if (!raw) return json({ error: "Өрөө олдсонгүй" }, 404);
      const room = JSON.parse(raw);
      if (room.pin && room.pin !== String(pin || "").trim()) return json({ error: "PIN код буруу байна" }, 403);
      if (room.players.length >= (room.maxPlayers || 5)) return json({ error: "Өрөө дүүрсэн байна" }, 400);
      const pid = crypto.randomUUID().slice(0, 8);
      room.players.push({ id: pid, name: String(name || "Тоглогч").slice(0, 20), score: 15, hand: [], isBot: false, action: null });
      room.updatedAt = Date.now();
      await env.MUUSHIG_DB.put(key, JSON.stringify(room), { expirationTtl: 86400 });
      await addToLobby(env.MUUSHIG_DB, room);
      return json({ code: room.code, pid, room: sanitize(room, pid) });
    }

    if (url.pathname === "/api/room/add-bot" && request.method === "POST") {
      const { code, pid } = await request.json().catch(() => ({}));
      const key = `room:${String(code || "").toUpperCase()}`;
      const raw = await env.MUUSHIG_DB.get(key);
      if (!raw) return json({ error: "Өрөө олдсонгүй" }, 404);
      const room = JSON.parse(raw);
      if (room.players.length >= (room.maxPlayers || 5)) return json({ error: "Сул суудал алга" }, 400);
      const botIdx = room.players.filter((p) => p.isBot).length;
      room.players.push({
        id: `bot_${crypto.randomUUID().slice(0, 6)}`,
        name: BOT_NAMES[botIdx % BOT_NAMES.length],
        score: 15,
        hand: [],
        isBot: true,
        action: "Орно",
      });
      room.updatedAt = Date.now();
      await env.MUUSHIG_DB.put(key, JSON.stringify(room), { expirationTtl: 86400 });
      await addToLobby(env.MUUSHIG_DB, room);
      return json({ room: sanitize(room, pid) });
    }

    if (url.pathname === "/api/room/state" && request.method === "GET") {
      const code = (url.searchParams.get("code") || "").toUpperCase();
      const pid = url.searchParams.get("pid") || "";
      const raw = await env.MUUSHIG_DB.get(`room:${code}`);
      if (!raw) return json({ error: "Өрөө олдсонгүй" }, 404);
      return json({ room: sanitize(JSON.parse(raw), pid) });
    }

    if (url.pathname === "/api/room/start" && request.method === "POST") {
      const { code, pid } = await request.json().catch(() => ({}));
      const key = `room:${String(code || "").toUpperCase()}`;
      const raw = await env.MUUSHIG_DB.get(key);
      if (!raw) return json({ error: "Өрөө олдсонгүй" }, 404);
      const room = JSON.parse(raw);
      if (room.players.length < 2) return json({ error: "Ядаж 2 тоглогч эсвэл бот нэмнэ үү" }, 400);
      const deck = makeDeck();
      room.players.forEach((p) => { p.hand = deck.splice(0, 5); p.action = p.isBot ? "Орно" : null; });
      room.trump = deck.pop() || null;
      room.deckCount = deck.length;
      room.table = [];
      room.state = "playing";
      room.turnIndex = 0;
      room.updatedAt = Date.now();
      await runBotsIfNeeded(env.MUUSHIG_DB, room, key);
      return json({ room: sanitize(room, pid) });
    }

    if (url.pathname === "/api/room/action" && request.method === "POST") {
      const { code, pid, action } = await request.json().catch(() => ({}));
      const key = `room:${String(code || "").toUpperCase()}`;
      const raw = await env.MUUSHIG_DB.get(key);
      if (!raw) return json({ error: "Өрөө олдсонгүй" }, 404);
      const room = JSON.parse(raw);
      const p = room.players.find((x) => x.id === pid);
      if (p) p.action = action === "fold" ? "Хаяна" : "Орно";
      room.updatedAt = Date.now();
      await env.MUUSHIG_DB.put(key, JSON.stringify(room), { expirationTtl: 86400 });
      return json({ room: sanitize(room, pid) });
    }

    if (url.pathname === "/api/room/play" && request.method === "POST") {
      const { code, pid, cardId } = await request.json().catch(() => ({}));
      const key = `room:${String(code || "").toUpperCase()}`;
      const raw = await env.MUUSHIG_DB.get(key);
      if (!raw) return json({ error: "Өрөө олдсонгүй" }, 404);
      const room = JSON.parse(raw);
      const pIdx = room.players.findIndex((p) => p.id === pid);
      if (pIdx === -1 || pIdx !== room.turnIndex) return json({ error: "Таны ээлж биш байна" }, 400);
      const player = room.players[pIdx];
      const cIdx = player.hand.findIndex((c) => c.id === cardId);
      if (cIdx === -1) return json({ error: "Хөзөр олдсонгүй" }, 400);
      const [card] = player.hand.splice(cIdx, 1);
      room.table.push({ pid, name: player.name, card });
      room.turnIndex = (room.turnIndex + 1) % room.players.length;
      if (room.table.length >= room.players.length) {
        room.lastRound = room.table;
        room.table = [];
      }
      room.updatedAt = Date.now();
      await runBotsIfNeeded(env.MUUSHIG_DB, room, key);
      return json({ room: sanitize(room, pid) });
    }

    return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
};

function sanitize(room, myPid) {
  return {
    code: room.code,
    title: room.title,
    locked: Boolean(room.pin),
    maxPlayers: room.maxPlayers || 5,
    state: room.state,
    deckCount: room.deckCount ?? 32,
    trump: room.trump,
    table: room.table,
    turnPid: room.players[room.turnIndex]?.id || null,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      isBot: Boolean(p.isBot),
      action: p.action || null,
      handCount: p.hand.length,
      hand: p.id === myPid ? p.hand : [],
    })),
  };
}

const HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><title>Муушиг Онлайн</title>
<style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;font-family:system-ui,-apple-system,sans-serif;background:#f7f9f8;color:#111;min-height:100vh;padding-bottom:68px}
.screen{display:none;min-height:calc(100vh - 68px)}.screen.active{display:flex;flex-direction:column}
/* Home */
.home-head{padding:20px 20px 8px;font-size:26px;font-weight:800;color:#1a2b25}
.hero{text-align:center;padding:24px 16px 12px}
.logo-fan{display:inline-flex;justify-content:center;align-items:center;margin-bottom:24px;position:relative;height:130px;width:180px}
.mini-card{width:70px;height:100px;background:#fff;border:1px solid #d1d5db;border-radius:10px;position:absolute;box-shadow:0 6px 16px rgba(0,0,0,.12);display:flex;flex-direction:column;justify-content:space-between;padding:6px;font-weight:800;font-size:18px;color:#111}
.mini-card.c1{transform:rotate(-16deg) translateX(-34px)}
.mini-card.c2{transform:rotate(0deg);z-index:2}
.mini-card.c3{transform:rotate(16deg) translateX(34px);z-index:3}
.btn-play{display:block;width:220px;margin:0 auto 24px;padding:15px 20px;border:0;border-radius:14px;background:#8ef0dc;color:#063a30;font-size:18px;font-weight:800;box-shadow:0 6px 16px rgba(15,118,110,.18);cursor:pointer}
.lock-sec{padding:16px 24px;border-top:1px solid #e5e7eb;text-align:center}
.lock-title{font-weight:700;font-size:17px;margin-bottom:14px;color:#1f2937}
.btn-outline{display:block;width:100%;max-width:300px;margin:10px auto;padding:13px 18px;border:1.5px solid #9ca3af;border-radius:999px;background:#fff;color:#0d7a64;font-size:16px;font-weight:700;cursor:pointer}
.rooms-wrap{padding:12px 18px}
.room-row{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:12px 14px;margin:8px 0;display:flex;justify-content:space-between;align-items:center}
.btn-sm{border:0;border-radius:999px;background:#0f8c74;color:#fff;padding:8px 16px;font-weight:700;cursor:pointer}
/* Profile */
.prof-top{padding:24px 20px;text-align:center}
.avatar-lg{width:96px;height:96px;border-radius:50%;background:#e5e7eb;margin:0 auto 12px;display:flex;align-items:center;justify-content:center;font-size:44px;color:#9ca3af;position:relative}
.stats{display:flex;justify-content:space-around;padding:18px 12px;margin:12px 16px;border-bottom:1px solid #e5e7eb}
.stat b{display:block;font-size:24px;color:#111}.stat span{font-size:13px;color:#4b5563;font-weight:600}
.auth-card{margin:16px;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:16px}
.inp{width:100%;padding:12px;margin:6px 0;border:1.5px solid #d1d5db;border-radius:10px;font-size:15px}
.btn-pri{width:100%;padding:12px;border:0;border-radius:10px;background:#0f8c74;color:#fff;font-weight:700;font-size:15px;margin-top:6px;cursor:pointer}
.btn-danger{width:100%;padding:12px;border:0;border-radius:10px;background:#fff;color:#dc2626;font-weight:700;font-size:16px;cursor:pointer;margin-top:16px}
/* Bottom Nav */
.bnav{position:fixed;left:0;right:0;bottom:0;height:64px;background:#fff;border-top:1px solid #e5e7eb;display:flex;z-index:50}
.bnav button{flex:1;border:0;background:none;font-size:13px;font-weight:700;color:#6b7280;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;cursor:pointer}
.bnav button.on{color:#0f8c74}
/* Game Table */
#gameScreen{position:fixed;inset:0;z-index:100;background:#0e8e75;color:#fff;display:none;flex-direction:column;justify-content:space-between;padding-bottom:12px}
#gameScreen.active{display:flex}
.g-top{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;font-size:20px;font-weight:700}
.icon-btn{background:none;border:0;color:#fff;font-size:24px;cursor:pointer;padding:4px 8px}
.seats-top{display:flex;justify-content:space-around;padding:4px 12px}
.seat{text-align:center;min-width:86px;position:relative}
.av{width:62px;height:62px;border-radius:50%;background:#dfe5e3;color:#6b7280;margin:0 auto;display:flex;align-items:center;justify-content:center;font-size:28px;font-weight:800;border:3px solid transparent;position:relative}
.av.turn{border-color:#7fff00;box-shadow:0 0 12px rgba(127,255,0,.6)}
.score-badge{position:absolute;right:-6px;bottom:-2px;background:#374151;color:#fff;font-size:12px;font-weight:800;padding:2px 6px;border-radius:4px}
.seat-name{font-size:14px;font-weight:700;margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:96px}
.seat-act{font-size:11px;background:rgba(0,0,0,.28);padding:2px 6px;border-radius:999px;display:inline-block;margin-top:2px}
.center-zone{display:flex;align-items:center;justify-content:space-between;padding:8px 16px;min-height:130px}
.deck-area{display:flex;align-items:center;gap:10px}
.deck-back{width:54px;height:78px;border-radius:8px;background:repeating-linear-gradient(45deg,#8fa5c9,#8fa5c9 4px,#a8bbd9 4px,#a8bbd9 8px);border:2px solid #fff;display:flex;align-items:center;justify-content:center;color:#111;font-weight:900;font-size:18px;box-shadow:0 4px 10px rgba(0,0,0,.25)}
.table-cards{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;flex:1;padding-left:10px}
.p-card{width:58px;height:86px;border-radius:8px;background:#fff;color:#111;display:flex;flex-direction:column;justify-content:space-between;padding:5px 6px;font-weight:900;font-size:17px;box-shadow:0 4px 10px rgba(0,0,0,.25);cursor:pointer;user-select:none;transition:transform .12s}
.p-card.red{color:#dc2626}
.p-card .big{font-size:28px;text-align:center;line-height:1}
.p-card:active{transform:translateY(-8px)}
.me-zone{padding:0 12px}
.me-row{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}
.act-col{display:flex;flex-direction:column;gap:8px}
.btn-in{border:0;border-radius:999px;background:#fff;color:#065f46;padding:10px 22px;font-size:16px;font-weight:800;cursor:pointer;box-shadow:0 3px 10px rgba(0,0,0,.2)}
.btn-fold{border:0;border-radius:999px;background:#c62828;color:#fff;padding:10px 22px;font-size:16px;font-weight:800;cursor:pointer;box-shadow:0 3px 10px rgba(0,0,0,.2)}
.hand-row{display:flex;justify-content:center;gap:6px;min-height:92px;align-items:flex-end;overflow-x:auto;padding-bottom:4px}
.status-bar{text-align:center;font-size:13px;opacity:.92;margin-bottom:6px;min-height:18px}
/* Modal */
.modal{position:fixed;inset:0;background:rgba(0,0,0,.5);display:none;align-items:center;justify-content:center;z-index:200;padding:16px}
.modal.open{display:flex}
.modal-card{background:#fff;color:#111;border-radius:16px;padding:18px;width:100%;max-width:340px}
</style></head><body>

<div id="homeScreen" class="screen active">
  <div class="home-head">Муушиг</div>
  <div class="hero">
    <div class="logo-fan">
      <div class="mini-card c1"><span>A♠</span><span style="font-size:28px;text-align:center">♠</span></div>
      <div class="mini-card c2"><span>K♠</span><span style="font-size:28px;text-align:center">♚</span></div>
      <div class="mini-card c3"><span>Q♠</span><span style="font-size:28px;text-align:center">♛</span></div>
    </div>
    <button id="btnQuickPlay" class="btn-play" type="button">Шууд тоглох</button>
  </div>
  <div class="lock-sec">
    <div class="lock-title">🔒 Цоожтой ширээ</div>
    <button id="btnOpenJoin" class="btn-outline" type="button">Цоожтой ширээнд суух</button>
    <button id="btnOpenCreate" class="btn-outline" type="button">Цоожтой ширээ үүсгэх</button>
  </div>
  <div class="rooms-wrap">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <b>Идэвхтэй ширээнүүд</b>
      <button id="btnRefresh" class="btn-sm" style="background:#e5e7eb;color:#111" type="button">Шинэчлэх</button>
    </div>
    <div id="roomsList"></div>
  </div>
</div>

<div id="profileScreen" class="screen">
  <div class="home-head">Миний</div>
  <div id="authBox" class="auth-card">
    <h3 style="margin-top:0">Бүртгүүлэх / Нэвтрэх</h3>
    <input id="uName" class="inp" placeholder="Хэрэглэгчийн нэр (ж: purwee)">
    <input id="uPass" class="inp" type="password" placeholder="Нууц үг (4+ тэмдэгт)">
    <button id="btnLogin" class="btn-pri" type="button">Нэвтрэх</button>
    <button id="btnRegister" class="btn-pri" style="background:#10b981" type="button">Бүртгүүлэх</button>
  </div>
  <div id="profBox" style="display:none">
    <div class="prof-top">
      <div class="avatar-lg">👤</div>
      <div style="font-size:24px;font-weight:800" id="pName">Тоглогч</div>
      <div style="color:#4b5563;font-size:14px;margin-top:4px">ID: <span id="pUid">-</span> • Энгийн хэрэглэгч</div>
    </div>
    <div class="stats">
      <div class="stat"><b id="sPlayed">0</b><span>Тоглосон</span></div>
      <div class="stat"><b id="sWins">0</b><span>Хожсон</span></div>
      <div class="stat"><b id="sPoints">0</b><span>Оноо</span></div>
    </div>
    <div style="padding:0 16px">
      <button id="btnLogout" class="btn-danger" type="button">Гарах</button>
    </div>
  </div>
</div>

<div class="bnav">
  <button id="tabHome" class="on" type="button"><span>🪑</span><span>Ширээ</span></button>
  <button id="tabProfile" type="button"><span>👤</span><span>Миний</span></button>
</div>

<div id="gameScreen">
  <div class="g-top">
    <div style="display:flex;align-items:center;gap:6px">
      <button id="btnBack" class="icon-btn" type="button">←</button>
      <span id="rTitle">Ширээ</span>
    </div>
    <div>
      <button id="btnAddBot" class="btn-sm" style="background:rgba(255,255,255,.2)" type="button">+ Бот</button>
      <button id="btnStart" class="btn-sm" style="background:#f59e0b;color:#111" type="button">Тараах</button>
    </div>
  </div>

  <div id="oppTop" class="seats-top"></div>

  <div class="center-zone">
    <div class="deck-area">
      <div id="trumpBox"></div>
      <div class="deck-back" id="deckCount">32</div>
    </div>
    <div id="tableCards" class="table-cards"></div>
  </div>

  <div class="me-zone">
    <div class="status-bar" id="statusBar"></div>
    <div class="me-row">
      <div class="seat" id="meSeat"></div>
      <div class="act-col" id="actCol">
        <button id="btnIn" class="btn-in" type="button">Орно</button>
        <button id="btnFold" class="btn-fold" type="button">Хаяна</button>
      </div>
    </div>
    <div id="handRow" class="hand-row"></div>
  </div>
</div>

<div id="createModal" class="modal">
  <div class="modal-card">
    <h3 style="margin-top:0">Цоожтой ширээ үүсгэх</h3>
    <input id="cTitle" class="inp" placeholder="Ширээний нэр (ж: Найзууд)">
    <input id="cPin" class="inp" placeholder="4 оронтой PIN код">
    <select id="cMax" class="inp"><option value="2">2 тоглогч</option><option value="4">4 тоглогч</option><option value="5" selected>5 тоглогч</option></select>
    <label style="display:flex;align-items:center;gap:8px;margin:8px 0"><input id="cBots" type="checkbox"> Хоосон суудалд бот нэмэх</label>
    <button id="btnCreateGo" class="btn-pri" type="button">Ширээ нээх</button>
    <button id="btnCreateCancel" class="btn-outline" style="margin-bottom:0" type="button">Болих</button>
  </div>
</div>

<div id="joinModal" class="modal">
  <div class="modal-card">
    <h3 style="margin-top:0">Цоожтой ширээнд суух</h3>
    <input id="jCode" class="inp" placeholder="Өрөөний код (4 үсэг/тоо)">
    <input id="jPin" class="inp" placeholder="PIN код">
    <button id="btnJoinGo" class="btn-pri" type="button">Орох</button>
    <button id="btnJoinCancel" class="btn-outline" style="margin-bottom:0" type="button">Болих</button>
  </div>
</div>

<script>
let roomCode="", pid="", timer=null;
let user = JSON.parse(localStorage.getItem("muushig_profile") || "null");

function $(id){ return document.getElementById(id); }

function init(){
  $("tabHome").onclick = () => switchTab("home");
  $("tabProfile").onclick = () => switchTab("profile");
  $("btnLogin").onclick = () => auth("login");
  $("btnRegister").onclick = () => auth("register");
  $("btnLogout").onclick = logout;
  $("btnQuickPlay").onclick = quickPlay;
  $("btnOpenCreate").onclick = () => $("createModal").classList.add("open");
  $("btnCreateCancel").onclick = () => $("createModal").classList.remove("open");
  $("btnCreateGo").onclick = createRoom;
  $("btnOpenJoin").onclick = () => $("joinModal").classList.add("open");
  $("btnJoinCancel").onclick = () => $("joinModal").classList.remove("open");
  $("btnJoinGo").onclick = joinRoom;
  $("btnRefresh").onclick = loadLobby;
  $("btnBack").onclick = backHome;
  $("btnAddBot").onclick = addBot;
  $("btnStart").onclick = startGame;
  $("btnIn").onclick = () => sendAction("in");
  $("btnFold").onclick = () => sendAction("fold");
  syncProfileUI();
  loadLobby();
}

function switchTab(t){
  $("homeScreen").classList.toggle("active", t==="home");
  $("profileScreen").classList.toggle("active", t==="profile");
  $("tabHome").classList.toggle("on", t==="home");
  $("tabProfile").classList.toggle("on", t==="profile");
  if(t==="home") loadLobby();
}

function syncProfileUI(){
  if(user && user.username){
    $("authBox").style.display="none";
    $("profBox").style.display="block";
    $("pName").textContent=user.username;
    $("pUid").textContent=user.uid || "-";
    $("sPlayed").textContent=user.played || 0;
    $("sWins").textContent=user.wins || 0;
    $("sPoints").textContent=user.points || 0;
  } else {
    $("authBox").style.display="block";
    $("profBox").style.display="none";
  }
}

async function auth(mode){
  const username = $("uName").value.trim();
  const password = $("uPass").value;
  const r = await fetch("/api/auth/"+mode, {
    method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify({username, password})
  }).then(x=>x.json());
  if(r.error) return alert(r.error);
  user = r;
  localStorage.setItem("muushig_profile", JSON.stringify(user));
  syncProfileUI();
}

function logout(){
  user = null;
  localStorage.removeItem("muushig_profile");
  syncProfileUI();
}

function myName(){
  return (user && user.username) ? user.username : "Зочин";
}

async function loadLobby(){
  const r = await fetch("/api/lobby").then(x=>x.json());
  const el = $("roomsList");
  const rooms = r.rooms || [];
  el.innerHTML = "";
  if(!rooms.length){ el.innerHTML = "<p style='color:#6b7280;font-size:14px'>Одоогоор ширээ алга.</p>"; return; }
  rooms.forEach(rm => {
    const row = document.createElement("div"); row.className = "room-row";
    const info = document.createElement("div");
    info.innerHTML = "<b>" + (rm.locked ? "🔒 " : "") + rm.title + "</b><br><small style='color:#6b7280'>Код: " + rm.code + " • " + rm.playerCount + "/" + rm.maxPlayers + "</small>";
    const btn = document.createElement("button"); btn.className = "btn-sm"; btn.type="button"; btn.textContent = "Орох";
    btn.onclick = () => quickJoin(rm.code, rm.locked);
    row.appendChild(info); row.appendChild(btn); el.appendChild(row);
  });
}

async function quickPlay(){
  const r = await fetch("/api/room/create", {
    method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify({name: myName(), title: "Ширээ " + Math.floor(10+Math.random()*89), maxPlayers: 5, withBots: true})
  }).then(x=>x.json());
  if(r.error) return alert(r.error);
  enter(r);
}

async function createRoom(){
  const title = $("cTitle").value.trim();
  const pin = $("cPin").value.trim();
  const maxPlayers = Number($("cMax").value);
  const withBots = $("cBots").checked;
  const r = await fetch("/api/room/create", {
    method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify({name: myName(), title, pin, maxPlayers, withBots})
  }).then(x=>x.json());
  if(r.error) return alert(r.error);
  $("createModal").classList.remove("open");
  enter(r);
}

async function joinRoom(){
  const code = $("jCode").value.trim().toUpperCase();
  const pin = $("jPin").value.trim();
  const r = await fetch("/api/room/join", {
    method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify({code, name: myName(), pin})
  }).then(x=>x.json());
  if(r.error) return alert(r.error);
  $("joinModal").classList.remove("open");
  enter(r);
}

async function quickJoin(code, locked){
  const pin = locked ? (prompt("Өрөөний PIN кодыг оруулна уу:") || "") : "";
  const r = await fetch("/api/room/join", {
    method:"POST", headers:{"content-type":"application/json"},
    body: JSON.stringify({code, name: myName(), pin})
  }).then(x=>x.json());
  if(r.error) return alert(r.error);
  enter(r);
}

function enter(r){
  roomCode = r.code; pid = r.pid;
  $("gameScreen").classList.add("active");
  render(r.room);
  clearInterval(timer);
  timer = setInterval(poll, 2000);
}

function backHome(){
  clearInterval(timer);
  roomCode = "";
  $("gameScreen").classList.remove("active");
  loadLobby();
}

async function poll(){
  if(!roomCode) return;
  const r = await fetch("/api/room/state?code="+roomCode+"&pid="+pid).then(x=>x.json());
  if(r.room) render(r.room);
}

async function addBot(){
  const r = await fetch("/api/room/add-bot", {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({code: roomCode, pid})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  render(r.room);
}

async function startGame(){
  const r = await fetch("/api/room/start", {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({code: roomCode, pid})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  render(r.room);
}

async function sendAction(action){
  const r = await fetch("/api/room/action", {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({code: roomCode, pid, action})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  render(r.room);
}

async function playCard(cardId){
  const r = await fetch("/api/room/play", {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({code: roomCode, pid, cardId})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  render(r.room);
}

function makeCardEl(c, onPick){
  const d = document.createElement("div");
  d.className = "p-card" + ((c.s==="♥"||c.s==="♦") ? " red" : "");
  d.innerHTML = "<span>"+c.r+" "+c.s+"</span><span class='big'>"+c.s+"</span>";
  if(onPick) d.onclick = () => onPick(c.id);
  return d;
}

function seatEl(p, isTurn){
  const s = document.createElement("div"); s.className = "seat";
  const av = document.createElement("div"); av.className = "av" + (isTurn ? " turn" : "");
  av.textContent = p.isBot ? "🤖" : "👤";
  const badge = document.createElement("div"); badge.className = "score-badge"; badge.textContent = p.score ?? 15;
  av.appendChild(badge);
  const nm = document.createElement("div"); nm.className = "seat-name"; nm.textContent = p.name;
  s.appendChild(av); s.appendChild(nm);
  if(p.action){ const a = document.createElement("div"); a.className="seat-act"; a.textContent=p.action; s.appendChild(a); }
  return s;
}

function render(room){
  $("rTitle").textContent = (room.locked ? "🔒 " : "") + (room.title || ("Ширээ " + room.code));
  $("deckCount").textContent = room.deckCount ?? 32;
  const tb = $("trumpBox"); tb.innerHTML = "";
  if(room.trump) tb.appendChild(makeCardEl(room.trump, null));

  const opp = $("oppTop"); opp.innerHTML = "";
  room.players.filter(p => p.id !== pid).forEach(p => opp.appendChild(seatEl(p, room.turnPid === p.id)));

  const me = room.players.find(p => p.id === pid);
  const ms = $("meSeat"); ms.innerHTML = "";
  if(me) ms.appendChild(seatEl(me, room.turnPid === me.id));

  const tc = $("tableCards"); tc.innerHTML = "";
  (room.table || []).forEach(t => tc.appendChild(makeCardEl(t.card, null)));

  const hr = $("handRow"); hr.innerHTML = "";
  (me && me.hand ? me.hand : []).forEach(c => hr.appendChild(makeCardEl(c, playCard)));

  $("statusBar").textContent = room.state === "lobby"
    ? "Бэлэн болмогц дээрх 'Тараах' товчийг дарна уу."
    : (room.turnPid === pid ? "ТАНЫ ЭЭЛЖ! Орно/Хаяна сонгох эсвэл хөзөр дээр дарна уу." : "Бусад тоглогчийг хүлээж байна...");
}

init();
</script></body></html>`;
