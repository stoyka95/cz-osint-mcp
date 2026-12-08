#!/usr/bin/env node
import dotenv from 'dotenv';
dotenv.config({ quiet: true });

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { fetchAresData, searchAresByName } from './tools/ares.js';
import { checkPersonInsolvency, fetchFinancialRisks } from './tools/financeAndDebt.js';
import { searchReputation } from './tools/reputation.js';
import { auditCompanyWeb } from './tools/webAudit.js';
import type {
  CompanyRegistryData,
  FinancialRiskData,
  FullDueDiligenceReport,
  PersonInfo,
  ReputationData,
  WebPresenceData,
} from './types.js';
import { normalizeIco } from './utils/http.js';

function formatToolSuccess(data: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function formatToolError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ error: message }, null, 2),
      },
    ],
    isError: true,
  };
}

async function resolveIcoFromInput(ico?: string, companyName?: string): Promise<string> {
  if (typeof ico === 'string' && ico.trim().length > 0) {
    return normalizeIco(ico);
  }

  if (typeof companyName === 'string' && companyName.trim().length > 0) {
    const matches = await searchAresByName(companyName.trim(), 5);
    const firstValid = matches.find((item) => item.ico.trim().length > 0);
    if (!firstValid) {
      throw new Error(`Subjekt s názvem "${companyName.trim()}" nebyl v registru ARES nalezen.`);
    }
    return normalizeIco(firstValid.ico);
  }

  throw new Error('Je nutné zadat alespoň jeden z parametrů: ico nebo companyName.');
}

function buildSummaryRiskFlags(
  registry: CompanyRegistryData | null,
  financialRisks: FinancialRiskData | null,
  webPresence: WebPresenceData | null,
  reputation: ReputationData | null
): string[] {
  const flags = new Set<string>();

  if (registry && !registry.isActive) {
    flags.add('Subjekt je v rejstříku ARES označen jako neaktivní / zaniklý');
  }

  if (financialRisks) {
    for (const flag of financialRisks.riskFlags) {
      if (flag.trim()) {
        flags.add(flag.trim());
      }
    }
  }

  if (webPresence) {
    if (webPresence.domain && !webPresence.isReachable) {
      flags.add(`Firemní web (${webPresence.domain}) není dostupný`);
    } else if (webPresence.isReachable && !webPresence.hasSsl) {
      flags.add(`Firemní web (${webPresence.domain ?? 'neznámá doména'}) nepoužívá HTTPS (chybí SSL)`);
    }

    if (webPresence.lastUpdatedHint?.startsWith('Patrně zastaralý web')) {
      flags.add(webPresence.lastUpdatedHint);
    }
  }

  if (reputation) {
    for (const flag of reputation.negativeFlags) {
      if (flag.trim()) {
        flags.add(flag.trim());
      }
    }
  }

  return Array.from(flags);
}

const server = new McpServer({
  name: 'cz-osint-mcp',
  version: '1.0.0',
});

server.registerTool(
  'check_company_registry',
  {
    title: 'ARES – Registr a statutární orgány',
    description:
      'Načte údaje o české firmě nebo podnikateli z registru ARES a Veřejného rejstříku (základní údaje, DIČ, NACE, aktivní statutární orgány a jejich vazby na další firmy). Přijímá IČO nebo název firmy.',
    inputSchema: {
      ico: z
        .string()
        .optional()
        .describe('IČO české firmy nebo OSVČ (např. "27082440"). Povinné, pokud není zadán companyName.'),
      companyName: z
        .string()
        .optional()
        .describe('Obchodní název firmy pro vyhledání v ARES, pokud není IČO známo.'),
    },
  },
  async ({ ico, companyName }) => {
    try {
      const resolvedIco = await resolveIcoFromInput(ico, companyName);
      const data = await fetchAresData(resolvedIco);
      return formatToolSuccess(data);
    } catch (error) {
      return formatToolError(error);
    }
  }
);

server.registerTool(
  'check_financial_risks',
  {
    title: 'ISIR & ADIS – Insolvence a DPH rizika',
    description:
      'Ověří finanční rizika české firmy: insolvenční rejstřík (ISIR) pro firmu i členy statutárního orgánu a spolehlivost plátce DPH + zveřejněné bankovní účty (ADIS MFČR).',
    inputSchema: {
      ico: z.string().describe('IČO české firmy (např. "27082440").'),
      dic: z
        .string()
        .optional()
        .describe('Volitelné DIČ (např. "CZ27082440"). Pokud chybí, doplní se automaticky z ARES.'),
      persons: z
        .array(
          z.object({
            name: z.string().describe('Celé jméno člena statutárního orgánu'),
            role: z.string().optional().describe('Funkce (např. Jednatel)'),
            birthDate: z.string().optional().describe('Datum narození ve formátu YYYY-MM-DD'),
          })
        )
        .optional()
        .describe('Volitelný seznam osob statutárního orgánu pro kontrolu insolvence v ISIR.'),
    },
  },
  async ({ ico, dic, persons }) => {
    try {
      const mappedPersons: PersonInfo[] | undefined = persons?.map((person) => ({
        name: person.name,
        role: person.role ?? 'Statutární orgán',
        ...(person.birthDate ? { birthDate: person.birthDate } : {}),
        insolvencyStatus: 'UNKNOWN',
      }));

      const data = await fetchFinancialRisks(ico, dic, mappedPersons);
      return formatToolSuccess(data);
    } catch (error) {
      return formatToolError(error);
    }
  }
);

server.registerTool(
  'audit_company_web',
  {
    title: 'Web & Tech Stack Audit',
    description:
      'Provede technický a OSINT audit webu firmy: dohledá doménu (nebo použije zadanou), ověří dostupnost a SSL/HTTPS, detekuje tech stack a vytáhne e-maily, telefony, sociální sítě a odhad stáří webu.',
    inputSchema: {
      companyName: z.string().describe('Obchodní název firmy.'),
      knownDomain: z
        .string()
        .optional()
        .describe('Volitelná známá doména (např. "alza.cz"), obchází nutnost vyhledávání přes SEARCH_API_KEY.'),
    },
  },
  async ({ companyName, knownDomain }) => {
    try {
      const data = await auditCompanyWeb(companyName, knownDomain);
      return formatToolSuccess(data);
    } catch (error) {
      return formatToolError(error);
    }
  }
);

server.registerTool(
  'search_company_reputation',
  {
    title: 'Reputace, recenze a internetová stopa',
    description:
      'Vyhledá veřejné recenze (Firmy.cz, Google, Heureka, Atmoskop), spolupráce/reference a rizikové zmínky (dluhy, exekuce, podvod, insolvence, kauzy) pro firmu i jednatele přes Search API.',
    inputSchema: {
      companyName: z.string().describe('Obchodní název firmy.'),
      ico: z.string().describe('IČO firmy.'),
      personNames: z
        .array(z.string())
        .optional()
        .describe('Volitelný seznam jmen jednatelů/majitelů pro kontrolu negativních zmínek.'),
    },
  },
  async ({ companyName, ico, personNames }) => {
    try {
      const data = await searchReputation(companyName, ico, personNames ?? []);
      return formatToolSuccess(data);
    } catch (error) {
      return formatToolError(error);
    }
  }
);

server.registerTool(
  'full_company_due_diligence',
  {
    title: 'Kompletní Due Diligence & OSINT prověrka',
    description:
      'Provede kompletní hloubkovou prověrku české firmy podle IČO nebo názvu: načte ARES a statutární orgány, následně paralelně prověří finance/ISIR/DPH, webový tech stack a online reputaci do jednoho souhrnného reportu.',
    inputSchema: {
      ico: z
        .string()
        .optional()
        .describe('IČO české firmy (např. "27082440"). Povinné, pokud není zadán companyName.'),
      companyName: z
        .string()
        .optional()
        .describe('Obchodní název firmy (použije se pro vyhledání IČO v ARES, pokud není IČO zadáno).'),
      knownDomain: z
        .string()
        .optional()
        .describe('Volitelná známá doména firemního webu (např. "alza.cz").'),
    },
  },
  async ({ ico, companyName, knownDomain }) => {
    try {
      const resolvedIco = await resolveIcoFromInput(ico, companyName);
      const errors: Array<{ module: string; message: string }> = [];

      let registry: CompanyRegistryData | null = null;
      try {
        const fetchedRegistry = await fetchAresData(resolvedIco);
        registry = {
          ...fetchedRegistry,
          statutoryBody: fetchedRegistry.statutoryBody.map((person) => ({ ...person })),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!companyName?.trim()) {
          throw new Error(message);
        }
        errors.push({ module: 'ares', message });
      }

      const effectiveCompanyName = registry?.name || companyName?.trim() || resolvedIco;
      const effectiveDic = registry?.dic;
      const persons = registry?.statutoryBody ?? [];
      const personNames = persons.map((person) => person.name);

      const [financeOutcome, webOutcome, reputationOutcome] = await Promise.allSettled([
        fetchFinancialRisks(resolvedIco, effectiveDic, persons),
        auditCompanyWeb(effectiveCompanyName, knownDomain),
        searchReputation(effectiveCompanyName, resolvedIco, personNames),
      ]);

      let financialRisks: FinancialRiskData | null = null;
      if (financeOutcome.status === 'fulfilled') {
        financialRisks = financeOutcome.value;
      } else {
        errors.push({
          module: 'financeAndDebt',
          message:
            financeOutcome.reason instanceof Error
              ? financeOutcome.reason.message
              : String(financeOutcome.reason),
        });
      }

      let webPresence: WebPresenceData | null = null;
      if (webOutcome.status === 'fulfilled') {
        webPresence = webOutcome.value;
      } else {
        errors.push({
          module: 'webAudit',
          message:
            webOutcome.reason instanceof Error
              ? webOutcome.reason.message
              : String(webOutcome.reason),
        });
      }

      let reputation: ReputationData | null = null;
      if (reputationOutcome.status === 'fulfilled') {
        reputation = reputationOutcome.value;
      } else {
        errors.push({
          module: 'reputation',
          message:
            reputationOutcome.reason instanceof Error
              ? reputationOutcome.reason.message
              : String(reputationOutcome.reason),
        });
      }

      if (registry && registry.statutoryBody.length > 0) {
        await Promise.allSettled(
          registry.statutoryBody.slice(0, 5).map(async (person) => {
            const personInsolvency = await checkPersonInsolvency(person);
            person.insolvencyStatus = personInsolvency.status;
          })
        );
      }

      const report: FullDueDiligenceReport = {
        query: {
          ico: resolvedIco,
          ...(companyName?.trim() ? { companyName: companyName.trim() } : {}),
          ...(knownDomain?.trim() ? { domain: knownDomain.trim() } : {}),
        },
        generatedAt: new Date().toISOString(),
        registry,
        financialRisks,
        webPresence,
        reputation,
        summaryRiskFlags: buildSummaryRiskFlags(registry, financialRisks, webPresence, reputation),
        errors,
      };

      return formatToolSuccess(report);
    } catch (error) {
      return formatToolError(error);
    }
  }
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('cz-osint-mcp server spuštěn přes stdio.');
}

main().catch((error) => {
  console.error('Fatální chyba při startu cz-osint-mcp serveru:', error);
  process.exit(1);
});
