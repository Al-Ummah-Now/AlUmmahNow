/** The settings index as the browser gets it (GET /api/settings-search): both languages, no values, only what the admin may open. */
export interface Localized {
  en: string;
  ar: string;
}

export interface IndexedSetting {
  /** The setting's anchor (`caption-budget.monthlyBudget`), its section's own anchor for the section itself */
  id: string;
  name: Localized;
  /** What it is for, before the name, when the name alone would not say */
  of?: Localized;
  /** Related words, prepared for matching (text.ts) */
  x?: string;
  query?: Record<string, string>;
}

export interface IndexedSection {
  route: string;
  anchor: string;
  query?: Record<string, string>;
  page: Localized;
  title: Localized;
  settings: IndexedSetting[];
}

export interface SettingsIndex {
  sections: IndexedSection[];
}
