# ARCHITEKTURA A MULTI-AGENTNÍ PLÁN VÝVOJE: CZ-OSINT-MCP

## 1. Přehled projektu
**Název:** `cz-osint-mcp`  
**Cíl:** Vytvořit produkční MCP (Model Context Protocol) server v TypeScriptu (Node.js), který na základě IČO nebo názvu firmy provede hloubkovou prověrku (Due Diligence & OSINT) napříč českými státními rejstříky i otevřeným internetem.  
**Výstup:** Strukturovaná data pro LLM, ze kterých dokáže sestavit rizikový profil firmy, majitelů, jejich dluhů, digitální stopy a reputace.

---

## 2. Multi-Agentní Strategie (Orchestrace modelů)

Tento dokument slouží jako **Master Blueprint**. Vývoj probíhá v režimu **Architect -> Sub-Agents**:

1. **Hlavní Agent (Architect / Orchestrator – drahý, uvažovací model):**
   * Inicializuje repozitář, definuje sdílené TypeScript typy (`src/types.ts`) a MCP rozhraní.
   * Rozděluje práci na izolované moduly (viz Fáze 1–4).
   * Deleguje implementaci jednotlivých modulů na levnější sub-agenty (Workers).
   * Provádí finální integraci, kontrolu typů (`tsc --noEmit`) a end-to-end testování.
2. **Sub-Agenti (Workers – rychlé, levné modely):**
   * Pracují **pouze** nad zadaným souborem a striktně dodržují rozhraní definovaná v `src/types.ts`.
   * Nesmí měnit architekturu ani sdílené typy.
   * Každý worker dodá kód + jednoduchý unit/integrační test pro svůj modul.

---

## 3. Tech Stack & Adresářová struktura

* **Runtime:** Node.js (v20+), TypeScript (ES2022, ESM)
* **MCP SDK:** `@modelcontextprotocol/sdk`
* **Validace:** `zod` (pro schémata MCP nástrojů)
* **HTTP / Scraping:** nativní `fetch`, `cheerio` (parsování HTML), `fast-xml-parser` (pro ISIR/ARES XML)
* **Externí API:**
  * ARES REST API (zdarma, bez klíče)
  * ISIR – Insolvenční rejstřík (zdarma)
  * ADIS – Registr plátců DPH (zdarma SOAP/REST)
  * Serper.dev nebo Tavily API (vyhledávání na webu – přes `process.env.SEARCH_API_KEY`)

```text
cz-osint-mcp/
├── package.json
├── tsconfig.json
├── .env.example
├── src/
│   ├── index.ts                  # Entry point MCP serveru (registrace tools)
│   ├── types.ts                  # Sdílené TS kontrakty (vytváří Architect)
│   ├── utils/
│   │   ├── http.ts               # Fetch wrapper s timeoutem, retry a User-Agentem
│   │   └── cache.ts              # Jednoduchá in-memory TTL cache (šetří API kredity)
│   └── tools/
│       ├── ares.ts               # [Worker 1] Základní data, jednatelé, vazby
│       ├── financeAndDebt.ts     # [Worker 2] ISIR insolvence, DPH nespolehlivost, účty
│       ├── webAudit.ts           # [Worker 3] Nalezení webu, tech stack, SSL, kontakty
│       └── reputation.ts         # [Worker 4] Google/Firmy recenze, kauzy, spolupráce
└── tests/
    └── manual-test.ts            # Skript pro rychlé otestování všech modulů nad reálným IČO
```

---

## 4. Kontrakty a Datové Modely (`src/types.ts`)
*Instrukce pro Architecta: Vytvoř tento soubor jako první. Sub-agenti se jím musí bezpodmínečně řídit.*

```typescript
export interface PersonInfo {
  name: string;
  role: string;
  birthDate?: string;
  address?: string;
  otherCompanies?: Array<{ ico: string; name: string; role: string }>;
  insolvencyStatus: 'CLEAN' | 'ACTIVE_INSOLVENCY' | 'HISTORICAL_INSOLVENCY' | 'UNKNOWN';
}

export interface CompanyRegistryData {
  ico: string;
  dic?: string;
  name: string;
  legalForm: string;
  address: string;
  foundedDate: string;
  isActive: boolean;
  naceActivities: string[];
  statutoryBody: PersonInfo[];
}

export interface FinancialRiskData {
  vatPayer: boolean;
  unreliableVatPayer: boolean | null;
  bankAccounts: string[];
  insolvencyRecords: Array<{
    spisovaZnacka: string;
    status: string;
    url: string;
  }>;
  riskFlags: string[];
}

export interface WebPresenceData {
  domain?: string;
  isReachable: boolean;
  hasSsl: boolean;
  detectedTechStack: string[]; // např. WordPress, Shoptet, React, GTM
  extractedEmails: string[];
  extractedPhones: string[];
  socialLinks: string[];
  lastUpdatedHint?: string;
}

export interface ReputationData {
  reviewsSummary: string[];
  mentionsAndCollaborations: Array<{
    title: string;
    url: string;
    snippet: string;
  }>;
  negativeFlags: string[]; // klíčová slova: podvod, dluhy, exekuce, nespokojenost
}
```

---

## 5. Zadání pro Sub-Agenty (Task Prompts)

*Instrukce pro Architecta: Spusť tyto 4 úkoly paralelně pomocí sub-agentů (levnějších modelů).*

### Úkol pro Worker 1: Modul ARES & Vazby osob (`src/tools/ares.ts`)
* **Cíl:** Implementovat funkci `fetchAresData(ico: string): Promise<CompanyRegistryData>`.
* **Specifikace:**
  * Použij oficiální ARES API: `https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/${ico}`.
  * Vytáhni základní údaje, NACE kódy a statutární orgán (jednatelé/členové představenstva).
  * Bonus (vazby): Pro každého jednatele zkus dotázat ARES vyhledávací endpoint (`POST https://ares.gov.cz/ekonomicke-subjekty-v-be/rest/ekonomicke-subjekty/vyhledat`), zda nefiguruje v jiných firmách.
  * Ošetři stav `404` (neexistující IČO) čistou chybovou hláškou.

### Úkol pro Worker 2: Modul Finance, DPH a Insolvence (`src/tools/financeAndDebt.ts`)
* **Cíl:** Implementovat funkci `fetchFinancialRisks(ico: string, dic?: string, persons?: PersonInfo[]): Promise<FinancialRiskData>`.
* **Specifikace:**
  * **Insolvence (ISIR):** Dotaz na veřejné vyhledávání ISIR (nebo přes ARES sub-registr `isir`, který vrací stav insolvence přímo v JSONu ARESu na endpointu `/ekonomicke-subjekty-isir/${ico}`). Zkontroluj i jména jednatelů, pokud to API umožňuje.
  * **Registr DPH (ADIS):** Pokud je k dispozici DIČ, ověř stav nespolehlivého plátce a zveřejněné bankovní účty (přes REST/SOAP službu Ministerstva financí nebo ARES `dph` registr).
  * Naplň pole `riskFlags` čitelnými varováními (např. `"Nespolehlivý plátce DPH"`, `"Firma nemá zveřejněný bankovní účet"`, `"Aktivní insolvenční řízení"`).

### Úkol pro Worker 3: Modul Web & Tech Stack Audit (`src/tools/webAudit.ts`)
* **Cíl:** Implementovat funkci `auditCompanyWeb(companyName: string, knownDomain?: string): Promise<WebPresenceData>`.
* **Specifikace:**
  * Pokud `knownDomain` chybí, použij `SEARCH_API_KEY` (Serper/Tavily) k nalezení oficiálního webu firmy podle názvu.
  * Stáhni HTML hlavní stránky přes `utils/http.ts`.
  * Pomocí `cheerio` a regexů vytáhni:
    * E-maily, telefonní čísla, odkazy na LinkedIn/FB/IG.
    * Detekci technologií z HTML/hlaviček (`wp-content` -> WordPress, `shoptet` -> Shoptet, `gtag`/`gtm.js` -> Google Tag Manager, `_next` -> Next.js).
    * Rok z patičky (např. `© 2019` jako indikátor zastaralého webu).

### Úkol pro Worker 4: Modul Reputace, Recenze a Internetová Stopa (`src/tools/reputation.ts`)
* **Cíl:** Implementovat funkci `searchReputation(companyName: string, ico: string, personNames: string[]): Promise<ReputationData>`.
* **Specifikace:**
  * Využij vyhledávací API (`SEARCH_API_KEY`) pro 3 cílené dotazy:
    1. `"${companyName}" recenze OR zkušenosti OR hodnocení` (zachytí Google, Firmy.cz, Heureku, Atmoskop).
    2. `"${companyName}" OR "${ico}" dluhy OR exekuce OR podvod OR insolvence` (zachytí kauzy a dlužníky).
    3. `"${companyName}" reference OR spolupráce OR případová studie` (zachytí klienty a partnery).
  * Parsuj výsledky (titulek, URL, snippet) a pokud snippet obsahuje riziková slova, přidej shrnutí do `negativeFlags`.

---

## 6. Krok za krokem pro spuštění (Workflow)

1. **Krok 1 (Architect):** Inicializuj projekt (`npm init -y`), nainstaluj závislosti (`@modelcontextprotocol/sdk`, `zod`, `cheerio`, `dotenv`, `typescript`, `@types/node`, `tsx`), vytvoř `tsconfig.json`, `src/types.ts`, `src/utils/http.ts` a `src/utils/cache.ts`.
2. **Krok 2 (Paralelní Sub-Agenti):** Spusť Workery 1, 2, 3 a 4 najednou podle sekce 5.
3. **Krok 3 (Architect – Integrace):** Propoj všechny 4 moduly do `src/index.ts` jako samostatné MCP nástroje (`check_company_registry`, `check_financial_risks`, `audit_company_web`, `search_company_reputation`) + jeden souhrnný nástroj `full_company_due_diligence`, který spustí všechny 4 paralelně (`Promise.allSettled`) a vrátí kompletní report.
4. **Krok 4 (Architect – Verifikace):** Spusť `tests/manual-test.ts` na reálném IČO (např. IČO známé české firmy) a ověř, že žádný modul nepadá na neošetřených výjimkách a že MCP server čistě komunikuje přes `stdio`.