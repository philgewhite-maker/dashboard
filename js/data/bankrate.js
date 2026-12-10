// UK Bank Rate seed data for the mortgage forecast (js/features/mortgage.js).
//
// History: every Bank Rate change since the 2018 rise, by announcement date
// (the rate takes effect that day). Checked 9 Dec 2026 against the Bank of
// England's own decision pages; 2026 was held at 3.75% at every meeting
// until the 5 Nov 2026 rise to 4%. A live refresh (refreshBankRateHistory
// in mortgage.js) can replace this from the BoE database; this list is the
// fallback when that can't be reached.
export const BANK_RATE_HISTORY = [
  { date: '2018-08-02', rate: 0.75 },
  { date: '2020-03-11', rate: 0.25 },
  { date: '2020-03-19', rate: 0.10 },
  { date: '2021-12-16', rate: 0.25 },
  { date: '2022-02-03', rate: 0.50 },
  { date: '2022-03-17', rate: 0.75 },
  { date: '2022-05-05', rate: 1.00 },
  { date: '2022-06-16', rate: 1.25 },
  { date: '2022-08-04', rate: 1.75 },
  { date: '2022-09-22', rate: 2.25 },
  { date: '2022-11-03', rate: 3.00 },
  { date: '2022-12-15', rate: 3.50 },
  { date: '2023-02-02', rate: 4.00 },
  { date: '2023-03-23', rate: 4.25 },
  { date: '2023-05-11', rate: 4.50 },
  { date: '2023-06-22', rate: 5.00 },
  { date: '2023-08-03', rate: 5.25 },
  { date: '2024-08-01', rate: 5.00 },
  { date: '2024-11-07', rate: 4.75 },
  { date: '2025-02-06', rate: 4.50 },
  { date: '2025-05-08', rate: 4.25 },
  { date: '2025-08-07', rate: 4.00 },
  { date: '2025-12-18', rate: 3.75 },
  { date: '2026-11-05', rate: 4.00 },
];

export const BANK_RATE_HISTORY_SOURCE = {
  label: 'Bank of England MPC decisions',
  url: 'https://www.bankofengland.co.uk/monetary-policy/the-interest-rate-bank-rate',
  checked: '2026-12-09',
};

// MPC announcement dates still to come. 2027 is the Bank's published list
// (news release, Sept 2026).
export const MPC_DATES = [
  '2026-12-17',
  '2027-02-04', '2027-03-18', '2027-04-29', '2027-06-17',
  '2027-07-29', '2027-09-16', '2027-11-04', '2027-12-16',
];

export const MPC_DATES_SOURCE = {
  label: 'Bank of England: MPC dates for 2027',
  url: 'https://www.bankofengland.co.uk/news/2026/september/monetary-policy-committee-dates-for-2027',
};

// Default forward path. The November 2026 Monetary Policy Report's market
// curve (15-day average to 27 Oct 2026) rises to about 4.9% by the end of
// 2027, i.e. 3-4 quarter-point rises from 4%. Rounded to four +0.25% moves
// spread evenly over the MPC dates from Dec 2026 to Dec 2027, which
// lands on the four Monetary Policy Report meetings (Feb, Apr, Jul, Nov),
// ending at 5.0%, a little above the market's 4.9%. The Bank's own survey
// of market participants (same report) is lower: 4.25% by Feb 2027.
export const DEFAULT_PROJECTION = {
  source: 'BoE Monetary Policy Report, Nov 2026: market curve ~4.9% by end-2027, rounded to 4 × +0.25%',
  url: 'https://www.bankofengland.co.uk/monetary-policy-report/2026/november-2026',
  asOf: '2026-12-09',
  moves: [
    { date: '2027-02-04', change: 0.25 },
    { date: '2027-04-29', change: 0.25 },
    { date: '2027-07-29', change: 0.25 },
    { date: '2027-11-04', change: 0.25 },
  ],
};

// Halifax Homeowner Variable Rate (what Halifax fixes revert to): 7.24%
// from 1 Feb 2026, then 7.49% from 1 Dec 2026, passing on the 5 Nov 2026
// Bank Rate rise (found by research on 2026-12-10; check the page below). Halifax passed the Dec 2025 cut on
// about six weeks later, hence the lag in mortgage.js's SVR maths.
// The earlier seed, so a mortgage still holding it untouched moves to the
// new one while a figure the user typed in is left alone.
export const HALIFAX_SVR_OLD_SEEDS = [{ pct: '7.24', asOf: '2026-09-03' }];
// A starting guess for the replacement deal (2026-12-10 research): a Bank
// Rate tracker with no early-repayment charges. The margin is a guess until
// a real quote comes in.
export const SUGGESTED_REPLACEMENT = { kind: 'tracker', marginPct: '0.90', feeGbp: '999', startDate: '2027-02-01', fixedMonths: '24' };
export const HALIFAX_SVR_DEFAULT = {
  pct: 7.49,
  asOf: '2026-12-01',
  url: 'https://www.halifax.co.uk/mortgages/existing-customers/bank-rate-changes.html',
};
