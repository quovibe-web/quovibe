import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import Decimal from 'decimal.js';
import { applyBootstrap } from '../../db/apply-bootstrap';
import {
  getSecurityPerformanceList,
  getStatementOfAssets,
  getPortfolioCalc,
  getChartData,
  type SecurityPerfResult,
} from '../performance.service';
import { CostMethod } from '@quovibe/shared';

// ─── Internal SECURITY_TRANSFER must be chronologically neutral ──────────────
//
// Scenario (one EUR security, two securities accounts sharing one deposit):
//   2024-01-10  BUY 10 @ €10 in A                    combined holdings 10
//   2024-05-05  SECURITY_TRANSFER 4 shares A → B     combined holdings 10
//   2024-06-10  BUY 2 @ €14 in B                     combined holdings 12
//
// Prices move between acquisition and period start, and on the transfer day
// itself, so a transfer that is not neutral (wrong holdings, unbalanced
// cashflows, split realized/unrealized) shows up as a numeric difference.
//
// Oracle: the same trades WITHOUT the transfer (all lots stay in A). At the
// combined (all-accounts) scope an internal transfer moves nothing in or out
// of the security, so every performance figure must equal the oracle's.

const PRICES: Array<[string, number]> = [
  ['2024-01-10', 10],
  ['2024-03-01', 12],
  ['2024-05-04', 12],
  ['2024-05-05', 13],
  ['2024-06-10', 14],
  ['2024-06-30', 15],
];

const PERIOD_END = '2024-06-30';
// Period starts: before acquisition, between acquisition and transfer,
// on the transfer day, the day after the transfer.
const PERIOD_STARTS = ['2024-01-01', '2024-03-01', '2024-05-05', '2024-05-06'];

let xmlid = 100;

function insertXact(
  db: Database.Database,
  row: {
    uuid: string;
    type: string;
    date: string;
    amountEur: number;
    shares: number;
    account: string;
    acctype: 'portfolio' | 'account';
  },
): void {
  xmlid++;
  db.prepare(
    `INSERT INTO xact (uuid, type, date, currency, amount, shares, security, account, acctype, updatedAt, _xmlid, _order)
     VALUES (?, ?, ?, 'EUR', ?, ?, 'sec', ?, ?, ?, ?, ?)`,
  ).run(
    row.uuid,
    row.type,
    row.date,
    Math.round(row.amountEur * 100),
    Math.round(row.shares * 1e8),
    row.account,
    row.acctype,
    row.date,
    xmlid,
    xmlid,
  );
}

/** €1,000 deposited before any trade, so the portfolio's cash never goes negative. */
function insertDeposit(db: Database.Database): void {
  xmlid++;
  db.prepare(
    `INSERT INTO xact (uuid, type, date, currency, amount, shares, security, account, acctype, updatedAt, _xmlid, _order)
     VALUES ('dep1', 'DEPOSIT', '2023-12-01', 'EUR', 100000, 0, NULL, 'dep', 'account', '2023-12-01', ?, ?)`,
  ).run(xmlid, xmlid);
}

function insertBuy(
  db: Database.Database,
  uuid: string,
  date: string,
  shares: number,
  amountEur: number,
  portfolio: string,
): void {
  insertXact(db, { uuid, type: 'BUY', date, amountEur, shares, account: portfolio, acctype: 'portfolio' });
  insertXact(db, { uuid: `${uuid}c`, type: 'BUY', date, amountEur, shares: 0, account: 'dep', acctype: 'account' });
  db.prepare(
    `INSERT INTO xact_cross_entry (from_xact, from_acc, to_xact, to_acc, type)
     VALUES (?, ?, ?, 'dep', 'buysell')`,
  ).run(uuid, portfolio, `${uuid}c`);
}

function buildDb(withTransfer: boolean): Database.Database {
  const db = new Database(':memory:');
  applyBootstrap(db);
  db.prepare(`INSERT OR IGNORE INTO vf_portfolio_meta (key, value) VALUES ('baseCurrency', 'EUR')`).run();
  db.prepare(
    `INSERT INTO account (uuid, name, type, currency, isRetired, updatedAt, _xmlid, _order)
     VALUES ('dep','Cash EUR','account','EUR',0,'2024-01-01',1,0)`,
  ).run();
  db.prepare(
    `INSERT INTO account (uuid, name, type, currency, isRetired, referenceAccount, updatedAt, _xmlid, _order)
     VALUES ('sa','Broker A','portfolio',NULL,0,'dep','2024-01-01',2,1)`,
  ).run();
  db.prepare(
    `INSERT INTO account (uuid, name, type, currency, isRetired, referenceAccount, updatedAt, _xmlid, _order)
     VALUES ('sb','Broker B','portfolio',NULL,0,'dep','2024-01-01',3,2)`,
  ).run();
  db.prepare(
    `INSERT INTO security (uuid, name, currency, isRetired, updatedAt)
     VALUES ('sec','Test Security','EUR',0,'2024-01-01')`,
  ).run();
  for (const [date, price] of PRICES) {
    db.prepare(`INSERT INTO price (security, tstamp, value) VALUES ('sec', ?, ?)`).run(
      date,
      Math.round(price * 1e8),
    );
  }
  // Latest quote equals the last close, so it changes no market value; it
  // feeds the open-position PnL (which values held shares at the latest quote).
  db.prepare(`INSERT INTO latest_price (security, value, tstamp) VALUES ('sec', ?, ?)`).run(
    Math.round(PRICES[PRICES.length - 1][1] * 1e8),
    PRICES[PRICES.length - 1][0],
  );
  insertDeposit(db);

  insertBuy(db, 'b1', '2024-01-10', 10, 100, 'sa');
  if (withTransfer) {
    insertXact(db, { uuid: 'tout', type: 'TRANSFER_OUT', date: '2024-05-05', amountEur: 0, shares: 4, account: 'sa', acctype: 'portfolio' });
    insertXact(db, { uuid: 'tin', type: 'TRANSFER_IN', date: '2024-05-05', amountEur: 0, shares: 4, account: 'sb', acctype: 'portfolio' });
    db.prepare(
      `INSERT INTO xact_cross_entry (from_xact, from_acc, to_xact, to_acc, type)
       VALUES ('tout','sa','tin','sb','portfolio-transfer')`,
    ).run();
  }
  insertBuy(db, 'b2', '2024-06-10', 2, 28, withTransfer ? 'sb' : 'sa');
  return db;
}

function insertTransfer(
  db: Database.Database,
  id: string,
  date: string,
  shares: number,
  from: string,
  to: string,
): void {
  insertXact(db, { uuid: `${id}o`, type: 'TRANSFER_OUT', date, amountEur: 0, shares, account: from, acctype: 'portfolio' });
  insertXact(db, { uuid: `${id}i`, type: 'TRANSFER_IN', date, amountEur: 0, shares, account: to, acctype: 'portfolio' });
  db.prepare(
    `INSERT INTO xact_cross_entry (from_xact, from_acc, to_xact, to_acc, type)
     VALUES (?, ?, ?, ?, 'portfolio-transfer')`,
  ).run(`${id}o`, from, `${id}i`, to);
}

/**
 * Multiple transfers, a destination account with its own earlier lot, and a
 * sale after the transfers:
 *   2024-01-10  BUY 10 @ €10 in A
 *   2024-03-15  BUY 3 @ €12 in B          (destination already holds a lot)
 *   2024-05-05  TRANSFER 4 A → B
 *   2024-06-10  BUY 2 @ €14 in B
 *   2024-06-15  TRANSFER 3 B → A          (transfer back)
 *   2024-06-20  SELL 5 @ €14.50 from A    combined holdings 10
 * Oracle: same BUY/SELL dates and amounts, all in A, no transfers.
 */
function buildMultiTransferDb(withTransfer: boolean): Database.Database {
  const db = buildDb(false);
  // Rebuild trade rows: start from an empty ledger for this variant.
  db.prepare(`DELETE FROM xact_cross_entry`).run();
  db.prepare(`DELETE FROM xact`).run();
  insertDeposit(db);
  insertBuy(db, 'm1', '2024-01-10', 10, 100, 'sa');
  insertBuy(db, 'm2', '2024-03-15', 3, 36, withTransfer ? 'sb' : 'sa');
  if (withTransfer) insertTransfer(db, 'mt1', '2024-05-05', 4, 'sa', 'sb');
  insertBuy(db, 'm3', '2024-06-10', 2, 28, withTransfer ? 'sb' : 'sa');
  if (withTransfer) insertTransfer(db, 'mt2', '2024-06-15', 3, 'sb', 'sa');
  const sellAcc = 'sa';
  insertXact(db, { uuid: 'ms', type: 'SELL', date: '2024-06-20', amountEur: 72.5, shares: 5, account: sellAcc, acctype: 'portfolio' });
  insertXact(db, { uuid: 'msc', type: 'SELL', date: '2024-06-20', amountEur: 72.5, shares: 0, account: 'dep', acctype: 'account' });
  db.prepare(
    `INSERT INTO xact_cross_entry (from_xact, from_acc, to_xact, to_acc, type)
     VALUES ('ms', ?, 'msc', 'dep', 'buysell')`,
  ).run(sellAcc);
  return db;
}

function perfFor(
  db: Database.Database,
  start: string,
  costMethod: CostMethod = CostMethod.MOVING_AVERAGE,
): SecurityPerfResult {
  const results = getSecurityPerformanceList(db, { start, end: PERIOD_END }, costMethod, true);
  const sec = results.find((r) => r.securityId === 'sec');
  if (!sec) throw new Error('security missing from performance list');
  return sec;
}

function num(v: string | null): number {
  return v == null ? Number.NaN : new Decimal(v).toNumber();
}

describe('SECURITY_TRANSFER — combined scope is chronologically neutral', () => {
  const withTransfer = buildDb(true);
  const oracle = buildDb(false);

  it.each(PERIOD_STARTS)('end market value is €180 (12 × €15) for period starting %s', (start) => {
    const sec = perfFor(withTransfer, start);
    expect(num(sec.shares)).toBeCloseTo(12, 8);
    expect(num(sec.mve)).toBeCloseTo(180, 6);
    expect(num(sec.marketValueBase)).toBeCloseTo(180, 6);
  });

  it('performance end market value agrees with the statement of assets', () => {
    const statement = getStatementOfAssets(withTransfer, PERIOD_END);
    const stmtEntry = statement.securities.find((s) => s.securityId === 'sec');
    expect(stmtEntry).toBeDefined();
    for (const start of PERIOD_STARTS) {
      expect(num(perfFor(withTransfer, start).mve)).toBeCloseTo(num(stmtEntry!.marketValue), 6);
    }
  });

  it.each(PERIOD_STARTS)('start market value excludes nothing and double-counts nothing (period %s)', (start) => {
    expect(num(perfFor(withTransfer, start).mvb)).toBeCloseTo(num(perfFor(oracle, start).mvb), 6);
  });

  it.each(PERIOD_STARTS)('TTWROR and IRR equal the no-transfer oracle (period %s)', (start) => {
    const t = perfFor(withTransfer, start);
    const o = perfFor(oracle, start);
    expect(num(t.ttwror)).toBeCloseTo(num(o.ttwror), 10);
    expect(num(t.ttwrorPa)).toBeCloseTo(num(o.ttwrorPa), 10);
    expect(t.irr).not.toBeNull();
    expect(num(t.irr)).toBeCloseTo(num(o.irr), 8);
  });

  it.each(PERIOD_STARTS)('realized / unrealized gains equal the no-transfer oracle (period %s)', (start) => {
    for (const method of [CostMethod.MOVING_AVERAGE, CostMethod.FIFO]) {
      const t = perfFor(withTransfer, start, method);
      const o = perfFor(oracle, start, method);
      expect(num(t.realizedGain)).toBeCloseTo(num(o.realizedGain), 6);
      expect(num(t.unrealizedGain)).toBeCloseTo(num(o.unrealizedGain), 6);
      expect(num(t.purchaseValue)).toBeCloseTo(num(o.purchaseValue), 6);
    }
  });

  it('TTWROR over the transfer day reflects the full €12 → €13 price move', () => {
    // 2024-05-04 → 2024-05-05: 10 shares, price 12 → 13, no external flow.
    const sec = perfFor(withTransfer, '2024-05-04');
    // Whole period 05-04 → 06-30 with oracle-equivalent holdings:
    //   05-05: 130/120; 06-10: (12×14)/(10×13 + 28) = 168/158; 06-30: 180/168
    const expected = new Decimal(130).div(120)
      .times(new Decimal(168).div(158))
      .times(new Decimal(180).div(168))
      .minus(1);
    expect(num(sec.ttwror)).toBeCloseTo(expected.toNumber(), 10);
  });
});

describe('SECURITY_TRANSFER — constant price, zero fees (issue fixture)', () => {
  // BUY 10 in A, transfer 4 A→B, BUY 2 in B, price fixed at €10.
  function buildConstantPriceDb(): Database.Database {
    const db = buildDb(true);
    db.prepare(`UPDATE price SET value = ?`).run(10 * 1e8);
    db.prepare(`UPDATE latest_price SET value = ?`).run(10 * 1e8);
    db.prepare(`UPDATE xact SET amount = ? WHERE uuid IN ('b2','b2c')`).run(2000);
    return db;
  }
  const db = buildConstantPriceDb();

  it.each(PERIOD_STARTS)('MVE €120, TTWROR 0, IRR 0 for period starting %s', (start) => {
    const sec = perfFor(db, start);
    expect(num(sec.mve)).toBeCloseTo(120, 6);
    expect(num(sec.ttwror)).toBeCloseTo(0, 10);
    expect(num(sec.irr)).toBeCloseTo(0, 8);
  });
});

describe('SECURITY_TRANSFER — multiple transfers, existing destination lot, later sale', () => {
  const withTransfer = buildMultiTransferDb(true);
  const oracle = buildMultiTransferDb(false);

  it.each(PERIOD_STARTS)('end holdings 10 and MVE €150 for period starting %s', (start) => {
    const sec = perfFor(withTransfer, start);
    expect(num(sec.shares)).toBeCloseTo(10, 8);
    expect(num(sec.mve)).toBeCloseTo(150, 6);
  });

  it.each(PERIOD_STARTS)('every performance figure equals the no-transfer oracle (period %s)', (start) => {
    for (const method of [CostMethod.MOVING_AVERAGE, CostMethod.FIFO]) {
      const t = perfFor(withTransfer, start, method);
      const o = perfFor(oracle, start, method);
      expect(num(t.mvb)).toBeCloseTo(num(o.mvb), 6);
      expect(num(t.mve)).toBeCloseTo(num(o.mve), 6);
      expect(num(t.ttwror)).toBeCloseTo(num(o.ttwror), 10);
      expect(num(t.irr)).toBeCloseTo(num(o.irr), 8);
      expect(num(t.realizedGain)).toBeCloseTo(num(o.realizedGain), 6);
      expect(num(t.unrealizedGain)).toBeCloseTo(num(o.unrealizedGain), 6);
      expect(num(t.purchaseValue)).toBeCloseTo(num(o.purchaseValue), 6);
    }
  });
});

describe('SECURITY_TRANSFER — portfolio-level figures equal the no-transfer oracle', () => {
  const variants: Array<[string, Database.Database, Database.Database]> = [
    ['single transfer', buildDb(true), buildDb(false)],
    ['multiple transfers', buildMultiTransferDb(true), buildMultiTransferDb(false)],
  ];

  for (const [label, withTransfer, oracle] of variants) {
    it.each(PERIOD_STARTS)(`${label}: calculation panel matches (period %s)`, (start) => {
      const period = { start, end: PERIOD_END };
      const t = getPortfolioCalc(withTransfer, period, CostMethod.MOVING_AVERAGE, true);
      const o = getPortfolioCalc(oracle, period, CostMethod.MOVING_AVERAGE, true);
      expect(num(t.initialValue)).toBeCloseTo(num(o.initialValue), 6);
      expect(num(t.finalValue)).toBeCloseTo(num(o.finalValue), 6);
      expect(num(t.ttwror)).toBeCloseTo(num(o.ttwror), 10);
      expect(num(t.irr)).toBeCloseTo(num(o.irr), 8);
      expect(num(t.absolutePerformance)).toBeCloseTo(num(o.absolutePerformance), 6);
      expect(num(t.capitalGains.total)).toBeCloseTo(num(o.capitalGains.total), 6);
      expect(num(t.realizedGains.total)).toBeCloseTo(num(o.realizedGains.total), 6);
    });

    it(`${label}: open-position cost and PnL match (MA and FIFO)`, () => {
      const period = { start: PERIOD_STARTS[0], end: PERIOD_END };
      const t = getPortfolioCalc(withTransfer, period, CostMethod.MOVING_AVERAGE, true).openPositionPnL;
      const o = getPortfolioCalc(oracle, period, CostMethod.MOVING_AVERAGE, true).openPositionPnL;
      expect(num(t.marketValue)).toBeCloseTo(num(o.marketValue), 6);
      expect(num(t.cost)).toBeCloseTo(num(o.cost), 6);
      expect(num(t.value)).toBeCloseTo(num(o.value), 6);
      expect(num(t.fifo.cost)).toBeCloseTo(num(o.fifo.cost), 6);
      expect(num(t.fifo.value)).toBeCloseTo(num(o.fifo.value), 6);
    });

    it.each(PERIOD_STARTS)(`${label}: daily chart series matches (period %s)`, (start) => {
      const period = { start, end: PERIOD_END };
      const t = getChartData(withTransfer, period, 'daily');
      const o = getChartData(oracle, period, 'daily');
      expect(t.map((p) => p.date)).toEqual(o.map((p) => p.date));
      t.forEach((p, i) => {
        expect(num(p.marketValue)).toBeCloseTo(num(o[i].marketValue), 6);
        expect(num(p.ttwrorCumulative)).toBeCloseTo(num(o[i].ttwrorCumulative), 10);
      });
    });
  }
});
