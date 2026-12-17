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
const SY = window.SYNC = { loading: false, user: null, shop: null, code: null, names: {}, owner: null, myName: '', status: 'off', msg: '', busy: false };

let fb = null;            // { A: auth module, F: firestore module, auth, db }
let base = new Map();     // record id -> hash, as last agreed with the server
let unsubItems = null, unsubShop = null;
let gen = 0;               // bumps on every connect, so late events from a previous team are ignored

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

// This device's data as records: id -> { k, d }
function localItems() {
  const { orders, templates } = O.get();
  const m = new Map(), put = (id, k, d) => m.set(id, { k, d: plain(d) });
  orders.forEach(o => {
    const { items, ...head } = o;
    put('o_' + o.id, 'order', head);
    (items || []).forEach((it, i) => put('i_' + o.id + '_' + it.id, 'task', { ...it, order: o.id, pos: i }));
  });
  templates.forEach((t, i) => put('t_' + t.id, 'tpl', { ...t, pos: i }));
  return m;
}
function applyItems(items) {
  const all = [...items.values()], tasks = new Map();
  all.filter(x => x.k === 'task').forEach(x => {
    if (!tasks.has(x.d.order)) tasks.set(x.d.order, []);
    tasks.get(x.d.order).push(x.d);
  });
  const orders = all.filter(x => x.k === 'order').map(x => {
    const o = plain(x.d), ts = tasks.get(o.id);
    if (ts) o.items = ts.slice().sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0) || String(a.id).localeCompare(String(b.id)))
      .map(t => { const { order, pos, ...it } = plain(t); return it; });
    else o.items = o.items || []; // older format kept tasks inside the order
    return o;
  });
  const templates = all.filter(x => x.k === 'tpl').map(x => plain(x.d)).sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0))
    .map(({ pos, ...t }) => t);
  O.apply(orders, templates);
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
  if (!fb || !SY.shop || !SY.user) return;
  const { F, db } = fb;
  const local = localItems();
  const ids = new Set([...local.keys(), ...base.keys(), ...(server ? server.keys() : [])]);
  const result = new Map(), writes = [];
  let differsFromLocal = false;
  for (const id of ids) {
    const l = local.get(id), ls = l ? stable(l) : null, lh = l ? hash(ls) : null;
    const changedHere = lh !== (base.get(id) ?? null);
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
    const col = F.collection(db, 'shops', SY.shop, 'items');
    let batch = F.writeBatch(db), n = 0;
    const commits = [], flush = () => { commits.push(batch.commit()); batch = F.writeBatch(db); n = 0; };
    for (const [id, v] of writes) {
      if (v) batch.set(F.doc(col, id), { k: v.k, d: v.d, t: F.serverTimestamp(), by: SY.user.uid });
      else batch.delete(F.doc(col, id));
      if (++n >= 400) flush();
    }
    if (n) flush();
    Promise.all(commits).catch(err => { console.error(err); setStatus('error', errMsg(err)); });
  }
  base = new Map([...result].map(([id, v]) => [id, hash(stable(v))]));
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
function connect(shop) {
  const { F, db } = fb;
  disconnect();
  SY.shop = shop; SY.code = null; SY.names = {}; SY.owner = null;
  localStorage.setItem(SYNC_KEY, JSON.stringify({ shop, uid: SY.user.uid }));
  base = loadBase(shop);
  let first = base.size === 0; // first time on this device: merge this device's orders with the team's
  const g = ++gen, live = () => g === gen;
  let tidied = false; // archive upload + housekeeping run once per connect, after real data arrives
  setStatus('connecting');
  unsubShop = F.onSnapshot(F.doc(db, 'shops', shop), snap => {
    if (!live() || !snap.exists()) return;
    const s = snap.data();
    SY.names = s.names || {}; SY.owner = s.owner; SY.code = s.code || null;
    updateMyName();
    if (!s.code && !snap.metadata.fromCache) makeCode(shop).catch(console.error); // teams made before invite codes
    askNameOnce(s.names || {}); // cached names are fine: the server copy often sends no second event
    O.refresh(); // team names feed the "For" suggestions and My tasks
    renderCard();
  }, err => { if (live() && err.code === 'permission-denied') { disconnect(); setStatus('error', 'This account is no longer in this team, or the database rules are not published. Sign out, or ask the team owner.'); } });
  unsubItems = F.onSnapshot(F.collection(db, 'shops', shop, 'items'), { includeMetadataChanges: true }, snap => {
    if (!live()) return;
    const m = snap.metadata;
    const server = new Map();
    snap.forEach(d => { const x = d.data(); server.set(d.id, { k: x.k, d: x.d }); });
    if (first) {
      if (m.fromCache) return; // wait for the real data from the server
      first = false;
      dropDuplicateTemplates(server);
      reconcile(server);
    } else if (m.fromCache && snap.empty && base.size) {
      // This device's Firebase cache was cleared: wait for the server instead of wiping the orders.
    } else if (snap.docChanges().length || !m.hasPendingWrites) {
      reconcile(server);
    }
    if (!tidied && !m.fromCache) {
      tidied = true;
      O.takeLocalArchive().forEach(o => window.syncArchive.put(o)); // archived before signing in: move it to the team
      O.housekeep();
      O.uploadPendingFiles?.(); // pictures added before signing in or while offline
    }
    setStatus(m.hasPendingWrites ? 'saving' : m.fromCache ? 'offline' : 'synced');
  }, err => { console.error(err); setStatus('error', err.code === 'permission-denied' ? errMsg(err) : 'Sync stopped. Reopen the app to try again.'); });
}
function disconnect() { gen++; unsubItems?.(); unsubShop?.(); unsubItems = unsubShop = null; }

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
let nameAsked = false;
async function askNameOnce(names) {
  const u = SY.user, key = 'opsChecklist.nameAsked.' + u.uid;
  if (nameAsked || localStorage.getItem(key)) return;
  const cur = (names[u.uid] || '').trim();
  if (cur && cur !== defaultName(u)) { localStorage.setItem(key, '1'); return; }
  nameAsked = true;
  await new Promise(r => setTimeout(r, 400)); // let the sign-in screen settle first
  const name = await O.askText("What's your name?", 'Your teammates see it on tasks you tick and tasks assigned to you. You can change it later in Account & sync.', '', 'Save name');
  localStorage.setItem(key, '1');
  if (!name || !SY.shop) return;
  try {
    await fb.F.updateDoc(fb.F.doc(fb.db, 'shops', SY.shop), { ['names.' + u.uid]: name.slice(0, 40) });
    SY.names[u.uid] = name.slice(0, 40); updateMyName(); renderCard();
    O.toast('Thanks, ' + name.slice(0, 40) + '!');
  } catch (e) { console.error(e); O.toast('Could not save your name. Try again in Account & sync.'); }
}

// ---------- invite codes ----------
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint32Array(8)), n => ALPH[n % ALPH.length]).join('');
const showCode = c => c ? c.slice(0, 4) + '-' + c.slice(4) : '';
async function makeCode(shop) {
  const { F, db } = fb, code = newCode();
  await F.setDoc(F.doc(db, 'shopInvites', code), { shop });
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
  async list() { const r = await fb.F.getDocs(archCol()); const out = []; r.forEach(d => out.push(d.data().o)); return out; },
  // not awaited: offline, Firestore keeps the write and sends it later
  put(o) { fb.F.setDoc(fb.F.doc(archCol(), o.id), { o: plain(o), t: fb.F.serverTimestamp(), by: SY.user.uid }).catch(err => { console.error(err); O.toast('Could not save to the Archive: ' + errMsg(err)); }); },
  async take(id) {
    const ref = fb.F.doc(archCol(), id), d = await fb.F.getDoc(ref);
    if (!d.exists()) return null;
    fb.F.deleteDoc(ref).catch(console.error);
    return d.data().o;
  },
};

// Find the team this account belongs to (signing in on a new device), or make one.
// An account in more than one team uses the one it joined over the one it made itself.
async function findOrCreateShop() {
  const { F, db } = fb, u = SY.user;
  const q = F.query(F.collection(db, 'shops'), F.where('members', 'array-contains', u.uid), F.limit(10));
  const r = await F.getDocs(q);
  if (!r.empty) return (r.docs.find(d => d.data().owner !== u.uid) || r.docs[0]).id;
  const ref = F.doc(F.collection(db, 'shops'));
  await F.setDoc(ref, { owner: u.uid, members: [u.uid], names: { [u.uid]: defaultName(u) }, created: F.serverTimestamp() });
  await makeCode(ref.id).catch(console.error);
  return ref.id;
}

async function afterSignIn() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(SYNC_KEY)); } catch (e) {}
  try {
    const shop = saved?.uid === SY.user.uid && saved.shop ? saved.shop : await findOrCreateShop();
    connect(shop);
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
  'auth/email-already-in-use': 'That email already has an account. Use "Sign in" instead.',
  'auth/invalid-credential': 'Wrong email or password.',
  'auth/wrong-password': 'Wrong email or password.',
  'auth/user-not-found': 'No account with that email. Use "Create account" first.',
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

async function act(a, arg) {
  // Read the fields now: the card is redrawn (and emptied) while working.
  const val = id => document.getElementById(id)?.value || '';
  const email = val('syEmail').trim(), pass = val('syPass'), code = val('syCode'), name = val('syName').trim();
  if (a === 'signin' || a === 'signup') return run(async () => {
    if (!email) throw new Error('Type your email.');
    await ensureAuth();
    const { A, auth } = fb;
    if (a === 'signup') await A.createUserWithEmailAndPassword(auth, email, pass);
    else await A.signInWithEmailAndPassword(auth, email, pass);
    O.toast(a === 'signup' ? 'Account created. Your orders now sync.' : 'Signed in. Your orders now sync.');
  });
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
  if (a === 'join') return run(async () => {
    const c = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== 8) throw new Error('The invite code has 8 letters and numbers, like ABCD-2345.');
    const { F, db } = fb, u = SY.user;
    const inv = await F.getDoc(F.doc(db, 'shopInvites', c));
    if (!inv.exists()) throw new Error('No team with that code. Check it and try again.');
    const shop = inv.data().shop;
    if (shop === SY.shop) throw new Error("You're already in this team.");
    const { orders } = O.get();
    const ok = await O.askConfirm('Join this team?',
      `<p style="margin:0">You'll see the team's orders and they'll see yours.${orders.length ? ` The ${orders.length} order${orders.length === 1 ? '' : 's'} on this device will be added to the team's.` : ''}</p>`, 'Join team');
    if (!ok) return;
    await F.updateDoc(F.doc(db, 'shops', shop), { members: F.arrayUnion(u.uid), ['names.' + u.uid]: SY.myName || defaultName(u) });
    connect(shop);
    O.toast('Joined! Loading the team\'s orders…');
  });
  if (a === 'remove') return run(async () => {
    const who = SY.names[arg] || 'this teammate';
    const ok = await O.askConfirm('Remove from team?',
      `<p style="margin:0 0 8px"><b>${O.esc(who)}</b> will lose access to the team's orders right away.</p>
       <p style="margin:0">The invite code changes too, so the old code stops working. Send the new code to anyone still joining.</p>`, 'Remove');
    if (!ok) return;
    const { F, db } = fb, old = SY.code;
    await F.updateDoc(F.doc(db, 'shops', SY.shop), { members: F.arrayRemove(arg), ['names.' + arg]: F.deleteField() });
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
    O.apply([], O.get().templates); O.takeLocalArchive();
    connect(await findOrCreateShop());
    O.toast('You left the team');
  });
  if (a === 'share') {
    const text = `Join our Ops Checklist team.\n1. Open ${APP_URL}\n2. Tap "Account & sync" and sign in with your own email\n3. Under "Join a team", enter this invite code: ${showCode(SY.code)}`;
    if (navigator.share) navigator.share({ text }).catch(() => {});
    else { navigator.clipboard?.writeText(text).then(() => O.toast('Invite copied. Paste it in a message to your teammate.'), () => O.toast('Invite code: ' + showCode(SY.code))); }
    return;
  }
  if (a === 'signout') {
    const ok = await O.askConfirm('Sign out on this device?',
      '<p style="margin:0">The orders stay on this device, but changes made here won\'t reach your team until you sign in again.</p>', 'Sign out');
    if (!ok) return;
    disconnect();
    localStorage.removeItem(SYNC_KEY);
    SY.shop = SY.code = null; SY.names = {}; SY.myName = '';
    await fb?.A.signOut(fb.auth);
    setStatus('off'); O.toast('Signed out');
  }
}

// ---------- account dialog ----------
function card() {
  const esc = O.esc, busy = SY.busy ? 'disabled' : '';
  if (SY.loading) return '<p class="hint">Loading…</p>';
  if (!SY.user) return `
    <p class="hint">Sign in so your orders are saved online and your team sees the same orders. Everyone signs in with their own email, then joins your team with an invite code.</p>
    <form id="syAuthForm" autocomplete="on">
      <label class="field"><span>Email</span><input id="syEmail" type="email" autocomplete="username" inputmode="email" placeholder="you@email.com"></label>
      <label class="field"><span>Password</span><input id="syPass" type="password" autocomplete="current-password" placeholder="At least 6 characters"></label>
      <div class="acc-row"><button class="primary" type="submit" ${busy}>Sign in</button><button type="button" data-sync="signup" ${busy}>Create account</button></div>
      <button class="ghost" type="button" data-sync="reset" style="margin-top:8px">Forgot password?</button>
    </form>`;
  const status = SY.shop
    ? `<span class="sync ${{ synced: '', error: 'bad' }[SY.status] ?? 'busy'}" style="display:inline-flex">${esc(STATUS[SY.status] || '')}</span>${SY.msg ? '<br>' + esc(SY.msg) : ''}`
    : 'Connecting…';
  const iOwn = SY.owner === SY.user.uid;
  const team = Object.entries(SY.names).sort(([a], [b]) => (b === SY.owner) - (a === SY.owner)).map(([uid, n]) =>
    `<li><span>${esc(n || 'Teammate')}${uid === SY.user.uid ? ' <span class="hint">(you)</span>' : ''}${uid === SY.owner ? ' <span class="hint">(owner)</span>' : ''}</span>
      ${iOwn && uid !== SY.user.uid ? `<button class="ghost del" data-sync="remove" data-uid="${esc(uid)}" ${busy}>Remove</button>` : ''}</li>`).join('');
  return `
    <p style="margin:0 0 4px">Signed in as <b>${esc(SY.user.email)}</b></p>
    <p class="hint" style="margin-top:0">${status}</p>
    <form class="acc-inline" id="syNameForm">
      <label class="field" style="margin:0;flex:1"><span>Your name (shows on tasks you tick)</span><input type="text" id="syName" maxlength="40" value="${esc(SY.names[SY.user.uid] || '')}" placeholder="${esc(defaultName(SY.user))}"></label>
      <button ${busy}>Save</button>
    </form>
    ${SY.shop ? `
    <h4 class="acc-h">Your team</h4>
    <ul class="acc-team">${team || '<li class="hint">Loading…</li>'}</ul>
    <h4 class="acc-h">Invite a teammate</h4>
    <div class="acc-code">${SY.code ? showCode(SY.code) : '…'}</div>
    <p class="hint">Your teammate opens the app, signs in with their own email, and enters this code under "Join a team".</p>
    <div class="acc-row"><button data-sync="share" ${SY.code ? '' : 'disabled'}>Send invite</button>${iOwn ? `<button class="ghost" data-sync="newcode" ${busy}>Make a new code</button>` : ''}</div>
    <h4 class="acc-h">Join a team</h4>
    <form class="acc-inline" id="syJoinForm">
      <input type="text" id="syCode" maxlength="9" autocapitalize="characters" autocomplete="off" placeholder="Invite code, e.g. ABCD-2345" aria-label="Invite code">
      <button ${busy}>Join</button>
    </form>` : ''}
    ${SY.shop && !iOwn && SY.owner ? `<button class="ghost del" data-sync="leave" ${busy} style="margin-top:14px;display:block">Leave this team</button>` : ''}
    <button class="ghost" data-sync="signout" ${busy} style="margin-top:${SY.shop && !iOwn ? '4' : '14'}px">Sign out on this device</button>`;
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
window.openAccount = () => {
  document.getElementById('accBody').innerHTML = card();
  document.getElementById('dlgAccount').showModal();
  if (!fb && !SY.loading) { SY.loading = true; renderCard(); ensureAuth().catch(() => O.toast('No internet connection')).finally(() => { SY.loading = false; renderCard(); }); }
};
document.getElementById('accBody').addEventListener('click', e => {
  const b = e.target.closest('[data-sync]');
  if (b) act(b.dataset.sync, b.dataset.uid);
});
document.getElementById('accBody').addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.id === 'syAuthForm') act('signin');
  if (e.target.id === 'syJoinForm') act('join');
  if (e.target.id === 'syNameForm') act('name');
});

// ---------- start ----------
async function initAuth() {
  await loadFb();
  const { A, auth } = fb;
  await new Promise(res => {
    A.onAuthStateChanged(auth, u => {
      const was = SY.user?.uid;
      SY.user = u ? { uid: u.uid, email: u.email } : null;
      if (u) updateMyName();
      if (u && u.uid !== was) afterSignIn();
      if (!u) { disconnect(); if (SY.shop) setStatus('error', 'Signed out. Sign in again to keep syncing.'); }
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
