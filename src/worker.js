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
    title: room.title || `${room.players[0]?.name || "Тоглогч"}-ийн ширээ`,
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
      await env.MUUSHIG_DB.put(key, JSON.stringify({ username: uname, passwordHash: await hashPassword(password), token, createdAt: Date.now() }));
      await env.MUUSHIG_DB.put(`session:${token}`, uname, { expirationTtl: 604800 });
      return json({ username: uname, token });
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
      return json({ username: user.username, token });
    }

    if (url.pathname === "/api/lobby" && request.method === "GET") {
      const raw = await env.MUUSHIG_DB.get("lobby:rooms");
      return json({ rooms: raw ? JSON.parse(raw) : [] });
    }

    if (url.pathname === "/api/room/create" && request.method === "POST") {
      const { name, title, pin, maxPlayers, withBots } = await request.json().catch(() => ({}));
      const code = Math.random().toString(36).slice(2, 6).toUpperCase();
      const pid = crypto.randomUUID().slice(0, 8);
      const cap = Math.min(5, Math.max(2, Number(maxPlayers) || 4));
      const cleanPin = String(pin || "").trim().slice(0, 6);
      const hostName = String(name || "Тоглогч 1").slice(0, 20);
      const players = [{ id: pid, name: hostName, score: 15, hand: [], isBot: false }];
      if (withBots) {
        for (let i = 1; i < cap; i++) {
          players.push({ id: `bot_${crypto.randomUUID().slice(0, 6)}`, name: BOT_NAMES[(i - 1) % BOT_NAMES.length], score: 15, hand: [], isBot: true });
        }
      }
      const room = { code, title: String(title || `${hostName}-ийн ширээ`).slice(0, 30), pin: cleanPin, maxPlayers: cap, state: "lobby", players, trump: null, table: [], turnIndex: 0, updatedAt: Date.now() };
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
      room.players.push({ id: pid, name: String(name || "Тоглогч").slice(0, 20), score: 15, hand: [], isBot: false });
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
      room.players.push({ id: `bot_${crypto.randomUUID().slice(0, 6)}`, name: BOT_NAMES[botIdx % BOT_NAMES.length], score: 15, hand: [], isBot: true });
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
      room.players.forEach((p) => { p.hand = deck.splice(0, 5); });
      room.trump = deck.pop() || null;
      room.table = [];
      room.state = "playing";
      room.turnIndex = 0;
      room.updatedAt = Date.now();
      await runBotsIfNeeded(env.MUUSHIG_DB, room, key);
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
    trump: room.trump,
    table: room.table,
    turnPid: room.players[room.turnIndex]?.id || null,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      isBot: Boolean(p.isBot),
      handCount: p.hand.length,
      hand: p.id === myPid ? p.hand : [],
    })),
  };
}

const HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Муушиг Онлайн</title>
<style>
body{margin:0;font-family:system-ui,sans-serif;background:#0d472a;color:#fff;padding:16px}
.box{max-width:520px;margin:0 auto;background:#135c38;padding:16px;border-radius:14px}
input,select,button{width:100%;box-sizing:border-box;padding:10px;margin:6px 0;border-radius:8px;border:0;font-size:15px}
button{cursor:pointer;font-weight:700;background:#f59e0b;color:#111}
.btn-green{background:#10b981;color:#fff}.btn-gray{background:#374151;color:#fff}
.row{display:flex;gap:8px}.row>*{flex:1}
.room-card{background:#0b3822;padding:10px;border-radius:10px;margin:8px 0;display:flex;justify-content:space-between;align-items:center}
.card{display:inline-block;background:#fff;color:#111;padding:10px 12px;border-radius:8px;margin:4px;font-weight:700;cursor:pointer}
.card.red{color:#dc2626}.pill{background:#f59e0b;color:#111;padding:2px 6px;border-radius:999px;font-size:12px;margin-left:6px}
</style></head><body>
<div class="box">
  <div id="authBox">
    <h2>🃏 Муушиг Онлайн — Нэвтрэх</h2>
    <input id="uName" placeholder="Хэрэглэгчийн нэр (ж: bold)">
    <input id="uPass" type="password" placeholder="Нууц үг (4+ тэмдэгт)">
    <div class="row">
      <button id="btnLogin" type="button">Нэвтрэх</button>
      <button id="btnRegister" class="btn-green" type="button">Бүртгүүлэх</button>
    </div>
  </div>

  <div id="lobby" style="display:none">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <div>Нэвтэрсэн: <b id="meLabel"></b></div>
      <button id="btnLogout" class="btn-gray" style="width:auto;padding:6px 12px" type="button">Гарах</button>
    </div>
    <input id="name" placeholder="Ширээн дээр харагдах нэр">
    <input id="title" placeholder="Ширээний нэр (ж: Найзуудын ширээ)">
    <div class="row">
      <input id="pin" placeholder="PIN код (хоосон = нээлттэй)">
      <select id="maxPlayers"><option value="2">2 хүн</option><option value="4" selected>4 хүн</option><option value="5">5 хүн</option></select>
    </div>
    <label style="display:flex;align-items:center;gap:8px;margin:6px 0"><input id="withBots" type="checkbox" style="width:auto"> Хоосон суудалд бот нэмэх (шууд соло)</label>
    <button id="btnCreate" type="button">+ Шинэ өрөө нээх</button>
    <div class="row">
      <input id="code" placeholder="Өрөөний код (4 үсэг/тоо)">
      <input id="joinPin" placeholder="PIN (хэрэв түгжээтэй бол)">
    </div>
    <button id="btnJoin" class="btn-green" type="button">Өрөөнд орох</button>
    <h3>Идэвхтэй ширээнүүд <button id="btnRefresh" class="btn-gray" style="width:auto;padding:4px 10px" type="button">Шинэчлэх</button></h3>
    <div id="roomsList"></div>
  </div>

  <div id="game" style="display:none">
    <div>Өрөө: <b id="rCode"></b> <span id="rTitle"></span></div>
    <div id="trump"></div>
    <div id="players"></div>
    <div class="row">
      <button id="btnAddBot" class="btn-green" type="button">+ Бот нэмэх</button>
      <button id="btnStart" type="button">Хөзөр тараах</button>
    </div>
    <h4>Ширээ</h4>
    <div id="table"></div>
    <h4>Миний хөзөр</h4>
    <div id="hand"></div>
    <p id="status"></p>
    <button id="btnBack" class="btn-gray" type="button">Лобби руу буцах</button>
  </div>
</div>
<script>
let roomCode="", pid="", timer=null, currentUser=localStorage.getItem("muushig_user")||"";
function init(){
  document.getElementById("btnLogin").onclick=()=>auth("login");
  document.getElementById("btnRegister").onclick=()=>auth("register");
  document.getElementById("btnLogout").onclick=logout;
  document.getElementById("btnCreate").onclick=createRoom;
  document.getElementById("btnJoin").onclick=joinRoom;
  document.getElementById("btnRefresh").onclick=loadLobby;
  document.getElementById("btnAddBot").onclick=addBot;
  document.getElementById("btnStart").onclick=startGame;
  document.getElementById("btnBack").onclick=backLobby;
  if(currentUser) showLobby();
}
async function auth(mode){
  const username=document.getElementById("uName").value.trim();
  const password=document.getElementById("uPass").value;
  const r=await fetch("/api/auth/"+mode,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username,password})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  currentUser=r.username;
  localStorage.setItem("muushig_user",currentUser);
  showLobby();
}
function logout(){ localStorage.removeItem("muushig_user"); currentUser=""; location.reload(); }
function showLobby(){
  document.getElementById("authBox").style.display="none";
  document.getElementById("game").style.display="none";
  document.getElementById("lobby").style.display="block";
  document.getElementById("meLabel").textContent=currentUser;
  if(!document.getElementById("name").value) document.getElementById("name").value=currentUser;
  loadLobby();
}
async function loadLobby(){
  const r=await fetch("/api/lobby").then(x=>x.json());
  const el=document.getElementById("roomsList");
  const rooms=r.rooms||[];
  el.innerHTML="";
  if(!rooms.length){ el.innerHTML="<p>Одоогоор нээлттэй ширээ алга.</p>"; return; }
  rooms.forEach(rm=>{
    const row=document.createElement("div"); row.className="room-card";
    const info=document.createElement("div");
    info.innerHTML="<b>"+(rm.locked?"🔒 ":"")+rm.title+"</b><br><small>Код: "+rm.code+" • "+rm.playerCount+"/"+rm.maxPlayers+"</small>";
    const btn=document.createElement("button");
    btn.className="btn-green"; btn.style.width="auto"; btn.style.padding="8px 14px"; btn.type="button"; btn.textContent="Орох";
    btn.onclick=()=>quickJoin(rm.code,rm.locked);
    row.appendChild(info); row.appendChild(btn); el.appendChild(row);
  });
}
async function quickJoin(code,locked){
  const pin=locked?prompt("Өрөөний PIN кодыг оруулна уу:")||"":"";
  const name=document.getElementById("name").value.trim()||currentUser||"Тоглогч";
  const r=await fetch("/api/room/join",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code,name,pin})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  enter(r);
}
async function createRoom(){
  const name=document.getElementById("name").value.trim()||currentUser||"Тоглогч 1";
  const title=document.getElementById("title").value.trim();
  const pin=document.getElementById("pin").value.trim();
  const maxPlayers=Number(document.getElementById("maxPlayers").value);
  const withBots=document.getElementById("withBots").checked;
  const r=await fetch("/api/room/create",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name,title,pin,maxPlayers,withBots})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  enter(r);
}
async function joinRoom(){
  const name=document.getElementById("name").value.trim()||currentUser||"Тоглогч";
  const code=document.getElementById("code").value.trim().toUpperCase();
  const pin=document.getElementById("joinPin").value.trim();
  const r=await fetch("/api/room/join",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code,name,pin})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  enter(r);
}
function enter(r){
  roomCode=r.code; pid=r.pid;
  document.getElementById("lobby").style.display="none";
  document.getElementById("game").style.display="block";
  document.getElementById("rCode").textContent=roomCode;
  render(r.room);
  clearInterval(timer);
  timer=setInterval(poll,2000);
}
function backLobby(){ clearInterval(timer); roomCode=""; showLobby(); }
async function poll(){
  if(!roomCode) return;
  const r=await fetch("/api/room/state?code="+roomCode+"&pid="+pid).then(x=>x.json());
  if(r.room) render(r.room);
}
async function addBot(){
  const r=await fetch("/api/room/add-bot",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:roomCode,pid})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  render(r.room);
}
async function startGame(){
  const r=await fetch("/api/room/start",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:roomCode,pid})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  render(r.room);
}
async function playCard(cardId){
  const r=await fetch("/api/room/play",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({code:roomCode,pid,cardId})}).then(x=>x.json());
  if(r.error) return alert(r.error);
  render(r.room);
}
function renderCards(targetId,cards,onPick){
  const el=document.getElementById(targetId);
  el.innerHTML="";
  (cards||[]).forEach(c=>{
    const d=document.createElement("div");
    d.className="card"+((c.s==="♥"||c.s==="♦")?" red":"");
    d.textContent=c.r+c.s;
    if(onPick) d.onclick=()=>onPick(c.id);
    el.appendChild(d);
  });
}
function render(room){
  document.getElementById("rTitle").textContent=(room.locked?"🔒 ":"")+(room.title||"");
  document.getElementById("trump").innerHTML=room.trump?"Козер: <b>"+room.trump.r+room.trump.s+"</b>":"";
  document.getElementById("players").innerHTML=room.players.map(p=>'<div>'+(room.turnPid===p.id?'<span class="pill">ЭЭЛЖ</span> ':'')+p.name+(p.isBot?' 🤖':'')+' ('+p.handCount+' ш)</div>').join("");
  renderCards("table",(room.table||[]).map(t=>t.card),null);
  const me=room.players.find(p=>p.id===pid);
  renderCards("hand",me&&me.hand?me.hand:[],playCard);
  document.getElementById("status").textContent=room.state==="lobby"?"Бот нэмээд эсвэл найзуудаа орохоор 'Хөзөр тараах' дарна уу.":(room.turnPid===pid?"ТАНЫ ЭЭЛЖ! Хөзрөө дарж хаяна уу.":"Бусад тоглогчийг хүлээж байна...");
}
init();
</script></body></html>`;
