// StockScout Base — shared scoring module (UMD: Node + browser).
// Every point is OUR computation from labelled upstream data. Nothing here
// invents a number: a missing input scores neutral and says so.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StockScoutScore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function num(x) { if (x == null || x === '') return null; const n = Number(x); return Number.isFinite(n) ? n : null; }
  function fmtUsd(n) {
    if (n == null || !Number.isFinite(n)) return '—';
    if (n === 0) return '$0';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    if (n >= 1) return '$' + n.toFixed(2);
    if (n >= 0.01) return '$' + n.toFixed(4);
    return '$' + n.toExponential(2);
  }
  function fmtPct(n, digits) {
    if (n == null) return '—';
    return (n > 0 ? '+' : '') + n.toFixed(digits == null ? 1 : digits) + '%';
  }
  function ageDays(iso) {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? (Date.now() - t) / 86400000 : null;
  }

  // ctx: {
  //   symbol, name,
  //   navPrice, navPriceUpdatedAt,            // Coinbase Tokenized Stocks API
  //   marketPrice, marketPriceSource,          // GeckoTerminal top-pool price
  //   crossPrice, crossPriceSource,            // CoinGecko simple/price cross-check
  //   multiplier, multiplierOnchain,           // API + Base RPC uiMultiplier()
  //   topPool, pools,                          // GeckoTerminal pool detail(s)
  //   totalSupplyApi, totalSupplyOnchain,      // API + Base RPC totalSupply()
  //   firstMintDate, pausedFeatures, isin, adgmIsin,
  //   registrySnapshotDate                      // static-mode only: snapshot label
  // }
  function computeScore(ctx) {
    const parts = [];
    const flags = [];
    const add = (label, pts, max, reason, source) =>
      parts.push({ label, points: pts, max, reason, source });

    // 1. Price vs reference value — 25.
    // The token is a certificate over shares, not the share itself. Its fair
    // reference is the Chainlink NAV / reference value published by the
    // Tokenized Stocks API (nav_price). A market price far from NAV means you
    // pay a premium (or get a discount) versus the underlying.
    const nav = num(ctx.navPrice);
    const px = num(ctx.marketPrice);
    if (nav != null && px != null && nav > 0) {
      const prem = ((px - nav) / nav) * 100;
      const ap = Math.abs(prem);
      const src = 'Coinbase Tokenized Stocks API nav_price vs GeckoTerminal pool price';
      if (ap <= 0.5) add('Price vs reference value', 25, 25, `Market price $${px.toFixed(2)} sits ${fmtPct(prem, 2)} vs the Chainlink reference value $${nav.toFixed(2)} — essentially at fair value.`, src);
      else if (ap <= 1) add('Price vs reference value', 20, 25, `Market price $${px.toFixed(2)} is ${fmtPct(prem, 2)} vs the reference value $${nav.toFixed(2)} — a small premium/discount.`, src);
      else if (ap <= 2) add('Price vs reference value', 14, 25, `Market price $${px.toFixed(2)} is ${fmtPct(prem, 2)} vs the reference value $${nav.toFixed(2)}.`, src);
      else if (ap <= 5) add('Price vs reference value', 8, 25, `Market price $${px.toFixed(2)} is ${fmtPct(prem, 2)} vs the reference value $${nav.toFixed(2)} — a wide gap for a token that tracks one share.`, src);
      else add('Price vs reference value', 3, 25, `Market price $${px.toFixed(2)} is ${fmtPct(prem, 2)} vs the reference value $${nav.toFixed(2)} — far from fair value.`, src);
      if (ap > 2) flags.push({ level: 'high', text: `Token trades ${fmtPct(prem, 2)} vs its Chainlink reference value ($${nav.toFixed(2)}) — you would pay that premium/discount versus the underlying share.`, source: 'Coinbase Tokenized Stocks API nav_price + GeckoTerminal' });
      if (ctx.navPriceUpdatedAt) {
        const ageH = (Date.now() - Date.parse(ctx.navPriceUpdatedAt)) / 3600000;
        if (ageH > 24) flags.push({ level: 'info', text: `Reference value is ${ageH.toFixed(0)}h old (updated ${ctx.navPriceUpdatedAt}) — treat the premium/discount as approximate.`, source: 'Coinbase Tokenized Stocks API nav_price_updated_at' });
      }
    } else if (px != null && num(ctx.crossPrice) != null) {
      // No NAV published for this token: fall back to a price cross-check
      // between two independent market sources, labelled as such.
      const diff = Math.abs((px - ctx.crossPrice) / ctx.crossPrice) * 100;
      const src = 'GeckoTerminal pool price vs CoinGecko simple/price (cross-check, NOT a NAV)';
      if (diff <= 1) add('Price vs reference value', 18, 25, `No reference value (NAV) is published for this token, so this is a cross-check only: two independent market prices agree within ${diff.toFixed(2)}% ($${px.toFixed(2)} vs $${Number(ctx.crossPrice).toFixed(2)}).`, src);
      else add('Price vs reference value', 8, 25, `No reference value (NAV) is published for this token, and two market sources disagree by ${diff.toFixed(2)}% — price data is unreliable here.`, src);
      flags.push({ level: 'info', text: 'No Chainlink reference value (NAV) is published for this token, so the price cannot be checked against fair value — only against a second market price.', source: 'Coinbase Tokenized Stocks API (nav_price absent)' });
    } else {
      add('Price vs reference value', 12, 25, 'No reference value and no second market price available — scored neutral, verify the price yourself.', 'Coinbase Tokenized Stocks API + GeckoTerminal');
      flags.push({ level: 'medium', text: 'No reference value (NAV) available to check the market price against.', source: 'Coinbase Tokenized Stocks API' });
    }

    // 2. Multiplier — 10. 1.0 = one token redeems for one share. A multiplier
    // ≠ 1 means corporate actions / reinvested distributions moved the ratio.
    const m = num(ctx.multiplier);
    const mo = num(ctx.multiplierOnchain);
    if (m != null) {
      const dev = Math.abs(m - 1) * 100;
      const src = 'Coinbase Tokenized Stocks API multiplier' + (mo != null ? ' + Base RPC uiMultiplier() cross-check' : '');
      if (dev === 0) add('Multiplier (token : share)', 10, 10, 'Multiplier is exactly 1.0000 — one token redeems for one underlying share.', src);
      else if (dev <= 0.5) add('Multiplier (token : share)', 9, 10, `Multiplier is ${m.toFixed(4)} — a small drift from 1.0, consistent with reinvested distributions after fees/taxes.`, src);
      else if (dev <= 2) add('Multiplier (token : share)', 7, 10, `Multiplier is ${m.toFixed(4)} — the redemption ratio has moved ${dev.toFixed(2)}% from 1.0 (corporate action / reinvested distributions).`, src);
      else add('Multiplier (token : share)', 4, 10, `Multiplier is ${m.toFixed(4)} — the redemption ratio is far from 1.0. Check the prospectus / corporate actions before assuming 1 token = 1 share.`, src);
      if (dev > 2) flags.push({ level: 'medium', text: `Multiplier is ${m.toFixed(4)}, not 1.0 — one token does not currently redeem for exactly one share. See the token prospectus for the corporate action behind it.`, source: 'Coinbase Tokenized Stocks API multiplier' });
      if (mo != null && Math.abs(mo - m) > 0.001) {
        flags.push({ level: 'high', text: `On-chain multiplier (${mo.toFixed(4)}) disagrees with the API multiplier (${m.toFixed(4)}) — data conflict, do not trust either until re-checked.`, source: 'Base RPC uiMultiplier() vs Coinbase API' });
      }
    } else {
      add('Multiplier (token : share)', 5, 10, 'No multiplier published — scored neutral.', 'Coinbase Tokenized Stocks API');
    }

    // 3. Liquidity depth — 20 (top pool reserves on Base).
    const liq = num(ctx.topPool && ctx.topPool.liquidityUsd);
    if (liq != null) {
      const src = 'GeckoTerminal top pool · reserve_in_usd';
      if (liq >= 5e6) add('Liquidity depth (Base)', 20, 20, `Deepest Base pool holds ${fmtUsd(liq)} — large orders move the price less.`, src);
      else if (liq >= 1e6) add('Liquidity depth (Base)', 16, 20, `Deepest Base pool holds ${fmtUsd(liq)}.`, src);
      else if (liq >= 250e3) add('Liquidity depth (Base)', 12, 20, `Deepest Base pool holds ${fmtUsd(liq)} — workable, but big orders will slip.`, src);
      else if (liq >= 50e3) add('Liquidity depth (Base)', 7, 20, `Deepest Base pool holds only ${fmtUsd(liq)} — thin, expect slippage.`, src);
      else if (liq >= 10e3) add('Liquidity depth (Base)', 3, 20, `Deepest Base pool holds only ${fmtUsd(liq)} — very thin.`, src);
      else add('Liquidity depth (Base)', 0, 20, `Deepest Base pool holds only ${fmtUsd(liq)} — effectively untradeable at size.`, src);
      if (liq < 250e3) flags.push({ level: 'high', text: `Top Base pool holds only ${fmtUsd(liq)} of liquidity — exits at size will move the price against you.`, source: 'GeckoTerminal top pool reserve_in_usd' });
    } else {
      add('Liquidity depth (Base)', 5, 20, 'No Base pool data available — scored neutral.', 'GeckoTerminal');
      flags.push({ level: 'medium', text: 'No Base pool liquidity data could be retrieved — the token may have no liquid market on Base.', source: 'GeckoTerminal' });
    }

    // 4. Volume vs size — 15.
    const vol = num(ctx.topPool && ctx.topPool.volume24hUsd);
    const fdv = num(ctx.topPool && ctx.topPool.fdvUsd);
    if (vol != null && fdv != null && fdv > 0) {
      const r = vol / fdv;
      const src = 'GeckoTerminal top pool · volume_usd.h24 / fdv_usd';
      if (r >= 0.5) add('Volume vs size', 15, 15, `24h volume is ${(r * 100).toFixed(0)}% of FDV (${fmtUsd(vol)} traded) — very actively traded.`, src);
      else if (r >= 0.1) add('Volume vs size', 12, 15, `24h volume is ${(r * 100).toFixed(1)}% of FDV (${fmtUsd(vol)} traded).`, src);
      else if (r >= 0.02) add('Volume vs size', 8, 15, `24h volume is ${(r * 100).toFixed(1)}% of FDV (${fmtUsd(vol)} traded) — quiet.`, src);
      else add('Volume vs size', 3, 15, `24h volume is only ${(r * 100).toFixed(2)}% of FDV (${fmtUsd(vol)} traded) — barely traded.`, src);
      if (r < 0.02) flags.push({ level: 'medium', text: `24h volume is only ${(r * 100).toFixed(2)}% of FDV — this market is quiet and orders may not fill at the shown price.`, source: 'GeckoTerminal' });
    } else {
      add('Volume vs size', 5, 15, 'Volume data missing — scored neutral.', 'GeckoTerminal');
    }

    // 5. Price stability — 10 (24h move of the top pool).
    const chg = num(ctx.topPool && ctx.topPool.change24hPct);
    if (chg != null) {
      const a = Math.abs(chg);
      const src = 'GeckoTerminal top pool · price_change_percentage.h24';
      if (a <= 1) add('Price stability (24h)', 10, 10, `24h move ${fmtPct(chg)} — calm for a tokenized stock.`, src);
      else if (a <= 2) add('Price stability (24h)', 8, 10, `24h move ${fmtPct(chg)}.`, src);
      else if (a <= 5) add('Price stability (24h)', 5, 10, `24h move ${fmtPct(chg)} — choppy.`, src);
      else add('Price stability (24h)', 2, 10, `24h move ${fmtPct(chg)} — a big single-day swing for a single-stock tracker.`, src);
      if (a > 5) flags.push({ level: 'medium', text: `Token moved ${fmtPct(chg)} in 24h — large for a single-stock tracker; check whether the underlying share moved the same way.`, source: 'GeckoTerminal' });
    } else {
      add('Price stability (24h)', 5, 10, 'No 24h price change available — scored neutral.', 'GeckoTerminal');
    }

    // 6. Supply & issuance — 10.
    let sp = 0; const bits = [];
    const supApi = num(ctx.totalSupplyApi);
    const supChain = num(ctx.totalSupplyOnchain);
    if (supApi != null && supApi > 0) { sp += 4; bits.push(`supply ${supApi.toLocaleString(undefined, { maximumFractionDigits: 2 })} tokens`); }
    else { bits.push('no supply published'); flags.push({ level: 'medium', text: 'No token supply is published for this token.', source: 'Coinbase Tokenized Stocks API' }); }
    if (supApi != null && supChain != null) {
      const diff = Math.abs(supChain - supApi) / supApi * 100;
      if (diff <= 1) { sp += 2; bits.push('on-chain supply matches the API'); }
      else { bits.push(`on-chain supply (${supChain.toLocaleString()}) differs ${diff.toFixed(1)}% from the API`); flags.push({ level: 'high', text: `On-chain total supply differs ${diff.toFixed(1)}% from the API figure — data conflict.`, source: 'Base RPC totalSupply() vs Coinbase API' }); }
    }
    const age = ageDays(ctx.firstMintDate);
    if (age != null && age >= 90) { sp += 4; bits.push(`first minted ${Math.floor(age)} days ago`); }
    else if (age != null && age >= 30) { sp += 3; bits.push(`first minted ${Math.floor(age)} days ago`); }
    else if (age != null) { sp += 1; bits.push(`first minted only ${age.toFixed(1)} days ago`); flags.push({ level: 'info', text: `Token first minted ${age.toFixed(0)} days ago — a short on-chain track record.`, source: 'Coinbase Tokenized Stocks API first_mint_date' }); }
    if (ctx.pausedFeatures && ctx.pausedFeatures.length) {
      sp = Math.min(sp, 2);
      flags.push({ level: 'high', text: `Issuer has paused features on this token: ${ctx.pausedFeatures.join(', ')}.`, source: 'Coinbase Tokenized Stocks API paused_features' });
      bits.push(`PAUSED: ${ctx.pausedFeatures.join(', ')}`);
    }
    add('Supply & issuance', sp, 10, bits.join('; ') + '.', 'Coinbase Tokenized Stocks API + Base RPC totalSupply()');

    // 7. Holder concentration — 10. HONEST GAP: no free public source exposes
    // holder distribution for B20 tokens on Base (no getTokenLargestAccounts
    // equivalent; Basescan holder API needs a key). Scored neutral, flagged.
    add('Holder concentration', 5, 10, 'Not measurable from free public sources on Base — no holder-distribution endpoint is available without a paid key. Scored neutral; do not assume the supply is spread out.', 'Unavailable (see README)');
    flags.push({ level: 'info', text: 'Holder concentration cannot be checked from free public data on Base — a few wallets could hold most of the supply and this memo cannot see it.', source: 'No free holder endpoint (see README)' });

    const total = parts.reduce((s, p) => s + p.points, 0);
    const verdict = total >= 70 ? 'RESEARCH' : total >= 40 ? 'CAUTION' : 'AVOID';
    return { score: total, verdict, parts, flags };
  }

  function buildSummary(o) {
    const lines = [];
    lines.push(`${o.name} (${o.symbol}) scores ${o.score.score}/100 — verdict ${o.score.verdict}.`);
    if (o.marketPrice != null) lines.push(`It trades around $${Number(o.marketPrice).toFixed(2)} per token on Base.`);
    if (o.navPrice != null && o.marketPrice != null) {
      const prem = ((o.marketPrice - o.navPrice) / o.navPrice) * 100;
      lines.push(`The Chainlink reference value is $${Number(o.navPrice).toFixed(2)}, so the token sits ${fmtPct(prem, 2)} versus fair value.`);
    }
    if (o.topPool && o.topPool.liquidityUsd != null) lines.push(`Its deepest Base pool holds ${fmtUsd(o.topPool.liquidityUsd)} of liquidity with ${fmtUsd(o.topPool.volume24hUsd)} traded in 24h.`);
    if (o.multiplier != null && Math.abs(o.multiplier - 1) > 0.02) lines.push(`The multiplier is ${Number(o.multiplier).toFixed(4)}, so one token does not currently redeem for exactly one share — check the prospectus.`);
    if (o.score.verdict === 'RESEARCH') lines.push('Nothing in the data rules it out — worth a deeper read before any decision.');
    else if (o.score.verdict === 'CAUTION') lines.push('There are real yellow flags — only proceed if you understand each one above.');
    else lines.push('The data leans negative — the safest default is to stay away unless you can disprove a specific flag.');
    lines.push('This is research, not financial advice. The token is a certificate over shares, not the share itself, and confers no voting rights.');
    return lines.join(' ');
  }

  return { computeScore, buildSummary, fmtUsd, fmtPct, num, ageDays };
});
