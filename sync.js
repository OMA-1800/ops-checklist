// Sync: keep Ops Checklist orders and templates in your own Firebase database (Firestore + email login),
// shared by a team. Without signing in, the app works as before: everything stays in this browser.
//
// How it works
// - A "team" (shops/{id}) lists its members and their names. Teammates join with an 8-character invite code
//   (shopInvites/{code} points to the team).
// - Records live in shops/{id}/items: one doc per order header, one per task (so two people ticking
//   different tasks of the same order never overwrite each other), one per template.
// - This device keeps the hash of every record as it last agreed with the server ("base").
//   Anything that differs from base was changed here and is sent up; everything else follows the server.
// - The Firebase code only loads when sync is used, so the app still opens offline.
// - Roles: the team's creator and anyone in shops/{id}.admins are owners. Money (price, price per piece,
//   add-on, down payment) lives in shops/{id}/money and each payment in shops/{id}/pay, which only owners
//   can read (the database rules enforce it). Staff can add a payment but not read one. Order records carry
//   only "dp" ('paid' or 'due') so staff know whether the down payment is in, without amounts.

const FB_VER = '10.14.1';
const CFG = {
  apiKey: 'AIzaSyCsxsTGoowkTCYXSBE-kHviy4hoT2_rolY',
  authDomain: 'money-tracker-sync-79ce9.firebaseapp.com',
  projectId: 'money-tracker-sync-79ce9',
  storageBucket: 'money-tracker-sync-79ce9.firebasestorage.app',
  messagingSenderId: '498110849359',
  appId: '1:498110849359:web:8ede058734f9c42674253a'
};
const BASE_KEY = 'opsChecklist.base';
const SYNC_KEY = 'opsChecklist.sync';
const APP_URL = new URL('app.html', location.href).href;

const O = window.ops; // bridge to the app: get(), apply(), toast(), esc(), askConfirm(), setSync()
const SY = window.SYNC = { authMode: localStorage.getItem('opsChecklist.hadAccount') ? 'in' : 'new', draftEmail: '', title: '', justJoined: false, loading: false, user: null, shop: null, teams: [], code: null, names: {}, owner: null, admins: [], boss: null, myName: '', status: 'off', msg: '', busy: false };

let fb = null;            // { A: auth module, F: firestore module, auth, db }
let base = new Map();     // record id -> hash, as last agreed with the server
let last = new Map();     // the same records in full (this session only), to see which fields changed here
let unsubItems = null, unsubShop = null, unsubMoney = null, unsubPay = null, unsubReplies = null;
let repliesTidied = false; // old replies removed once per connect (owners)
let srv = { items: null, money: null, pay: null }; // latest server records per collection
const payOwner = new Map(); // payment record id -> order id, to tell a removed payment from an archived order
let gen = 0;               // bumps on every connect, so late events from a previous team are ignored
let lastCommit = Promise.resolve(); // the latest write to the server (a push waits for the mission to be there)

let fbP = null;
function loadFb() {
  return fbP ??= (async () => {
    if (window.__fbMock) return (fb = window.__fbMock); // used only by tests
    const u = n => `https://www.gstatic.com/firebasejs/${FB_VER}/firebase-${n}.js`;
    const [app, A, F] = await Promise.all([import(u('app')), import(u('auth')), import(u('firestore'))]);
    // a named app, so it never clashes with another app on the same site
    const a = app.initializeApp(CFG, 'ops-checklist');
    let db;
    try { db = F.initializeFirestore(a, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) }); }
    catch (e) { db = F.getFirestore(a); }
    return (fb = { A, F, auth: A.getAuth(a), db });
  })().catch(e => { fbP = null; throw e; });
}

// ---------- records ----------
// JSON with sorted keys, so the same data always gives the same text.
const stable = v => v === null || typeof v !== 'object' ? (JSON.stringify(v) ?? 'null')
  : Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
function hash(s) { // cyrb53
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
const plain = o => JSON.parse(JSON.stringify(o));
const MONEY = ['price', 'unit', 'addon', 'down'];
const isMoneyId = id => id.startsWith('m_') || id.startsWith('p_');
const colOf = id => id.startsWith('m_') ? 'money' : id.startsWith('p_') ? 'pay' : 'items';
const stripMoney = o => { const c = plain(o); MONEY.forEach(k => delete c[k]); delete c.payments; return c; };

// This device's data as records: id -> { k, d }
function localItems() {
  const { orders, templates, todos = [] } = O.get();
  const m = new Map(), put = (id, k, d) => m.set(id, { k, d: plain(d) });
  orders.forEach(o => {
    const { items, comments, ...head } = o;
    if (SY.boss) { // owners: the money goes to its own records, the order keeps only whether the down payment is in
      const money = {};
      MONEY.forEach(k => { if (head[k] !== undefined && head[k] !== '') money[k] = head[k]; delete head[k]; });
      if (Object.keys(money).length) put('m_' + o.id, 'money', { ...money, order: o.id });
      (head.payments || []).forEach((p, i) => put('p_' + p.id, 'pay', { ...p, order: o.id, pos: i }));
      delete head.payments;
      const dp = O.dpState?.(o); if (dp) head.dp = dp; else delete head.dp;
    }
    put('o_' + o.id, 'order', head);
    (items || []).forEach((it, i) => put('i_' + o.id + '_' + it.id, 'task', { ...it, order: o.id, pos: i }));
    (comments || []).forEach(c => put('c_' + o.id + '_' + c.id, 'cmt', { ...c, order: o.id })); // one record each: no clashes
  });
  templates.forEach((t, i) => put('t_' + t.id, 'tpl', { ...t, pos: i }));
  todos.forEach(d => put('d_' + d.id, 'todo', d)); // daily tasks, not part of an order
  return m;
}
const whole = x => !['order', 'task', 'todo'].includes(x.k) || !!x.d?.id; // a teammate deleted it while someone edited a field: only that field is left, so it stays deleted
const changedFields = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => stable(a[k]) !== stable(b[k]));
function applyItems(items) {
  const all = [...items.values()].filter(whole), tasks = new Map(), money = new Map(), pays = new Map(), cmts = new Map();
  all.forEach(x => {
    if (x.k === 'cmt') { if (!cmts.has(x.d.order)) cmts.set(x.d.order, []); cmts.get(x.d.order).push(x.d); }
    if (x.k === 'money') money.set(x.d.order, x.d);
    if (x.k === 'pay') { if (!pays.has(x.d.order)) pays.set(x.d.order, []); pays.get(x.d.order).push(x.d); }
  });
  all.filter(x => x.k === 'task').forEach(x => {
    if (!tasks.has(x.d.order)) tasks.set(x.d.order, []);
    tasks.get(x.d.order).push(x.d);
  });
  const orders = all.filter(x => x.k === 'order').map(x => {
    const o = plain(x.d), ts = tasks.get(o.id);
    if (ts) o.items = ts.slice().sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0) || String(a.id).localeCompare(String(b.id)))
      .map(t => { const { order, pos, ...it } = plain(t); return it; });
    else o.items = o.items || []; // older format kept tasks inside the order
    const cs = cmts.get(o.id);
    if (cs) o.comments = cs.slice().sort((a, b) => String(a.at).localeCompare(String(b.at))).map(c => { const { order, ...rest } = plain(c); return rest; });
    else delete o.comments;
    const mo = money.get(o.id), ps = pays.get(o.id);
    if (mo) MONEY.forEach(k => { if (mo[k] !== undefined) o[k] = mo[k]; else delete o[k]; });
    if (ps) o.payments = ps.slice().sort((a, b) => (a.pos ?? 1e6) - (b.pos ?? 1e6) || String(a.date).localeCompare(String(b.date)))
      .map(p => { const { order, pos, ...rest } = plain(p); return rest; });
    return o;
  });
  const templates = all.filter(x => x.k === 'tpl').map(x => plain(x.d)).sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0))
    .map(({ pos, ...t }) => t);
  const todos = all.filter(x => x.k === 'todo').map(x => plain(x.d));
  O.apply(orders, templates, todos);
}
function saveBase() {
  try { localStorage.setItem(BASE_KEY, JSON.stringify({ shop: SY.shop, h: Object.fromEntries(base) })); } catch (e) {}
}
function loadBase(shop) {
  try { const b = JSON.parse(localStorage.getItem(BASE_KEY)); if (b && b.shop === shop) return new Map(Object.entries(b.h)); } catch (e) {}
  return new Map();
}

// Merge: what changed on this device (vs base) wins; everything else follows the server.
// server = null means "nothing new from the server, just send my changes".
function reconcile(server) {
  if (!fb || !SY.shop || !SY.user || SY.boss === null) return; // wait until this account's role is known
  const { F, db } = fb;
  const local = localItems(), orderIds = new Set(O.get().orders.map(o => o.id));
  const ids = new Set([...local.keys(), ...base.keys(), ...(server ? server.keys() : [])]);
  const result = new Map(), writes = [], keep = new Map();
  let differsFromLocal = false;
  for (const [id, v] of [...local, ...(server || [])]) if (id.startsWith('p_') && v?.d?.order) payOwner.set(id, v.d.order);
  for (const id of ids) {
    const l = local.get(id), ls = l ? stable(l) : null, lh = l ? hash(ls) : null;
    if (isMoneyId(id)) {
      if (!SY.boss) continue; // staff never read or write money records
      const s = server ? server.get(id) : undefined;
      const ord = id.startsWith('m_') ? id.slice(2) : payOwner.get(id);
      if (!l && !orderIds.has(ord)) { // its order was archived or deleted: keep the money on the server
        if (s) result.set(id, s); else if (!server && base.has(id)) keep.set(id, base.get(id));
        continue;
      }
    }
    const changedHere = lh !== (base.get(id) ?? null);
    const was = last.get(id), fields = changedHere && l && was && was.k === l.k && l.d.id ? changedFields(was.d, l.d) : null;
    if (fields && !server) { // send only what changed here, so a teammate's change to the same task stays
      result.set(id, l); if (fields.length) writes.push([id, l, fields]);
      continue;
    }
    if (fields && server.get(id)) {
      const s = server.get(id), m = { k: l.k, d: { ...s.d } };
      fields.forEach(f => { if (f in l.d) m.d[f] = l.d[f]; else delete m.d[f]; });
      result.set(id, m); if (stable(m) !== ls) differsFromLocal = true;
      const send = fields.filter(f => stable(m.d[f]) !== stable(s.d[f])); if (send.length) writes.push([id, m, send]);
      continue;
    }
    if (changedHere || !server) {
      if (l) result.set(id, l);
      const s = server ? server.get(id) : undefined;
      const same = server && (s ? stable(s) === ls : !l);
      if (changedHere && !same) writes.push([id, l]);
    } else {
      const s = server.get(id);
      if (s) result.set(id, s);
      if ((s ? stable(s) : null) !== ls) differsFromLocal = true;
    }
  }
  if (writes.length) {
    // one set of batches per collection, so a refused money write can never hold back the tasks
    const groups = new Map();
    for (const w of writes) { const c = colOf(w[0]); if (!groups.has(c)) groups.set(c, []); groups.get(c).push(w); }
    const commits = [];
    for (const [c, list] of groups) {
      const col = F.collection(db, 'shops', SY.shop, c);
      let batch = F.writeBatch(db), n = 0;
      const flush = () => { commits.push(batch.commit()); batch = F.writeBatch(db); n = 0; };
      for (const [id, v, fields] of list) {
        if (v && fields) batch.set(F.doc(col, id), { k: v.k, d: Object.fromEntries(fields.map(f => [f, f in v.d ? v.d[f] : F.deleteField()])), t: F.serverTimestamp(), by: SY.user.uid },
          { mergeFields: ['k', 't', 'by', ...fields.map(f => new F.FieldPath('d', f))] });
        else if (v) batch.set(F.doc(col, id), { k: v.k, d: v.d, t: F.serverTimestamp(), by: SY.user.uid });
        else batch.delete(F.doc(col, id));
        if (++n >= 400) flush();
      }
      if (n) flush();
    }
    lastCommit = Promise.all(commits).catch(err => { console.error(err); setStatus('error', errMsg(err)); });
  }
  base = new Map([...[...result].map(([id, v]) => [id, hash(stable(v))]), ...keep]);
  last = result;
  saveBase();
  if (differsFromLocal) applyItems(result);
}

// The app calls this after every save().
window.syncPush = () => { if (SY.shop && SY.user && fb) reconcile(null); };

// ---------- status ----------
const STATUS = { synced: 'Synced with your team', saving: 'Saving…', offline: 'Offline: saved on this device', error: 'Sync error', connecting: 'Connecting…' };
function errMsg(err) {
  if (err?.code === 'permission-denied') return "The database won't accept this account. Check that the security rules are published in Firebase.";
  return 'Could not save to the cloud. Check your internet.';
}
function setStatus(st, msg) {
  SY.status = st; SY.msg = msg || '';
  if (!SY.shop) O.setSync('', 'off');
  else O.setSync(STATUS[st] || '', { synced: '', saving: 'busy', connecting: 'busy', offline: 'busy', error: 'bad' }[st] ?? '');
  renderCard();
}
const defaultName = u => (u?.email || '').split('@')[0];
function updateMyName() { SY.myName = (SY.names[SY.user?.uid] || '').trim() || defaultName(SY.user); }

// ---------- connect ----------
let tidied = false, serverSeen = false, merged = false, stockSeen = false; // stockSeen: old orders are put away only once the stock counts are here
function tidy() {
  if (tidied || !serverSeen || !merged || !stockSeen || SY.boss === null) return;
  tidied = true;
  O.takeLocalArchive().forEach(o => window.syncArchive.put(o)); // archived before signing in: move it to the team
  O.housekeep();
  O.uploadPendingFiles?.(); // pictures added before signing in or while offline
}
function tryReconcile() {
  if (SY.boss === null || !srv.items || (SY.boss && (!srv.money || !srv.pay))) return;
  reconcile(new Map([...srv.items, ...(SY.boss ? [...srv.money, ...srv.pay] : [])]));
  merged = true; // housekeeping (cleanup, ranks, repeating missions) works on the team's data, never on a new device's empty copy
  tidy();
  if (SY.boss) moveArchiveMoney();
}
function watchMoney(shop, live) {
  const { F, db } = fb;
  const watch = name => F.onSnapshot(F.collection(db, 'shops', shop, name), { includeMetadataChanges: true }, snap => {
    if (!live() || !SY.boss) return;
    const m = snap.metadata, pre = name === 'money' ? 'm_' : 'p_', had = [...base.keys()].some(k => k.startsWith(pre));
    if (m.fromCache && !srv[name] && (snap.empty || !had)) return; // wait for the server
    const map = new Map(); snap.forEach(d => { const x = d.data(); map.set(d.id, { k: x.k, d: x.d }); });
    srv[name] = map;
    if (name === 'money') { SY.cost = {}; SY.exp = {}; map.forEach((x, id) => { if (id.startsWith('m_fab_')) SY.cost[id.slice(6)] = x.d?.price || 0; else if (/^m_(exp|cost|print)_/.test(id) && x.d) SY.exp[id.slice(2)] = x.d; }); O.refresh(); } // fabric prices, expenses, typed shirt costs, print costs
    if (snap.docChanges().length || !m.hasPendingWrites) tryReconcile();
  }, err => console.warn('money sync', err.code));
  unsubMoney = watch('money'); unsubPay = watch('pay');
}
function setRole(boss, shop, live) {
  const was = SY.boss;
  SY.boss = boss;
  unsubMoney?.(); unsubPay?.(); unsubReplies?.(); unsubCrew?.(); unsubMoney = unsubPay = unsubReplies = unsubCrew = null; srv.money = srv.pay = null; SY.cost = {}; SY.exp = {}; SY.replies = []; SY.crew = {}; repliesTidied = false;
  if (boss) {
    watchMoney(shop, live);
    unsubCrew = fb.F.onSnapshot(fb.F.collection(fb.db, 'shops', shop, 'crew'), snap => { // crew profiles: owners only (rules)
      if (!live()) return;
      const c = {}; snap.forEach(d => { c[d.id] = d.data(); }); SY.crew = c; O.refresh();
    }, e => console.warn('crew profiles', e.code));
    const { F, db } = fb; // replies to "Message the team": owners only (rules)
    unsubReplies = F.onSnapshot(F.collection(db, 'shops', shop, 'replies'), snap => {
      if (!live()) return;
      SY.replies = []; snap.forEach(d => SY.replies.push({ id: d.id, ...d.data() }));
      if (!snap.metadata?.fromCache && !repliesTidied) { // once per connect: replies older than a week are removed, so the list never grows
        repliesTidied = true;
        SY.replies.filter(r => !(Date.now() - Date.parse(r.at) < 7 * 864e5)).forEach(r => F.deleteDoc(F.doc(db, 'shops', shop, 'replies', r.id)).catch(console.warn));
      }
      O.refresh();
    }, e => console.warn('replies', e.message));
  }
  else if (was) { // no longer an owner: remove the money from this device
    const { orders, templates } = O.get();
    O.apply(orders.map(stripMoney), templates);
  }
  O.roleChanged?.();
  tryReconcile();
}
// Owners, once per team on this device: money inside archived orders moves to the owners-only records.
let archMoving = false;
async function moveArchiveMoney() {
  const key = 'opsChecklist.archMoney.' + SY.shop;
  if (archMoving || localStorage.getItem(key)) return;
  archMoving = true;
  try {
    const { F, db } = fb, r = await F.getDocs(archCol());
    const jobs = [];
    r.forEach(d => {
      const o = d.data().o;
      if (!o || !(MONEY.some(k => o[k] !== undefined) || o.payments?.length)) return;
      jobs.push(writeMoney(o).then(() => F.setDoc(F.doc(archCol(), d.id), { ...d.data(), o: stripMoney(o) })));
    });
    await Promise.all(jobs);
    localStorage.setItem(key, '1');
  } catch (e) { console.error(e); }
  archMoving = false;
}
function writeMoney(o) { // owners only: save an order's money records directly
  const { F, db } = fb, by = SY.user.uid, jobs = [], money = {};
  MONEY.forEach(k => { if (o[k] !== undefined && o[k] !== '') money[k] = o[k]; });
  if (Object.keys(money).length) jobs.push(F.setDoc(F.doc(db, 'shops', SY.shop, 'money', 'm_' + o.id), { k: 'money', d: plain({ ...money, order: o.id }), t: F.serverTimestamp(), by }));
  (o.payments || []).forEach((p, i) => jobs.push(F.setDoc(F.doc(db, 'shops', SY.shop, 'pay', 'p_' + p.id), { k: 'pay', d: plain({ ...p, order: o.id, pos: i }), t: F.serverTimestamp(), by })));
  return Promise.all(jobs);
}
function mergeMoney(o) { // owners: put an archived order's money back on it
  if (!SY.boss || !o) return o;
  const mo = srv.money?.get('m_' + o.id)?.d;
  if (mo) MONEY.forEach(k => { if (mo[k] !== undefined) o[k] = mo[k]; });
  const ps = [...(srv.pay?.values() || [])].map(x => x.d).filter(p => p.order === o.id);
  if (ps.length) o.payments = ps.sort((a, b) => (a.pos ?? 1e6) - (b.pos ?? 1e6)).map(({ order, pos, ...p }) => p);
  return o;
}
// Staff record a payment straight to the owners-only list; they can add one but not read it back.
window.syncPay = (orderId, p) => {
  const { F, db } = fb;
  return F.setDoc(F.doc(db, 'shops', SY.shop, 'pay', 'p_' + p.id), { k: 'pay', d: plain({ ...p, order: orderId, pos: 1000 }), t: F.serverTimestamp(), by: SY.user.uid });
};

function connect(shop) {
  const { F, db } = fb;
  disconnect();
  SY.shop = shop; SY.code = null; SY.names = {}; SY.owner = null; SY.admins = []; SY.boss = null; SY.title = ''; SY.ann = null;
  srv = { items: null, money: null, pay: null };
  localStorage.setItem(SYNC_KEY, JSON.stringify({ shop, uid: SY.user.uid }));
  base = loadBase(shop); last = new Map();
  let first = base.size === 0; // first time on this device: merge this device's orders with the team's
  const g = ++gen, live = () => g === gen;
  tidied = serverSeen = merged = stockSeen = false; SY.stock = {}; SY.prod = {}; // archive upload + housekeeping run once per connect, after real data arrives and the role is known
  setStatus('connecting'); O.thumbs(); // pictures can load now
  unsubShop = F.onSnapshot(F.doc(db, 'shops', shop), snap => {
    if (!live() || !snap.exists()) return;
    const s = snap.data();
    SY.names = s.names || {}; SY.owner = s.owner; SY.code = s.code || null; SY.admins = s.admins || []; SY.title = s.title || ''; SY.ann = s.ann || null;
    const me = SY.teams.find(t => t.id === shop); if (me) { me.title = SY.title; me.n = (s.members || []).length; }
    if (SY.justJoined) { SY.justJoined = false; O.welcome?.(SY.title); }
    updateMyName();
    const boss = s.owner === SY.user.uid || SY.admins.includes(SY.user.uid);
    if (boss !== SY.boss) setRole(boss, shop, live);
    if (!s.code && !snap.metadata.fromCache) makeCode(shop).catch(console.error); // teams made before invite codes
    askNameOnce(s.names || {}).then(autoJoin); // cached names are fine: the server copy often sends no second event
    if (!snap.metadata.fromCache && pushChecked !== g) { pushChecked = g; refreshPush().catch(console.warn); } // once per team: keep this phone's push address current
    O.refresh(); // team names feed the "For" suggestions and My tasks
    renderCard();
  }, err => { if (live() && err.code === 'permission-denied') { disconnect(); setStatus('error', 'This account is no longer in this team, or the database rules are not published. Sign out, or ask the team owner.'); } });
  watchInbox(shop, live);
  unsubItems = F.onSnapshot(F.collection(db, 'shops', shop, 'items'), { includeMetadataChanges: true }, snap => {
    if (!live()) return;
    const m = snap.metadata;
    const server = new Map();
    snap.forEach(d => { const x = d.data(); server.set(d.id, { k: x.k, d: x.d }); });
    if (first) {
      if (m.fromCache) return; // wait for the real data from the server
      first = false;
      dropDuplicateTemplates(server);
      srv.items = server; tryReconcile();
    } else if (m.fromCache && snap.empty && base.size) {
      // This device's Firebase cache was cleared: wait for the server instead of wiping the orders.
    } else if (snap.docChanges().length || !m.hasPendingWrites) {
      srv.items = server; tryReconcile();
    }
    if (!m.fromCache) { serverSeen = true; tidy(); }
    setStatus(m.hasPendingWrites ? 'saving' : m.fromCache ? 'offline' : 'synced');
  }, err => { console.error(err); setStatus('error', err.code === 'permission-denied' ? errMsg(err) : 'Sync stopped. Reopen the app to try again.'); });
}
function disconnect() { gen++; [unsubItems, unsubShop, unsubMoney, unsubPay, unsubReplies, unsubChat, unsubDm, unsubCrew, unsubFaces, unsubStock, unsubProd].forEach(u => u?.()); unsubItems = unsubShop = unsubMoney = unsubPay = unsubReplies = unsubChat = unsubDm = unsubCrew = unsubFaces = unsubStock = unsubProd = null; SY.stock = {}; SY.prod = {}; SY.cost = {}; SY.exp = {}; SY.replies = []; SY.chat = []; SY.dm = []; SY.chatOff = false; SY.crew = {}; SY.faces = {}; }

// The starter T-shirt template exists on every new device with its own id. When a device joins,
// drop its copies of templates the team already has (same name and tasks), so they don't double up.
function dropDuplicateTemplates(server) {
  const st = [...server.values()].filter(v => v.k === 'tpl').map(v => v.d);
  if (!st.length) return;
  const { orders, templates } = O.get();
  const key = t => (t.name || '').trim().toLowerCase() + '|' + stable(t.items || []);
  const have = new Set(st.map(key));
  const keep = templates.filter(t => server.has('t_' + t.id) || !have.has(key(t)));
  if (keep.length !== templates.length) O.apply(orders, keep);
}

// First sign-in on a device: ask for a real name instead of showing the start of the email.
let nameAsked = false, naming = false;
async function askNameOnce(names) {
  const u = SY.user, key = 'opsChecklist.nameAsked.' + u.uid;
  if (nameAsked || localStorage.getItem(key)) return;
  const cur = (names[u.uid] || '').trim();
  if (cur && cur !== defaultName(u)) { localStorage.setItem(key, '1'); return; }
  nameAsked = naming = true;
  await new Promise(r => setTimeout(r, 400)); // let the sign-in screen settle first
  const name = await O.askText("What's your name?", 'Your teammates see it on tasks you tick and tasks assigned to you. You can change it later in Account & sync.', '', 'Save name');
  localStorage.setItem(key, '1');
  if (!name || !SY.shop) { naming = false; return; }
  try {
    await fb.F.updateDoc(fb.F.doc(fb.db, 'shops', SY.shop), { ['names.' + u.uid]: name.slice(0, 40) });
    SY.names[u.uid] = name.slice(0, 40); updateMyName(); renderCard();
    O.toast('Thanks, ' + name.slice(0, 40) + '!');
  } catch (e) { console.error(e); O.toast('Could not save your name. Try again in Account & sync.'); }
  finally { naming = false; }
}

// ---------- invite codes ----------
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint32Array(8)), n => ALPH[n % ALPH.length]).join('');
const showCode = c => c ? c.slice(0, 4) + '-' + c.slice(4) : '';
async function makeCode(shop) {
  const { F, db } = fb, code = newCode();
  await F.setDoc(F.doc(db, 'shopInvites', code), { shop, ...(SY.title ? { title: SY.title } : {}) }); // the name lets a joiner see "Welcome to …" sooner
  await F.updateDoc(F.doc(db, 'shops', shop), { code });
  return code;
}

// ---------- archive (read only when opened, to keep database reads low) ----------
const archCol = () => fb.F.collection(fb.db, 'shops', SY.shop, 'archive');
// Task pictures (small previews, one doc each), read only when someone opens them.
const fileCol = () => fb.F.collection(fb.db, 'shops', SY.shop, 'files');
window.syncFiles = {
  active: () => !!(fb && SY.shop && SY.user),
  put: (id, rec) => fb.F.setDoc(fb.F.doc(fileCol(), id), { data: rec.data, name: rec.name || '', t: fb.F.serverTimestamp(), by: SY.user.uid }),
  async get(id) { const d = await fb.F.getDoc(fb.F.doc(fileCol(), id)); return d.exists() ? d.data() : null; },
  del: id => fb.F.deleteDoc(fb.F.doc(fileCol(), id)).catch(console.error),
};
window.syncArchive = {
  active: () => !!(fb && SY.shop && SY.user),
  money: mergeMoney, // Records: the prices may arrive after the list
  async list() { const r = await fb.F.getDocs(archCol()); const out = []; r.forEach(d => out.push(mergeMoney(d.data().o))); return out; },
  // not awaited: offline, Firestore keeps the write and sends it later
  put(o) {
    if (SY.boss) writeMoney(o).catch(console.error);
    fb.F.setDoc(fb.F.doc(archCol(), o.id), { o: stripMoney(o), t: fb.F.serverTimestamp(), by: SY.user.uid }).catch(err => { console.error(err); O.toast('Could not save to the Archive: ' + errMsg(err)); });
  },
  async take(id) {
    const ref = fb.F.doc(archCol(), id), d = await fb.F.getDoc(ref);
    if (!d.exists()) return null;
    fb.F.deleteDoc(ref).catch(console.error);
    return mergeMoney(d.data().o);
  },
};

// Find the team this account belongs to (signing in on a new device), or make one.
// An account in more than one team opens its own named team first, then a team it joined; the rest are a switch away.
async function findOrCreateShop() {
  const { F, db } = fb, u = SY.user;
  const q = F.query(F.collection(db, 'shops'), F.where('members', 'array-contains', u.uid), F.limit(10));
  const r = await F.getDocs(q);
  if (!r.empty) { // a real team (named, or with teammates) beats the empty one every new account gets; among real ones, your own first
    const real = d => { const s = d.data(); return !!s.title || (s.members || []).length > 1; }, own = d => d.data().owner === u.uid;
    return (r.docs.find(d => real(d) && own(d)) || r.docs.find(real) || r.docs[0]).id;
  }
  const ref = F.doc(F.collection(db, 'shops'));
  await F.setDoc(ref, { owner: u.uid, members: [u.uid], names: { [u.uid]: defaultName(u) }, created: F.serverTimestamp() });
  await makeCode(ref.id).catch(console.error);
  return ref.id;
}

// ---------- push notifications (phones and computers) ----------
const DEVICE = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)) ? 'phone' : 'computer';
const ALLOW_HOW = DEVICE === 'phone' ? 'in your phone settings' : 'in the browser: click the lock or settings icon left of the address, then set Notifications to Allow';
// A free Cloudflare Worker (push/push-worker.js) sends them. This device stores its push address in
// shops/{id}/push/{uid} ({ name, subs: [{ endpoint, p256dh, auth, at, dev }] }); the Worker reads it.
const PUSH_URL = window.__fbMock?.pushUrl || 'https://ops-push.bannedtominorss.workers.dev'; // the Worker's address, filled in once it is set up (empty: push is hidden)
const VAPID_PUBLIC = 'BKcADhycga5myxUEUVD_mjHjCLIH5G8ZSN2flC_ijp3MxvJJpfBl53YMT1exnTtDCmsCkNLiwvnt2Eo6B7gI5ko';
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const STANDALONE = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const b64dec = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
let pushChecked = 0;
function pushState() {
  if (IS_IOS && !STANDALONE) return 'ios';
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) return 'unsupported';
  if (Notification.permission === 'denied') return 'denied';
  return SY.pushOn ? 'on' : 'ask';
}
const devName = () => IS_IOS ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'Computer';
async function savePushSub(sub, quiet) { // add or refresh this device in my push record (at most 5 devices)
  const { F, db } = fb, j = sub.toJSON(), ref = F.doc(db, 'shops', SY.shop, 'push', SY.user.uid);
  const cur = await F.getDoc(ref), had = cur.exists() ? cur.data() : { subs: [] };
  const mine = (had.subs || []).find(s => s.endpoint === j.endpoint);
  if (quiet && mine && mine.p256dh === j.keys.p256dh && had.name === SY.myName) return; // nothing changed
  const subs = [{ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, at: new Date().toISOString(), dev: devName() }, ...(had.subs || []).filter(s => s.endpoint !== j.endpoint)];
  await F.setDoc(ref, { name: SY.myName, subs: subs.slice(0, 5) });
}
async function dropPushSub(endpoint) {
  const { F, db } = fb, ref = F.doc(db, 'shops', SY.shop, 'push', SY.user.uid), cur = await F.getDoc(ref);
  if (cur.exists()) await F.setDoc(ref, { ...cur.data(), subs: (cur.data().subs || []).filter(s => s.endpoint !== endpoint) });
}
async function refreshPush() { // on opening: is this phone subscribed? keep its address saved for this team
  if (!PUSH_URL || pushState() === 'unsupported') { SY.pushOn = false; return; }
  if (pushState() !== 'ios' && Notification.permission === 'granted') {
    const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
    SY.pushOn = !!sub;
    if (sub) await savePushSub(sub, true);
  } else SY.pushOn = false;
  renderCard(); O.refresh();
  askPushSoon();
}
// Ask once to turn notifications on: the first time on this device, and again right after joining a team.
// After that, the small card on Today and My tasks reminds them ("Not now" hides it for a week).
const PUSH_ASKED = 'opsChecklist.pushAsked';
let pushAskTimer = 0;
function askPushSoon(force) {
  const st = pushState();
  if (!PUSH_URL || !SY.shop || (st !== 'ask' && st !== 'ios')) return;
  if (!force && localStorage.getItem(PUSH_ASKED)) return;
  clearTimeout(pushAskTimer);
  let tries = 0;
  const go = async () => { // wait until no other window (welcome, name, banners) is open
    if (document.querySelector('dialog[open]') || document.querySelector('#mission.show')) { if (++tries < 30) pushAskTimer = setTimeout(go, 2000); return; }
    if (pushState() !== st || SY.pushOn) return;
    localStorage.setItem(PUSH_ASKED, String(Date.now()));
    if (st === 'ios') {
      await O.askConfirm('Get notified on this phone', '<p style="margin:0 0 8px">On iPhone, notifications work only when the app is on your Home Screen:</p><ol style="margin:0;padding-left:20px"><li>Tap <b>Share</b> (the square with an arrow)</li><li>Tap <b>Add to Home Screen</b></li><li>Open the app from your Home Screen and tap <b>Turn on</b></li></ol>', 'Got it');
      return;
    }
    if (await O.askConfirm('Turn on notifications?', "<p style=\"margin:0\">Get a notification when you get a new mission, a message from the boss or a comment on your order, and each morning about what's due, even when the app is closed.</p>", 'Turn on')) act('pushon');
  };
  pushAskTimer = setTimeout(go, force ? 1500 : 3000);
}
window.syncAskPush = askPushSoon;
async function pushCall(path, body) {
  const token = await fb.auth.currentUser.getIdToken();
  const r = await fetch(PUSH_URL + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('push ' + r.status);
  return r.json();
}
// The app calls this after adding missions: once they reach the server, the Worker tells the people they are for.
window.syncNotify = ids => {
  if (!PUSH_URL || !SY.shop || !SY.user || !fb || !ids?.length) return;
  const shop = SY.shop;
  lastCommit.then(() => pushCall('/notify', { shop, ids: ids.slice(0, 20) })).catch(e => console.warn('notify', e.message));
};
window.syncNotifyComment = (order, cid, all) => {
  if (!PUSH_URL || !SY.shop || !SY.user || !fb || !order || !cid) return;
  const shop = SY.shop;
  lastCommit.then(() => pushCall('/comment', { shop, order, cid, all: !!all })).catch(e => console.warn('comment notify', e.message));
};
// "Message the team" (owners): kept on the team record for a day (only the team's creator may write it there), and sent to every phone.
window.syncAnnounce = async (text, to) => { // to: names, or none for everyone
  if (!SY.shop || !SY.user || !SY.boss || !text) return;
  const shop = SY.shop, ann = { text: text.slice(0, 300), by: SY.myName || defaultName(SY.user), at: new Date().toISOString(), ...(to?.length ? { to: to.slice(0, 50) } : {}) };
  try {
    if (SY.owner === SY.user.uid) await fb.F.updateDoc(fb.F.doc(fb.db, 'shops', shop), { ann });
    else { SY.ann = ann; O.refresh(); }
    if (!PUSH_URL) return O.toast('Message posted');
    const r = await pushCall('/announce', { shop, text: ann.text, ...(ann.to ? { to: ann.to } : {}) });
    O.toast(r?.people ? `Message sent to ${r.people} ${r.people === 1 ? 'person' : 'people'}` : 'Message posted. Nobody in the team has notifications on yet.');
  } catch (e) { console.warn('announce', e); O.toast('Could not send the message. Check your internet and try again.'); }
};
// ---------- Inbox: team chat (every member) and private chats (two people) ----------
// shops/{shop}/chat/{id} = {by, name, text, at}; shops/{shop}/dm/{id} = {users: [uid, uid], by, name, to, text, at}.
// The rules let only the two people read a private chat. Each person removes their own messages after 30 days.
let unsubChat = null, unsubDm = null, unsubCrew = null;
SY.crew = {};
// Crew profiles (owners): shops/{shop}/crew/p_<name key> = {name, skills: {skill: 1-5}, strong, weak, at}
window.syncSaveCrew = (id, data) => {
  if (!SY.shop || !SY.boss) return Promise.reject(new Error('owners only'));
  SY.crew = { ...SY.crew, [id]: data };
  return fb.F.setDoc(fb.F.doc(fb.db, 'shops', SY.shop, 'crew', id), data);
};
SY.chat = []; SY.dm = [];
const KEEP_CHAT = 30 * 864e5;
function watchInbox(shop, live) {
  const { F, db } = fb, me = SY.user.uid, cleaned = {};
  const take = (kind, coll) => snap => {
    if (!live()) return;
    const a = []; snap.forEach(d => a.push({ id: d.id, ...d.data() }));
    SY[kind] = a.sort((x, y) => String(x.at).localeCompare(String(y.at)));
    if (!snap.metadata?.fromCache && !cleaned[kind]) { // once per connect
      cleaned[kind] = true;
      a.filter(m => m.by === me && !(Date.now() - Date.parse(m.at) < KEEP_CHAT)).forEach(m => F.deleteDoc(F.doc(db, 'shops', shop, coll, m.id)).catch(console.warn));
    }
    O.refresh();
  };
  const off = e => { if (!live()) return; console.warn('inbox', e.code || e.message); if (e.code === 'permission-denied') { SY.chatOff = true; O.refresh(); } };
  unsubChat = F.onSnapshot(F.collection(db, 'shops', shop, 'chat'), take('chat', 'chat'), off);
  unsubDm = F.onSnapshot(F.query(F.collection(db, 'shops', shop, 'dm'), F.where('users', 'array-contains', me)), take('dm', 'dm'), off);
  unsubFaces = F.onSnapshot(F.collection(db, 'shops', shop, 'faces'), snap => { // profile pictures: shops/{shop}/faces/{uid} = {img, at}
    if (!live()) return;
    const f = {}; snap.forEach(d => { const x = d.data(); if (typeof x.img === 'string' && x.img.startsWith('data:image/')) f[d.id] = x.img; });
    SY.faces = f; O.refresh();
  }, e => { if (live()) console.warn('faces', e.code || e.message); });
  unsubProd = F.onSnapshot(F.collection(db, 'shops', shop, 'prod'), snap => { // fabric and batches: members read and write
    if (!live()) return;
    const p = {}; snap.forEach(d => { p[d.id] = d.data(); }); SY.prod = p; O.refresh();
  }, e => { if (live()) console.warn('prod', e.code || e.message); });
  unsubStock = F.onSnapshot(F.collection(db, 'shops', shop, 'stock'), snap => { // stock items: every member reads, owners write
    if (!live()) return;
    const st = {}; snap.forEach(d => { st[d.id] = d.data(); }); SY.stock = st; stockSeen = true; O.refresh(); tidy();
  }, e => { if (live()) { console.warn('stock', e.code || e.message); stockSeen = true; tidy(); } });
}
let unsubFaces = null, unsubStock = null, unsubProd = null;
SY.faces = {}; SY.stock = {}; SY.prod = {}; SY.cost = {}; SY.exp = {};
// Stock (owners, by the rules) and production (members). A transaction: go gets the newest saved records, so changes made at the same time add up.
window.syncChangeDocs = async (paths, go) => { // paths: 'stock/<id>' or 'prod/<id>'; go({path: record or null}) => {path: new record, or null to delete it}
  if (!SY.shop || !SY.user) throw new Error('Sign in to a team first.');
  const { F, db } = fb, shop = SY.shop, refs = paths.map(p => F.doc(db, 'shops', shop, ...p.split('/')));
  try {
    if (!navigator.onLine) throw Object.assign(new Error('offline'), { code: 'unavailable' });
    const out = await F.runTransaction(db, async tx => {
      const cur = {}; for (let i = 0; i < refs.length; i++) { const d = await tx.get(refs[i]); cur[paths[i]] = d.exists() ? d.data() : null; } // all reads come before the writes
      const res = go(cur);
      paths.forEach((p, i) => { if (!(p in res)) return; if (res[p]) tx.set(refs[i], plain(res[p])); else tx.delete(refs[i]); });
      return res;
    });
    if (SY.shop === shop) { Object.entries(out).forEach(([p, n]) => { const [col, id] = p.split('/'); SY[col] = { ...SY[col] }; if (n) SY[col][id] = n; else delete SY[col][id]; }); O.refresh(); }
    return out;
  } catch (e) {
    console.warn('stock', e.code || e.message); const stock = paths.some(p => p.startsWith('stock/'));
    O.toast(e.say || (e.code === 'permission-denied' ? (stock ? 'Only the owner can change the stock.' : 'Production is not set up for this team yet.') : e.code === 'unavailable' ? `Connect to the internet to change the ${stock ? 'stock' : 'production'}.` : "Couldn't save. Try again.")); throw e;
  }
};
// Price per kilo of a fabric (or the price a batch was cut at): beside the orders' money, so only owners can read it.
window.syncCost = (id, price) => {
  const { F, db } = fb; SY.cost = { ...SY.cost, [id]: price }; O.refresh();
  return F.setDoc(F.doc(db, 'shops', SY.shop, 'money', 'm_fab_' + id), { k: 'money', d: { order: 'fab_' + id, price }, t: F.serverTimestamp(), by: SY.user.uid })
    .catch(e => { O.toast('Could not save the price. Try again.'); throw e; });
};
// Expenses (exp_<id>) and shirt costs typed for an order (cost_<order>): beside the prices too, so only owners can read them. d null = remove.
window.syncExp = (key, d) => {
  const { F, db } = fb, shop = SY.shop, was = SY.exp[key], ref = F.doc(db, 'shops', shop, 'money', 'm_' + key);
  const put = v => { SY.exp = { ...SY.exp }; if (v) SY.exp[key] = v; else delete SY.exp[key]; O.refresh(); };
  put(d);
  return (d ? F.setDoc(ref, { k: 'money', d: plain({ ...d, order: key }), t: F.serverTimestamp(), by: SY.user.uid }) : F.deleteDoc(ref))
    .catch(e => { console.warn('expense', e.code || e.message); if (SY.shop === shop) put(was); O.toast('Could not save. Try again.'); });
};
// Back up and restore (owners): fabric and batches, stock, and the costs that are not part of an order. Read from the server, never from a half-loaded copy.
const costKind = id => id.startsWith('m_fab_') ? 'cost' : /^m_(exp|cost|print)_/.test(id) ? 'exp' : '';
window.syncShopDocs = async () => {
  const { F, db } = fb, shop = SY.shop, out = { prod: {}, stock: {}, cost: {}, exp: {} };
  const [prod, stock, money] = await Promise.all(['prod', 'stock', 'money'].map(c => F.getDocs(F.collection(db, 'shops', shop, c))));
  if ([prod, stock, money].some(r => r.metadata?.fromCache)) throw new Error('Connect to the internet first.');
  if (SY.shop !== shop) throw new Error('The team was switched. Try again.');
  prod.forEach(d => { out.prod[d.id] = plain(d.data()); }); stock.forEach(d => { out.stock[d.id] = plain(d.data()); });
  money.forEach(d => { const k = costKind(d.id), x = d.data().d; if (k === 'cost') out.cost[d.id.slice(6)] = x?.price || 0; else if (k && x) out.exp[d.id.slice(2)] = plain(x); });
  return out;
};
window.syncRestoreShop = async want => { // makes the server the same as the backup: puts back what differs, removes what was added later
  const { F, db } = fb, shop = SY.shop, have = await window.syncShopDocs(), ops = [];
  const wrap = { prod: x => x, stock: x => x, cost: (x, id) => ({ k: 'money', d: { order: 'fab_' + id, price: x }, t: F.serverTimestamp(), by: SY.user.uid }), exp: (x, id) => ({ k: 'money', d: { ...x, order: id }, t: F.serverTimestamp(), by: SY.user.uid }) };
  const ref = { prod: id => ['prod', id], stock: id => ['stock', id], cost: id => ['money', 'm_fab_' + id], exp: id => ['money', 'm_' + id] };
  for (const k of ['prod', 'stock', 'cost', 'exp']) {
    const w = want[k] || {};
    Object.entries(w).forEach(([id, x]) => { if (stable(x) !== stable(have[k][id])) ops.push([ref[k](id), wrap[k](x, id), JSON.stringify(x).length]); });
    Object.keys(have[k]).forEach(id => { if (!(id in w)) ops.push([ref[k](id), null, 0]); });
  }
  let batch = F.writeBatch(db), n = 0, size = 0;
  for (const [path, x, len] of ops) {
    if (n && (n >= 400 || size + len > 4e6)) { await batch.commit(); batch = F.writeBatch(db); n = size = 0; } // under the limits of one save
    const r = F.doc(db, 'shops', shop, ...path); if (x) batch.set(r, x); else batch.delete(r);
    n++; size += len;
  }
  if (n) await batch.commit();
};
window.syncSetFace = img => { // img: a small data:image/jpeg URL, or '' to remove
  if (!SY.shop || !SY.user) return Promise.reject(new Error('Sign in to a team first.'));
  const { F, db } = fb, ref = F.doc(db, 'shops', SY.shop, 'faces', SY.user.uid);
  SY.faces = { ...SY.faces }; if (img) SY.faces[SY.user.uid] = img; else delete SY.faces[SY.user.uid];
  O.refresh(); renderCard();
  return img ? F.setDoc(ref, { img, at: new Date().toISOString() }) : F.deleteDoc(ref);
};
window.syncChatSend = (to, text) => { // to: a member's uid for a private chat, or nothing for the team
  if (!SY.shop || !SY.user || !text) return;
  const { F, db } = fb, shop = SY.shop, me = SY.user.uid, name = SY.myName || defaultName(SY.user);
  const t = text.slice(0, 1000), at = new Date().toISOString();
  const data = to ? { users: [me, to], by: me, name, to, text: t, at } : { by: me, name, text: t, at };
  const kind = to ? 'dm' : 'chat', ref = F.doc(F.collection(db, 'shops', shop, kind));
  F.setDoc(ref, data)
    .then(() => { if (PUSH_URL) return pushCall('/chat', { shop, kind, id: ref.id }).catch(e => console.warn('chat notify', e.message)); }) // the other person (or the whole team) gets a notification
    .catch(e => { console.warn('chat send', e); O.toast(e.code === 'permission-denied' ? 'Messages are not set up for this team yet.' : 'Could not send. Check your internet and try again.'); });
  if (!to && SY.owner === me) F.updateDoc(F.doc(db, 'shops', shop), { ann: { text: t.slice(0, 300), by: name, at } }).catch(console.warn); // older app versions show it on Today
};
window.syncChatDelete = (kind, id) => {
  if (!SY.shop || !id) return;
  const { F, db } = fb;
  F.deleteDoc(F.doc(db, 'shops', SY.shop, kind === 'dm' ? 'dm' : 'chat', id)).then(() => O.toast('Message deleted'))
    .catch(e => { console.warn('chat delete', e); O.toast('Could not delete the message.'); });
};
// Owners take a message down (with its replies), or delete one reply. Only the team's creator saves messages on the team record.
window.syncDeleteAnn = async () => {
  if (!SY.shop || !SY.user || !SY.boss || !SY.ann) return;
  const { F, db } = fb, shop = SY.shop, at = SY.ann.at;
  try {
    if (SY.owner === SY.user.uid) await F.updateDoc(F.doc(db, 'shops', shop), { ann: null });
    SY.ann = null;
    SY.replies.filter(r => r.ann === at).forEach(r => F.deleteDoc(F.doc(db, 'shops', shop, 'replies', r.id)).catch(console.warn));
    SY.replies = SY.replies.filter(r => r.ann !== at);
    O.refresh(); O.toast('Message deleted');
  } catch (e) { console.warn('delete message', e); O.toast('Could not delete the message. Check your internet and try again.'); }
};
window.syncDeleteReply = async id => {
  if (!SY.shop || !SY.boss || !id) return;
  const { F, db } = fb;
  try { await F.deleteDoc(F.doc(db, 'shops', SY.shop, 'replies', id)); SY.replies = SY.replies.filter(r => r.id !== id); O.refresh(); O.toast('Reply deleted'); }
  catch (e) { console.warn('delete reply', e); O.toast('Could not delete the reply. Check your internet and try again.'); }
};
// A crew member's reply to the owner's message: saved where only owners can read it, and the owners get a notification.
const MY_REPLIES = 'opsChecklist.myReplies';
window.syncMyReplies = at => { try { return (JSON.parse(localStorage.getItem(MY_REPLIES)) || {})[SY.user?.uid + '|' + at] || []; } catch (e) { return []; } }; // per account: a shared PC never shows one person's reply to another
window.syncReply = async text => {
  if (!SY.shop || !SY.user || !SY.ann || !text) return;
  const { F, db } = fb, shop = SY.shop, at = SY.ann.at, t = text.slice(0, 500);
  try {
    await F.setDoc(F.doc(F.collection(db, 'shops', shop, 'replies')), { by: SY.user.uid, name: SY.myName || defaultName(SY.user), text: t, ann: at, at: new Date().toISOString() });
    let all = {}; try { all = JSON.parse(localStorage.getItem(MY_REPLIES)) || {}; } catch (e) {}
    Object.keys(all).forEach(k => { if (!(Date.now() - Date.parse(k.split('|').pop()) < 2 * 864e5)) delete all[k]; }); // keep only recent ones
    (all[SY.user.uid + '|' + at] ||= []).push(t); localStorage.setItem(MY_REPLIES, JSON.stringify(all));
    O.refresh(); O.toast('Reply sent');
    if (PUSH_URL) pushCall('/reply', { shop, text: t }).catch(e => console.warn('reply notify', e.message));
  } catch (e) { console.warn('reply', e); O.toast('Could not send the reply. Check your internet and try again.'); }
};
window.syncPushOn = () => act('pushon');
window.syncPushState = () => SY.shop && PUSH_URL && SY.user ? pushState() : '';

// ---------- more than one team ----------
// One account can be in several teams (e.g. two businesses). This device shows one team at a time.
// The empty team every new account gets is left out of the list until it has a name or a teammate.
async function loadTeams() {
  const { F, db } = fb, u = SY.user;
  const r = await F.getDocs(F.query(F.collection(db, 'shops'), F.where('members', 'array-contains', u.uid), F.limit(20)));
  SY.teams = r.docs.map(d => { const s = d.data(); return { id: d.id, title: s.title || '', owner: s.owner, n: (s.members || []).length }; })
    .filter(t => t.id === SY.shop || t.title || t.n > 1)
    .sort((a, b) => (a.title || '~').localeCompare(b.title || '~'));
  renderCard(); O.refresh();
}
window.loadTeams = () => fb && SY.user ? loadTeams().catch(console.error) : null;
const teamLabel = t => t.title || (t.owner === SY.user?.uid ? 'My team' : 'Unnamed team');
// Show another team on this device. This team's orders leave the device first (they stay on the server),
// so nothing from one team is ever sent to the other.
function switchTo(shop, templates = []) {
  disconnect();
  localStorage.removeItem(BASE_KEY);
  O.takeLocalArchive();
  O.apply([], templates, []);
  O.teamChanged?.();
  connect(shop);
}
// a brand-new account's own empty team (no name, nobody else): joining a crew from it brings this device's orders along
const aloneHere = () => SY.owner === SY.user?.uid && Object.keys(SY.names).length <= 1 && !SY.title;
function canLeaveTeam() {
  if (!navigator.onLine) throw new Error('Connect to the internet first, then switch teams.');
  if (SY.status === 'saving' || SY.status === 'connecting') throw new Error('Still saving. Wait a moment, then try again.');
}

// A tapped notification opens app.html?team=<shop>: open that team if I'm in it.
async function askedTeam() {
  const want = new URLSearchParams(location.search).get('team');
  if (!want) return null;
  history.replaceState(null, '', location.pathname + location.search.replace(/[?&]team=[^&]*/, '').replace(/^&/, '?') + location.hash);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(want)) return null;
  const { F, db } = fb, d = await F.getDoc(F.doc(db, 'shops', want)).catch(() => null);
  return d?.exists() && (d.data().members || []).includes(SY.user.uid) ? want : null;
}
// The app is already open: the service worker passes the tapped notification's address.
navigator.serviceWorker?.addEventListener('message', e => {
  const want = e.data?.open && new URL(e.data.open, location.href).searchParams.get('team');
  if (!want || !SY.user || want === SY.shop) return;
  const t = SY.teams.find(x => x.id === want);
  if (!t) return;
  try { canLeaveTeam(); } catch (err) { O.toast(err.message); return; }
  switchTo(t.id);
  O.toast(`Switched to ${teamLabel(t)}`);
});
async function afterSignIn() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(SYNC_KEY)); } catch (e) {}
  try {
    const asked = await askedTeam();
    const shop = asked || (saved?.uid === SY.user.uid && saved.shop ? saved.shop : await findOrCreateShop());
    connect(shop);
    loadTeams().catch(console.error);
  } catch (e) {
    console.error(e);
    setStatus('error', e.code === 'permission-denied' ? errMsg(e) : 'Could not reach the database. Check your internet.');
  }
}

// ---------- actions ----------
const authMsg = e => ({
  'auth/invalid-email': "That email doesn't look right.",
  'auth/missing-password': 'Type a password.',
  'auth/weak-password': 'Use a password with at least 6 characters.',
  'auth/email-already-in-use': 'That email already has an account. Type your password and tap "Sign in".',
  'auth/invalid-credential': 'Wrong email or password.',
  'auth/wrong-password': 'Wrong email or password.',
  'auth/user-not-found': 'No account with that email. Tap "I\'m new" to make one.',
  'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
  'auth/network-request-failed': 'No internet connection.'
}[e.code] || 'Something went wrong. Try again.');

async function run(fn) {
  if (SY.busy) return;
  SY.busy = true; renderCard();
  try { await fn(); }
  catch (e) { console.error(e); O.toast(e.code?.startsWith('auth/') ? authMsg(e) : e.message && !e.code ? e.message : e.code === 'permission-denied' ? errMsg(e) : 'Could not reach the server. Check your internet.'); }
  finally { SY.busy = false; renderCard(); }
}

// ---------- join link and QR (app.html?join=CODE) ----------
const JOIN_KEY = 'opsChecklist.joinCode', askedJoin = () => localStorage.getItem(JOIN_KEY) || '';
function joinCodeUsed() { // joined, said no, or the code is no good: don't ask again
  const c = askedJoin(); if (!c) return;
  localStorage.setItem('opsChecklist.joinDone', c); localStorage.removeItem(JOIN_KEY);
  if (/[?&]join=/.test(location.search)) history.replaceState(null, '', location.pathname);
}
let autoJoining = false;
async function autoJoin() { // after sign-in, the name question and the first sync
  if (!askedJoin() || autoJoining || naming || !SY.user || !SY.shop) return;
  autoJoining = true;
  try {
    for (let i = 0; i < 80 && (SY.busy || SY.status !== 'synced'); i++) await new Promise(r => setTimeout(r, 250));
    const c = askedJoin(); if (!c || !SY.user || SY.busy || SY.status !== 'synced') return; // offline: the code stays, for the next time the app opens
    await run(async () => {
      const inv = await fb.F.getDoc(fb.F.doc(fb.db, 'shopInvites', c));
      if (!inv.exists()) { joinCodeUsed(); throw new Error('This invite no longer works. Ask your boss for the new code.'); }
      const { shop, title = '' } = inv.data(), t = title || 'this team';
      if (shop === SY.shop) { joinCodeUsed(); O.toast(`You're already in ${t}.`); return; }
      if (!aloneHere() && !await O.askConfirm(`Join ${t}?`, `<p style="margin:0">Your current team stays as it is. You can switch between teams in Account & sync.</p>`, 'Join team')) return joinCodeUsed();
      await joinWith(c); joinCodeUsed();
    });
  } finally { autoJoining = false; }
}
async function joinWith(code) { // true = joined, false = said no
  const c = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.length !== 8) throw new Error('The invite code has 8 letters and numbers, like ABCD-2345.');
  const { F, db } = fb, u = SY.user;
  const inv = await F.getDoc(F.doc(db, 'shopInvites', c));
  if (!inv.exists()) throw new Error('No team with that code. Check it and try again.');
  const { shop, title = '' } = inv.data(); // newer codes carry the team name, so the welcome needn't wait for the team record
  if (shop === SY.shop) throw new Error("You're already in this team.");
  const { orders } = O.get();
  if (!aloneHere()) { // already in a real team: keep it, and show the new team on its own (nothing is mixed)
    canLeaveTeam();
    O.toast(title ? `Joining ${title}…` : 'Joining the team…');
    await F.updateDoc(F.doc(db, 'shops', shop), { members: F.arrayUnion(u.uid), ['names.' + u.uid]: SY.myName || defaultName(u) });
    localStorage.removeItem(PUSH_ASKED); // just joined: ask about notifications right away
    switchTo(shop); loadTeams().catch(console.error);
    if (title) O.welcome?.(title); else SY.justJoined = true;
    return true;
  }
  if (orders.length) { // only ask when this device has orders that would be added to the team (a new crew member has none)
    const ok = await O.askConfirm(title ? `Join ${title}?` : 'Join this team?',
      `<p style="margin:0">You'll see the team's orders and they'll see yours. The ${orders.length} order${orders.length === 1 ? '' : 's'} on this device will be added to the team's.</p>`, 'Join team');
    if (!ok) return false;
  }
  O.toast(title ? `Joining ${title}…` : 'Joining the team…'); // the next step waits for the server: show that something is happening
  await F.updateDoc(F.doc(db, 'shops', shop), { members: F.arrayUnion(u.uid), ['names.' + u.uid]: SY.myName || defaultName(u) });
  localStorage.removeItem(PUSH_ASKED); // just joined: ask about notifications right away
  connect(shop); loadTeams().catch(console.error);
  if (title) O.welcome?.(title); else SY.justJoined = true; // no name in the code: welcome when the team record arrives
  return true;
}

async function act(a, arg) {
  // Read the fields now: the card is redrawn (and emptied) while working.
  const val = id => document.getElementById(id)?.value || '';
  const email = val('syEmail').trim(), pass = val('syPass'), code = val('syCode'), name = val('syName').trim(), team = val('syTeam').trim();
  if (a === 'face') return O.pickFace(); // the file picker must open straight from the tap
  if (a === 'faceoff') return window.syncSetFace('').then(() => O.toast('Profile picture removed'), e => O.toast(e.message));
  if (a === 'mode-new' || a === 'mode-in') { SY.draftEmail = email; SY.authMode = a === 'mode-new' ? 'new' : 'in'; renderCard(); setTimeout(() => document.getElementById(email ? 'syPass' : 'syEmail')?.focus(), 0); return; }
  if (a === 'signin' || a === 'signup') return run(async () => {
    SY.draftEmail = email;
    if (!email) throw new Error('Type your email.');
    await ensureAuth();
    const { A, auth } = fb;
    if (a === 'signup') {
      try { await A.createUserWithEmailAndPassword(auth, email, pass); }
      catch (e) { if (e.code === 'auth/email-already-in-use') { SY.authMode = 'in'; throw Object.assign(new Error(), { code: e.code }); } throw e; }
    }
    else await A.signInWithEmailAndPassword(auth, email, pass);
    O.toast(a === 'signup' ? 'Account created. Your orders now sync.' : 'Signed in. Your orders now sync.');
  });
  if (a === 'account') { SY.crewView = false; accTitle('Account & sync'); renderCard(); return; }
  if (a === 'reset') return run(async () => {
    if (!email) throw new Error('Type your email first, then use "Forgot password?"');
    await ensureAuth();
    await fb.A.sendPasswordResetEmail(fb.auth, email);
    O.toast('Check your email for a link to reset your password.');
  });
  if (a === 'name') return run(async () => {
    if (!name) throw new Error('Type your name.');
    const { F, db } = fb;
    await F.updateDoc(F.doc(db, 'shops', SY.shop), { ['names.' + SY.user.uid]: name.slice(0, 40) });
    SY.names[SY.user.uid] = name.slice(0, 40); updateMyName();
    O.toast('Name saved');
  });
  if (a === 'team') return run(async () => {
    if (!team) throw new Error('Type a team name.');
    const { F, db } = fb;
    await F.updateDoc(F.doc(db, 'shops', SY.shop), { title: team.slice(0, 40) });
    SY.title = team.slice(0, 40); O.refresh();
    const first = localStorage.getItem('opsChecklist.wantBoss'); localStorage.removeItem('opsChecklist.wantBoss');
    O.toast(first ? 'Team ready. Send your crew the invite code.' : 'Team name saved');
  });
  if (a === 'join') return run(async () => { if (await joinWith(code)) joinCodeUsed(); });
  if (a === 'switch') return run(async () => {
    const t = SY.teams.find(x => x.id === arg);
    if (!t || t.id === SY.shop) return;
    canLeaveTeam();
    switchTo(t.id);
    document.getElementById('dlgAccount')?.close();
    O.toast(`Switched to ${teamLabel(t)}`);
  });
  if (a === 'newteam') return run(async () => {
    const nt = val('syNewTeam').trim().slice(0, 40);
    if (!nt) throw new Error('Type a name for the new team.');
    if (SY.teams.some(t => (t.title || '').toLowerCase() === nt.toLowerCase())) throw new Error(`You already have a team called ${nt}.`);
    canLeaveTeam();
    const ok = await O.askConfirm(`Start ${nt}?`, `<p style="margin:0 0 8px">A new team with its own orders, missions, crew and invite code. You are its owner.</p><p style="margin:0">${O.esc(SY.title || 'Your current team')} stays as it is. Switch between them in Account & sync.</p>`, 'Start team');
    if (!ok) return;
    const { F, db } = fb, u = SY.user, ref = F.doc(F.collection(db, 'shops'));
    await F.setDoc(ref, { owner: u.uid, members: [u.uid], names: { [u.uid]: SY.myName || defaultName(u) }, title: nt, created: F.serverTimestamp() });
    SY.title = nt; // makeCode puts the name in the invite
    await makeCode(ref.id).catch(console.error);
    switchTo(ref.id, O.starterTemplates?.() || []);
    await loadTeams().catch(console.error);
    O.toast(`${nt} is ready. Send your crew its invite code.`);
  });
  if (a === 'role') return run(async () => {
    const who = SY.names[arg] || 'this teammate', make = !SY.admins.includes(arg);
    const ok = await O.askConfirm(make ? 'Make an owner?' : 'Make staff?', make
      ? `<p style="margin:0"><b>${O.esc(who)}</b> will see everything, including prices, payments, balances and receipts.</p>`
      : `<p style="margin:0"><b>${O.esc(who)}</b> will see orders, sizes and tasks, but not prices, payments or balances. They can still record a payment.</p>`, make ? 'Make owner' : 'Make staff');
    if (!ok) return;
    const { F, db } = fb;
    await F.updateDoc(F.doc(db, 'shops', SY.shop), { admins: make ? F.arrayUnion(arg) : F.arrayRemove(arg) });
    O.toast(make ? `${who} is now an owner` : `${who} is now staff`);
  });
  if (a === 'remove') return run(async () => {
    const who = SY.names[arg] || 'this teammate';
    const ok = await O.askConfirm('Remove from team?',
      `<p style="margin:0 0 8px"><b>${O.esc(who)}</b> will lose access to the team's orders right away.</p>
       <p style="margin:0">The invite code changes too, so the old code stops working. Send the new code to anyone still joining.</p>`, 'Remove');
    if (!ok) return;
    const { F, db } = fb, old = SY.code;
    await F.updateDoc(F.doc(db, 'shops', SY.shop), { members: F.arrayRemove(arg), admins: F.arrayRemove(arg), ['names.' + arg]: F.deleteField() });
    await makeCode(SY.shop);
    if (old) F.deleteDoc(F.doc(db, 'shopInvites', old)).catch(console.error);
    O.toast(`${who} was removed. New invite code made.`);
  });
  if (a === 'newcode') return run(async () => {
    const ok = await O.askConfirm('Make a new invite code?', '<p style="margin:0">The current code stops working. People already in the team stay in.</p>', 'New code');
    if (!ok) return;
    const { F, db } = fb, old = SY.code;
    await makeCode(SY.shop);
    if (old) F.deleteDoc(F.doc(db, 'shopInvites', old)).catch(console.error);
    O.toast('New invite code made');
  });
  if (a === 'leave') return run(async () => {
    const ok = await O.askConfirm('Leave this team?',
      '<p style="margin:0 0 8px">You\'ll stop seeing the team\'s orders, and they\'ll be removed from this device. Your templates stay.</p><p style="margin:0">To come back, ask the owner for the invite code.</p>', 'Leave team');
    if (!ok) return;
    const { F, db } = fb, u = SY.user, left = SY.shop;
    await F.updateDoc(F.doc(db, 'shops', left), { members: F.arrayRemove(u.uid), ['names.' + u.uid]: F.deleteField() });
    disconnect();
    localStorage.removeItem(SYNC_KEY); localStorage.removeItem(BASE_KEY);
    SY.teams = SY.teams.filter(t => t.id !== left);
    O.apply([], SY.teams.length ? [] : O.get().templates, []); O.takeLocalArchive(); O.teamChanged?.(); // going to another team: it has its own templates
    connect(SY.teams[0]?.id || await findOrCreateShop()); // another team of this account, if there is one
    loadTeams().catch(console.error);
    O.toast('You left the team');
  });
  if (a === 'pushon') return run(async () => {
    // iPhone: only an app opened from the Home Screen may ask (and the ask must come straight from this tap)
    if (IS_IOS && !STANDALONE) throw new Error('On iPhone, first add this app to your Home Screen: tap Share, then "Add to Home Screen". Open it from there and turn notifications on.');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error(perm === 'denied' ? `Notifications are blocked. Allow them for Ops Checklist ${ALLOW_HOW}, then try again.` : 'Notifications were not turned on.');
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64dec(VAPID_PUBLIC) });
    await savePushSub(sub);
    SY.pushOn = true; O.refresh();
    const r = await pushCall('/test', { shop: SY.shop }).catch(() => null);
    O.toast(r?.sent ? 'Notifications are on. A test one is on its way.' : 'Notifications are on.');
  });
  if (a === 'pushtest') return run(async () => {
    const r = await pushCall('/test', { shop: SY.shop });
    O.toast(r?.sent ? 'Test sent. It should arrive in a few seconds.' : 'No phone to send to. Turn notifications off and on again.');
  });
  if (a === 'pushoff') return run(async () => {
    const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
    if (sub) { await dropPushSub(sub.endpoint); await sub.unsubscribe().catch(() => {}); }
    SY.pushOn = false; O.refresh();
    O.toast(`Notifications are off on this ${DEVICE}`);
  });
  if (a === 'share') {
    const text = `Join our Ops Checklist team.\n1. Open ${APP_URL}?join=${SY.code}\n2. Make an account with your own email, or sign in\n3. Type your name. You join the team on your own.\nIf it asks for an invite code: ${showCode(SY.code)}`;
    if (navigator.share) navigator.share({ text }).catch(() => {});
    else { navigator.clipboard?.writeText(text).then(() => O.toast('Invite copied. Paste it in a message to your teammate.'), () => O.toast('Invite code: ' + showCode(SY.code))); }
    return;
  }
  if (a === 'signout') {
    const team = !!SY.shop;
    if (team) try { canLeaveTeam(); } catch (e) { return O.toast(e.message); } // unsaved changes would be lost
    const ok = await O.askConfirm('Sign out on this device?', team
      ? '<p style="margin:0">Your team\'s orders, missions and chats are removed from this device. They stay safe on your team\'s account and come back when you sign in again.</p>'
      : '<p style="margin:0">The orders stay on this device, but changes made here won\'t reach your team until you sign in again.</p>', 'Sign out');
    if (!ok) return;
    disconnect();
    localStorage.removeItem(SYNC_KEY);
    SY.shop = SY.code = null; SY.names = {}; SY.myName = ''; SY.admins = []; SY.boss = null; SY.title = ''; SY.teams = [];
    if (team) { // nothing of the team is left behind for the next person on this device
      localStorage.removeItem(BASE_KEY); O.takeLocalArchive();
      O.apply([], O.starterTemplates(), []); O.teamChanged?.();
      try { indexedDB.deleteDatabase('opsChecklistFiles'); } catch (e) {} // picture previews
    }
    await fb?.A.signOut(fb.auth);
    setStatus('off'); O.refresh(); O.toast('Signed out');
    if (team) O.signedOut?.();
  }
}

// ---------- account dialog ----------
function card() {
  const esc = O.esc, busy = SY.busy ? 'disabled' : '';
  if (SY.loading) return '<p class="hint">Loading…</p>';
  if (!SY.user) {
    const isNew = SY.authMode === 'new', em = esc(SY.draftEmail || '');
    const jc = askedJoin();
    return `${jc ? `
    <div class="join-first" style="margin-top:0"><b>Invite code added: ${esc(showCode(jc))}</b>
      <p class="hint" style="margin:4px 0 0">${window.JOIN_IOS ? 'iPhone: first tap Share, then <b>Add to Home Screen</b>. Open the app from there and make your account in it.' : 'You join the team right after you sign in. Nothing to type.'}</p></div>` : ''}
    <div class="auth-tabs" role="tablist"><button type="button" role="tab" aria-selected="${isNew}" class="${isNew ? 'on' : ''}" data-sync="mode-new">I'm new</button><button type="button" role="tab" aria-selected="${!isNew}" class="${isNew ? '' : 'on'}" data-sync="mode-in">I have an account</button></div>
    ${isNew ? `<ol class="auth-steps"><li class="on"><b>1</b>Create your account</li><li><b>2</b>Your name</li><li><b>3</b>${localStorage.getItem('opsChecklist.wantBoss') ? 'Name your team' : jc ? 'You join the team' : 'Invite code'}</li></ol>
    <p class="hint">Use your own email and create a password. It takes 10 seconds.</p>`
    : '<p class="hint">Welcome back. Sign in with the email and password you used before.</p>'}
    <form id="syAuthForm" autocomplete="on">
      <label class="field"><span>Email</span><input id="syEmail" type="email" autocomplete="${isNew ? 'email' : 'username'}" inputmode="email" placeholder="you@email.com" value="${em}"></label>
      <label class="field"><span>${isNew ? 'Create a password' : 'Password'}</span><input id="syPass" type="password" autocomplete="${isNew ? 'new-password' : 'current-password'}" placeholder="At least 6 characters"></label>
      <label class="auth-show"><input type="checkbox" id="syShow"> Show password</label>
      <button class="primary auth-go" type="submit" ${busy}>${isNew ? 'Create my account' : 'Sign in'}</button>
      ${isNew ? `<p class="auth-switch">Already have an account? <button type="button" class="linkish" data-sync="mode-in">Sign in</button></p>`
      : `<p class="auth-switch"><button type="button" class="linkish" data-sync="reset">Forgot password?</button> <span>·</span> New here? <button type="button" class="linkish" data-sync="mode-new">Create an account</button></p>`}
    </form>`;
  }
  const status = SY.shop
    ? `<span class="sync ${{ synced: '', error: 'bad' }[SY.status] ?? 'busy'}" style="display:inline-flex">${esc(STATUS[SY.status] || '')}</span>${SY.msg ? '<br>' + esc(SY.msg) : ''}`
    : 'Connecting…';
  const iOwn = SY.owner === SY.user.uid;
  const isAdm = uid => uid === SY.owner || SY.admins.includes(uid);
  const team = Object.entries(SY.names).sort(([a], [b]) => (b === SY.owner) - (a === SY.owner) || isAdm(b) - isAdm(a)).map(([uid, n]) =>
    `<li><span>${esc(n || 'Teammate')}${uid === SY.user.uid ? ' <span class="hint">(you)</span>' : ''} <span class="role ${isAdm(uid) ? 'own' : ''}">${isAdm(uid) ? 'Owner' : 'Staff'}</span></span>
      ${iOwn && uid !== SY.user.uid ? `<span><button class="ghost" data-sync="role" data-uid="${esc(uid)}" ${busy}>${isAdm(uid) ? 'Make staff' : 'Make owner'}</button><button class="ghost del" data-sync="remove" data-uid="${esc(uid)}" ${busy}>Remove</button></span>` : ''}</li>`).join('');
  // A brand-new account starts in its own empty team: put "join your crew" first, the boss setup second.
  const alone = iOwn && Object.keys(SY.names).length <= 1 && !SY.title;
  const joinForm = `<form class="acc-inline" id="syJoinForm">
      <input type="text" id="syCode" maxlength="9" autocapitalize="characters" autocomplete="off" value="${askedJoin() ? showCode(askedJoin()) : ''}" placeholder="${alone ? 'ABCD-2345' : 'Invite code, e.g. ABCD-2345'}" aria-label="Invite code">
      <button class="${alone ? 'primary' : ''}" ${busy}>Join</button>
    </form>`;
  const wantBoss = alone && localStorage.getItem('opsChecklist.wantBoss');
  if (SY.crewView && SY.shop) { // the "Crew" button on the tasks page: just the members
    const n = Object.keys(SY.names).length;
    return `<h4 class="acc-h" style="margin-top:0">${esc(SY.title || 'Your team')}: ${n} ${n === 1 ? 'member' : 'members'}</h4>
    <ul class="acc-team">${team || '<li class="hint">Loading…</li>'}</ul>
    <p class="hint">${iOwn ? 'Remove takes someone out of the team right away and makes a new invite code.' : 'Only the owner can add or remove crew.'}</p>
    ${iOwn ? `<div class="acc-row"><button data-sync="share" ${SY.code ? '' : 'disabled'}>Send invite</button></div>` : ''}
    <button type="button" class="linkish" data-sync="account" style="margin-top:10px">Account & sync settings</button>`;
  }
  const teamBlock = `    <h4 class="acc-h">Your team${SY.title ? `: ${esc(SY.title)}` : ''}</h4>
    ${iOwn ? `<form class="acc-inline" id="syTeamForm">
      <label class="field" style="margin:0;flex:1"><span>Team name (teammates see "Welcome to …" when they join)</span><input type="text" id="syTeam" maxlength="40" value="${esc(SY.title || '')}" placeholder="e.g. JM Prints"></label>
      <button class="${wantBoss ? 'primary' : ''}" ${busy}>Save</button>
    </form>` : ''}
    <ul class="acc-team">${team || '<li class="hint">Loading…</li>'}</ul>
    <p class="hint">Owners see everything. Staff see orders, sizes and tasks, but not prices, payments or balances; they can still record a payment.${iOwn ? ' New teammates join as staff.' : ''}</p>
    <h4 class="acc-h">Invite a teammate</h4>
    <div class="acc-code">${SY.code ? showCode(SY.code) : '…'}</div>
    <p class="hint">Your teammate opens the app, signs in with their own email, and enters this code under "Join a team".</p>
    <div class="acc-row"><button data-sync="share" ${SY.code ? '' : 'disabled'}>Send invite</button>${iOwn ? `<button class="ghost" data-sync="newcode" ${busy}>Make a new code</button>` : ''}</div>`;
  return `
    <p style="margin:0 0 4px">Signed in as <b>${esc(SY.user.email)}</b></p>
    <p class="hint" style="margin-top:0">${status}</p>
    ${SY.shop ? `<div class="acc-face">${O.face(SY.myName, 'lg', SY.user.uid)}<div><b>Profile picture</b><span class="hint">Your team sees it on your tasks and messages.</span>
      <div class="acc-row"><button type="button" data-sync="face">${SY.faces[SY.user.uid] ? 'Change' : 'Add picture'}</button>${SY.faces[SY.user.uid] ? '<button type="button" class="ghost" data-sync="faceoff">Remove</button>' : ''}</div></div></div>` : ''}
    <form class="acc-inline" id="syNameForm">
      <label class="field" style="margin:0;flex:1"><span>Your name (shows on tasks you tick)</span><input type="text" id="syName" maxlength="40" value="${esc(SY.names[SY.user.uid] || '')}" placeholder="${esc(defaultName(SY.user))}"></label>
      <button ${busy}>Save</button>
    </form>
    ${SY.shop && PUSH_URL ? pushBlock() : ''}
    ${SY.shop && SY.teams.length > 1 ? teamsBlock() : ''}
    ${SY.shop ? (wantBoss ? `
    <div class="join-first boss-first">
      <ol class="auth-steps"><li class="ok"><b>✓</b>Account</li><li class="${SY.names[SY.user.uid] ? 'ok' : ''}"><b>${SY.names[SY.user.uid] ? '✓' : '2'}</b>Your name</li><li class="on"><b>3</b>Team name</li><li><b>4</b>Invite your crew</li></ol>
      <h4 class="acc-h" style="margin-top:6px">Start your own team</h4>
      <p class="hint" style="margin-top:0">You are the owner. Your orders, staff and prices stay separate from every other team. Name your shop, then send your crew the invite code.</p>
    </div>
    ${teamBlock}
    <details class="acc-own"><summary>Have an invite code instead? Join a crew</summary>
      <p class="hint" style="margin-top:6px">Joining moves you into that team as staff.</p>
      ${joinForm}
    </details>` : alone ? `
    <div class="join-first">
      <ol class="auth-steps"><li class="ok"><b>✓</b>Account</li><li class="${SY.names[SY.user.uid] ? 'ok' : ''}"><b>${SY.names[SY.user.uid] ? '✓' : '2'}</b>Your name</li><li class="on"><b>3</b>Invite code</li></ol>
      <h4 class="acc-h" style="margin-top:6px">Join your crew</h4>
      <p class="hint" style="margin-top:0">Type the invite code your boss gave you, like ABCD-2345.</p>
      ${joinForm}
    </div>
    <details class="acc-own"><summary>No code? I'm the boss: set up my own team</summary>
    <p class="hint" style="margin-top:6px">Running your own shop? This account becomes the owner of a new team, with its own orders, staff and invite code. Nobody from other teams can see it.</p>
${teamBlock}
    </details>` : `
    ${teamBlock}
    <h4 class="acc-h">Join another team</h4>
    <p class="hint" style="margin-top:0">Got a code from another business? You stay in ${esc(SY.title || 'this team')} too, and switch between them here.</p>
    ${joinForm}
    <details class="acc-own"><summary>Run another business? Start another team</summary>
      <p class="hint" style="margin-top:6px">A separate team with its own orders, missions, crew and invite code. Nothing is shared with ${esc(SY.title || 'this team')}.</p>
      <form class="acc-inline" id="syNewTeamForm">
        <input type="text" id="syNewTeam" maxlength="40" placeholder="Team name, e.g. JM Prints" aria-label="New team name">
        <button ${busy}>Start team</button>
      </form>
    </details>`) : ''}
    ${SY.shop && !iOwn && SY.owner ? `<button class="ghost del" data-sync="leave" ${busy} style="margin-top:14px;display:block">Leave this team</button>` : ''}
    <button class="ghost" data-sync="signout" ${busy} style="margin-top:${SY.shop && !iOwn ? '4' : '14'}px">Sign out on this device</button>`;
}
function teamsBlock() { // switch between this account's teams
  const esc = O.esc, busy = SY.busy ? 'disabled' : '';
  return `<h4 class="acc-h">Your teams</h4>
    <ul class="acc-team acc-teams">${SY.teams.map(t => `<li class="${t.id === SY.shop ? 'here' : ''}">
      <span><b>${esc(teamLabel(t))}</b> <span class="hint">${t.n} ${t.n === 1 ? 'member' : 'members'}</span>${t.owner === SY.user.uid ? ' <span class="role own">Owner</span>' : ''}</span>
      ${t.id === SY.shop ? '<span class="hint">Open now</span>' : `<button class="ghost" data-sync="switch" data-uid="${esc(t.id)}" ${busy}>Switch</button>`}</li>`).join('')}</ul>
    <p class="hint">Each team has its own orders, missions and crew. This device shows one team at a time.</p>`;
}
function pushBlock() { // "Notifications on this phone/computer" in Account & sync
  const busy = SY.busy ? 'disabled' : '', st = pushState();
  const text = {
    ios: 'On iPhone, notifications work only when the app is on your Home Screen. Tap Share, then "Add to Home Screen", and open the app from there.',
    unsupported: DEVICE === 'phone' ? "This browser can't show notifications. Use Chrome on Android, or the Home Screen app on iPhone." : "This browser can't show notifications. Use Edge or Chrome on this computer.",
    denied: `Blocked. To get them, allow notifications for Ops Checklist ${ALLOW_HOW}.`,
    on: "On. You'll hear about new missions, and each morning about what's due.",
    ask: "Get a notification when you get a new mission, and each morning about what's due, even when the app is closed.",
  }[st];
  return `<h4 class="acc-h">Notifications on this ${DEVICE}</h4><p class="hint" style="margin-top:0">${text}</p>
    ${st === 'ask' ? `<div class="acc-row"><button class="primary" data-sync="pushon" ${busy}>Turn on notifications</button></div>` : ''}
    ${st === 'on' ? `<div class="acc-row"><button data-sync="pushtest" ${busy}>Send a test</button><button class="ghost" data-sync="pushoff" ${busy}>Turn off</button></div>` : ''}`;
}
function renderCard() {
  const el = document.getElementById('accBody');
  if (!el || !document.getElementById('dlgAccount')?.open) return;
  // Redraw, keeping what is being typed and where the cursor is.
  const typed = [...el.querySelectorAll('input[id]')].filter(i => i.value !== i.defaultValue).map(i => [i.id, i.value]);
  const focused = el.contains(document.activeElement) ? document.activeElement.id : null;
  el.innerHTML = card();
  typed.forEach(([id, v]) => { const i = document.getElementById(id); if (i) i.value = v; });
  if (focused) document.getElementById(focused)?.focus();
}
const accTitle = t => { const h = document.querySelector('#dlgAccount .dlg-head h3'); if (h) h.textContent = t; };
document.getElementById('dlgAccount').addEventListener('close', e => { if (e.target.open) return; SY.crewView = false; accTitle('Account & sync'); }); // the close event comes late: skip it if the dialog was opened again
window.openCrew = () => {
  SY.crewView = true; accTitle('Crew');
  document.getElementById('accBody').innerHTML = card();
  document.getElementById('dlgAccount').showModal();
};
window.openAccount = () => {
  SY.crewView = false; accTitle('Account & sync');
  document.getElementById('accBody').innerHTML = card();
  document.getElementById('dlgAccount').showModal();
  if (fb && SY.user && SY.shop) loadTeams().catch(console.error); // a teammate may have added this account to another team
  if (!fb && !SY.loading) { SY.loading = true; renderCard(); ensureAuth().catch(() => O.toast('No internet connection')).finally(() => { SY.loading = false; renderCard(); }); }
};
document.getElementById('accBody').addEventListener('click', e => {
  const b = e.target.closest('[data-sync]');
  if (b) act(b.dataset.sync, b.dataset.uid);
});
document.getElementById('accBody').addEventListener('change', e => { if (e.target.id === 'syShow') { const p = document.getElementById('syPass'); if (p) p.type = e.target.checked ? 'text' : 'password'; } });
document.getElementById('accBody').addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.id === 'syAuthForm') act(SY.authMode === 'new' ? 'signup' : 'signin');
  if (e.target.id === 'syJoinForm') act('join');
  if (e.target.id === 'syNameForm') act('name');
  if (e.target.id === 'syTeamForm') act('team');
  if (e.target.id === 'syNewTeamForm') act('newteam');
});

// ---------- start ----------
async function initAuth() {
  await loadFb();
  const { A, auth } = fb;
  await new Promise(res => {
    A.onAuthStateChanged(auth, u => {
      const was = SY.user?.uid;
      SY.user = u ? { uid: u.uid, email: u.email } : null;
      if (u) { localStorage.setItem('opsChecklist.hadAccount', '1'); SY.authMode = 'in'; }
      if (u) updateMyName();
      if (u && u.uid !== was) afterSignIn();
      SY.out = !u && !!localStorage.getItem(SYNC_KEY); // this device was in a team but its sign-in is gone. Tapping Sign out removes that key first.
      if (!u) { disconnect(); if (SY.shop) setStatus('error', 'Signed out. Sign in again to keep syncing.'); }
      if (SY.out) { SY.authMode = 'in'; O.setSync('Signed out', 'bad'); }
      O.signOutSeen(SY.out);
      renderCard(); res();
    });
  });
}
let authP = null;
const ensureAuth = () => authP ??= initAuth().catch(e => { authP = null; throw e; });

// Only load Firebase on startup if this device syncs.
if (localStorage.getItem(SYNC_KEY)) {
  O.setSync(STATUS.connecting, 'busy');
  ensureAuth().catch(e => { console.error(e); O.setSync(STATUS.offline, 'busy'); });
}
