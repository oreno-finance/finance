/** Supported Finance routes. Fresh loads always start on Home. */
export const FINANCE_VIEWS = ['home', 'import', 'manage', 'summary', 'analysis', 'subscriptions', 'reports', 'rules', 'assets', 'future', 'settings'] as const;
export type FinanceView = (typeof FINANCE_VIEWS)[number];
