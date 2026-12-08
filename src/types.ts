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

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface FullDueDiligenceReport {
  query: {
    ico: string;
    companyName?: string;
    domain?: string;
  };
  generatedAt: string;
  registry: CompanyRegistryData | null;
  financialRisks: FinancialRiskData | null;
  webPresence: WebPresenceData | null;
  reputation: ReputationData | null;
  summaryRiskFlags: string[];
  errors: Array<{
    module: string;
    message: string;
  }>;
}
