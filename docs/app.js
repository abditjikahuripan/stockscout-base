// StockScout Base — frontend.
// Two modes, same memo:
//   SERVER mode (localhost / any Node host): the Express API in server.js
//     does the pipeline (Coinbase API has no CORS, so only a server can call it).
//   STATIC mode (GitHub Pages): the browser calls GeckoTerminal, CoinGecko
//     and Base RPC directly (all CORS-open) and resolves tickers against a
//     date-stamped registry snapshot (data/registry.json). Snapshot fields
//     are labelled as such in the UI; live prices/liquidity/supply are live.
'use strict';

const S = window.StockScoutScore;
const GT = 'https://api.geckoterminal.com/api/v2';
const CG = 'https://api.coingecko.com/api/v3';
const CB_API = 'https://api.coinbase.com/v1/tokenized-stocks';
const BASE_RPC = 'https://mainnet.base.org';
const FEATURED = ['NVDAc', 'AAPLc', 'TSLAc', 'MSFTc', 'AMZNc', 'GOOGLc', 'METAc', 'AMDc'];

let MODE = 'static'; // 'server' | 'static'
let REGISTRY = null; // { generatedAt, tokens: [...] }
let REGISTRY_NOTE = '';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function fmtUsd(n) { return S.fmtUsd(n); }
function fmtPct(n, d) { return S.fmtPct(n, d); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function fetchJson(url, { timeoutMs = 15000, method = 'GET', body = null, retry429 = true } = {}) {
  const res = await fetch(url, {
    method,
    headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  // GeckoTerminal free tier is ~30 calls/min: one retry after a pause.
  if (res.status === 429 && retry429 && method === 'GET') {
    await sleep(6000);
    return fetchJson(url, { timeoutMs, method, body, retry429: false });
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${url}`);
  return res.json();
}

// ---------- shared normalizers (mirror server.js) ----------
function normGtToken(d) {
  const a = d.attributes || {};
  return {
    address: a.address, name: a.name, symbol: a.symbol, decimals: a.decimals,
    priceUsd: S.num(a.price_usd), fdvUsd: S.num(a.fdv_usd), marketCapUsd: S.num(a.market_cap_usd),
    reserveUsd: S.num(a.total_reserve_in_usd), volume24hUsd: S.num(a.volume_usd && a.volume_usd.h24),
    totalSupply: S.num(a.normalized_total_supply), coingeckoCoinId: a.coingecko_coin_id || null,
    topPools: ((d.relationships || {}).top_pools || {}).data ? d.relationships.top_pools.data.map((p) => String(p.id).replace(/^base_/, '')) : [],
  };
}
function normGtPool(d) {
  const a = d.attributes || {};
  const parts = (a.name || ' / ').split(' / ');
  return {
    poolAddress: a.address, name: a.name,
    baseSymbol: (parts[0] || '').trim(), quoteSymbol: (parts[1] || '').trim(),
    dex: (d.relationships && d.relationships.dex && d.relationships.dex.data && d.relationships.dex.data.id) || null,
    priceUsd: S.num(a.base_token_price_usd), fdvUsd: S.num(a.fdv_usd), marketCapUsd: S.num(a.market_cap_usd),
    liquidityUsd: S.num(a.reserve_in_usd),
    volume24hUsd: S.num(a.volume_usd && a.volume_usd.h24),
    volume1hUsd: S.num(a.volume_usd && a.volume_usd.h1),
    change24hPct: S.num(a.price_change_percentage && a.price_change_percentage.h24),
    change6hPct: S.num(a.price_change_percentage && a.price_change_percentage.h6),
    change1hPct: S.num(a.price_change_percentage && a.price_change_percentage.h1),
    txns24h: (a.transactions && a.transactions.h24) || null,
    poolCreatedAt: a.pool_created_at || null, poolAgeDays: S.ageDays(a.pool_created_at),
  };
}
async function baseEthCall(address, data) {
  const j = await fetchJson(BASE_RPC, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: address, data }, 'latest'] }),
  });
  if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
  return j.result;
}
function hexToNum(hex, divisor) {
  try { return Number(BigInt(hex)) / divisor; } catch { return null; }
}
function normalizeTicker(raw) {
  let s = String(raw || '').trim().toUpperCase();
  if (/^[A-Z]{1,5}[CX]$/.test(s)) s = s.slice(0, -1) + 'C';
  else if (/^[A-Z]{1,5}$/.test(s)) s = s + 'C';
  return s;
}
function isAddress(s) { return /^0x[0-9a-fA-F]{40}$/.test(String(s || '').trim()); }

// ---------- static-mode pipeline (browser → public APIs) ----------
async function staticScout(input) {
  const trace = [];
  const tStart = Date.now();
  const reg = REGISTRY.tokens;
  let rec = null;
  if (isAddress(input)) {
    rec = reg.find((t) => t.contractAddress.toLowerCase() === input.trim().toLowerCase()) || null;
  } else {
    const sym = normalizeTicker(input);
    rec = reg.find((t) => t.symbol.toUpperCase() === sym) || null;
  }
  if (!rec) {
    const msg = isAddress(input)
      ? `Address ${input} is not a Coinbase tokenized stock in the registry snapshot (${REGISTRY.generatedAt.slice(0, 10)}). Same-name tokens from other issuers exist — always check the full address.`
      : `No Coinbase tokenized stock found for "${input}" in the registry snapshot (${REGISTRY.generatedAt.slice(0, 10)}). Try NVDAc, AAPLc, TSLAc — or a Base contract address from the directory below.`;
    const err = new Error(msg); err.trace = trace; throw err;
  }
  trace.push({ step: 'Resolve token', endpoint: `Registry snapshot (${REGISTRY.generatedAt.slice(0, 10)})`, status: 'ok', ms: 0, detail: `${rec.name} (${rec.symbol}) — ${rec.contractAddress}. Snapshot data is labelled; verify live via the Coinbase API link below.` });
  const addr = rec.contractAddress;

  let gt = null; const pools = [];
  try {
    const t0 = Date.now();
    const body = await fetchJson(`${GT}/networks/base/tokens/${addr}`);
    gt = normGtToken(body.data);
    trace.push({ step: 'Live market data', endpoint: 'GET /networks/base/tokens/{address} (GeckoTerminal)', status: 'ok', ms: Date.now() - t0, detail: `price $${gt.priceUsd}, 24h vol ${fmtUsd(gt.volume24hUsd)}, reserves ${fmtUsd(gt.reserveUsd)}` });
  } catch (e) {
    trace.push({ step: 'Live market data', endpoint: 'GET /networks/base/tokens/{address} (GeckoTerminal)', status: 'error', ms: 0, detail: e.message });
  }
  if (gt && gt.topPools.length) {
    // Static mode: only the top 2 pools. GeckoTerminal's free tier is
    // ~30 calls/min and a 429 comes back without CORS headers, so the
    // browser cannot even see the status to retry — stay well under it.
    for (const p of gt.topPools.slice(0, 2)) {
      try {
        const t0 = Date.now();
        const body = await fetchJson(`${GT}/networks/base/pools/${p}`);
        pools.push(normGtPool(body.data));
        trace.push({ step: 'Pool detail', endpoint: `GET /networks/base/pools/${p.slice(0, 10)}… (GeckoTerminal)`, status: 'ok', ms: Date.now() - t0, detail: `${pools[pools.length - 1].name} — liquidity ${fmtUsd(pools[pools.length - 1].liquidityUsd)}` });
      } catch (e) {
        trace.push({ step: 'Pool detail', endpoint: `GET /networks/base/pools/${p.slice(0, 10)}… (GeckoTerminal)`, status: 'error', ms: 0, detail: e.message });
      }
      await sleep(120);
    }
  }
  const topPool = pools.length ? [...pools].sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0))[0] : null;

  let crossPrice = null;
  if (gt && gt.coingeckoCoinId) {
    try {
      const t0 = Date.now();
      const body = await fetchJson(`${CG}/simple/price?ids=${encodeURIComponent(gt.coingeckoCoinId)}&vs_currencies=usd&include_24hr_change=true`);
      crossPrice = S.num(body[gt.coingeckoCoinId] && body[gt.coingeckoCoinId].usd);
      trace.push({ step: 'Price cross-check', endpoint: 'GET /simple/price (CoinGecko)', status: 'ok', ms: Date.now() - t0, detail: crossPrice != null ? `$${crossPrice} (${gt.coingeckoCoinId})` : 'no price returned' });
    } catch (e) {
      trace.push({ step: 'Price cross-check', endpoint: 'GET /simple/price (CoinGecko)', status: 'error', ms: 0, detail: e.message });
    }
  }

  let supplyOnchain = null, multOnchain = null;
  try {
    const t0 = Date.now();
    const [supHex, multHex] = await Promise.all([
      baseEthCall(addr, '0x18160ddd'),
      baseEthCall(addr, '0xa60bf13d'),
    ]);
    supplyOnchain = hexToNum(supHex, 10 ** Number(rec.decimals || 8));
    multOnchain = hexToNum(multHex, 1e18);
    trace.push({ step: 'On-chain cross-check', endpoint: 'Base RPC eth_call totalSupply() + uiMultiplier()', status: 'ok', ms: Date.now() - t0, detail: `supply ${supplyOnchain != null ? supplyOnchain.toLocaleString() : '—'}, multiplier ${multOnchain != null ? multOnchain.toFixed(6) : '—'}` });
  } catch (e) {
    trace.push({ step: 'On-chain cross-check', endpoint: 'Base RPC eth_call', status: 'error', ms: 0, detail: e.message });
  }

  const marketPrice = (topPool && topPool.priceUsd) ?? (gt && gt.priceUsd) ?? null;
  const scoreCtx = {
    symbol: rec.symbol, name: rec.name,
    navPrice: rec.navPrice ?? null, navPriceUpdatedAt: rec.navPriceUpdatedAt || null,
    marketPrice, marketPriceSource: topPool ? 'GeckoTerminal top pool' : 'GeckoTerminal token',
    crossPrice, crossPriceSource: gt && gt.coingeckoCoinId ? `CoinGecko simple/price (${gt.coingeckoCoinId})` : null,
    multiplier: rec.multiplier ?? null, multiplierOnchain: multOnchain,
    topPool, pools,
    totalSupplyApi: rec.totalSupply ?? null, totalSupplyOnchain: supplyOnchain,
    firstMintDate: rec.firstMintDate || null, pausedFeatures: rec.pausedFeatures || [],
    isin: rec.isin || null, adgmIsin: rec.adgmIsin || null,
  };
  const score = S.computeScore(scoreCtx);
  return {
    target: { input: String(input), symbol: rec.symbol, contractAddress: addr },
    name: rec.name, symbol: rec.symbol,
    registry: {
      contractAddress: addr, decimals: rec.decimals, isin: rec.isin || null, adgmIsin: rec.adgmIsin || null,
      totalSupply: rec.totalSupply ?? null, multiplier: rec.multiplier ?? null,
      navPrice: rec.navPrice ?? null, navPriceUpdatedAt: rec.navPriceUpdatedAt || null,
      firstMintDate: rec.firstMintDate || null, pausedFeatures: rec.pausedFeatures || [],
      iconUrl: rec.iconUrl || null,
      prospectusUrl: `${CB_API}/prospectus/${encodeURIComponent(rec.symbol)}.pdf`,
      description: null, snapshot: true, snapshotDate: REGISTRY.generatedAt,
    },
    market: {
      priceUsd: marketPrice, priceSource: scoreCtx.marketPriceSource,
      crossPriceUsd: crossPrice, crossPriceSource: scoreCtx.crossPriceSource,
      fdvUsd: (gt && gt.fdvUsd) ?? (topPool && topPool.fdvUsd) ?? null,
      marketCapUsd: (gt && gt.marketCapUsd) ?? (topPool && topPool.marketCapUsd) ?? null,
      volume24hUsd: (gt && gt.volume24hUsd) ?? (topPool && topPool.volume24hUsd) ?? null,
      totalReserveUsd: gt && gt.reserveUsd,
    },
    pools, topPool,
    onchain: { totalSupply: supplyOnchain, multiplier: multOnchain, chain: 'Base (8453)', rpc: BASE_RPC },
    score, summary: S.buildSummary({ ...scoreCtx, score }),
    generatedAt: new Date().toISOString(), tookMs: Date.now() - tStart, trace,
  };
}

// ---------- server-mode pipeline ----------
async function serverScout(input) {
  const res = await fetch(`/api/scout?ticker=${encodeURIComponent(input)}`, { signal: AbortSignal.timeout(60000) });
  const body = await res.json();
  if (!res.ok) { const err = new Error(body.error || `HTTP ${res.status}`); err.trace = body.trace || []; throw err; }
  return body;
}

// ---------- rendering ----------
function renderMemo(m) {
  $('memoSection').hidden = false;
  $('memoName').textContent = `${m.name} (${m.symbol})`;
  $('memoSub').textContent = m.target.contractAddress;
  const icon = $('memoIcon');
  icon.onerror = () => { icon.hidden = true; };
  if (m.registry.iconUrl) { icon.src = m.registry.iconUrl; icon.hidden = false; icon.alt = m.symbol + ' icon'; }
  else icon.hidden = true;

  const ring = $('scoreRing');
  $('scoreNum').textContent = m.score.score;
  const v = $('scoreVerdict');
  v.textContent = m.score.verdict;
  ring.classList.remove('warn', 'bad');
  v.classList.remove('warn', 'bad', 'good');
  if (m.score.verdict === 'RESEARCH') { v.classList.add('good'); }
  else if (m.score.verdict === 'CAUTION') { ring.classList.add('warn'); v.classList.add('warn'); }
  else { ring.classList.add('bad'); v.classList.add('bad'); }

  $('memoSummary').textContent = m.summary;

  const nav = m.registry.navPrice;
  const prem = (nav != null && m.market.priceUsd != null) ? ((m.market.priceUsd - nav) / nav) * 100 : null;
  const facts = [
    { k: 'Market price (Base)', v: m.market.priceUsd != null ? '$' + Number(m.market.priceUsd).toFixed(2) : '—', s: m.market.priceSource || '' },
    { k: 'Reference value (NAV)', v: nav != null ? '$' + Number(nav).toFixed(2) : 'not published', s: nav != null ? 'Coinbase API nav_price' + (m.registry.snapshot ? ' (snapshot)' : '') : 'Coinbase API — absent for this token' },
    { k: 'Premium / discount vs NAV', v: prem != null ? fmtPct(prem, 2) : '—', s: prem != null ? 'market price vs reference value' : 'needs a published NAV' },
    { k: 'Multiplier (token : share)', v: m.registry.multiplier != null ? Number(m.registry.multiplier).toFixed(4) : '—', s: 'Coinbase API' + (m.onchain.multiplier != null ? ` · on-chain ${Number(m.onchain.multiplier).toFixed(4)}` : '') },
    { k: 'Deepest pool liquidity', v: fmtUsd(m.topPool ? m.topPool.liquidityUsd : null), s: m.topPool ? `${m.topPool.name} · GeckoTerminal` : 'GeckoTerminal' },
    { k: '24h volume', v: fmtUsd(m.market.volume24hUsd), s: 'GeckoTerminal' },
    { k: 'Total supply', v: m.registry.totalSupply != null ? Number(m.registry.totalSupply).toLocaleString(undefined, { maximumFractionDigits: 2 }) : '—', s: 'Coinbase API' + (m.onchain.totalSupply != null ? ` · on-chain ${Number(m.onchain.totalSupply).toLocaleString(undefined, { maximumFractionDigits: 2 })}` : '') },
    { k: 'ISIN / ADGM ISIN', v: m.registry.isin || '—', s: m.registry.adgmIsin ? `ADGM ${m.registry.adgmIsin}` : '' },
  ];
  $('memoFacts').innerHTML = facts.map((f) => `<div class="fact"><div class="k">${esc(f.k)}</div><div class="v">${esc(f.v)}</div><div class="s">${esc(f.s)}</div></div>`).join('');

  $('scoreParts').innerHTML = m.score.parts.map((p) => `
    <div class="part"><div><strong>${esc(p.label)}</strong></div><div class="pts">${p.points} / ${p.max}</div>
    <div class="why">${esc(p.reason)}<span class="src">Source: ${esc(p.source)}</span></div></div>`).join('');

  $('riskFlags').innerHTML = m.score.flags.length
    ? m.score.flags.map((f) => `<li class="${esc(f.level)}"><span class="lvl">${esc(f.level)}</span>${esc(f.text)}<span class="fsrc">Source: ${esc(f.source)}</span></li>`).join('')
    : '<li class="info"><span class="lvl">info</span>No risk flags raised by the available data.</li>';

  const tb = $('poolTable').querySelector('tbody');
  tb.innerHTML = m.pools.length
    ? m.pools.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.dex || '—')}</td><td>$${p.priceUsd != null ? Number(p.priceUsd).toFixed(2) : '—'}</td><td>${fmtUsd(p.liquidityUsd)}</td><td>${fmtUsd(p.volume24hUsd)}</td><td>${fmtPct(p.change24hPct)}</td><td>${p.poolAgeDays != null ? Math.floor(p.poolAgeDays) + ' days' : '—'}</td></tr>`).join('')
    : '<tr><td colspan="7">No Base pool data retrieved for this token.</td></tr>';

  $('traceList').innerHTML = (m.trace || []).map((t) => `
    <li><span class="st-${t.status === 'ok' ? 'ok' : 'error'}">${t.status === 'ok' ? '✓' : '✗'} ${esc(t.step)}</span> — ${esc(t.endpoint)}${t.ms ? ` · ${t.ms}ms` : ''}
    <span class="det">${esc(t.detail || '')}</span></li>`).join('');

  const basescan = `https://basescan.org/token/${m.target.contractAddress}`;
  $('memoLinks').innerHTML = `
    <a href="${esc(basescan)}" target="_blank" rel="noopener">View on Basescan ↗</a>
    <a href="${esc(m.registry.prospectusUrl)}" target="_blank" rel="noopener">Prospectus (PDF) ↗</a>
    <a href="${esc(CB_API + '/metadata/' + encodeURIComponent(m.symbol))}" target="_blank" rel="noopener">Verify live via Coinbase API ↗</a>`;

  $('memoSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderDirectory(tokens) {
  const q = ($('dirSearch').value || '').trim().toLowerCase();
  const rows = tokens.filter((t) =>
    !q || t.symbol.toLowerCase().includes(q) || (t.name || '').toLowerCase().includes(q) || (t.contractAddress || '').toLowerCase().includes(q));
  $('dirCount').textContent = `— ${tokens.length} tokens${q ? ` · ${rows.length} match "${q}"` : ''}`;
  $('dirTable').querySelector('tbody').innerHTML = rows.slice(0, 200).map((t) => `<tr>
    <td><strong>${esc(t.symbol)}</strong></td><td>${esc(t.name)}</td>
    <td class="num">${t.totalSupply != null ? Number(t.totalSupply).toLocaleString(undefined, { maximumFractionDigits: 0 }) : '—'}</td>
    <td class="num">${t.multiplier != null ? Number(t.multiplier).toFixed(4) : '—'}</td>
    <td class="num">${t.navPrice != null ? '$' + Number(t.navPrice).toFixed(2) : '—'}</td>
    <td>${t.firstMintDate ? esc(t.firstMintDate.slice(0, 10)) : '—'}</td>
    <td><button class="link-btn" data-scout="${esc(t.symbol)}">Scout →</button></td></tr>`).join('')
    || '<tr><td colspan="7">No tokens match.</td></tr>';
  $('dirTable').querySelectorAll('[data-scout]').forEach((b) => b.addEventListener('click', () => doScout(b.dataset.scout)));
}

async function loadFeatured() {
  const box = $('featuredChips');
  try {
    let items;
    if (MODE === 'server') {
      const body = await fetchJson('/api/featured', { timeoutMs: 90000 });
      items = body.featured;
    } else {
      // Static mode: resolve featured prices one by one, ~900ms apart, and
      // render each chip as it arrives (progressive, and gentle on the
      // GeckoTerminal free tier: ~30 calls/min, 429s are invisible to the
      // browser because they carry no CORS headers).
      box.innerHTML = '';
      for (const sym of FEATURED) {
        const rec = REGISTRY.tokens.find((t) => t.symbol === sym);
        if (!rec) continue;
        const chip = document.createElement('button');
        chip.className = 'chip'; chip.dataset.scout = sym;
        chip.innerHTML = `<b>${esc(sym)}</b> ${esc(rec.name.split(',')[0])} <span>…</span>`;
        chip.addEventListener('click', () => doScout(sym));
        box.appendChild(chip);
        try {
          const b = await fetchJson(`${GT}/networks/base/tokens/${rec.contractAddress}`);
          const gt = normGtToken(b.data);
          chip.querySelector('span').textContent = gt.priceUsd != null ? '$' + Number(gt.priceUsd).toFixed(2) : '—';
        } catch { chip.querySelector('span').textContent = '—'; }
        await sleep(900);
      }
      return;
    }
    box.innerHTML = items.map((f) => `<button class="chip" data-scout="${esc(f.symbol)}"><b>${esc(f.symbol)}</b> ${esc(f.name.split(',')[0])} <span>${f.priceUsd != null ? '$' + Number(f.priceUsd).toFixed(2) : '—'}</span></button>`).join('');
    box.querySelectorAll('[data-scout]').forEach((b) => b.addEventListener('click', () => doScout(b.dataset.scout)));
  } catch (e) {
    box.innerHTML = '<span class="hint">Featured list unavailable right now — use the search box above.</span>';
  }
}

async function loadDirectory() {
  try {
    let tokens;
    if (MODE === 'server') {
      const body = await fetchJson('/api/stocks', { timeoutMs: 60000 });
      tokens = body.tokens;
      REGISTRY_NOTE = '';
    } else {
      tokens = REGISTRY.tokens;
      REGISTRY_NOTE = ` (snapshot ${REGISTRY.generatedAt.slice(0, 10)} — live prices still come from GeckoTerminal)`;
    }
    // Normalize to the directory shape.
    const norm = tokens.map((t) => ({
      symbol: t.symbol, name: t.name, contractAddress: t.contractAddress,
      totalSupply: t.totalSupply, multiplier: t.multiplier, navPrice: t.navPrice,
      firstMintDate: t.firstMintDate,
    }));
    window._dirTokens = norm;
    renderDirectory(norm);
    $('dirSearch').addEventListener('input', () => renderDirectory(window._dirTokens));
  } catch (e) {
    $('dirTable').querySelector('tbody').innerHTML = `<tr><td colspan="7">Registry unavailable: ${esc(e.message)}</td></tr>`;
  }
}

async function doScout(input) {
  const value = (input || $('scoutInput').value || '').trim();
  if (!value) return;
  const errBox = $('scoutError');
  errBox.hidden = true;
  const btn = $('scoutBtn');
  btn.disabled = true; btn.textContent = 'Scouting…';
  try {
    const memo = MODE === 'server' ? await serverScout(value) : await staticScout(value);
    renderMemo(memo);
  } catch (e) {
    errBox.textContent = e.message;
    errBox.hidden = false;
    if (e.trace && e.trace.length) {
      $('memoSection').hidden = false;
      $('traceList').innerHTML = e.trace.map((t) => `<li><span class="st-${t.status === 'ok' ? 'ok' : 'error'}">${t.status === 'ok' ? '✓' : '✗'} ${esc(t.step)}</span> — ${esc(t.endpoint)}<span class="det">${esc(t.detail || '')}</span></li>`).join('');
    }
  } finally {
    btn.disabled = false; btn.textContent = 'Scout it →';
  }
}

async function detectMode() {
  try {
    const h = await fetchJson('/api/health', { timeoutMs: 4000 });
    if (h && h.ok) { MODE = 'server'; $('modeBadge').innerHTML = 'Data mode: <b>live server API</b> — Coinbase API + GeckoTerminal + Base RPC'; return; }
  } catch { /* fall through to static */ }
  MODE = 'static';
  try {
    REGISTRY = await fetchJson('data/registry.json', { timeoutMs: 10000 });
    $('modeBadge').innerHTML = `Data mode: <b>static site</b> — live GeckoTerminal + Base RPC · registry snapshot ${esc(REGISTRY.generatedAt.slice(0, 10))}`;
  } catch (e) {
    $('modeBadge').textContent = 'Data mode: static — registry snapshot failed to load';
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  $('scoutForm').addEventListener('submit', (e) => { e.preventDefault(); doScout(); });
  await detectMode();
  await Promise.all([loadFeatured(), loadDirectory()]);
  const preset = new URLSearchParams(location.search).get('ticker');
  if (preset) { $('scoutInput').value = preset; doScout(preset); }
});
