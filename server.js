const express = require('express');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const db = require('./db');

// Push a completed settlement (cash/TnG/bank) to the youth-budget site.
// This is NOT called automatically on save anymore — the owner presses a
// dedicated "정산 전송" button, which hits the /send-to-finance route below.
// Returns a promise so that route can report success/failure back to the UI.
function notifyYouthBudget(record) {
  return new Promise((resolve, reject) => {
    const url = process.env.YOUTH_BUDGET_URL;
    const secret = process.env.SETTLEMENT_WEBHOOK_SECRET;
    if (!url || !secret) {
      return reject(new Error('연동 설정이 안 되어 있어요 (YOUTH_BUDGET_URL / SETTLEMENT_WEBHOOK_SECRET)'));
    }
    try {
      const target = new URL('/api/webhook/cafe-settlement', url);
      // 카페(jusumcafe)가 세는 현금/터치앤고/은행은 카페 자신의 서랍/지갑/
      // 계좌일 뿐이고, 파이낸스가 들고 있는 현금/터치앤고/은행 전체(회비·
      // 수동입력 포함)와 같은 숫자가 아니다. 그래서 셋 다 절대 금액을 그대로
      // 보내지 않고, 이번 정산으로 카페 쪽에서 "얼마나 늘었는지"(increase)만
      // 계산해서 보내고, 파이낸스 쪽에서 자기 잔액에 더하게 한다 — 전에는
      // 현금/은행만 절대값으로 보내서, 파이낸스가 따로 들고 있던 현금/은행
      // 잔액이 카페 쪽 숫자로 통째로 덮어써져 사라지는 버그가 있었다.
      const cashIncrease = record.actualCash - (record.prevCash || 0);
      const tngIncrease = record.actualTng - (record.prevTng || 0);
      const bankIncrease = (typeof record.actualBank === 'number' ? record.actualBank : 0) - (record.prevBank || 0);
      const payload = JSON.stringify({
        date: record.date,
        // 같은 정산 건(record.id)을 나중에 고쳐서 다시 보내는 경우(아래
        // PUT /settlements/:id), 파이낸스 쪽이 "새 증가분"이 아니라 "이전에
        // 적용한 증가분에 대한 정정"으로 처리하도록 묶어주는 식별자.
        externalId: 'cafepos_settlement_' + record.id,
        cashIncrease,
        tngIncrease,
        bankIncrease,
        memo: '카페 정산 전송'
      });
      const req = https.request(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'X-Webhook-Secret': secret },
        timeout: 10000 // youth-budget unreachable/hung shouldn't hang this request forever
      }, (res) => {
        res.resume();
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error('youth-budget webhook returned ' + res.statusCode));
      });
      req.on('timeout', () => req.destroy(new Error('youth-budget webhook request timed out')));
      req.on('error', (e) => reject(e));
      req.write(payload);
      req.end();
    } catch (e) {
      reject(e);
    }
  });
}

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'changeme123';

if (ADMIN_PASS === 'changeme123') {
  console.warn('[cafe-pos] WARNING: using the default admin password. Set ADMIN_USER / ADMIN_PASS env vars before going live.');
}

// Optional second admin account (e.g. a temporary/emergency login). Set
// ADMIN_USER2 / ADMIN_PASS2 as env vars; remove them to delete the account.
const ADMIN_ACCOUNTS = [{ user: ADMIN_USER, pass: ADMIN_PASS }];
if (process.env.ADMIN_USER2 && process.env.ADMIN_PASS2) {
  ADMIN_ACCOUNTS.push({ user: process.env.ADMIN_USER2, pass: process.env.ADMIN_PASS2 });
  console.warn('[cafe-pos] NOTE: a second admin account (ADMIN_USER2) is active. Remove ADMIN_USER2/ADMIN_PASS2 when you no longer need it.');
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(Buffer.from(String(a).padEnd(128)), Buffer.from(String(b).padEnd(128)));
}

// ---- very small HTTP Basic Auth, no extra dependency ----
// Brute-force protection: after 5 wrong attempts from one IP, that IP is
// locked out from trying again for 15 minutes. Successful logins reset it.
const FAILED_ATTEMPT_LIMIT = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const failedAttempts = new Map(); // ip -> { count, lockedUntil }

function clientIp(req) {
  // X-Forwarded-For is "client, proxy1, proxy2, ..." where each hop APPENDS
  // the IP it saw — so the LEFTMOST entry is whatever the original caller
  // claimed (an attacker can send their own fake X-Forwarded-For header),
  // while the RIGHTMOST entry is the one Railway's own trusted edge appended
  // from the real TCP connection, and can't be spoofed by the caller. Using
  // the leftmost entry let an attacker rotate a fake IP per request to dodge
  // the brute-force lockout below entirely.
  const header = req.headers['x-forwarded-for'];
  if (header) {
    const parts = header.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

function requireAdmin(req, res, next) {
  const ip = clientIp(req);
  const record = failedAttempts.get(ip);
  if (record && record.lockedUntil && record.lockedUntil > Date.now()) {
    const waitMin = Math.ceil((record.lockedUntil - Date.now()) / 60000);
    return res.status(429).send(`Too many failed attempts. Try again in about ${waitMin} minute(s).`);
  }

  const header = req.headers.authorization || '';
  const [scheme, encoded] = header.split(' ');
  if (scheme === 'Basic' && encoded) {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    const user = decoded.slice(0, sep);
    const pass = decoded.slice(sep + 1);
    const matched = ADMIN_ACCOUNTS.some((acc) => safeEqual(user, acc.user) && safeEqual(pass, acc.pass));
    if (matched) {
      failedAttempts.delete(ip);
      return next();
    }
  }

  const next_count = (record && record.count ? record.count : 0) + 1;
  if (next_count >= FAILED_ATTEMPT_LIMIT) {
    failedAttempts.set(ip, { count: next_count, lockedUntil: Date.now() + LOCKOUT_MS });
  } else {
    failedAttempts.set(ip, { count: next_count, lockedUntil: 0 });
  }

  res.set('WWW-Authenticate', 'Basic realm="Cafe Admin"');
  return res.status(401).send('Authentication required.');
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Free-text fields (memo/author/device/cashier/item names/...) come in from
// endpoints nobody has to log in to call (the till, the expense/inventory
// entry screens). They're rendered later in the admin page, so they're
// trimmed and length-capped here (defense in depth — the real XSS defense
// is escaping on the way OUT, in admin.html) and control characters are
// stripped so a stray byte can't do anything odd client-side.
function sanitizeText(s, maxLen) {
  if (typeof s !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
}

// The business runs on Malaysia time; "today" and every order's "day" are
// always computed in Asia/Kuala_Lumpur, never the server's own UTC clock —
// otherwise orders near midnight land on the wrong day and times look off
// by 8 hours wherever they're shown.
const MY_TZ = 'Asia/Kuala_Lumpur';
const myDateFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: MY_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
function myDateStr(d) {
  return myDateFormatter.format(d);
}
function todayStr(d) {
  const dt = d ? new Date(d) : new Date();
  return myDateStr(dt);
}

// "2026-11-15" -> "2026-11-16" (MY_TZ calendar day), for suggesting a
// default 매출 시작일 right after the last settled date.
function nextDayStr(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  const pad = (n) => String(n).padStart(2, '0');
  return dt.getUTCFullYear() + '-' + pad(dt.getUTCMonth() + 1) + '-' + pad(dt.getUTCDate());
}

// End of a given MY_TZ calendar day (23:59:59.999 local), as a UTC ISO
// string — used to cap a settlement to a specific business date (e.g.
// settling on Monday for Sunday's sales) instead of always "right now".
// MY_TZ has no DST, so it's always a fixed +08:00 offset.
function endOfDayIso(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const nextDayMidnightUtcMs = Date.UTC(y, m - 1, d + 1, 0, 0, 0, 0) - 8 * 3600 * 1000;
  return new Date(nextDayMidnightUtcMs - 1).toISOString();
}

// The instant just before a given MY_TZ calendar day starts — i.e. the end
// of the previous day. Used to turn an inclusive "매출 시작일" into the
// exclusive lower bound recordedTotalsSince expects.
function justBeforeDayIso(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const startOfDayUtcMs = Date.UTC(y, m - 1, d, 0, 0, 0, 0) - 8 * 3600 * 1000;
  return new Date(startOfDayUtcMs - 1).toISOString();
}

// ---------------- Public pages ----------------
app.use(express.static(path.join(__dirname, 'public')));

// ---------------- Public API (used by the till / entry pages, no login) ----------------

// Menu is read-only here; reordering is an admin-only action (see below).
app.get('/api/menu', (req, res) => {
  res.json(db.getMenu());
});

function reorderMenu(order) {
  const menu = db.getMenu();
  const byId = new Map(menu.map((m) => [m.id, m]));
  const reordered = order.map((id) => byId.get(id)).filter(Boolean);
  menu.forEach((m) => { if (!order.includes(m.id)) reordered.push(m); });
  db.saveMenu(reordered);
  return reordered;
}

// Staff can see today's orders from the till screen itself (read-only, no login).
app.get('/api/orders', (req, res) => {
  // 이 엔드포인트는 항상 하루 치(day)로만 묶어서 조회하니(아래 day 필터)
  // 상한을 낮게 잡아둘 이유가 없다 — 예전 상한 100(게다가 pos.html은
  // limit=50만 요청)이 바쁜 날 주문이 50건을 넘기면 "오늘 주문 내역"
  // 화면의 매출 합계가 가장 오래된 주문 몇 건을 조용히 빠뜨린 채 적게
  // 보여주는 버그로 이어졌다(예: 실제 58건/RM1,119인데 50건/RM971만
  // 집계). 작은 카페 하루 주문량을 넉넉히 덮도록 상한을 올린다.
  const limit = Math.min(parseInt(req.query.limit, 10) || 30, 2000);
  const day = req.query.date || todayStr();
  let orders = db.getOrders().filter((o) => myDateStr(new Date(o.createdAt)) === day);
  orders.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json(orders.slice(0, limit));
});

// Staff places an order from the till screen.
//
// clientId: the till screen can queue an order offline (wifi drop) and
// retry it once it's back online. The till generates this id itself when
// the order is first created, before it knows whether the save will
// succeed — so a retry (same clientId) must not create a second order.
// If we've already saved an order with this clientId, just return it
// instead of creating a duplicate.
app.post('/api/orders', (req, res) => {
  const { items, total, pay, cashier, device, clientId } = req.body || {};
  if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
    return res.status(400).json({ error: 'items must be a non-empty array of at most 50 entries' });
  }
  for (const it of items) {
    if (!it || typeof it.name !== 'string' || !it.name.trim()) {
      return res.status(400).json({ error: 'each item needs a name' });
    }
    if (typeof it.qty !== 'number' || !Number.isFinite(it.qty) || it.qty <= 0 || it.qty > 1000) {
      return res.status(400).json({ error: 'each item needs a positive qty (<= 1000)' });
    }
    if (it.price !== undefined && (typeof it.price !== 'number' || !Number.isFinite(it.price) || it.price < 0 || it.price > 100000)) {
      return res.status(400).json({ error: 'item price must be a non-negative number (<= 100000) if given' });
    }
  }
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0 || total > 1000000) {
    return res.status(400).json({ error: 'total must be a positive number' });
  }
  // 'Free'(목회자/봉사자 등에게 그냥 내주는 무료 주문)는 pos.html에 원래부터
  // 있던 결제수단 선택지인데, 지난번 입력값 검증을 추가하면서 '현금'/
  // '터치앤고'만 허용 목록에 넣는 바람에 막혀버렸다 — 무료 주문 제출 시
  // "pay must be '현금' or '터치앤고'" 오류가 떴던 이유.
  if (pay !== undefined && pay !== null && pay !== '현금' && pay !== '터치앤고' && pay !== 'Free') {
    return res.status(400).json({ error: "pay must be '현금', '터치앤고', 'Free' 중 하나여야 합니다 (생략 가능)" });
  }
  const orders = db.getOrders();
  if (clientId) {
    const existing = orders.find((o) => o.clientId === clientId);
    if (existing) return res.status(201).json(existing);
  }
  const order = {
    id: uid(),
    clientId: typeof clientId === 'string' ? clientId.slice(0, 100) : null,
    createdAt: new Date().toISOString(),
    items: items.map((it) => ({
      name: sanitizeText(it.name, 200),
      qty: it.qty,
      price: typeof it.price === 'number' ? it.price : 0
    })),
    total,
    pay: pay || null,
    cashier: sanitizeText(cashier, 100) || null,
    device: sanitizeText(device, 100) || null, // which till/device placed this order
    status: 'new' // 'new' | 'done' — used by the Brew Board
  };
  orders.push(order);
  db.saveOrders(orders);
  res.status(201).json(order);
});

// Brew Board: staff mark an order done (or back to new), no login needed.
app.post('/api/orders/:id/status', (req, res) => {
  const { status } = req.body || {};
  if (status !== 'new' && status !== 'done') {
    return res.status(400).json({ error: 'status must be "new" or "done"' });
  }
  const orders = db.getOrders();
  const idx = orders.findIndex((o) => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  orders[idx].status = status;
  db.saveOrders(orders);
  res.json(orders[idx]);
});

// Staff logs a purchase or an expense from the entry screen.
// How the expense was actually paid for. Youth-budget (the finance app
// everything ends up in) maps this the same way it maps a purchase's own
// payment method, so a cafe expense can be placed in the cash/TnG/bank
// breakdown instead of being left out as unattributed.
const EXPENSE_PAYMENT_METHODS = ['현금', '카드', '터치앤고'];

app.get('/api/expense-payment-methods', (req, res) => {
  res.json(EXPENSE_PAYMENT_METHODS);
});

app.post('/api/expenses', (req, res) => {
  const { date, category, amount, memo, author, payment } = req.body || {};
  if (!category || typeof category !== 'string' || typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0 || amount > 1000000 || !EXPENSE_PAYMENT_METHODS.includes(payment)) {
    return res.status(400).json({ error: `category, a positive amount (<= 1000000), and payment (${EXPENSE_PAYMENT_METHODS.join('|')}) are required` });
  }
  const entry = {
    id: uid(),
    createdAt: new Date().toISOString(),
    date: date || todayStr(),
    category: sanitizeText(category, 50), // '원재료' | '운영비' | '기타'
    amount,
    payment,
    memo: sanitizeText(memo, 300),
    author: sanitizeText(author, 100)
  };
  const expenses = db.getExpenses();
  expenses.push(entry);
  db.saveExpenses(expenses);
  res.status(201).json(entry);
});

// ---------------- 재고 (inventory) — 직원 누구나 입력 가능, 관리 전용 아님 ----------------
// 항목 자체를 추가/수정/삭제하는 건 관리자만(아래 /api/admin/inventory/*),
// 하지만 "오늘 재고 몇 개 남았는지" 적어 넣는 건 관리자가 아니어도 할 수
// 있어야 해서(entry.html의 지출 입력과 같은 원칙), 조회/제출 API는 관리자
// 게이트 위쪽에 둔다.
app.get('/api/inventory/items', (req, res) => res.json(db.getInventoryItems()));
app.get('/api/inventory/logs', (req, res) => {
  let logs = db.getInventoryLogs();
  if (req.query.itemId) logs = logs.filter((l) => l.itemId === req.query.itemId);
  res.json(logs);
});
app.get('/api/inventory/requests', (req, res) => {
  let requests = db.getInventoryRequests();
  if (req.query.resolved === 'false') requests = requests.filter((r) => !r.resolved);
  if (req.query.resolved === 'true') requests = requests.filter((r) => r.resolved);
  res.json(requests);
});

// 한 번 제출로 count형 항목의 수량들과 request형 항목의 구매 요청들을
// 같이 보낼 수 있게 묶었다 — 재고 입력 화면에서 버튼 하나로 끝나도록.
app.post('/api/inventory/submit', (req, res) => {
  const { date, author, counts, requests, note } = req.body || {};
  const theDate = date || todayStr();
  const items = db.getInventoryItems();
  const cleanAuthor = sanitizeText(author, 100);
  const cleanNote = sanitizeText(note, 300);
  let savedCounts = 0;
  let savedRequests = 0;

  if (Array.isArray(counts) && counts.length) {
    const logs = db.getInventoryLogs();
    const now = new Date().toISOString();
    counts.forEach((e) => {
      if (!e || typeof e.itemId !== 'string' || !Number.isInteger(e.qty) || e.qty < 0 || e.qty > 1000000) return;
      const idx = logs.findIndex((l) => l.itemId === e.itemId && l.date === theDate);
      if (idx !== -1) {
        logs[idx].qty = e.qty;
        logs[idx].author = cleanAuthor || logs[idx].author;
        logs[idx].updatedAt = now;
      } else {
        logs.push({ id: uid(), itemId: e.itemId, date: theDate, qty: e.qty, author: cleanAuthor, note: cleanNote, createdAt: now });
      }
      savedCounts++;
    });
    db.saveInventoryLogs(logs);
  }

  if (Array.isArray(requests) && requests.length) {
    const reqList = db.getInventoryRequests();
    const now = new Date().toISOString();
    requests.forEach((itemId) => {
      if (typeof itemId !== 'string') return;
      if (!items.some((i) => i.id === itemId)) return;
      // 이미 처리 안 된 요청이 그 항목에 있으면 또 쌓지 않고, 누가 다시
      // 요청했는지/언제 요청했는지만 최신으로 갱신한다.
      const existing = reqList.find((r) => r.itemId === itemId && !r.resolved);
      if (existing) {
        existing.requestedAt = now;
        existing.requestedBy = cleanAuthor || existing.requestedBy;
      } else {
        reqList.push({ id: uid(), itemId, date: theDate, requestedBy: cleanAuthor, note: cleanNote, resolved: false, requestedAt: now });
      }
      savedRequests++;
    });
    db.saveInventoryRequests(reqList);
  }

  if (savedCounts === 0 && savedRequests === 0) {
    return res.status(400).json({ error: '입력한 수량이나 구매 요청이 없어요.' });
  }
  res.json({ ok: true, savedCounts, savedRequests });
});

// ---------------- Admin-only API ----------------
app.use('/api/admin', requireAdmin);

app.get('/api/admin/menu', (req, res) => res.json(db.getMenu()));

// Lets the owner set the till's menu button order by hand (drag/reorder in
// the admin UI, or just up/down). Body is the full list of item ids in the
// new order; items are re-sorted to match, nothing is added or removed here.
app.put('/api/admin/menu/reorder', (req, res) => {
  const { order } = req.body || {};
  if (!Array.isArray(order) || order.length === 0) {
    return res.status(400).json({ error: 'order must be a non-empty array of menu item ids' });
  }
  res.json(reorderMenu(order));
});

app.post('/api/admin/menu', (req, res) => {
  const { name, emoji, price, category } = req.body || {};
  if (!name || typeof price !== 'number' || price <= 0) {
    return res.status(400).json({ error: 'name and a positive price are required' });
  }
  const menu = db.getMenu();
  const item = { id: uid(), name, emoji: emoji || '🍽️', price, category: category || '기타' };
  menu.push(item);
  db.saveMenu(menu);
  res.status(201).json(item);
});

app.put('/api/admin/menu/:id', (req, res) => {
  const menu = db.getMenu();
  const idx = menu.findIndex((m) => m.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const { name, emoji, price, category } = req.body || {};
  if (name !== undefined) menu[idx].name = name;
  if (emoji !== undefined) menu[idx].emoji = emoji;
  if (price !== undefined) menu[idx].price = price;
  if (category !== undefined) menu[idx].category = category;
  db.saveMenu(menu);
  res.json(menu[idx]);
});

app.delete('/api/admin/menu/:id', (req, res) => {
  const menu = db.getMenu();
  const next = menu.filter((m) => m.id !== req.params.id);
  db.saveMenu(next);
  res.json({ ok: true });
});

// ---------------- 재고 (inventory) ----------------
app.get('/api/admin/inventory/items', (req, res) => res.json(db.getInventoryItems()));

const INVENTORY_TYPES = ['count', 'request'];

app.post('/api/admin/inventory/items', (req, res) => {
  const { name, unit, packSize, minQty, type } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name is required' });
  if (type !== undefined && !INVENTORY_TYPES.includes(type)) {
    return res.status(400).json({ error: `type must be one of ${INVENTORY_TYPES.join('|')}` });
  }
  if (minQty !== undefined && !Number.isInteger(minQty)) {
    return res.status(400).json({ error: 'minQty must be a whole number' });
  }
  const items = db.getInventoryItems();
  const item = {
    id: uid(),
    name,
    unit: unit || '개',
    packSize: typeof packSize === 'string' ? packSize.trim() : '',
    minQty: Number.isInteger(minQty) ? minQty : 0,
    type: type || 'count'
  };
  items.push(item);
  db.saveInventoryItems(items);
  res.status(201).json(item);
});

app.put('/api/admin/inventory/items/:id', (req, res) => {
  const items = db.getInventoryItems();
  const idx = items.findIndex((i) => i.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const { name, unit, packSize, minQty, type } = req.body || {};
  if (type !== undefined && !INVENTORY_TYPES.includes(type)) {
    return res.status(400).json({ error: `type must be one of ${INVENTORY_TYPES.join('|')}` });
  }
  if (name !== undefined) items[idx].name = name;
  if (unit !== undefined) items[idx].unit = unit;
  if (packSize !== undefined) items[idx].packSize = typeof packSize === 'string' ? packSize.trim() : '';
  if (minQty !== undefined) {
    if (!Number.isInteger(minQty)) return res.status(400).json({ error: 'minQty must be a whole number' });
    items[idx].minQty = minQty;
  }
  if (type !== undefined) items[idx].type = type;
  db.saveInventoryItems(items);
  res.json(items[idx]);
});

app.delete('/api/admin/inventory/items/:id', (req, res) => {
  const items = db.getInventoryItems();
  const next = items.filter((i) => i.id !== req.params.id);
  db.saveInventoryItems(next);
  // 그 항목의 지난 재고 기록/구매 요청도 같이 지워서, 삭제된 항목이
  // 고아로 남아 있다가 나중에 혼란을 주지 않게 한다.
  const logs = db.getInventoryLogs().filter((l) => l.itemId !== req.params.id);
  db.saveInventoryLogs(logs);
  const requests = db.getInventoryRequests().filter((r) => r.itemId !== req.params.id);
  db.saveInventoryRequests(requests);
  res.json({ ok: true });
});

app.get('/api/admin/inventory/logs', (req, res) => {
  let logs = db.getInventoryLogs();
  if (req.query.itemId) logs = logs.filter((l) => l.itemId === req.query.itemId);
  if (req.query.date) logs = logs.filter((l) => l.date === req.query.date);
  res.json(logs);
});

// 장사 끝나고 재고를 한 번에 쭉 세어서 넣는 화면에서 쓰는 벌크 저장.
// entries: [{ itemId, qty }, ...] — 같은 itemId+date 줄이 이미 있으면
// 덮어쓰고(하루에 다시 고쳐도 중복 안 쌓임), 없으면 새로 추가한다.
app.post('/api/admin/inventory/logs', (req, res) => {
  const { date, entries, note } = req.body || {};
  if (!date || !Array.isArray(entries) || entries.length === 0) {
    return res.status(400).json({ error: 'date and a non-empty entries[] are required' });
  }
  const logs = db.getInventoryLogs();
  const now = new Date().toISOString();
  let saved = 0;
  entries.forEach((e) => {
    if (!e || typeof e.itemId !== 'string' || !Number.isInteger(e.qty)) return;
    const idx = logs.findIndex((l) => l.itemId === e.itemId && l.date === date);
    if (idx !== -1) {
      logs[idx].qty = e.qty;
      if (note !== undefined) logs[idx].note = note;
      logs[idx].updatedAt = now;
    } else {
      logs.push({ id: uid(), itemId: e.itemId, date, qty: e.qty, note: note || '', createdAt: now });
    }
    saved++;
  });
  db.saveInventoryLogs(logs);
  res.json({ ok: true, saved });
});

app.put('/api/admin/inventory/logs/:id', (req, res) => {
  const logs = db.getInventoryLogs();
  const idx = logs.findIndex((l) => l.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const { qty, date, author } = req.body || {};
  if (qty !== undefined) {
    if (!Number.isInteger(qty)) return res.status(400).json({ error: 'qty must be a whole number' });
    logs[idx].qty = qty;
  }
  if (date !== undefined) logs[idx].date = date;
  if (author !== undefined) logs[idx].author = author;
  logs[idx].updatedAt = new Date().toISOString();
  db.saveInventoryLogs(logs);
  res.json(logs[idx]);
});

app.delete('/api/admin/inventory/logs/:id', (req, res) => {
  const logs = db.getInventoryLogs();
  const next = logs.filter((l) => l.id !== req.params.id);
  db.saveInventoryLogs(next);
  res.json({ ok: true });
});

app.get('/api/admin/inventory/requests', (req, res) => {
  let requests = db.getInventoryRequests();
  if (req.query.resolved === 'false') requests = requests.filter((r) => !r.resolved);
  if (req.query.resolved === 'true') requests = requests.filter((r) => r.resolved);
  res.json(requests);
});

// 장 보러 가서 사 왔으면 처리완료로 닫는다. resolved: false로 다시 열 수도
// 있게(잘못 눌렀을 때 되돌리기용).
app.put('/api/admin/inventory/requests/:id', (req, res) => {
  const requests = db.getInventoryRequests();
  const idx = requests.findIndex((r) => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  const { resolved } = req.body || {};
  requests[idx].resolved = !!resolved;
  requests[idx].resolvedAt = resolved ? new Date().toISOString() : null;
  db.saveInventoryRequests(requests);
  res.json(requests[idx]);
});

app.delete('/api/admin/inventory/requests/:id', (req, res) => {
  const requests = db.getInventoryRequests();
  const next = requests.filter((r) => r.id !== req.params.id);
  db.saveInventoryRequests(next);
  res.json({ ok: true });
});

app.get('/api/admin/orders', (req, res) => {
  let orders = db.getOrders();
  if (req.query.date) orders = orders.filter((o) => myDateStr(new Date(o.createdAt)) === req.query.date);
  // Calendar-day range filter (from exclusive, to inclusive) — used by the
  // orders tab's own date picker.
  if (req.query.from) orders = orders.filter((o) => myDateStr(new Date(o.createdAt)) > req.query.from);
  if (req.query.to) orders = orders.filter((o) => myDateStr(new Date(o.createdAt)) <= req.query.to);
  // Exact-timestamp range (sinceAt exclusive, uptoAt inclusive) — used by the
  // weekly report so it matches a settlement's own cutoffs exactly, instead
  // of the calendar-day filter above, which breaks when a settlement's
  // "since" and "to" fall on the same day (yields an always-empty range).
  if (req.query.sinceAt) orders = orders.filter((o) => o.createdAt > req.query.sinceAt);
  if (req.query.uptoAt) orders = orders.filter((o) => o.createdAt <= req.query.uptoAt);
  orders.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json(orders);
});

app.delete('/api/admin/orders/:id', (req, res) => {
  const orders = db.getOrders().filter((o) => o.id !== req.params.id);
  db.saveOrders(orders);
  res.json({ ok: true });
});

// Fix a mistyped payment method or total on an existing order (e.g. the
// cashier picked the wrong button). Items/device/time are left alone.
app.put('/api/admin/orders/:id', (req, res) => {
  const { pay, total, items, device, createdAt } = req.body || {};
  if (pay !== '현금' && pay !== '터치앤고') {
    return res.status(400).json({ error: "pay must be '현금' or '터치앤고'" });
  }
  if (typeof total !== 'number' || Number.isNaN(total) || total <= 0) {
    return res.status(400).json({ error: 'total must be a positive number' });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'items must be a non-empty array' });
  }
  for (const it of items) {
    if (!it || typeof it.name !== 'string' || !it.name.trim()) {
      return res.status(400).json({ error: 'each item needs a name' });
    }
    if (typeof it.qty !== 'number' || Number.isNaN(it.qty) || it.qty <= 0) {
      return res.status(400).json({ error: 'each item needs a positive qty' });
    }
    if (it.price !== undefined && (typeof it.price !== 'number' || Number.isNaN(it.price) || it.price < 0)) {
      return res.status(400).json({ error: 'item price must be a non-negative number if given' });
    }
  }
  let createdAtIso;
  if (createdAt !== undefined) {
    const d = new Date(createdAt);
    if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'createdAt is not a valid date/time' });
    createdAtIso = d.toISOString();
  }
  const orders = db.getOrders();
  const idx = orders.findIndex((o) => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });

  // recordedTotalsSince() (the weekly settlement) buckets an order purely by
  // whether its createdAt falls before or after settings.settlement.at (the
  // live baseline cutoff). Moving an order's time across that line would
  // either drop it out of every settlement (if moved from "unsettled" to
  // already-settled territory) or sweep it into the NEXT settlement a
  // second time (if moved the other way, since its original time already
  // got it counted once, frozen into a past settlement's recordedCash/Tng).
  // Block the edit instead of silently mis-settling sales.
  if (createdAtIso && createdAtIso !== orders[idx].createdAt) {
    const settings = db.getSettings();
    const cutoff = settings.settlement && settings.settlement.at;
    if (cutoff) {
      const wasSettled = orders[idx].createdAt <= cutoff;
      const willBeSettled = createdAtIso <= cutoff;
      if (wasSettled !== willBeSettled) {
        return res.status(400).json({
          error: `이 주문의 시간을 현재 정산 기준점(${cutoff}) 너머로 옮기면 매출이 중복이나 누락으로 집계돼요. 그 경계를 넘지 않는 시간으로만 고칠 수 있어요.`
        });
      }
    }
  }

  orders[idx].pay = pay;
  orders[idx].total = total;
  orders[idx].items = items.map((it) => ({ name: sanitizeText(it.name, 200), qty: it.qty, price: typeof it.price === 'number' ? it.price : 0 }));
  orders[idx].device = sanitizeText(device, 100) || null;
  if (createdAtIso) orders[idx].createdAt = createdAtIso;
  db.saveOrders(orders);
  res.json(orders[idx]);
});

app.get('/api/admin/expenses', (req, res) => {
  let expenses = db.getExpenses();
  if (req.query.date) expenses = expenses.filter((e) => e.date === req.query.date);
  // Calendar-day range filter (from exclusive, to inclusive) — used by the
  // expenses tab's own date picker.
  if (req.query.from) expenses = expenses.filter((e) => e.date > req.query.from);
  if (req.query.to) expenses = expenses.filter((e) => e.date <= req.query.to);
  // Exact-timestamp range (sinceAt exclusive, uptoAt inclusive) — used by the
  // weekly report so it matches a settlement's own cutoffs exactly. See the
  // matching comment on /api/admin/orders. NOTE: intentionally NOT applied to
  // expenses below — see sinceDate/uptoDate.
  if (req.query.sinceAt) expenses = expenses.filter((e) => e.createdAt > req.query.sinceAt);
  if (req.query.uptoAt) expenses = expenses.filter((e) => e.createdAt <= req.query.uptoAt);
  // Business-day range (sinceDate/uptoDate, both inclusive) — what the weekly
  // report actually uses for expenses, matching recordedExpensesSince(). Kept
  // separate from the from/to pair above (which is exclusive-from, for the
  // expenses tab's own date picker) and from sinceAt/uptoAt (createdAt-based,
  // right for orders but wrong for expenses — see recordedExpensesSince()).
  if (req.query.sinceDate) expenses = expenses.filter((e) => e.date >= req.query.sinceDate);
  if (req.query.uptoDate) expenses = expenses.filter((e) => e.date <= req.query.uptoDate);
  expenses.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json(expenses);
});

app.delete('/api/admin/expenses/:id', (req, res) => {
  const expenses = db.getExpenses().filter((e) => e.id !== req.params.id);
  db.saveExpenses(expenses);
  res.json({ ok: true });
});

// Fix a mistyped expense (wrong category/amount/payment/memo) without
// deleting and re-entering it.
app.put('/api/admin/expenses/:id', (req, res) => {
  const { category, amount, payment, memo } = req.body || {};
  if (!category || typeof amount !== 'number' || Number.isNaN(amount) || amount <= 0) {
    return res.status(400).json({ error: 'category and a positive amount are required' });
  }
  if (!EXPENSE_PAYMENT_METHODS.includes(payment)) {
    return res.status(400).json({ error: `payment must be one of ${EXPENSE_PAYMENT_METHODS.join('|')}` });
  }
  const expenses = db.getExpenses();
  const idx = expenses.findIndex((e) => e.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'not found' });
  expenses[idx].category = sanitizeText(category, 50);
  expenses[idx].amount = amount;
  expenses[idx].payment = payment;
  expenses[idx].memo = sanitizeText(memo, 300);
  db.saveExpenses(expenses);
  res.json(expenses[idx]);
});

// Daily rollup: revenue (split by payment method), cost, profit.
app.get('/api/admin/summary', (req, res) => {
  const orders = db.getOrders();
  const expenses = db.getExpenses();
  const byDay = {};

  function day(d) {
    if (!byDay[d]) byDay[d] = { date: d, revenue: 0, cost: 0, cash: 0, tng: 0, free: 0 };
    return byDay[d];
  }

  orders.forEach((o) => {
    const d = day(myDateStr(new Date(o.createdAt)));
    // "Free" orders (e.g. comped coffee for pastoral staff) are tracked —
    // but no money actually changed hands, so they don't count as revenue.
    if (o.pay === '현금') { d.cash += o.total; d.revenue += o.total; }
    else if (o.pay === '터치앤고') { d.tng += o.total; d.revenue += o.total; }
    else { d.free += o.total; }
  });
  expenses.forEach((e) => { day(e.date).cost += e.amount; });

  const daysAsc = Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date));
  daysAsc.forEach((d) => { d.profit = d.revenue - d.cost; });

  res.json(daysAsc.slice().reverse());
});

// ---- Weekly cash / Touch 'n Go settlement (reconciliation) ----
// "sinceAt" is the exact timestamp of the last settlement (or null if there
// has never been one). Comparing full timestamps — not just the date — means
// a second settlement done later the same day still only counts orders
// placed after the first one, instead of double-counting or missing them.
// beforeOrAt: optional ISO upper bound (inclusive), e.g. endOfDayIso('2026-11-15')
// when settling on Monday for Sunday's business — orders after that cutoff
// (Monday's own) are left for the next settlement instead of being swept in.
function recordedTotalsSince(sinceAt, beforeOrAt) {
  const orders = db.getOrders();
  let cash = 0, tng = 0, count = 0;
  orders.forEach((o) => {
    if (sinceAt && o.createdAt <= sinceAt) return;
    if (beforeOrAt && o.createdAt > beforeOrAt) return;
    count += 1;
    if (o.pay === '현금') cash += o.total;
    else if (o.pay === '터치앤고') tng += o.total;
  });
  return { cash, tng, count };
}

// Same window, but for money that left the drawer/wallet to pay for
// purchases — cash or TnG spent on 원재료/운영비/기타 reduces what should
// be on hand, so settlement needs to subtract this, not just add sales.
// 카드 (card) expenses don't touch cash/TnG on hand, so they're excluded.
//
// Bucketed by the expense's own 업무일자 (e.date, YYYY-MM-DD, inclusive on
// both ends) — NOT e.createdAt. Unlike orders (always logged live at the
// POS, so createdAt IS the business moment), 구매·지출 입력 lets staff
// pick date freely and often submit it late (e.g. logging Sunday's ice
// purchase on Monday). Matching on createdAt meant a correctly-dated
// expense could still fall outside the settlement's exact timestamp
// window and silently drop out of the 정산 total, even though it showed
// up fine in the 지출 탭 (which already filtered by e.date). Matching on
// e.date makes both agree.
function recordedExpensesSince(from, to) {
  const expenses = db.getExpenses();
  let cash = 0, tng = 0;
  expenses.forEach((e) => {
    if (from && e.date < from) return;
    if (to && e.date > to) return;
    if (e.payment === '현금') cash += e.amount;
    else if (e.payment === '터치앤고') tng += e.amount;
  });
  return { cash, tng };
}

// Live preview: what's recorded since the last settlement, without settling.
app.get('/api/admin/settlement-status', (req, res) => {
  const settings = db.getSettings();
  // Simple, explicit date range — no hidden cursor. 매출 시작일(from)과
  // 정산일(to)을 직접 받아서, 그 사이(둘 다 포함)의 매출·지출을 그대로
  // 더한다. from이 없으면 마지막 정산일의 다음날을 기본값으로 쓴다(편의상
  // 추천값일 뿐 — 클라이언트가 보낸 from/to가 있으면 항상 그걸 우선한다).
  // 오늘보다 늦은 날짜를 추천하면 안 되므로(그러면 정산일 기본값인 오늘보다
  // 늦어져서 바로 "매출 0건" 경고가 뜸) 오늘을 넘지 않게 자른다.
  const todayMy = todayStr();
  let defaultFrom = settings.settlement.date ? nextDayStr(settings.settlement.date) : null;
  if (defaultFrom && defaultFrom > todayMy) defaultFrom = todayMy;
  const from = req.query.from || defaultFrom;
  const to = req.query.to || null;
  const sinceAt = from ? justBeforeDayIso(from) : null;
  const beforeOrAt = to ? endOfDayIso(to) : undefined;
  const recorded = recordedTotalsSince(sinceAt, beforeOrAt);
  const spent = recordedExpensesSince(from, to);
  res.json({
    from: from || null,
    to: to || null,
    since: settings.settlement.date || null, // last settled date, for reference only
    lastActualCash: settings.settlement.actualCash,
    lastActualTng: settings.settlement.actualTng,
    lastActualBank: settings.settlement.actualBank || 0,
    recordedCash: recorded.cash,
    recordedTng: recorded.tng,
    recordedCashExpense: spent.cash,
    recordedTngExpense: spent.tng,
    orderCount: recorded.count
  });
});

// Directly correct the "이전 잔액" baseline (e.g. the very first time, when
// nothing has ever been settled, or to fix a mistyped baseline) WITHOUT
// creating a settlement record or touching the recorded-sales window. If
// this is the very first baseline ever set (at is still null), we also set
// `at`/`date` to now so recordedTotalsSince starts counting from this point;
// otherwise the existing since-timestamp is left alone.
app.post('/api/admin/settlement-baseline', (req, res) => {
  const { actualCash, actualTng, actualBank, date } = req.body || {};
  if (typeof actualCash !== 'number' || typeof actualTng !== 'number' || Number.isNaN(actualCash) || Number.isNaN(actualTng)) {
    return res.status(400).json({ error: 'actualCash and actualTng must both be numbers' });
  }
  if (actualBank !== undefined && (typeof actualBank !== 'number' || Number.isNaN(actualBank))) {
    return res.status(400).json({ error: 'actualBank must be a number if provided' });
  }
  const settings = db.getSettings();
  const bankValue = typeof actualBank === 'number' ? actualBank : (settings.settlement.actualBank || 0);
  // "이전 잔액"은 반드시 어느 영업일 기준인지(date)와 같이 다녀야 그 다음부터
  // 들어온 매출/지출을 정확히 매칭해서 끌어올 수 있다. 이전에는 처음 한 번만
  // date를 정했고 그 뒤로는 고칠 방법이 없어서, 이전 잔액 금액을 고쳐도
  // 날짜가 안 맞으면 판매일-정산기준일 매칭이 어긋났다. 이제 저장할 때마다
  // date를 받아 같이 갱신한다 (안 주면 기존 날짜 유지, 처음이면 오늘).
  const settleDate = date || settings.settlement.date || todayStr();
  settings.settlement = {
    at: endOfDayIso(settleDate),
    date: settleDate,
    actualCash, actualTng, actualBank: bankValue
  };
  db.saveSettings(settings);
  res.json(settings.settlement);
});

// The owner counts the real drawer + checks the Touch 'n Go balance and
// submits both here. We compare against what the system recorded since the
// last settlement, log the result, and this becomes the new baseline.
// actualBank (은행 잔액) is optional and not reconciled against anything —
// it's just carried through to the youth-budget webhook below.
app.post('/api/admin/settlement', (req, res) => {
  const { actualCash, actualTng, actualBank, from, to } = req.body || {};
  if (typeof actualCash !== 'number' || typeof actualTng !== 'number' || Number.isNaN(actualCash) || Number.isNaN(actualTng)) {
    return res.status(400).json({ error: 'actualCash and actualTng must both be numbers' });
  }
  if (actualBank !== undefined && (typeof actualBank !== 'number' || Number.isNaN(actualBank))) {
    return res.status(400).json({ error: 'actualBank must be a number if provided' });
  }
  if (!from || !to) {
    return res.status(400).json({ error: 'from and to (both YYYY-MM-DD) are required' });
  }
  // 간단한 로직: 매출 시작일(from)과 정산일(to)을 그대로 받아서 그 사이
  // (둘 다 포함)의 매출·지출만 더한다. 저장된 커서는 전혀 쓰지 않으므로,
  // 화면에 보이는 두 날짜와 실제로 계산되는 범위가 항상 똑같다.
  const settleDate = to;
  const beforeOrAt = endOfDayIso(to);
  const sinceAt = justBeforeDayIso(from);
  const settings = db.getSettings();
  if (sinceAt >= beforeOrAt) {
    return res.status(400).json({
      error: '매출 시작일(' + from + ')이 정산일(' + to + ')보다 늦어요 — 시작일을 정산일보다 앞으로 선택해주세요.'
    });
  }
  const recorded = recordedTotalsSince(sinceAt, beforeOrAt);
  const spent = recordedExpensesSince(from, to);
  // actualCash/actualTng are the full amount on hand right now ("최신 잔액"),
  // so what we expect them to be is last time's balance plus what came in
  // since, minus what went back out to pay for 현금/터치앤고 purchases —
  // not just the new sales on their own.
  const expectedCash = (settings.settlement.actualCash || 0) + recorded.cash - spent.cash;
  const expectedTng = (settings.settlement.actualTng || 0) + recorded.tng - spent.tng;
  const nowIso = new Date().toISOString();
  const bankValue = typeof actualBank === 'number' ? actualBank : (settings.settlement.actualBank || 0);
  const record = {
    id: uid(),
    createdAt: nowIso,
    date: settleDate,
    since: from,
    // Exact ISO bounds this settlement counted between — kept so the
    // weekly report's item/expense breakdown can use the identical window
    // instead of re-deriving it from the (since, date) calendar-day strings,
    // which go wrong whenever since and date fall on the same day.
    sinceAt: sinceAt || null,
    uptoAt: beforeOrAt,
    prevCash: settings.settlement.actualCash || 0,
    prevTng: settings.settlement.actualTng || 0,
    prevBank: settings.settlement.actualBank || 0,
    recordedCash: recorded.cash,
    recordedTng: recorded.tng,
    recordedCashExpense: spent.cash,
    recordedTngExpense: spent.tng,
    expectedCash,
    expectedTng,
    actualCash,
    actualTng,
    actualBank: bankValue,
    diffCash: actualCash - expectedCash,
    diffTng: actualTng - expectedTng
  };
  const settlements = db.getSettlements();
  settlements.push(record);
  db.saveSettlements(settlements);

  // The next settlement's lower bound is the end of the settled business
  // day, not this literal click time — so if today's (Monday's) orders have
  // already started coming in, they stay uncounted until the next
  // settlement instead of being swallowed into this one.
  // sourceSettlementId records WHICH settlement record this live baseline
  // came from, so editing/deleting that exact record later (see PUT/DELETE
  // below) can tell whether it's still the current baseline. `at` itself is
  // the business-day cutoff (beforeOrAt), not this record's createdAt, so it
  // can never be used for that comparison — using it that way was the bug.
  settings.settlement = { at: beforeOrAt, date: record.date, actualCash, actualTng, actualBank: bankValue, sourceSettlementId: record.id };
  db.saveSettings(settings);

  res.status(201).json(record);
});

app.get('/api/admin/settlements', (req, res) => {
  const settlements = db.getSettlements().slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  res.json(settlements);
});

// Explicit "정산 전송" action — only this pushes a settlement to the
// youth-budget finance site. Saving a settlement above does NOT do this
// automatically anymore, so the owner reviews the numbers first and sends
// on purpose. Safe to call again (e.g. after a webhook hiccup).
app.post('/api/admin/settlements/:id/send-to-finance', async (req, res) => {
  const settlements = db.getSettlements();
  const rec = settlements.find((s) => s.id === req.params.id);
  if (!rec) return res.status(404).json({ error: 'not found' });
  try {
    await notifyYouthBudget(rec);
  } catch (e) {
    return res.status(502).json({ error: '파이낸스 전송 실패: ' + e.message });
  }
  rec.sentToFinance = true;
  rec.sentAt = new Date().toISOString();
  db.saveSettlements(settlements);
  res.json(rec);
});

// Fix a mistyped settlement. The recorded/expected figures from when it was
// first settled are kept as-is (they reflect that moment); only the actual
// counted amounts and the diff change. If this is the current baseline
// settlement, the live baseline is updated too so future settlements stay correct.
app.put('/api/admin/settlements/:id', async (req, res) => {
  const { actualCash, actualTng, actualBank } = req.body || {};
  if (typeof actualCash !== 'number' || typeof actualTng !== 'number' || Number.isNaN(actualCash) || Number.isNaN(actualTng)) {
    return res.status(400).json({ error: 'actualCash and actualTng must both be numbers' });
  }
  if (actualBank !== undefined && (typeof actualBank !== 'number' || Number.isNaN(actualBank))) {
    return res.status(400).json({ error: 'actualBank must be a number if provided' });
  }
  const settlements = db.getSettlements();
  const rec = settlements.find((s) => s.id === req.params.id);
  if (!rec) return res.status(404).json({ error: 'not found' });

  const expectedCash = rec.expectedCash != null ? rec.expectedCash : (rec.prevCash || 0) + rec.recordedCash;
  const expectedTng = rec.expectedTng != null ? rec.expectedTng : (rec.prevTng || 0) + rec.recordedTng;
  rec.actualCash = actualCash;
  rec.actualTng = actualTng;
  if (typeof actualBank === 'number') rec.actualBank = actualBank;
  rec.expectedCash = expectedCash;
  rec.expectedTng = expectedTng;
  rec.diffCash = actualCash - expectedCash;
  rec.diffTng = actualTng - expectedTng;
  db.saveSettlements(settlements);

  // BUG (fixed): this used to compare settings.settlement.at === rec.createdAt
  // — but `at` is always the business-day cutoff (beforeOrAt/endOfDayIso),
  // never a settlement's createdAt, so that check was almost never true and
  // editing the most recent settlement silently failed to update the live
  // baseline. The live baseline now carries the id of the settlement it came
  // from (sourceSettlementId), so this compares like with like.
  const settings = db.getSettings();
  if (settings.settlement && settings.settlement.sourceSettlementId === rec.id) {
    settings.settlement.actualCash = actualCash;
    settings.settlement.actualTng = actualTng;
    if (typeof actualBank === 'number') settings.settlement.actualBank = actualBank;
    db.saveSettings(settings);
  }

  // Only push a correction to youth-budget if this settlement had already
  // been sent there — otherwise an edit to a not-yet-sent settlement would
  // notify finance out of band, before the owner ever pressed "정산 전송".
  // Fire this off but never let a webhook failure crash the request or go
  // unnoticed (it used to be an un-awaited, uncaught call).
  let financePushError = null;
  if (rec.sentToFinance) {
    try {
      await notifyYouthBudget(rec);
      rec.sentAt = new Date().toISOString();
      db.saveSettlements(settlements);
    } catch (e) {
      financePushError = e.message;
      console.error('[cafe-pos] 정산 수정 후 파이낸스 재전송 실패:', e.message);
    }
  }
  res.json(financePushError ? Object.assign({}, rec, { financePushError }) : rec);
});

// Deleting the current baseline settlement falls back to the next most
// recent one (or resets to zero if none are left), so future settlements
// still compare against something sensible.
app.delete('/api/admin/settlements/:id', (req, res) => {
  const settlements = db.getSettlements();
  const rec = settlements.find((s) => s.id === req.params.id);
  const remaining = settlements.filter((s) => s.id !== req.params.id);
  db.saveSettlements(remaining);

  const settings = db.getSettings();
  // Same fix as the PUT handler above: identify "is this the current
  // baseline settlement" by id (sourceSettlementId), not by comparing `at`
  // (a business-day cutoff) against `createdAt` (a save timestamp) — those
  // are never the same value, so this fallback almost never ran before.
  if (rec && settings.settlement && settings.settlement.sourceSettlementId === rec.id) {
    const sorted = remaining.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    settings.settlement = sorted.length > 0
      // `at` must be the stored business-day cutoff (uptoAt) that settlement
      // actually used, not its createdAt — using createdAt here would also
      // move the boundary earlier than it should be, re-exposing orders
      // already counted in that settlement to being swept into the next one.
      ? { at: sorted[0].uptoAt || sorted[0].createdAt, date: sorted[0].date, actualCash: sorted[0].actualCash, actualTng: sorted[0].actualTng, actualBank: sorted[0].actualBank || 0, sourceSettlementId: sorted[0].id }
      : { at: null, date: null, actualCash: 0, actualTng: 0, actualBank: 0, sourceSettlementId: null };
    db.saveSettings(settings);
  }
  res.json({ ok: true });
});

// Admin page itself needs the same auth before the browser even gets the HTML.
app.get('/admin', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'public-admin', 'admin.html'));
});
app.use('/admin-assets', requireAdmin, express.static(path.join(__dirname, 'public-admin')));

app.listen(PORT, () => {
  console.log(`[cafe-pos] listening on http://localhost:${PORT}`);
  console.log(`[cafe-pos] till screen:   http://localhost:${PORT}/pos.html`);
  console.log(`[cafe-pos] expense entry: http://localhost:${PORT}/entry.html`);
  console.log(`[cafe-pos] admin panel:   http://localhost:${PORT}/admin  (user: ${ADMIN_USER})`);
});
