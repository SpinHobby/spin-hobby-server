import { env } from './env.js';

/** A Google Cloud service account's JSON key, on one line. Audit reads Drive as this account (read only). */
export const googleServiceAccountJson = () => env('GOOGLE_SERVICE_ACCOUNT_JSON');
/** The Drive folder Admin > Audit shows. Share it with the service account's email as Viewer. */
export const auditDriveFolderId = () => env('AUDIT_DRIVE_FOLDER_ID');
/** The private Drive folder the shop's receipts are in (Admin > Audit > Receipts). Shared with the same account, as Viewer. */
export const receiptsDriveFolderId = () => {
  // the whole address of the folder works too, as Google's "Copy link" gives it
  const value = env('RECEIPTS_DRIVE_FOLDER_ID')?.trim();
  return /\/folders\/([\w-]+)/.exec(value ?? '')?.[1] ?? value?.replace(/[?#].*$/, '');
};
