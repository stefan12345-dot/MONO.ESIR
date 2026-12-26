import express from "express";
import { createClient } from "@libsql/client/web";
import {
  createHmac,
  randomBytes,
  randomUUID,
  scrypt as scryptCallback,
  timingSafeEqual
} from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback);
const app = express();
const port = Number(process.env.PORT || 3000);
const SESSION_COOKIE = "mono_session";
const SESSION_SECONDS = 60 * 60 * 8;
const production = process.env.NODE_ENV === "production";

app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "12kb" }));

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

function createSession(userId) {
  const payload = Buffer.from(JSON.stringify({
    sub: userId,
    exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS
  })).toString("base64url");
  const signature = createHmac("sha256", process.env.SESSION_SECRET).update(payload).digest("base64url");
  return payload + "." + signature;
}

function readSession(req) {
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
    return payload.sub;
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
    if (!result.rows.length) return jsonError(res, 401, "Pogrešno korisničko ime ili lozinka.");

    const user = result.rows[0];
    const { hash } = await hashPassword(password, user.password_salt);
    const stored = Buffer.from(String(user.password_hash), "hex");
    const supplied = Buffer.from(hash, "hex");
    if (stored.length !== supplied.length || !timingSafeEqual(stored, supplied)) {
      return jsonError(res, 401, "Pogrešno korisničko ime ili lozinka.");
    }

    res.setHeader("Set-Cookie", makeCookie(createSession(user.id)));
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

app.get("/api/auth/me", async (req, res) => {
  try {
    requireConfiguration();
    const userId = readSession(req);
    if (!userId) return jsonError(res, 401, "Niste prijavljeni.");
    const database = await getDatabase();
    const result = await database.execute({
      sql: "SELECT owner_name, pib, username, company_name, settlement FROM users WHERE id = ? LIMIT 1",
      args: [userId]
    });
    if (!result.rows.length) return jsonError(res, 401, "Sesija više nije važeća.");
    const user = result.rows[0];
    return res.json({
      user: {
        ownerName: user.owner_name,
        pib: user.pib,
        username: user.username,
        companyName: user.company_name,
        settlement: user.settlement
      }
    });
  } catch (error) {
    console.error("Session error:", error.message);
    return jsonError(res, 500, "Nije moguće proveriti sesiju.");
  }
});

app.post("/api/auth/logout", (_req, res) => {
  res.setHeader("Set-Cookie", makeCookie("", 0));
  return res.json({ ok: true });
});

app.use("/api", (_req, res) => jsonError(res, 404, "API ruta nije pronađena."));
app.use(express.static(process.cwd(), { extensions: ["html"] }));

app.listen(port, "0.0.0.0", () => {
  console.log(`MONO.ESIR server sluša na portu ${port}`);
});
