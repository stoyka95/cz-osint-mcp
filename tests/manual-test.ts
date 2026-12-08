import dotenv from 'dotenv';
dotenv.config({ quiet: true });

import { fetchAresData } from '../src/tools/ares.js';
import { checkPersonInsolvency, fetchFinancialRisks } from '../src/tools/financeAndDebt.js';
import { searchReputation } from '../src/tools/reputation.js';
import { auditCompanyWeb } from '../src/tools/webAudit.js';

async function runManualTest(): Promise<void> {
  const ico = process.argv[2] ?? '27082440';
  const knownDomain = process.argv[3];

  console.log(`\n=== CZ-OSINT-MCP Manual Test (IČO: ${ico}) ===\n`);

  const registry = await fetchAresData(ico);
  console.log('[1] ARES & Veřejný rejstřík:');
  console.log(
    JSON.stringify(
      {
        ico: registry.ico,
        dic: registry.dic,
        name: registry.name,
        legalForm: registry.legalForm,
        address: registry.address,
        foundedDate: registry.foundedDate,
        isActive: registry.isActive,
        naceCount: registry.naceActivities.length,
        statutoryBodyCount: registry.statutoryBody.length,
        statutoryBodySample: registry.statutoryBody.slice(0, 3).map((p) => ({
          name: p.name,
          role: p.role,
          otherCompaniesCount: p.otherCompanies?.length ?? 0,
        })),
      },
      null,
      2
    )
  );

  const personNames = registry.statutoryBody.map((p) => p.name);

  const [financeRes, webRes, repRes] = await Promise.allSettled([
    fetchFinancialRisks(registry.ico, registry.dic, registry.statutoryBody),
    auditCompanyWeb(registry.name, knownDomain),
    searchReputation(registry.name, registry.ico, personNames),
  ]);

  if (registry.statutoryBody.length > 0) {
    await Promise.allSettled(
      registry.statutoryBody.slice(0, 5).map(async (person) => {
        const res = await checkPersonInsolvency(person);
        person.insolvencyStatus = res.status;
      })
    );
  }

  console.log('\n[2] Finance, ISIR & ADIS DPH:');
  if (financeRes.status === 'fulfilled') {
    console.log(JSON.stringify(financeRes.value, null, 2));
  } else {
    console.error('Chyba modulu financeAndDebt:', financeRes.reason);
    process.exitCode = 1;
  }

  console.log('\n[3] Web & Tech Stack Audit:');
  if (webRes.status === 'fulfilled') {
    console.log(JSON.stringify(webRes.value, null, 2));
  } else {
    console.error('Chyba modulu webAudit:', webRes.reason);
    process.exitCode = 1;
  }

  console.log('\n[4] Reputace & OSINT:');
  if (repRes.status === 'fulfilled') {
    console.log(JSON.stringify(repRes.value, null, 2));
  } else {
    console.error('Chyba modulu reputation:', repRes.reason);
    process.exitCode = 1;
  }

  console.log('\n[5] Statutární orgán po ISIR kontrole:');
  console.log(
    JSON.stringify(
      registry.statutoryBody.map((p) => ({
        name: p.name,
        role: p.role,
        insolvencyStatus: p.insolvencyStatus,
      })),
      null,
      2
    )
  );

  console.log('\n=== Manual Test Dokončen ===\n');
}

runManualTest().catch((error) => {
  console.error('Fatální chyba manuálního testu:', error);
  process.exit(1);
});
