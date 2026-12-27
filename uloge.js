// Uloge (vlasnik / radnik), više firmi po vlasniku, poklon kartice i vaučeri.
// Svaka firma ima svoj id; svi podaci (artikli, računi, ključ PU...) vezani su za taj id.
import { randomUUID, randomInt } from "node:crypto";

export const TABLES = [
  `CREATE TABLE IF NOT EXISTS companies (
    id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS workers (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    company_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL,
    must_change INTEGER NOT NULL DEFAULT 1,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS cards (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('voucher','gift')),
    number TEXT NOT NULL,
    expires_on TEXT NOT NULL,
    used_receipt TEXT,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, type, number)
  )`
];

const today = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Belgrade" });
const cardNumber = value => String(value || "").replace(/\s+/g, "").toUpperCase();
const CARD_METHODS = { "Vaučer": "voucher", "Poklon kartica": "gift" };
const query = async (db, sql, args = []) => (await db.execute({ sql, args })).rows;

async function findCard(db, scope, type, number) {
  const [card] = await query(db, "SELECT * FROM cards WHERE user_id = ? AND type = ? AND number = ?", [scope, type, cardNumber(number)]);
  if (!card) return { error: "Kartica ili vaučer sa tim brojem ne postoji." };
  if (card.used_receipt) return { error: "Već je iskorišćeno." };
  if (card.expires_on < today()) return { error: "Rok važenja je istekao." };
  return { card };
}

// Rezerviše kartice pre slanja računa; vraća funkcije za potvrdu i poništavanje.
export async function useCards(db, scope, body, payments) {
  const { cart, training, closing, keepCards } = body;
  const receipt = String(cart.id);
  const taken = [];
  const undo = async () => { for (const id of taken) await db.execute({ sql: "UPDATE cards SET used_receipt = NULL, used_at = NULL WHERE id = ?", args: [id] }); };
  if (cart.racun === "Refundacija") {
    return { undo, done: async () => { if (!training && !keepCards) await db.execute({ sql: "UPDATE cards SET used_receipt = NULL, used_at = NULL WHERE user_id = ? AND used_receipt = ?", args: [scope, receipt] }); } };
  }
  if (!closing) {
    for (const p of payments) {
      const type = CARD_METHODS[p.method];
      if (!type) continue;
      const { card, error } = await findCard(db, scope, type, p.card);
      if (error) { await undo(); throw new Error(p.method + " " + cardNumber(p.card) + ": " + error); }
      if (training) continue;
      const result = await db.execute({ sql: "UPDATE cards SET used_receipt = ?, used_at = CURRENT_TIMESTAMP WHERE id = ? AND used_receipt IS NULL", args: [receipt, card.id] });
      if (result.rowsAffected !== 1) { await undo(); throw new Error(p.method + ": već je iskorišćeno."); }
      taken.push(card.id);
    }
  }
  return { undo, done: async () => {} };
}

export function setupRoles(app, { getDatabase, readToken, createSession, makeCookie, hashPassword, jsonError, normalizeUsername }) {
  // Ko je prijavljen i za koju firmu radi.
  async function resolve(token) {
    const db = await getDatabase();
    if (token.wid) {
      const [w] = await query(db, "SELECT * FROM workers WHERE id = ? AND active = 1", [token.wid]);
      return w ? { role: "worker", account: w.owner_id, scope: w.company_id, worker: w, mustChange: !!w.must_change } : null;
    }
    const owner = token.sub;
    const extra = await query(db, "SELECT id FROM companies WHERE owner_id = ?", [owner]);
    let scope = null;
    if (token.cid && (token.cid === owner || extra.some(c => c.id === token.cid))) scope = token.cid;
    else if (!extra.length) scope = owner;
    return { role: "owner", account: owner, scope };
  }

  app.use(async (req, res, next) => {
    const path = req.path.toLowerCase();
    if (/\.(js|css|png|svg|jpg|webp|ico)$/.test(path)) return next();
    const token = readToken(req);
    if (!token) return next();
    try { req.auth = await resolve(token); }
    catch (error) { console.error("Auth error:", error.message); return res.status(500).json({ error: "Nije moguće proveriti sesiju." }); }
    const auth = req.auth;
    if (!auth) return next();
    if (path.startsWith("/api/")) {
      if (path.startsWith("/api/auth/")) return next();
      if (auth.mustChange) return jsonError(res, 403, "Prvo promenite privremenu lozinku.");
      if (auth.role === "worker") {
        if (/^\/api\/pu\/settings\/?$/.test(path) && req.method === "GET") {
          const [row] = await query(await getDatabase(), "SELECT api_key_enc FROM pu_settings WHERE user_id = ?", [auth.scope]);
          return res.json({ apiKey: row?.api_key_enc ? "povezano" : "", certName: "" });
        }
        if (/^\/api\/(pu|workers|companies)(\/|$)/.test(path)) return jsonError(res, 403, "Ovo može samo vlasnik.");
      }
      return next();
    }
    const page = path.split("/").filter(Boolean)[0]?.replace(/\.html$/, "") || "";
    if (!page || page === "registracija") return next();
    if (auth.mustChange) return page === "nova-lozinka" ? next() : res.redirect(302, "/nova-lozinka/");
    if (!auth.scope && page !== "izbor-firme") return res.redirect(302, "/izbor-firme/");
    if (auth.role === "worker" && (page === "administracija" || page === "izbor-firme")) return res.redirect(302, "/pocetna/");
    return next();
  });

  // signedIn: bilo ko prijavljen; owner: samo vlasnik; scoped: sa izabranom firmom
  const route = (need, handler) => async (req, res) => {
    const auth = req.auth;
    if (!auth) return jsonError(res, 401, "Niste prijavljeni.");
    if (need === "owner" && auth.role !== "owner") return jsonError(res, 403, "Ovo može samo vlasnik.");
    if (need === "scoped" && !auth.scope) return jsonError(res, 409, "Prvo izaberite firmu.");
    try { await handler(req, res, auth, await getDatabase()); }
    catch (error) { console.error("Roles error:", error.message); jsonError(res, 500, "Došlo je do greške. Pokušajte ponovo."); }
  };

  app.get("/api/auth/me", route("signedIn", async (_req, res, auth, db) => {
    const [firm] = await query(db, "SELECT owner_name, pib, company_name, settlement FROM users WHERE id = ?", [auth.scope || auth.account]);
    const [account] = await query(db, "SELECT owner_name, username FROM users WHERE id = ?", [auth.account]);
    if (!firm || !account) return jsonError(res, 401, "Sesija više nije važeća.");
    const worker = auth.worker;
    const username = worker ? worker.username : account.username;
    res.json({ user: {
      username, role: auth.role, mustChange: !!auth.mustChange, needsCompany: !auth.scope,
      ownerName: worker ? worker.first_name + " " + worker.last_name : account.owner_name,
      storageKey: !worker && auth.scope === auth.account ? username : "firma." + auth.scope,
      companyId: auth.scope, pib: firm.pib, companyName: firm.company_name, settlement: firm.settlement
    } });
  }));

  app.post("/api/auth/password", route("signedIn", async (req, res, auth, db) => {
    if (!auth.worker) return jsonError(res, 403, "Samo za radnike.");
    const password = String(req.body?.password || "");
    if (password.length < 10 || password.length > 128) return jsonError(res, 400, "Lozinka mora imati između 10 i 128 karaktera.");
    const { hash, salt } = await hashPassword(password);
    await db.execute({ sql: "UPDATE workers SET password_hash = ?, password_salt = ?, must_change = 0 WHERE id = ?", args: [hash, salt, auth.worker.id] });
    res.json({ ok: true });
  }));

  app.get("/api/companies", route("owner", async (_req, res, auth, db) => {
    const rows = await query(db, "SELECT id, company_name, pib, settlement FROM users WHERE id = ? OR id IN (SELECT id FROM companies WHERE owner_id = ?) ORDER BY created_at, rowid", [auth.account, auth.account]);
    res.json({ current: auth.scope, companies: rows.map(r => ({ id: r.id, name: r.company_name, pib: r.pib, settlement: r.settlement })) });
  }));

  app.post("/api/companies", route("owner", async (req, res, auth, db) => {
    const name = String(req.body?.name || "").trim(), pib = String(req.body?.pib || "").trim(), settlement = String(req.body?.settlement || "").trim();
    if (!name || name.length > 160 || !settlement || settlement.length > 120 || !/^\d{9}$/.test(pib)) return jsonError(res, 400, "Unesite naziv, mesto i PIB od 9 cifara.");
    if ((await query(db, "SELECT 1 FROM users WHERE pib = ?", [pib])).length) return jsonError(res, 409, "Firma sa ovim PIB-om već postoji.");
    const id = randomUUID();
    const [owner] = await query(db, "SELECT owner_name FROM users WHERE id = ?", [auth.account]);
    // Red u "users" bez mogućnosti prijave, da bi firma imala svoj id u svim tabelama.
    await db.batch([
      { sql: "INSERT INTO users (id, owner_name, pib, username, password_hash, password_salt, company_name, settlement) VALUES (?, ?, ?, ?, '', '', ?, ?)", args: [id, owner.owner_name, pib, "firma:" + id, name, settlement] },
      { sql: "INSERT INTO companies (id, owner_id) VALUES (?, ?)", args: [id, auth.account] }
    ], "write");
    res.status(201).json({ id });
  }));

  app.post("/api/company/select", route("owner", async (req, res, auth, db) => {
    const id = String(req.body?.id || "");
    if (id !== auth.account && !(await query(db, "SELECT 1 FROM companies WHERE id = ? AND owner_id = ?", [id, auth.account])).length) return jsonError(res, 404, "Firma nije pronađena.");
    res.setHeader("Set-Cookie", makeCookie(createSession(auth.account, { cid: id })));
    res.json({ ok: true });
  }));

  const tempPassword = () => Array.from({ length: 12 }, () => "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"[randomInt(56)]).join("");
  const taken = async (db, username) => (await query(db, "SELECT 1 FROM users WHERE username = ? UNION SELECT 1 FROM workers WHERE username = ?", [username, username])).length > 0;
  const latin = text => text.toLowerCase().replace(/đ/g, "dj").normalize("NFD").replace(/[^a-z0-9]/g, "");

  app.get("/api/workers", route("owner", async (_req, res, auth, db) => {
    if (!auth.scope) return jsonError(res, 409, "Prvo izaberite firmu.");
    const rows = await query(db, "SELECT id, first_name, last_name, username, active, must_change FROM workers WHERE owner_id = ? AND company_id = ? ORDER BY last_name, first_name", [auth.account, auth.scope]);
    res.json({ workers: rows.map(w => ({ id: w.id, name: w.first_name + " " + w.last_name, username: w.username, active: !!w.active, mustChange: !!w.must_change })) });
  }));

  app.post("/api/workers", route("owner", async (req, res, auth, db) => {
    if (!auth.scope) return jsonError(res, 409, "Prvo izaberite firmu.");
    const first = String(req.body?.firstName || "").trim(), last = String(req.body?.lastName || "").trim();
    if (!first || !last || first.length > 60 || last.length > 60) return jsonError(res, 400, "Unesite ime i prezime.");
    let username = normalizeUsername(req.body?.username);
    if (username) {
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) return jsonError(res, 400, "Korisničko ime: 3–32 karaktera (slova bez kvačica, brojevi, . _ -).");
      if (await taken(db, username)) return jsonError(res, 409, "Ovo korisničko ime je već zauzeto.");
    } else {
      const base = (latin(first) + "." + latin(last)).slice(0, 29);
      if (base.length < 3) return jsonError(res, 400, "Unesite korisničko ime ručno.");
      username = base;
      for (let n = 2; await taken(db, username); n++) username = base + n;
    }
    const password = tempPassword(), { hash, salt } = await hashPassword(password);
    await db.execute({ sql: "INSERT INTO workers (id, owner_id, company_id, first_name, last_name, username, password_hash, password_salt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args: [randomUUID(), auth.account, auth.scope, first, last, username, hash, salt] });
    res.status(201).json({ username, password });
  }));

  app.post("/api/workers/action", route("owner", async (req, res, auth, db) => {
    const { id, action } = req.body || {};
    const [w] = await query(db, "SELECT id, username FROM workers WHERE id = ? AND owner_id = ? AND company_id = ?", [String(id), auth.account, auth.scope]);
    if (!w) return jsonError(res, 404, "Radnik nije pronađen.");
    if (action === "reset") {
      const password = tempPassword(), { hash, salt } = await hashPassword(password);
      await db.execute({ sql: "UPDATE workers SET password_hash = ?, password_salt = ?, must_change = 1 WHERE id = ?", args: [hash, salt, w.id] });
      return res.json({ username: w.username, password });
    }
    const sql = { block: "UPDATE workers SET active = 0 WHERE id = ?", unblock: "UPDATE workers SET active = 1 WHERE id = ?", delete: "DELETE FROM workers WHERE id = ?" }[action];
    if (!sql) return jsonError(res, 400, "Nepoznata radnja.");
    await db.execute({ sql, args: [w.id] });
    res.json({ ok: true });
  }));

  app.get("/api/cards", route("scoped", async (_req, res, auth, db) => {
    const rows = await query(db, "SELECT id, type, number, expires_on, used_receipt FROM cards WHERE user_id = ? ORDER BY created_at DESC, rowid DESC", [auth.scope]);
    res.json({ cards: rows.map(c => ({ id: c.id, type: c.type, number: c.number, expires: c.expires_on, status: c.used_receipt ? "Iskorišćeno" : c.expires_on < today() ? "Isteklo" : "Aktivno" })) });
  }));

  app.get("/api/cards/check", route("scoped", async (req, res, auth, db) => {
    const { error } = await findCard(db, auth.scope, String(req.query.type), req.query.number);
    error ? jsonError(res, 400, error) : res.json({ ok: true, number: cardNumber(req.query.number) });
  }));

  app.post("/api/cards", route("scoped", async (req, res, auth, db) => {
    const type = req.body?.type, number = cardNumber(req.body?.number), expires = String(req.body?.expires || "");
    if (!["voucher", "gift"].includes(type) || !number || number.length > 40) return jsonError(res, 400, "Izaberite vrstu i unesite broj.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || expires < today()) return jsonError(res, 400, "Datum isteka mora biti danas ili kasnije.");
    if ((await query(db, "SELECT 1 FROM cards WHERE user_id = ? AND type = ? AND number = ?", [auth.scope, type, number])).length) return jsonError(res, 409, "Taj broj već postoji.");
    await db.execute({ sql: "INSERT INTO cards (id, user_id, type, number, expires_on) VALUES (?, ?, ?, ?, ?)", args: [randomUUID(), auth.scope, type, number, expires] });
    res.status(201).json({ ok: true });
  }));

  app.delete("/api/cards", route("scoped", async (req, res, auth, db) => {
    await db.execute({ sql: "DELETE FROM cards WHERE id = ? AND user_id = ? AND used_receipt IS NULL", args: [String(req.body?.id || ""), auth.scope] });
    res.json({ ok: true });
  }));
}
