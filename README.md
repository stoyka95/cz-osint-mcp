# `cz-osint-mcp` — Czech Due Diligence & OSINT MCP Server

Produkční **Model Context Protocol (MCP)** server v TypeScriptu (Node.js) pro automatizovanou hloubkovou prověrku (Due Diligence & OSINT) českých firem a podnikatelů na základě IČO nebo obchodního názvu.

Server kombinuje data z oficiálních českých státních rejstříků (ARES, ISIR, ADIS DPH) s technickým auditem firemního webu a reputačním vyhledáváním na otevřeném internetu.

---

## Funkce a datové zdroje

| Oblast | Zdroj dat | Klíč nutný? | Co zjišťuje |
| :--- | :--- | :--- | :--- |
| **Obchodní a ekonomický rejstřík** | Oficiální REST API [ARES](https://ares.gov.cz) (`/ekonomicke-subjekty`, `/ekonomicke-subjekty-vr`) | Ne (zdarma) | Základní údaje, DIČ, právní forma, sídlo, datum vzniku, NACE, aktivní statutární orgány (bez historicky vymazaných) a vazby jednatelů na další firmy |
| **Insolvence** | Oficiální SOAP webová služba [ISIR](https://isir.justice.cz) (`IsirWsCuzkService`) | Ne (zdarma) | Aktivní i historická insolvenční řízení firmy (podle IČO) i členů statutárního orgánu (podle jména a data narození) |
| **DPH a bankovní účty** | Oficiální SOAP webová služba MFČR [ADIS](https://adisspr.mfcr.cz) (`rozhraniCRPDPH`) + fallback ARES | Ne (zdarma) | Status plátce DPH, příznak nespolehlivého plátce DPH, zveřejněné bankovní účty (včetně varování při absenci účtu) |
| **Web & Tech Audit** | Přímé HTTP stažení (`fetch`) + `cheerio` (+ volitelné dohledání domény přes Search API) | Volitelný* | Dostupnost webu, SSL/HTTPS, detekce technologií (WordPress, Shoptet, Next.js, React, GTM, Cloudflare aj.), e-maily, telefony, sociální sítě, odhad aktuálnosti z patičky |
| **Reputace & OSINT** | Serper.dev nebo Tavily API (`SEARCH_API_KEY`) | Ano (pro vyhledávání) | Recenze (Firmy.cz, Google, Heureka, Atmoskop), reference a spolupráce, detekce rizikových zmínek (dluhy, exekuce, podvod, insolvence, kauzy) |

> \* **Bez `SEARCH_API_KEY`**: Plně fungují nástroje ARES, ISIR, ADIS DPH i **Web Audit** (pokud předáte `knownDomain`, nebo pokud název firmy obsahuje doménu, např. `Alza.cz a.s.`). Nástroj reputace bez klíče nespadne a vrátí srozumitelnou informaci o chybějícím klíči.

---

## Dostupné MCP nástroje (Tools)

1. **`check_company_registry`**
   - **Vstup:** `{ ico?: string, companyName?: string }` (alespoň jeden parametr; při zadání názvu vyhledá IČO přes ARES).
   - **Výstup:** `CompanyRegistryData` (IČO, DIČ, název, právní forma, sídlo, NACE, statutární orgány včetně vazeb `otherCompanies`).

2. **`check_financial_risks`**
   - **Vstup:** `{ ico: string, dic?: string, persons?: Array<{ name: string, role?: string, birthDate?: string }> }`.
   - **Výstup:** `FinancialRiskData` (status plátce DPH, nespolehlivý plátce, zveřejněné bankovní účty, záznamy z ISIR, čitelné `riskFlags`).

3. **`audit_company_web`**
   - **Vstup:** `{ companyName: string, knownDomain?: string }`.
   - **Výstup:** `WebPresenceData` (doména, dostupnost, SSL, tech stack, e-maily, telefony, odkazy na sociální sítě, `lastUpdatedHint`).

4. **`search_company_reputation`**
   - **Vstup:** `{ companyName: string, ico: string, personNames?: string[] }`.
   - **Výstup:** `ReputationData` (shrnutí recenzí, zmínky a spolupráce, `negativeFlags`).

5. **`full_company_due_diligence`**
   - **Vstup:** `{ ico?: string, companyName?: string, knownDomain?: string }`.
   - **Výstup:** `FullDueDiligenceReport` — nejprve ověří firmu v ARES, následně paralelně (`Promise.allSettled`) spustí finanční prověrku (včetně obohacení `insolvencyStatus` jednotlivých členů statutárního orgánu), webový audit a reputační OSINT, agreguje `summaryRiskFlags` a případné dílčí chyby v `errors`.

---

## Požadavky a instalace

- **Node.js** `>= 20.0.0` (ověřeno na Node 22)
- **npm**

```bash
git clone <url-repozitare>
cd cz-osint-mcp
npm install
npm run build
```

Po buildu vznikne spustitelný výstup v `dist/index.js`.

---

## Konfigurace prostředí (`.env`)

Zkopírujte `.env.example` jako `.env` (nebo proměnné předejte přímo v konfiguraci MCP klienta):

| Proměnná | Výchozí hodnota | Popis |
| :--- | :--- | :--- |
| `SEARCH_API_KEY` | *(prázdné)* | Volitelný API klíč pro [Serper.dev](https://serper.dev) nebo [Tavily](https://tavily.com) pro automatické hledání domény a modul reputace |
| `SEARCH_PROVIDER` | `serper` | Poskytovatel vyhledávání: `serper` nebo `tavily` (klíče začínající `tvly-` automaticky přepnou na Tavily) |
| `HTTP_TIMEOUT_MS` | `10000` | Timeout pro HTTP požadavky v milisekundách |
| `CACHE_TTL_SECONDS` | `1800` | Doba platnosti in-memory TTL cache v sekundách (šetří API kredity i opakované dotazy) |

---

## Napojení na MCP klienty

Server komunikuje přes standardní `stdio` transport (stdout je vyhrazen výhradně pro MCP JSON-RPC zprávy, veškerá diagnostika jde na `stderr`).

### Claude Desktop

Upravte konfigurační soubor Claude Desktop (`~/Library/Application Support/Claude/claude_desktop_config.json` na macOS nebo `%APPDATA%\Claude\claude_desktop_config.json` na Windows):

```json
{
  "mcpServers": {
    "cz-osint-mcp": {
      "command": "node",
      "args": ["/absolutni/cesta/k/cz-osint-mcp/dist/index.js"],
      "env": {
        "SEARCH_API_KEY": "vas-serper-nebo-tavily-klic",
        "SEARCH_PROVIDER": "serper",
        "HTTP_TIMEOUT_MS": "10000",
        "CACHE_TTL_SECONDS": "1800"
      }
    }
  }
}
```

### Cursor

Přidejte konfiguraci do `.cursor/mcp.json` v projektu nebo globálně v `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "cz-osint-mcp": {
      "command": "node",
      "args": ["/absolutni/cesta/k/cz-osint-mcp/dist/index.js"],
      "env": {
        "SEARCH_API_KEY": "vas-serper-nebo-tavily-klic",
        "SEARCH_PROVIDER": "serper"
      }
    }
  }
}
```

---

## Vývoj a testování

```bash
# Kontrola TypeScript typů bez generování výstupu
npm run typecheck

# Kompilace do dist/
npm run build

# Spuštění unit testů všech modulů (mockovaný fetch, bez nutnosti sítě)
npm test

# Manuální integrační test nad reálným IČO (výchozí 27082440 - Alza.cz a.s.)
npm run test:manual -- 27082440

# Spuštění MCP serveru přímo přes stdio
npm start
```

---

## Struktura projektu

```text
cz-osint-mcp/
├── ARCHITECTURE_AND_PLAN.md
├── package.json
├── tsconfig.json
├── .env.example
├── README.md
├── src/
│   ├── index.ts                  # Entry point MCP serveru (5 nástrojů přes stdio)
│   ├── types.ts                  # Sdílené TypeScript kontrakty
│   ├── utils/
│   │   ├── cache.ts              # In-memory TTL cache
│   │   ├── http.ts               # Fetch wrapper s timeoutem, retry a normalizací IČO
│   │   └── search.ts             # Serper.dev / Tavily vyhledávací klient
│   └── tools/
│       ├── ares.ts               # ARES REST API & vazby statutárních orgánů
│       ├── financeAndDebt.ts     # ISIR insolvence (SOAP) & ADIS DPH (SOAP)
│       ├── webAudit.ts           # Audit webu, SSL, tech stacku a kontaktů
│       └── reputation.ts         # Reputace, recenze a rizikové zmínky
└── tests/
    ├── ares.test.ts
    ├── financeAndDebt.test.ts
    ├── webAudit.test.ts
    ├── reputation.test.ts
    └── manual-test.ts            # End-to-end ověření nad reálným IČO
```
