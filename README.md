# MONO.ESIR — Wasmer + Turso

Aplikacija se pokreće kao Express/Node.js HTTP aplikacija na Wasmer Edge. HTML stranice se serviraju iz korena repozitorijuma, a autentifikacija koristi privatni Turso API pristup.

## Tajne promenljive na Wasmeru

U podešavanjima Wasmer aplikacije dodati sledeće environment secrets:

- `TURSO_DATABASE_URL` — URL baze iz Turso dashboarda (npr. `libsql://...`)
- `TURSO_AUTH_TOKEN` — auth token baze
- `SESSION_SECRET` — nasumičan tajni ključ od najmanje 32 karaktera

Ne stavljati ove vrednosti u GitHub, HTML ili JavaScript u pregledaču.

## Pokretanje lokalno

Node.js 24 ili noviji:

```bash
npm install
TURSO_DATABASE_URL="libsql://..." TURSO_AUTH_TOKEN="..." SESSION_SECRET="najmanje-32-karaktera-dugacak-tajni-kljuc" npm start
```

Otvori `http://localhost:3000`.

## Wasmer

Povezati GitHub repozitorijum sa Wasmer Edge kao Node.js/Express aplikaciju. Start komanda je `npm start`; server sluša na `process.env.PORT`.

API pri prvom zahtevu automatski kreira tabelu `users` i jedinstvene indekse u Turso bazi.

## API rute

- `POST /api/auth/register`
- `POST /api/auth/login`
- `GET /api/auth/me`
- `POST /api/auth/logout`
- `GET /api/health`

Lozinke se čuvaju kao scrypt hash sa nasumičnom soli. Sesije koriste potpisan HttpOnly cookie. PIB i korisničko ime su jedinstveni.

Dvofaktorska autentifikacija nije aktivirana: za nju je potreban poseban kanal za isporuku jednokratnog koda (e-pošta ili SMS).
