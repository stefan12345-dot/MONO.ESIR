import express from "express";
import { createSecureContext } from "node:tls";
import { createCipheriv, createDecipheriv, hkdfSync } from "node:crypto";
import { createClient } from "@libsql/client/web";
import {
  createHmac,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual
} from "node:crypto";
import { promisify } from "node:util";
import { TABLES, setupRoles, useCards } from "./uloge.js";

const scrypt = promisify(scryptCallback);
const app = express();
const port = Number(process.env.PORT || 3000);
const SESSION_COOKIE = "mono_session";
const SESSION_SECONDS = 60 * 60 * 8;
const production = process.env.NODE_ENV === "production";

app.disable("x-powered-by");
app.set("trust proxy", 1);
const smallJson = express.json({ limit: "12kb" });
app.use((req, res, next) => req.path.toLowerCase().startsWith("/api/pu/certificate") ? next() : smallJson(req, res, next));

let db;
let dbReady;

function getDatabase() {
  if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
    throw new Error("TURSO_NOT_CONFIGURED");
  }
  if (!db) {
    db = createClient({
      url: process.env.TURSO_DATABASE_URL,
      authToken: process.env.TURSO_AUTH_TOKEN
    });
  }
  if (!dbReady) {
    dbReady = (async () => {
      await db.execute(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          owner_name TEXT NOT NULL,
          pib TEXT NOT NULL UNIQUE,
          username TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          password_salt TEXT NOT NULL,
          company_name TEXT NOT NULL,
          settlement TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username)");
      await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_pib ON users(pib)");
      await db.execute(`
CREATE TABLE IF NOT EXISTS receipt_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  template TEXT NOT NULL DEFAULT 'obican' CHECK (template IN ('obican','linije','istaknut','kompaktan')),
  header TEXT NOT NULL DEFAULT '' CHECK (length(header) <= 300),
  footer TEXT NOT NULL DEFAULT '' CHECK (length(footer) <= 300),
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);
      await db.execute(`
CREATE TABLE IF NOT EXISTS pu_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  api_key_enc TEXT,
  provider TEXT NOT NULL DEFAULT 'fiskalapi',
  shop_id INTEGER,
  cert_name TEXT,
  cert_enc TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);
      for (const [column, definition] of [["provider", "TEXT NOT NULL DEFAULT 'fiskalapi'"], ["shop_id", "INTEGER"]]) {
        try { await db.execute("ALTER TABLE pu_settings ADD COLUMN " + column + " " + definition); }
        catch (error) { if (!/duplicate column/i.test(error.message || "")) throw error; }
      }
      await db.execute(`
CREATE TABLE IF NOT EXISTS products (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  price REAL NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, id)
);
`);
      await db.execute(`
CREATE TABLE IF NOT EXISTS receipts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  number TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, id)
);
`);
      await db.execute(`
CREATE TABLE IF NOT EXISTS company_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`);
      for (const sql of TABLES) await db.execute(sql);
    })().catch(error => {
      dbReady = undefined;
      throw error;
    });
  }
  return dbReady.then(() => db);
}

function jsonError(res, status, message) {
  return res.status(status).json({ error: message });
}

function makeCookie(value, maxAge = null) {
  const age = maxAge === null ? "" : `; Max-Age=${maxAge}`;
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax${age}${production ? "; Secure" : ""}`;
}

function createSession(userId, extra = {}) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId,
    ...extra,
    exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS
  })).toString("base64url");
  const signature = createHmac("sha256", process.env.SESSION_SECRET).update(payload).digest("base64url");
  return payload + "." + signature;
}

// id firme za koju prijavljeni trenutno radi (postavlja ga setupRoles)
function readSession(req) {
  return req.auth?.scope || null;
}

function readToken(req) {
  const rawCookie = req.headers.cookie || "";
  const entry = rawCookie.split(";").map(part => part.trim()).find(part => part.startsWith(SESSION_COOKIE + "="));
  if (!entry || !process.env.SESSION_SECRET) return null;
  const token = entry.slice(SESSION_COOKIE.length + 1);
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const expected = createHmac("sha256", process.env.SESSION_SECRET).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], "base64url"); } catch { return null; }
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!payload.sub || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

async function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, "hex") : randomBytes(16);
  const hash = await scrypt(password, salt, 64);
  return { hash: Buffer.from(hash).toString("hex"), salt: salt.toString("hex") };
}

function requireConfiguration() {
  if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
    throw new Error("SESSION_SECRET_NOT_CONFIGURED");
  }
}

function normalizeUsername(value) {
  return String(value || "").trim().normalize("NFKC").toLowerCase();
}

app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
setupRoles(app, { getDatabase, readToken, createSession, makeCookie, hashPassword, jsonError, normalizeUsername });

app.post("/api/auth/register", async (req, res) => {
  try {
    requireConfiguration();
    const ownerName = String(req.body?.ownerName || "").trim();
    const pib = String(req.body?.pib || "").trim();
    const username = normalizeUsername(req.body?.username);
    const password = String(req.body?.password || "");
    const companyName = String(req.body?.companyName || "").trim();
    const settlement = String(req.body?.settlement || "").trim();

    if (!ownerName || !companyName || !settlement || !/^\d{9}$/.test(pib)) {
      return jsonError(res, 400, "Proverite unete podatke. PIB mora imati tačno 9 cifara.");
    }
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
      return jsonError(res, 400, "Korisničko ime mora imati 3–32 karaktera: slova bez razmaka, brojeve, tačku, _ ili -.");
    }
    if (password.length < 10 || password.length > 128) {
      return jsonError(res, 400, "Lozinka mora imati između 10 i 128 karaktera.");
    }
    if (ownerName.length > 120 || companyName.length > 160 || settlement.length > 120) {
      return jsonError(res, 400, "Neko od unetih polja je predugačko.");
    }

    const database = await getDatabase();
    const existing = await database.execute({
      sql: "SELECT username, pib FROM users WHERE username = ? OR pib = ? LIMIT 1",
      args: [username, pib]
    });
    if (existing.rows.length) {
      const row = existing.rows[0];
      return jsonError(res, 409, row.username === username
        ? "Ovo korisničko ime je već zauzeto."
        : "Korisnik sa ovim PIB-om već postoji.");
    }

    if ((await database.execute({ sql: "SELECT 1 FROM workers WHERE username = ?", args: [username] })).rows.length) {
      return jsonError(res, 409, "Ovo korisničko ime je već zauzeto.");
    }

    const { hash, salt } = await hashPassword(password);
    const id = randomUUID();
    await database.execute({
      sql: `INSERT INTO users
        (id, owner_name, pib, username, password_hash, password_salt, company_name, settlement)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [id, ownerName, pib, username, hash, salt, companyName, settlement]
    });

    return res.status(201).json({
      ok: true,
      user: { ownerName, username, companyName, settlement }
    });
  } catch (error) {
    console.error("Registration error:", error.message);
    if (error.message === "SESSION_SECRET_NOT_CONFIGURED") {
      return jsonError(res, 503, "Server nije podešen. Administrator treba da podesi SESSION_SECRET.");
    }
    if (error.message === "TURSO_NOT_CONFIGURED") {
      return jsonError(res, 503, "Baza još nije povezana. Administrator treba da podesi Turso promenljive.");
    }
    if (String(error.message).includes("UNIQUE constraint failed")) {
      return jsonError(res, 409, "Korisničko ime ili PIB već postoji.");
    }
    return jsonError(res, 500, "Došlo je do greške pri registraciji. Pokušajte ponovo.");
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    requireConfiguration();
    const username = normalizeUsername(req.body?.username);
    const password = String(req.body?.password || "");
    if (!username || !password) return jsonError(res, 400, "Unesite korisničko ime i lozinku.");

    const database = await getDatabase();
    const result = await database.execute({
      sql: "SELECT id, owner_name, pib, username, password_hash, password_salt, company_name, settlement FROM users WHERE username = ? LIMIT 1",
      args: [username]
    });
    const worker = result.rows.length ? null : (await database.execute({ sql: "SELECT id, owner_id, username, password_hash, password_salt FROM workers WHERE username = ? AND active = 1", args: [username] })).rows[0];
    if (!result.rows.length && !worker) return jsonError(res, 401, "Pogrešno korisničko ime ili lozinka.");

    const user = result.rows[0] || worker;
    const { hash } = await hashPassword(password, user.password_salt);
    const stored = Buffer.from(String(user.password_hash), "hex");
    const supplied = Buffer.from(hash, "hex");
    if (stored.length !== supplied.length || !timingSafeEqual(stored, supplied)) {
      return jsonError(res, 401, "Pogrešno korisničko ime ili lozinka.");
    }

    res.setHeader("Set-Cookie", makeCookie(worker ? createSession(worker.owner_id, { wid: worker.id }) : createSession(user.id)));
    return res.json({
      ok: true,
      user: {
        ownerName: user.owner_name,
        pib: user.pib,
        username: user.username,
        companyName: user.company_name,
        settlement: user.settlement
      }
    });
  } catch (error) {
    console.error("Login error:", error.message);
    if (error.message === "SESSION_SECRET_NOT_CONFIGURED") {
      return jsonError(res, 503, "Server nije podešen. Administrator treba da podesi SESSION_SECRET.");
    }
    if (error.message === "TURSO_NOT_CONFIGURED") {
      return jsonError(res, 503, "Baza još nije povezana. Administrator treba da podesi Turso promenljive.");
    }
    return jsonError(res, 500, "Došlo je do greške pri prijavi. Pokušajte ponovo.");
  }
});

const RECEIPT_TEMPLATES = ["obican", "linije", "istaknut", "kompaktan"];

app.get("/api/receipt-settings", async (req, res) => {
  try {
    const userId = readSession(req);
    if (!userId) return jsonError(res, 401, "Niste prijavljeni.");
    const database = await getDatabase();
    const result = await database.execute({ sql: "SELECT template, header, footer FROM receipt_settings WHERE user_id = ?", args: [userId] });
    const row = result.rows[0];
    await database.execute("CREATE TABLE IF NOT EXISTS receipt_print_settings (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, paper_width INTEGER NOT NULL DEFAULT 80 CHECK (paper_width IN (58, 80)))");
    const printResult = await database.execute({ sql: "SELECT paper_width FROM receipt_print_settings WHERE user_id = ?", args: [userId] });
    return res.json({ template: row?.template || "obican", header: row?.header || "", footer: row?.footer || "", paperWidth: Number(printResult.rows[0]?.paper_width || 80) });
  } catch (error) {
    console.error("Receipt settings error:", error.message);
    return jsonError(res, 500, "Nije moguće učitati izgled računa.");
  }
});

app.put("/api/receipt-settings", async (req, res) => {
  try {
    const userId = readSession(req);
    if (!userId) return jsonError(res, 401, "Niste prijavljeni.");
    const template = String(req.body?.template || "");
    const header = String(req.body?.header || "").replace(/\r\n/g, "\n").trim();
    const footer = String(req.body?.footer || "").replace(/\r\n/g, "\n").trim();
    const paperWidth = Number(req.body?.paperWidth || 80);
    if (![58, 80].includes(paperWidth)) return jsonError(res, 400, "Širina rolne mora biti 58 ili 80 mm.");
    if (!RECEIPT_TEMPLATES.includes(template)) return jsonError(res, 400, "Nepoznat šablon.");
    if (header.length > 300 || footer.length > 300) return jsonError(res, 400, "Zaglavlje i podnožje mogu imati najviše 300 karaktera.");
    const database = await getDatabase();
    await database.execute({
      sql: `INSERT INTO receipt_settings (user_id, template, header, footer) VALUES (?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET template = excluded.template, header = excluded.header, footer = excluded.footer, updated_at = CURRENT_TIMESTAMP`,
      args: [userId, template, header, footer]
    });
    await database.execute("CREATE TABLE IF NOT EXISTS receipt_print_settings (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, paper_width INTEGER NOT NULL DEFAULT 80 CHECK (paper_width IN (58, 80)))");
    await database.execute({ sql: "INSERT INTO receipt_print_settings (user_id, paper_width) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET paper_width = excluded.paper_width", args: [userId, paperWidth] });
    return res.json({ template, header, footer, paperWidth });
  } catch (error) {
    console.error("Receipt settings error:", error.message);
    return jsonError(res, 500, "Izgled računa nije sačuvan.");
  }
});

app.post("/api/auth/logout", (_req, res) => {
  res.setHeader("Set-Cookie", makeCookie("", 0));
  return res.json({ ok: true });
});


// Tajni podaci korisnika se u bazi čuvaju šifrovani (AES-256-GCM).
const secretKey = () => Buffer.from(hkdfSync("sha256", process.env.SESSION_SECRET, "mono-esir", "pu-settings", 32));
function encrypt(text) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretKey(), iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(b => b.toString("base64")).join(".");
}
function decrypt(value) {
  const [iv, tag, data] = value.split(".").map(part => Buffer.from(part, "base64"));
  const decipher = createDecipheriv("aes-256-gcm", secretKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

async function puRow(userId) {
  const database = await getDatabase();
  const result = await database.execute({ sql: "SELECT api_key_enc, provider, shop_id, cert_name FROM pu_settings WHERE user_id = ?", args: [userId] });
  return result.rows[0];
}
// Ključ korisnika ima prednost; ako ga nema, koristi se serverski.
async function userApiKey(userId) {
  const row = await puRow(userId);
  // Samo ključ koji je ovaj korisnik sam uneo; nema zajedničkog ključa za sve naloge.
  return row?.api_key_enc ? decrypt(row.api_key_enc) : "";
}
async function savePu(userId, fields) {
  const names = Object.keys(fields);
  const database = await getDatabase();
  await database.execute({
    sql: `INSERT INTO pu_settings (user_id, ${names.join(", ")}) VALUES (?, ${names.map(() => "?").join(", ")})
          ON CONFLICT(user_id) DO UPDATE SET ${names.map(n => `${n} = excluded.${n}`).join(", ")}, updated_at = CURRENT_TIMESTAMP`,
    args: [userId, ...Object.values(fields)]
  });
}

function puRoute(handler) {
  return async (req, res) => {
    try {
      requireConfiguration();
      const userId = readSession(req);
      if (!userId) return jsonError(res, 401, "Niste prijavljeni.");
      await handler(req, res, userId);
    } catch (error) {
      console.error("PU settings error:", error.message);
      return jsonError(res, 500, "Podešavanje nije sačuvano ili učitano.");
    }
  };
}

app.get("/api/pu/settings", puRoute(async (_req, res, userId) => {
  const row = await puRow(userId);
  const key = row?.api_key_enc ? decrypt(row.api_key_enc) : "";
  const provider = row?.provider || "fiskalapi";
  res.json({ provider, shopId: row?.shop_id || "", apiKey: key ? (provider === "fiscomm" ? "Fiscomm ••••" : "FiskalAPI ••••") + key.slice(-4) : "", certName: row?.cert_name || "" });
}));

app.put("/api/pu/api-key", puRoute(async (req, res, userId) => {
  const key = String(req.body?.apiKey || "").trim();
  const provider = String(req.body?.provider || "fiskalapi").toLowerCase();
  if (!key || key.length > 2000) return jsonError(res, 400, "Unesite API ključ (najviše 2000 karaktera).");
  if (provider === "fiscomm" && !/^[\x21-\x7E]+$/.test(key)) return jsonError(res, 400, "API ključ sadrži nedozvoljen znak. Proverite da ključ nema kontrolne znakove.");
  try {
    if (provider === "fiscomm") {
      const verified = await fiscommApiFetch("/auth/verify-api-token", { method: "POST" }, key);
      // Fiscomm V1 returns the authenticated account object, not { isValid: true }.
      const authenticated = verified?.isValid === true ||
        (verified?.type === "api" && Number.isSafeInteger(Number(verified?.authable?.shopId)) &&
         Number(verified.authable.shopId) > 0 && Number.isSafeInteger(Number(verified?.apiKey?.id)));
      if (!authenticated) throw new Error("Fiscomm nije potvrdio API ključ. Odgovor provere: " + JSON.stringify(verified).slice(0, 500));
      const shopId = Number(req.body?.shopId || verified?.authable?.shopId || 0);
      if (!Number.isSafeInteger(shopId) || shopId <= 0) return jsonError(res, 400, "Unesite Shop ID iz Fiscomm naloga.");
      // Token verification is authoritative. Do not reject a valid key because the separate tax-rates endpoint fails.
      await savePu(userId, { api_key_enc: encrypt(key), provider, shop_id: shopId });
      return res.json({ ok: true, provider, shopId });
    }
    if (provider === "fiskalapi") {
      if (!/^fapi_test_[A-Za-z0-9_-]{4,200}$/.test(key)) return jsonError(res, 400, "FiskalAPI trenutno prihvata test ključ fapi_test_.");
      await fiskalApiFetch("/api/status", {}, key);
      await savePu(userId, { api_key_enc: encrypt(key), provider, shop_id: null });
      return res.json({ ok: true, provider });
    }
    return jsonError(res, 400, "Izaberite FiskalAPI ili Fiscomm.");
  } catch (error) {
    return jsonError(res, 400, "Ključ nije sačuvan: " + (error.message || "provera API ključa nije uspela"));
  }
}));

app.delete("/api/pu/api-key", puRoute(async (_req, res, userId) => {
  await savePu(userId, { api_key_enc: null });
  res.json({ ok: true });
}));

app.put("/api/pu/certificate", (req, res, next) => readSession(req) ? next() : jsonError(res, 401, "Niste prijavljeni."), express.json({ limit: "200kb" }), puRoute(async (req, res, userId) => {
  const name = String(req.body?.name || "").slice(0, 120);
  const password = String(req.body?.password || "");
  const pak = String(req.body?.pak || "").trim().toUpperCase();
  const pfx = Buffer.from(String(req.body?.file || ""), "base64");
  if (!/\.(pfx|p12)$/i.test(name) || !pfx.length || pfx.length > 100 * 1024) return jsonError(res, 400, "Izaberite .pfx ili .p12 fajl do 100 KB.");
  if (!password || password.length > 100) return jsonError(res, 400, "Unesite lozinku sertifikata.");
  if (!/^[A-Z0-9]{6}$/.test(pak)) return jsonError(res, 400, "PAK ima 6 znakova (slova i cifre).");
  try {
    createSecureContext({ pfx, passphrase: password });
  } catch (error) {
    return jsonError(res, 400, /mac verify|password/i.test(error.message) ? "Pogrešna lozinka sertifikata." : "Fajl nije moguće otvoriti: " + error.message);
  }
  await savePu(userId, { cert_name: name, cert_enc: encrypt(JSON.stringify({ pfx: pfx.toString("base64"), password, pak })) });
  res.json({ ok: true });
}));

app.delete("/api/pu/certificate", puRoute(async (_req, res, userId) => {
  await savePu(userId, { cert_name: null, cert_enc: null });
  res.json({ ok: true });
}));

function fiscommShopId(account) {
  const values = [account?.shopId, account?.shop?.id, account?.shop?.shopId, account?.data?.shopId, account?.data?.shop?.id, account?.data?.shop?.shopId, account?.apiKey?.shopId, account?.data?.apiKey?.shopId];
  const id = values.map(Number).find(value => Number.isInteger(value) && value > 0);
  return id || null;
}

function fiscommTaxSource(data) {
  const candidates = [
    data, data?.currentTaxRates, data?.allTaxRates,
    data?.data, data?.taxRates, data?.rates, data?.labels, data?.items, data?.result,
    data?.data?.currentTaxRates, data?.data?.allTaxRates,
    data?.data?.taxRates, data?.data?.rates, data?.data?.labels, data?.data?.items, data?.data?.result,
    data?.result?.data, data?.result?.taxRates
  ];
  return candidates.find(Array.isArray) || [];
}

function fiscommTaxRows(data) {
  const groups = fiscommTaxSource(data);
  const flattened = [];

  for (const group of groups) {
    const categories = Array.isArray(group?.taxCategories) ? group.taxCategories : [];
    for (const category of categories) {
      const rates = Array.isArray(category?.taxRates) ? category.taxRates : [];
      for (const rate of rates) {
        const oznaka = String(rate?.label ?? rate?.oznaka ?? rate?.code ?? rate?.taxLabel ?? rate?.taxCode ?? "").trim();
        if (!oznaka) continue;
        flattened.push({
          oznaka,
          stopa: rate?.rate ?? rate?.stopa ?? rate?.taxRate ?? rate?.percentage ?? rate?.taxPercentage ?? null,
          kategorija: String(category?.name ?? category?.categoryName ?? category?.category ?? category?.kategorija ?? "").trim()
        });
      }
    }
  }

  const unique = new Map();
  for (const row of flattened) {
    const key = row.oznaka;
    if (!unique.has(key)) unique.set(key, row);
  }
  return [...unique.values()];
}

function fiscommTaxDebug(data) {
  const rows = fiscommTaxSource(data);
  const first = rows[0];
  const categories = first?.taxCategories;
  const firstCategory = Array.isArray(categories) ? categories[0] : categories && typeof categories === "object" ? Object.values(categories)[0] : null;
  return {
    responseType: Array.isArray(data) ? "array" : data === null ? "null" : typeof data,
    topLevelKeys: data && typeof data === "object" && !Array.isArray(data) ? Object.keys(data).slice(0, 30) : [],
    dataKeys: data?.data && typeof data.data === "object" && !Array.isArray(data.data) ? Object.keys(data.data).slice(0, 30) : [],
    rowCount: rows.length,
    firstRowKeys: first && typeof first === "object" ? Object.keys(first).slice(0, 30) : [],
    taxCategoriesType: Array.isArray(categories) ? "array" : categories === null ? "null" : typeof categories,
    taxCategoriesCount: Array.isArray(categories) ? categories.length : categories && typeof categories === "object" ? Object.keys(categories).length : 0,
    firstCategoryKeys: firstCategory && typeof firstCategory === "object" ? Object.keys(firstCategory).slice(0, 30) : [],
    firstCategorySample: firstCategory && typeof firstCategory === "object" ? Object.fromEntries(Object.entries(firstCategory).slice(0, 12)) : firstCategory ?? null
  };
}

async function fiscommApiFetch(path, options = {}, key = "") {
  if (!key) throw new Error("Nije sačuvan Fiscomm API ključ.");
  const response = await fetch("https://api.fiscomm.rs" + path, {
    ...options,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json", ...(options.headers || {}) },
    signal: AbortSignal.timeout(30000)
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw.slice(0, 1200) }; }
  if (!response.ok) {
    const error = new Error(data.userMessage || data.message || data.error || `Fiscomm greška (HTTP ${response.status})`);
    error.status = response.status; error.details = data; throw error;
  }
  return data;
}

async function fiskalApiFetch(path, options = {}, key = "") {
  if (!key) throw new Error("FISKALAPI_NOT_CONFIGURED");
  if (!key.startsWith("fapi_test_")) throw new Error("FISKALAPI_TEST_KEY_REQUIRED");
  const response = await fetch("https://api.fiskalapi.rs" + path, {
    ...options,
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(25000)
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw.slice(0, 1000) }; }
  if (!response.ok) {
    const error = new Error(data.error || data.message || `FiskalAPI greška (${response.status})`);
    error.status = response.status;
    error.details = data;
    throw error;
  }
  return data;
}

app.get("/api/fiskal/status", async (req, res) => {
  try {
    const userId = readSession(req);
    if (!userId) return jsonError(res, 401, "Niste prijavljeni.");
    const row = await puRow(userId);
    const key = row?.api_key_enc ? decrypt(row.api_key_enc) : "";
    if (!key) return jsonError(res, 503, "Unesite API ključ u Podešavanja → Povezivanje sa PU.");
    if ((row.provider || "fiskalapi") === "fiscomm") {
      const shopId = Number(row.shop_id || 0);
      if (!Number.isSafeInteger(shopId) || shopId <= 0) return jsonError(res, 503, "Nedostaje Fiscomm Shop ID u podešavanjima.");
      const rates = await fiscommApiFetch("/receipt/tax-rates?shopId=" + encodeURIComponent(shopId), {}, key);
      const oznake = fiscommTaxRows(rates);
      return res.json({
        provider: "fiscomm",
        mode: "Fiscomm",
        shopId,
        oznake,
        taxRatesDebug: fiscommTaxDebug(rates)
      });
    }
    return res.json({ ...(await fiskalApiFetch("/api/status", {}, key)), provider: "fiskalapi" });
  } catch (error) {
    return res.status(error.status || 502).json({ error: error.message || "Fiskalni servis trenutno nije dostupan.", details: error.details || null });
  }
});

app.post("/api/fiskal/receipt", async (req, res) => {
  try {
    if (!readSession(req)) return jsonError(res, 401, "Niste prijavljeni.");
    const { cart, payments, training = false } = req.body || {};
    const ref = req.body?.referent;
    const refund = cart?.racun === "Refundacija";
    const advance = cart?.promet === "Avans";
    const closing = req.body?.closing;
    if (closing && !(ref?.number && ref?.date && Number(closing.advance) > 0)) return jsonError(res, 400, "Nedostaju podaci o avansu.");
    if (refund && !(ref?.number && ref?.date)) return jsonError(res, 400, "Refundacija se pokreće iz stranice Izdati računi.");
    if (!cart || !Array.isArray(cart.items) || !cart.items.length) return jsonError(res, 400, "Račun nema stavke.");
    if (!Array.isArray(payments) || !payments.length) return jsonError(res, 400, "Nedostaju načini plaćanja.");
    const rawItems = cart.items.map(item => {
      const name = String(item.name || "").trim();
      const quantity = Number(item.qty);
      const unitPrice = Number(item.price);
      const label = String(item.taxLabel || "").trim();
      if (!name || name.length > 200 || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unitPrice) || unitPrice <= 0 || !label) {
        throw new Error("Svaki artikal mora imati naziv, količinu, cenu veću od nule i poresku oznaku.");
      }
      return { name, quantity, unitPrice, totalAmount: Math.round(quantity * unitPrice * 100) / 100, labels: [label] };
    });
    const paymentNames = {
      "Gotovina": "Cash", "Kartica": "Card", "Ček": "Check",
      "IPS - instant plaćanje": "MobileMoney", "IPS": "MobileMoney",
      "Vaučer": "Voucher", "Poklon kartica": "Voucher"
    };
    const normalizedPayments = payments.map(p => ({
      paymentType: paymentNames[p.method] || "Other",
      amount: Math.round(Number(p.amount) * 100) / 100
    }));
    if (normalizedPayments.some(p => !Number.isFinite(p.amount) || p.amount < 0)) return jsonError(res, 400, "Iznos načina plaćanja nije ispravan.");
    const originalTotal = rawItems.reduce((sum, item) => sum + item.totalAmount, 0);
    const paid = normalizedPayments.reduce((sum, payment) => sum + payment.amount, 0);
    if (Math.abs(originalTotal - paid) > Math.max(0.01, originalTotal * 0.000001) && paid > originalTotal) {
      return jsonError(res, 400, "Zbir plaćanja ne može biti veći od zbira stavki.");
    }
    if (paid <= 0) return jsonError(res, 400, "Iznos fiskalnog računa mora biti veći od nule.");
    let remainingDiscount = Math.round((originalTotal - paid) * 100) / 100;
    if (remainingDiscount < -0.01) return jsonError(res, 400, "Neispravan popust.");
    const items = rawItems.map((item, index) => {
      const share = index === rawItems.length - 1
        ? remainingDiscount
        : Math.round((originalTotal > 0 ? (item.totalAmount / originalTotal) * (originalTotal - paid) : 0) * 100) / 100;
      remainingDiscount = Math.round((remainingDiscount - share) * 100) / 100;
      const totalAmount = Math.round((item.totalAmount - share) * 100) / 100;
      return { ...item, unitPrice: Math.round((totalAmount / item.quantity) * 100) / 100, totalAmount };
    });
    let lines = items;
    if (advance) {
      const names = { "Ђ": "10: Аванс", "Е": "11: Аванс", "Г": "12: Аванс", "А": "13: Аванс" };
      const sums = {};
      for (const item of items) sums[item.labels[0]] = (sums[item.labels[0]] || 0) + item.totalAmount;
      if (Object.keys(sums).some(label => !names[label])) return jsonError(res, 400, "Avans podržava samo oznake Ђ, Е, Г i А.");
      lines = Object.entries(sums).map(([label, sum]) => {
        const amount = Math.round(sum * 100) / 100;
        return { name: names[label], quantity: 1, unitPrice: amount, totalAmount: amount, labels: [label] };
      });
    }
    if (closing) {
      const rest = Math.max(0, Math.round((paid - Number(closing.advance)) * 100) / 100);
      normalizedPayments.splice(0, normalizedPayments.length, { paymentType: normalizedPayments[0].paymentType, amount: rest });
    }
    const paymentPayload = closing ? { payments: normalizedPayments } : normalizedPayments.length === 1
      ? { paymentType: normalizedPayments[0].paymentType }
      : { payments: normalizedPayments };
    const transactionId = String(cart.id || "").replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 80);
    if (!transactionId) return jsonError(res, 400, "Nedostaje jedinstveni ID transakcije.");
    const payload = {
      transactionId: refund ? transactionId + "-ref" : transactionId,
      ...(refund || closing ? { referentDocumentNumber: String(ref.number), referentDocumentDT: String(ref.date) } : {}),
      ...paymentPayload,
      items: lines,
      adText: [
        advance ? "Аванс за: " + rawItems.map(item => item.name).join(", ") : "",
        closing ? "Аванс: " + String(closing.number) + " од " + String(closing.date).slice(0, 10) : "",
        String(req.body.footer || "").slice(0, 120)
      ].filter(Boolean).join("\n").slice(0, 500) || undefined,
      cashier: String(req.body.cashier || "").slice(0, 50) || undefined
    };
    const userId = readSession(req);
    const row = await puRow(userId);
    const provider = row?.provider || "fiskalapi";
    const apiKey = row?.api_key_enc ? decrypt(row.api_key_enc) : "";
    if (!apiKey) throw new Error("Unesite API ključ u Podešavanja → Povezivanje sa PU.");
    const cards = await useCards(await getDatabase(), userId, req.body, payments);
    let data;
    try {
      if (provider === "fiscomm") {
        const invoiceType = training ? "training" : advance ? "advance" : "normal";
        if (refund) throw new Error("Samostalna refundacija preko Fiscomm-a još nije povezana. Zatvaranje avansa je podržano posebnim Fiscomm postupkom.");
        // Fiscomm buyerId is optional for ordinary consumers; send it only when supplied for an identified buyer.
        const buyerId = String(req.body?.buyerId || "").trim();
        const fiscommItems = items.map((item, index) => ({
          name: item.name,
          ...(String(cart.items[index]?.gtin || cart.items[index]?.code || "").trim() ? { gtin: String(cart.items[index]?.gtin || cart.items[index]?.code || "").trim() } : {}),
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          totalAmount: item.totalAmount,
          labels: item.labels
        }));
        const fiscommPayments = normalizedPayments.map(payment => ({
          type: ({ Cash: "Cash", Card: "Card", Check: "Check", MobileMoney: "MobileMoney", Voucher: "Voucher", Other: "Other" })[payment.paymentType] || "Other",
          amount: payment.amount
        }));
        const fiscommPayload = {
          orderNumber: transactionId, buyerId, items: fiscommItems, payments: fiscommPayments,
          metaFields: { monoCartId: String(cart.id || "") },
          ...(closing ? { referentDocumentNumber: String(ref.number), referentDocumentDt: String(ref.date) } : {}),
          ...(String(req.body.cashier || "").trim() ? { cashier: String(req.body.cashier).slice(0, 50) } : {}),
          settings: { skipOrderNumberValidation: false }
        };
        if (req.body.footer) fiscommPayload.metaFields.monoFooter = String(req.body.footer).slice(0, 120);
        const responseData = closing
          ? await fiscommApiFetch("/receipt/advance/finalize", { method: "POST", body: JSON.stringify(fiscommPayload) }, apiKey)
          : await fiscommApiFetch(`/receipt/${invoiceType}/sale`, { method: "POST", body: JSON.stringify(fiscommPayload) }, apiKey);
        const issued = closing
          ? (responseData.finalReceipt || responseData.data?.finalReceipt)
          : (responseData.receipt || responseData.data?.receipt || responseData);
        const advanceRefund = closing ? (responseData.refundReceipt || responseData.data?.refundReceipt || null) : null;
        if (!issued?.invoiceNumber) throw new Error("Fiscomm nije vratio invoiceNumber. Proverite Fiscomm arhivu pre ponovnog pokušaja da ne biste izdali dupli račun.");
        const readArchive = async receipt => {
          if (!receipt?.invoiceNumber) return {};
          try {
            const archiveResponse = await fiscommApiFetch("/archive/receipts/" + encodeURIComponent(receipt.invoiceNumber), {}, apiKey);
            return archiveResponse.receipt || archiveResponse.data || archiveResponse;
          } catch (archiveError) {
            console.warn("Fiscomm archive lookup:", archiveError.message);
            return {};
          }
        };
        const archived = await readArchive(issued);
        const archivedRefund = await readArchive(advanceRefund);
        const makeFiscal = (source, archive) => {
          if (!source) return null;
          const qrUrl = archive.qrCodeFileUrl || source.qrCodeFileUrl || "";
          return {
            ...source, ...archive,
            invoiceNumber: source.invoiceNumber,
            brojRacuna: source.invoiceNumber,
            sdcDateTime: source.sdcDateTime || archive.sdcDateTime || new Date().toISOString(),
            qrCodeFileUrl: qrUrl, qrKod: qrUrl,
            invoicePdfUrl: source.invoicePdfUrl || archive.invoicePdfUrl || "",
            verificationUrl: source.verificationUrl || archive.verificationUrl || "",
            verifikacija: source.verificationUrl || archive.verificationUrl || "",
            zurnal: source.journal || archive.journal || archive.additional?.journal || ""
          };
        };
        const fiscal = makeFiscal(issued, archived);
        if (advanceRefund) fiscal.advanceRefundReceipt = makeFiscal(advanceRefund, archivedRefund);
        data = { mode: training ? "test" : "Fiscomm", receipt: fiscal };
      } else {
        const endpoint = (training ? "/api/racuni/obuka" : advance ? "/api/racuni/avans" : "/api/racuni") + (refund ? "/refundacija" : "");
        const responseData = await fiskalApiFetch(endpoint, { method: "POST", body: JSON.stringify(payload) }, apiKey);
        data = { mode: responseData.mode || "test", receipt: responseData };
      }
    } catch (error) {
      await cards.undo();
      throw error;
    }
    await cards.done();
    return res.json({ ok: true, mode: data.mode || "test", receipt: data.receipt || data });
  } catch (error) {
    if (error.message === "FISKALAPI_NOT_CONFIGURED") return jsonError(res, 503, "Unesite API ključ u Podešavanja → Povezivanje sa PU.");
    if (error.message === "FISKALAPI_TEST_KEY_REQUIRED") return jsonError(res, 503, "Za FiskalAPI je podržan test ključ fapi_test_; za produkciju izaberite Fiscomm i unesite njegov produkcioni ključ.");
    if (error.status) return res.status(error.status).json({ error: error.message, details: error.details || null });
    return jsonError(res, 400, error.message || "Račun nije moguće poslati.");
  }
});

// Artikli, izdati računi i podaci o firmi; svaki korisnik vidi samo svoje.
const dataJson = express.json({ limit: "300kb" });
const dataRoute = handler => [(req, res, next) => readSession(req) ? next() : jsonError(res, 401, "Niste prijavljeni."), dataJson, async (req, res) => {
  try {
    await handler(req, res, readSession(req), await getDatabase());
  } catch (error) {
    console.error("Data error:", error.message);
    return jsonError(res, 500, "Podaci nisu sačuvani ili učitani.");
  }
}];
app.get("/api/data", dataRoute(async (_req, res, userId, database) => {
  const rows = async sql => (await database.execute({ sql, args: [userId] })).rows.map(row => JSON.parse(row.data));
  res.json({
    products: await rows("SELECT data FROM products WHERE user_id = ? ORDER BY rowid"),
    receipts: await rows("SELECT data FROM receipts WHERE user_id = ? ORDER BY issued_at, rowid"),
    company: (await rows("SELECT data FROM company_settings WHERE user_id = ?"))[0] || null
  });
}));
app.put("/api/data/products", dataRoute(async (req, res, userId, database) => {
  const { id, item } = req.body || {};
  if (!id || !item?.name || !Number.isFinite(Number(item.price))) return jsonError(res, 400, "Neispravan artikal.");
  await database.execute({
    sql: `INSERT INTO products (user_id, id, name, price, data) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, id) DO UPDATE SET name = excluded.name, price = excluded.price, data = excluded.data, updated_at = CURRENT_TIMESTAMP`,
    args: [userId, String(id), String(item.name), Number(item.price), JSON.stringify(item)]
  });
  res.json({ ok: true });
}));
app.delete("/api/data/products", dataRoute(async (req, res, userId, database) => {
  await database.execute({ sql: "DELETE FROM products WHERE user_id = ? AND id = ?", args: [userId, String(req.body?.id || "")] });
  res.json({ ok: true });
}));
app.put("/api/data/receipts", dataRoute(async (req, res, userId, database) => {
  const { id, item } = req.body || {};
  if (!id || !item?.cart) return jsonError(res, 400, "Neispravan račun.");
  await database.execute({
    sql: `INSERT INTO receipts (user_id, id, number, issued_at, data) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, id) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP`,
    args: [userId, String(id), String(item.number || ""), String(item.date || ""), JSON.stringify(item)]
  });
  res.json({ ok: true });
}));
app.put("/api/data/company", dataRoute(async (req, res, userId, database) => {
  await database.execute({
    sql: `INSERT INTO company_settings (user_id, data) VALUES (?, ?)
          ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP`,
    args: [userId, JSON.stringify(req.body?.item || {})]
  });
  res.json({ ok: true });
}));

app.use("/api", (_req, res) => jsonError(res, 404, "API ruta nije pronađena."));
app.use((req, res, next) => {
  let p;
  try { p = decodeURIComponent(req.path).toLowerCase(); } catch { return res.sendStatus(400); }
  if (/^\/+(server\.js|package(-lock)?\.json|sql|uloge\.js|readme\.md|node_modules)(\/|$)/.test(p)) return res.sendStatus(404);
  return next();
});
// Dok nalog ne poveže komunikaciju sa PU (API ključ), otvorena su samo podešavanja i profil.
app.use(async (req, res, next) => {
  const page = decodeURIComponent(req.path).toLowerCase().split("/").filter(Boolean)[0] || "";
  if (!/^(pocetna|kasa|artikli|izdati-racuni|izvestaji|naplati)(\.html)?$/.test(page)) return next();
  const userId = readSession(req);
  if (!userId) return next();
  try {
    if (!(await puRow(userId))?.api_key_enc) return res.redirect(302, "/podesavanja/");
  } catch (error) {
    console.error("PU gate error:", error.message);
  }
  return next();
});
app.use(express.static(process.cwd(), { extensions: ["html"] }));

app.listen(port, "0.0.0.0", () => {
  console.log(`MONO.ESIR server sluša na portu ${port}`);
});
