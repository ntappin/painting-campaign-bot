// Read-only Google Sheets access through the service account.
// Members share their sheet (Viewer) with the service account's email.
import { readFileSync } from 'node:fs';
import { google, type sheets_v4 } from 'googleapis';

export interface SheetReader {
  /** Tab names in the spreadsheet, in order. */
  listTabs(spreadsheetId: string): Promise<string[]>;
  /** All cells of one tab as displayed text, row 1 first. */
  readTab(spreadsheetId: string, tab: string): Promise<string[][]>;
}

/** The service account email members must share their sheet with. */
export function serviceAccountEmail(keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? './service-account.json'): string {
  try {
    return JSON.parse(readFileSync(keyFile, 'utf8')).client_email ?? '(service account not set up)';
  } catch {
    return '(service account not set up)';
  }
}

/** Quotes a tab name for A1 notation: My Tab -> 'My Tab'. */
export function quoteTab(tab: string): string {
  return `'${tab.replace(/'/g, "''")}'`;
}

export function googleSheetReader(keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? './service-account.json'): SheetReader {
  let api: sheets_v4.Sheets | undefined;
  const sheets = () =>
    (api ??= google.sheets({
      version: 'v4',
      auth: new google.auth.GoogleAuth({
        keyFile,
        scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
      }),
    }));

  return {
    async listTabs(spreadsheetId) {
      const res = await sheets().spreadsheets.get({ spreadsheetId, fields: 'sheets.properties.title' });
      return (res.data.sheets ?? []).map((s) => s.properties?.title ?? '').filter(Boolean);
    },
    async readTab(spreadsheetId, tab) {
      const res = await sheets().spreadsheets.values.get({
        spreadsheetId,
        range: quoteTab(tab),
        valueRenderOption: 'FORMATTED_VALUE',
      });
      return (res.data.values ?? []).map((row) => row.map((v) => String(v ?? '')));
    },
  };
}

/** Turns a Google API error into a sentence a member can act on. */
export function friendlySheetError(err: unknown, email = serviceAccountEmail()): string {
  const e = err as { code?: number; status?: number; message?: string };
  const code = e.code ?? e.status;
  if (code === 403) return `The bot can't open this sheet. Share it with ${email} (Viewer).`;
  if (code === 404) return "That sheet doesn't exist. Check the link.";
  if (code === 400 && /parse range/i.test(e.message ?? '')) return "That tab doesn't exist any more. Was it renamed?";
  if (code === 429) return 'Google is rate limiting us. The next sync will try again.';
  return `Google Sheets error: ${e.message ?? String(err)}`;
}
