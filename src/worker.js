const SUITS = ["♠", "♥", "♦", "♣"];
const RANKS = ["7", "8", "9", "10", "J", "Q", "K", "A"];

function makeDeck() {
  const deck = [];
  for (const s of SUITS) for (const r of RANKS) deck.push({ s, r, id: r + s });
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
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

    if (url.pathname === "/api/room/create" && request.method === "POST") {
      const { name } = await request.json().catch(() => ({}));
      const code = Math.random().toString(36).slice(2, 6).toUpperCase();
      const pid = crypto.randomUUID().slice(0, 8);
      const room = {
        code,
        state: "lobby",
        players: [{ id: pid, name: String(name || "Тоглогч 1").slice(0, 20), score: 15, hand: [] }],
        trump: null,
        table: [],
        turnIndex: 0,
        updatedAt: Date.now(),
      };
      await env.MUUSHIG_DB.put(`room:${code}`, JSON.stringify(room), { expirationTtl: 86400 });
      return json({ code, pid, room: sanitize(room, pid) });
    }

    if (url.pathname === "/api/room/join" && request.method === "POST") {
      const { code, name } = await request.json().catch(() => ({}));
      const key = `room:${String(code || "").toUpperCase()}`;
      const raw = await env.MUUSHIG_DB.get(key);
      if (!raw) return json({ error: "Өрөө олдсонгүй" }, 404);
      const room = JSON.parse(raw);
      if (room.players.length >= 5) return json({ error: "Өрөө дүүрсэн байна (дээд тал нь 5)" }, 400);
      const pid = crypto.randomUUID().slice(0, 8);
      room.players.push({ id: pid, name: String(name || "Тоглогч").slice(0, 20), score: 15, hand: [] });
      room.updatedAt = Date.now();
      await env.MUUSHIG_DB.put(key, JSON.stringify(room), { expirationTtl: 86400 });
      return json({ code: room.code, pid, room: sanitize(room, pid) });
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
      if (room.players.length < 2) return json({ error: "Ядаж 2 тоглогч хэрэгтэй" }, 400);

      const deck = makeDeck();
      room.players.forEach((p) => { p.hand = deck.splice(0, 5); });
      room.trump = deck.pop() || null;
      room.table = [];
      room.state = "playing";
      room.turnIndex = 0;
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
      await env.MUUSHIG_DB.put(key, JSON.stringify(room), { expirationTtl: 86400 });
      return json({ room: sanitize(room, pid) });
    }

    return new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
};

function sanitize(room, myPid) {
  return {
    code: room.code,
    state: room.state,
    trump: room.trump,
    table: room.table,
    turnPid: room.players[room.turnIndex]?.id || null,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      handCount: p.hand.length,
      hand: p.id === myPid ? p.hand : null,
    })),
  };
}

const HTML = `<!doctype html>
<html lang="mn">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Муушиг Онлайн — Өрөө</title>
<style>
  body{margin:0;font-family:system-ui,sans-serif;background:#0b3b2e;color:#fff;padding:14px}
  .box{max-width:520px;margin:0 auto;background:rgba(0,0,0,.35);border:1px solid rgba(255,255,255,.15);border-radius:16px;padding:16px}
  input,button{width:100%;box-sizing:border-box;padding:11px;border-radius:10px;border:none;font-size:15px;margin-top:8px}
  input{background:#fff;color:#111}
  button{background:#f59e0b;color:#111;font-weight:700;cursor:pointer}
  button.sec{background:#10b981;color:#052e16}
  .cards{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
  .card{background:#fff;color:#111;border-radius:10px;padding:14px 12px;font-weight:800;font-size:18px;min-width:54px;text-align:center;cursor:pointer;box-shadow:0 4px 10px rgba(0,0,0,.35)}
  .red{color:#dc2626}
  .pill{display:inline-block;background:rgba(255,255,255,.15);padding:4px 10px;border-radius:999px;font-size:13px;margin:2px}
</style>
</head>
<body>
<div class="box" id="app">
  <h2 style="margin:0 0 8px">🃏 Муушиг Онлайн</h2>
  <div id="lobby">
    <input id="name" placeholder="Таны нэр (ж: Болд)" />
    <button onclick="createRoom()">+ Шинэ өрөө нээх</button>
    <input id="code" placeholder="Өрөөний код (4 үсэг/тоо)" />
    <button class="sec" onclick="joinRoom()">Өрөөнд орох</button>
  </div>
  <div id="game" style="display:none">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <div>Өрөө: <b id="rCode"></b></div>
      <div id="trump"></div>
    </div>
    <div id="players" style="margin:10px 0"></div>
    <button id="startBtn" onclick="startGame()">Хөзөр тараах / Эхлүүлэх</button>
    <h4 style="margin:14px 0 4px">Ширээн дээр:</h4>
    <div class="cards" id="table"></div>
    <h4 style="margin:14px 0 4px">Таны хөзөр:</h4>
    <div class="cards" id="hand"></div>
    <div id="status" style="margin-top:10px;font-size:13px;opacity:.9"></div>
  </div>
</div>
<script>
let roomCode = "", pid = "", timer = null;
const params = new URLSearchParams(location.search);
if (params.get("room")) document.getElementById("code").value = params.get("room");

async function createRoom(){
  const name = document.getElementById("name").value.trim() || "Тоглогч 1";
  const r = await fetch("/api/room/create", { method:"POST", body: JSON.stringify({ name }) }).then(r=>r.json());
  if (r.error) return alert(r.error);
  enter(r);
}
async function joinRoom(){
  const name = document.getElementById("name").value.trim() || "Тоглогч";
  const code = document.getElementById("code").value.trim().toUpperCase();
  const r = await fetch("/api/room/join", { method:"POST", body: JSON.stringify({ code, name }) }).then(r=>r.json());
  if (r.error) return alert(r.error);
  enter(r);
}
function enter(r){
  roomCode = r.code; pid = r.pid;
  document.getElementById("lobby").style.display = "none";
  document.getElementById("game").style.display = "block";
  document.getElementById("rCode").textContent = roomCode;
  render(r.room);
  clearInterval(timer);
  timer = setInterval(poll, 2000);
}
async function poll(){
  if (!roomCode) return;
  const r = await fetch(\`/api/room/state?code=\${roomCode}&pid=\${pid}\`).then(r=>r.json());
  if (r.room) render(r.room);
}
async function startGame(){
  const r = await fetch("/api/room/start", { method:"POST", body: JSON.stringify({ code: roomCode, pid }) }).then(r=>r.json());
  if (r.error) return alert(r.error);
  render(r.room);
}
async function playCard(cardId){
  const r = await fetch("/api/room/play", { method:"POST", body: JSON.stringify({ code: roomCode, pid, cardId }) }).then(r=>r.json());
  if (r.error) return alert(r.error);
  render(r.room);
}
function cardEl(c, onclick){
  const isRed = c.s === "♥" || c.s === "♦";
  return \`<div class="card \${isRed ? 'red' : ''}" \${onclick ? \`onclick="\${onclick}"\` : ""}>\${c.r}\${c.s}</div>\`;
}
function render(room){
  document.getElementById("trump").innerHTML = room.trump ? \`Козер: <b>\${room.trump.r}\${room.trump.s}</b>\` : "";
  document.getElementById("players").innerHTML = room.players.map(p =>
    \`<span class="pill">\${p.id === room.turnPid ? "👉 " : ""}\${p.name} (\${p.handCount} ш)</span>\`
  ).join("");
  document.getElementById("table").innerHTML = room.table.map(t => cardEl(t.card)).join("") || "<span style='opacity:.6'>Хоосон</span>";
  const me = room.players.find(p => p.id === pid);
  document.getElementById("hand").innerHTML = (me && me.hand ? me.hand : []).map(c =>
    cardEl(c, \`playCard('\${c.id}')\`)
  ).join("");
  document.getElementById("status").textContent =
    room.state === "lobby" ? "Найзуудаа орж ирсний дараа 'Хөзөр тараах' дарна уу." :
    (room.turnPid === pid ? "ТАНЫ ЭЭЛЖ! Хөзрөө дарж хаяна уу." : "Бусад тоглогчийг хүлээж байна...");
}
</script>
</body>
</html>`;
