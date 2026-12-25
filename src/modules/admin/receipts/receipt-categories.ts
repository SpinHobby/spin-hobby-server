// The categories a receipt can have: the lines of the CRA's form T2125, "Statement of Business or Professional Activities", for a sole
// proprietor. Line numbers and names are copied from the form itself (T2125 E (25)) and checked against guide T4002 on 2026-12-21:
//   https://www.canada.ca/en/revenue-agency/services/forms-publications/forms/t2125.html
//   https://www.canada.ca/en/revenue-agency/services/forms-publications/publications/t4002/t4002-5.html
// The CRA can change them: check again before each year's return.

/** stock: part 3D, cost of goods sold · expense: part 4 · home: part 7 · asset: Area B, claimed over years (CCA) · income: part 3 */
export type CategoryGroup = 'stock' | 'expense' | 'home' | 'asset' | 'income';

export interface ReceiptCategory {
  key: string;
  /** The line of form T2125. */
  line: string;
  /** The form's own name for the line. */
  label: string;
  /** What goes there, in the shop's words. */
  hint: string;
  group: CategoryGroup;
  /** The part of the cost that can usually be claimed, in percent (meals: 50). */
  claimPercent: number;
}

const c = (
  key: string,
  line: string,
  label: string,
  hint: string,
  group: CategoryGroup = 'expense',
  claimPercent = 100,
): ReceiptCategory => ({ key, line, label, hint, group, claimPercent });

export const CATEGORIES: readonly ReceiptCategory[] = [
  c('purchases', '8320', 'Purchases during the year', 'Figures and goods bought to sell', 'stock'),
  c(
    'subcontracts',
    '8360',
    'Subcontracts',
    'People hired (not employees) to work on goods',
    'stock',
  ),
  c(
    'other_costs',
    '8450',
    'Other costs',
    'Other costs of getting stock, such as import duty',
    'stock',
  ),
  c('advertising', '8521', 'Advertising', 'Ads, flyers, banners, business cards'),
  c('meals', '8523', 'Meals and entertainment', 'Usually only half can be claimed', 'expense', 50),
  c('insurance', '8690', 'Insurance', 'Business insurance (not the car or the home)'),
  c('interest', '8710', 'Interest and bank charges', 'Bank, card and loan charges'),
  c(
    'licences',
    '8760',
    'Business taxes, licences, and memberships',
    'Business licence, memberships',
  ),
  c('office', '8810', 'Office expenses', 'Small office items: pens, stamps, paper'),
  c('supplies', '8811', 'Office stationery and supplies', 'Things used up while running the shop'),
  c(
    'professional',
    '8860',
    'Professional fees (includes legal and accounting fees)',
    'Accountant, lawyer',
  ),
  c('management', '8871', 'Management and administration fees', 'Fees for running the business'),
  c('rent', '8910', 'Rent', 'Shop, storage or booth rent'),
  c('repairs', '8960', 'Repairs and maintenance', 'Fixing equipment or the shop'),
  c(
    'salaries',
    '9060',
    "Salaries, wages, and benefits (including employer's contributions)",
    'Pay for employees (not for the owner)',
  ),
  c('property_taxes', '9180', 'Property taxes', 'Tax on business property'),
  c('travel', '9200', 'Travel expenses', 'Flights, hotels, taxis for business trips'),
  c('utilities', '9220', 'Utilities', 'Power, heat, water, phone, internet'),
  c(
    'fuel',
    '9224',
    'Fuel costs (except for motor vehicles)',
    'Fuel that is not for a car or truck',
  ),
  c('delivery', '9275', 'Delivery, freight, and express', 'Canada Post, couriers, freight'),
  c('vehicle', '9281', 'Motor vehicle expenses (not including CCA)', 'Gas, parking, car repairs'),
  c('other', '9270', 'Other expenses', 'Software, website and anything with no line of its own'),
  c('home', '9945', 'Business-use-of-home expenses', 'The business part of home costs', 'home'),
  c(
    'equipment',
    '9936',
    'Capital cost allowance (CCA)',
    'Things that last for years: computer, camera, shelves. Claimed over several years',
    'asset',
  ),
  c('sales', '8000', 'Adjusted gross sales', 'Money received for goods sold', 'income'),
  c('other_income', '8230', 'Other income', 'Money received that is not a sale', 'income'),
];

const BY_KEY = new Map(CATEGORIES.map((x) => [x.key, x]));
export const categoryOf = (key: string | null | undefined) =>
  key ? (BY_KEY.get(key) ?? null) : null;

export const PAYMENT_METHODS = [
  { key: 'cash', label: 'Cash' },
  { key: 'debit', label: 'Debit card' },
  { key: 'credit', label: 'Credit card' },
  { key: 'etransfer', label: 'e-Transfer' },
  { key: 'paypal', label: 'PayPal' },
  { key: 'cheque', label: 'Cheque' },
  { key: 'bank', label: 'Bank payment' },
  { key: 'other', label: 'Other' },
] as const;
export const DOC_TYPES = [
  { key: 'receipt', label: 'Receipt' },
  { key: 'invoice', label: 'Invoice' },
  { key: 'etransfer', label: 'e-Transfer' },
  { key: 'statement', label: 'Statement' },
  { key: 'other', label: 'Other' },
] as const;
export const isPaymentMethod = (v: unknown): v is string =>
  PAYMENT_METHODS.some((m) => m.key === v);
export const isDocType = (v: unknown): v is string => DOC_TYPES.some((m) => m.key === v);
