// E+E India Price Calculator — price engine (copied unchanged from EE_India_Price_Calculator_v1.html). No prices or settings in this file.
/* E+E Price Engine — pure logic, no DOM. Works in browser (window.PE) and Node (module.exports). */
(function (root) {
  'use strict';

  const norm = s => String(s || '').toUpperCase().replace(/[\s ]+/g, '');

  // Free-of-charge setup parameters that appear in E+E order codes (output scaling, output assignment etc.)
  const PARAMS = [
    { re: /(SAL|SAH|SBL|SBH|SCL|SCH)(-?\d+(?:\.\d+)?)/y, label: m => {
        const ch = m[1][1], hl = m[1][2] === 'L' ? 'low' : 'high';
        return `Output ${ch} scaling ${hl} = ${m[2]}`; } },
    { re: /(MA|MB|MC)(\d+)/y, label: m => `Output ${m[1][1]} measurand setting ${m[2]}` },
    { re: /(GA|GB|GC)(\d+)/y, label: m => `Output ${m[1][1]} signal/unit setting ${m[2]}` },
  ];

  const DEFAULT_SETTINGS = {
    fx: 108.5,              // INR per EUR (update before quoting)
    fxBuffer: 2,            // % cushion for EUR movement during quote validity
    basicDiscount: 40,      // our purchase discount from E+E Austria (standard family)
    discountMode: 'multiply', // module families (HTE/TEE, EE894/895, radiosonde): 'multiply' or 'add'
    qtyTiers: [ { qty: 40, disc: 5 }, { qty: 80, disc: 10 } ], // sensors: % points ADDED to basic discount from qty
    poolQty: false,         // pool quantities of same product across quote lines for tier
    freight: 5,             // % of EXW for freight + insurance to India
    sws: 10,                // Social Welfare Surcharge, % of BCD
    igst: 18,               // creditable — shown for cash-flow, not a cost
    clearing: 1.5,          // CHA, port, local transport, % of EXW
    bank: 0.5,              // remittance / bank charges, % of EXW
    bcd: { 'Air Velocity': 7.5, 'Carbon Dioxide': 7.5, 'Dew Point': 7.5, 'Flow': 0, 'Humidity': 7.5,
           'Moisture in Oil': 7.5, 'Pressure': 0, 'Temperature': 7.5, 'Instruments & Systems': 7.5 },
    gst: 18,                // output GST on Indian sale
    rounding: 10,           // round selling prices up to nearest ₹
    headroom: 8,            // % above target used as opening quote
    warranty: 1,            // % of selling price provision
    coc: 12,                // annual cost of capital % (for customer credit days)
    creditDays: 45,
    calibration: 0,
    minMarkup: 2.5,         // % over landed cost below which no approval can be granted         // ₹ per unit for local calibration / certificate (0 = none)
    channels: [
      { id: 'direct', name: 'Direct – End user', target: 30, walk1: 26, floor: 22, commission: 0, fee: 0 },
      { id: 'dc', name: 'Data Centre / Key account', target: 25, walk1: 21.5, floor: 18, commission: 0, fee: 0 },
      { id: 'oem', name: 'OEM / Panel builder', target: 22, walk1: 18.5, floor: 15, commission: 0, fee: 0 },
      { id: 'dealer', name: 'Dealer / Reseller', target: 18, walk1: 15, floor: 12, commission: 0, fee: 0 },
      { id: 'gem', name: 'GeM (Govt.)', target: 28, walk1: 24, floor: 20, commission: 0, fee: 0.5 },
      { id: 'indiamart', name: 'IndiaMART / WhatsApp lead', target: 32, walk1: 28, floor: 24, commission: 0, fee: 0 },
    ],
    // Quantity slabs: p = % of the (walk-away@1–2 pcs − floor) gap that target and walk-away step down by.
    // Slab 1 = full target / walk1; last slab (p 100) = walk-away exactly at the channel floor.
    slabs: [ { min: 1, max: 2, p: 0 }, { min: 3, max: 5, p: 10 }, { min: 6, max: 10, p: 20 }, { min: 11, max: 20, p: 30 },
             { min: 21, max: 30, p: 40 }, { min: 31, max: 40, p: 50 }, { min: 41, max: 50, p: 60 }, { min: 51, max: 80, p: 70 },
             { min: 81, max: 100, p: 80 }, { min: 101, max: 200, p: 90 }, { min: 201, max: null, p: 100 } ],
    special: [],            // Austria special net prices: [{ code, net (EUR, after discount), note }] — exact hardware match only
    approvals: { rep: 'Within policy', manager: 'Manager approval required', director: 'Director approval required', loss: 'Approval cannot be granted' },
  };

  function PriceEngine(data) {
    this.data = data;
    this.products = data.products;
    this.prodIndex = [];      // [{key, prod}] sorted longest first
    this.acc = new Map();     // normCode -> {code, desc, price, sd, products:Set, grp}
    this.stock = new Map();   // normCode -> {prod, stock}
    for (const p of this.products) {
      const keys = new Set([norm(p.code)]);
      if (p.code.includes('-')) keys.add(norm(p.code.replace(/-/g, 'X')));
      for (const k of keys) this.prodIndex.push({ key: k, prod: p });
      p.groups.forEach((g, gi) => { g.idx = gi; g.opts.forEach(o => { o.gi = gi; }); });
      for (const s of p.stock) this.stock.set(norm(s.code), { prod: p, stock: s });
      for (const a of p.acc) {
        const k = norm(a.code);
        if (!this.acc.has(k)) this.acc.set(k, Object.assign({}, a, { products: new Set() }));
        this.acc.get(k).products.add(p.code);
      }
    }
    this.prodIndex.sort((a, b) => b.key.length - a.key.length);
    this.models = data.models || {};
    for (const [pc, m] of Object.entries(this.models)) this.prepModel(pc, m);
    // hardware keys of stock configurations (software setup ignored)
    this.stockHW = new Map();
    for (const p of this.products) for (const s of p.stock) {
      const d = this.decode(s.code, { noStock: true });
      if (d.ok && d.hwKey) this.stockHW.set(d.hwKey, { prod: p, stock: s });
    }
  }

  /* ---------- Datasheet models ---------- */
  PriceEngine.prototype.prepModel = function (pc, m) {
    const p = this.products.find(x => x.code === pc);
    m.prod = p; m.issues = [];
    const plOpt = {};
    if (p) for (const g of p.groups) for (const o of g.opts) plOpt[norm(o.code)] = { o, g };
    m.hardware.forEach((g, gi) => {
      g.idx = gi;
      g.def = g.opts.find(o => o.code === '') || null;
      g.opts.forEach(o => {
        o.gi = gi;
        if (o.por) { o.listPrice = null; return; }
        if (o.price != null) { o.listPrice = o.price; return; }
        const hit = plOpt[norm(o.priceCode || o.code)];
        if (hit) { o.listPrice = hit.o.price; o.plGroup = hit.g.name; hit.used = true; if (!o.desc) o.desc = hit.o.desc; }
        else { o.listPrice = null; m.issues.push(`${g.name} ${o.code || '(no code)'} — not found in price list`); }
      });
    });
    for (const k in plOpt) if (!plOpt[k].used) m.issues.push(`Price-list option ${plOpt[k].o.code} (${plOpt[k].g.name}) not in datasheet`);
    m.software.forEach((g, i) => { g.idx = i; g.list = typeof g.values === 'string' ? m.lists[g.values] : g.values; });
  };

  function softRe(g) {
    return g.type === 'number' ? new RegExp(g.prefix + '(-?\\d+(?:[.,]\\d+)?)', 'y') : new RegExp(g.prefix + '(\\d+)', 'y');
  }

  PriceEngine.prototype.decodeModel = function (p, m, rest, raw, opts) {
    const H = m.hardware, W = m.software, nH = H.length;
    const toks = [];
    for (const g of H) for (const o of g.opts) for (const c of [o.code].concat(o.aliases || [])) if (c) toks.push({ n: norm(c), g: g.idx, o, alias: c !== o.code });
    toks.sort((a, b) => b.n.length - a.n.length);
    const sre = W.map(softRe);
    const memo = new Map();
    function best(i, used, last) {
      if (i >= rest.length) return { cost: 0, items: [] };
      const key = i + '|' + used + '|' + last;
      if (memo.has(key)) return memo.get(key);
      let res = null;
      const consider = (cost, item, ni, nu, nl) => { const r = best(ni, nu, nl); const c = cost + r.cost; if (!res || c < res.cost) res = { cost: c, items: [item].concat(r.items) }; };
      for (const t of toks) {
        if (used & (1 << t.g)) continue;
        if (rest.startsWith(t.n, i)) consider((t.g < last ? 3 : 0) + (t.alias ? 0.5 : 0), { type: 'hw', text: t.n, g: t.g, o: t.o, alias: t.alias }, i + t.n.length, used | (1 << t.g), t.g);
      }
      W.forEach((g, wi) => {
        const bit = 1 << (nH + wi);
        if (used & bit) return;
        const re = sre[wi]; re.lastIndex = i; const mm = re.exec(rest);
        if (mm) consider(nH + wi < last ? 2 : 0.2, { type: 'sw', text: mm[0], w: wi, val: mm[1].replace(',', '.') }, i + mm[0].length, used | bit, Math.max(last, nH + wi));
      });
      consider(50, { type: 'unknown', text: rest[i] }, i + 1, used, last);
      memo.set(key, res); return res;
    }
    const r = best(0, 0, -1);
    const items = [];
    for (const it of r.items) { const pv = items[items.length - 1]; if (it.type === 'unknown' && pv && pv.type === 'unknown') pv.text += it.text; else items.push(it); }

    const sel = {}, sw = {}, unknown = [], redundant = [];
    for (const it of items) {
      if (it.type === 'hw') { sel[it.g] = it.o; if (it.alias) redundant.push(it.text); }
      else if (it.type === 'sw') sw[it.w] = it.val;
      else unknown.push(it.text);
    }
    return this.buildModelResult(p, m, sel, sw, unknown, redundant, raw, opts);
  };

  /** Build result from explicit selections (also used by the configurator). sel: {gi: opt}, sw: {wi: value} */
  PriceEngine.prototype.buildModelResult = function (p, m, sel, sw, unknown, redundant, raw, opts) {
    opts = opts || {};
    const H = m.hardware, W = m.software;
    const lines = [{ type: 'base', code: p.code, desc: p.name, price: p.base }];
    const warnings = [], notes = [], errors = [];
    let hwSum = p.base, minAdd = 0, maxAdd = 0, missing = [];
    const chosen = {};
    const selCode = name => { const gg = H.find(x => x.name === name); if (!gg) return undefined; const so = sel[gg.idx]; return so ? so.code : (gg.def ? '' : undefined); };
    for (const g of H) {
      let o = sel[g.idx];
      if (g.onlyIf || g.notIf) {
        const oi = Object.entries(g.onlyIf || {}), ni = Object.entries(g.notIf || {});
        const applies = oi.every(([cg, cv]) => cv.includes(selCode(cg))) && !(ni.length && ni.every(([cg, cv]) => cv.includes(selCode(cg))));
        if (!applies) {
          if (o) errors.push(g.naMsg || (oi.length ? `${g.name} ${o.code} is only available with ${oi.map(([cg, cv]) => cg + ' ' + cv.join('/')).join(' + ')} — not with ${oi.map(([cg]) => selCode(cg) || 'this ' + cg.toLowerCase()).join(' + ')}.` : `${g.name} ${o.code} is not available with ${ni.map(([cg, cv]) => cv.join('/')).join(' + ')}.`));
          chosen[g.name] = o ? o.code : undefined;
          continue;
        }
      }
      if (!o && g.def) { o = g.def; }
      if (!o) {
        if (g.optional) { notes.push(`${g.name} not specified (optional${g.note ? ': ' + g.note : ''}).`); chosen[g.name] = null; continue; }
        const pr = g.opts.map(x => x.listPrice || 0); const mn = Math.min(...pr), mx = Math.max(...pr);
        minAdd += mn; maxAdd += mx; missing.push({ group: g.name, min: mn, max: mx, opts: g.opts.map(x => ({ code: x.code, desc: x.desc, price: x.listPrice })) });
        chosen[g.name] = undefined;
        lines.push({ type: 'unknown', group: g.name, code: '?', desc: 'Required — not specified' + (g.onlyIf ? ' (' + g.note + ')' : ''), price: null });
        continue;
      }
      chosen[g.name] = o.code;
      if (o.listPrice == null) warnings.push(`${g.name} ${o.code}: no price in the 2027.01 list — ask Austria.`);
      hwSum += o.listPrice || 0;
      lines.push({ type: o.code ? 'opt' : 'assumed', group: g.name, code: o.code || '—', desc: o.desc + (o.code ? '' : ' (standard, no code)') + (o.plOnly ? ' [price list only]' : ''), price: o.listPrice });
      if (o.caution && !o.code) warnings.push(o.caution);
      if (o.plOnly) warnings.push(`${g.name} ${o.code}: in the 2027.01 price list but not in the current datasheet — confirm availability with Austria.`);
    }
    // rules
    const inSet = (gname, vals) => vals.includes(chosen[gname] === undefined || chosen[gname] === null ? '\u0000' : chosen[gname]);
    for (const rule of m.rules || []) {
      if (!Object.entries(rule.if).every(([ig, iv]) => inSet(ig, iv))) continue;
      if (rule.require) { const [rg, rv] = Object.entries(rule.require)[0]; if (chosen[rg] !== undefined && !inSet(rg, rv)) errors.push(rule.msg); }
      if (rule.forbid) { const [fg, fv] = Object.entries(rule.forbid)[0]; if (inSet(fg, fv)) errors.push(rule.msg); }
    }
    // software
    const swLines = [];
    W.forEach(g => {
      const v = sw[g.idx];
      let desc;
      if (v == null) desc = g.default != null ? (g.list ? g.list[g.default] : g.default) + ' (default, no code)' : 'Not specified — factory default';
      else if (g.list) desc = g.list[v] || ('Unknown value ' + v);
      else desc = v;
      if (v != null && g.list && !g.list[v]) errors.push(`${g.name}: “${g.prefix}${v}” is not a valid value.`);
      swLines.push({ type: 'sw', group: g.name, code: v == null ? '—' : g.prefix + v, desc, price: 0 });
    });
    const sr = m.softwareRules || [];
    const val = name => { const g = W.find(x => x.name === name); return g ? (sw[g.idx] != null ? sw[g.idx] : g.default) : null; };
    if (sr.includes('sameSignalType')) {
      const a = val('Output 1 signal'), b = val('Output 2 signal'), t = x => x == null ? null : (+x >= 5 ? 'current' : 'voltage');
      if (a && b && t(a) !== t(b)) errors.push('Both analogue outputs must be the same type (both voltage or both current).');
    }
    if (sr.includes('noUnitMix')) {
      const us = m.lists.measurandsUS || [], ms = [val('Output 1 measurand'), val('Output 2 measurand')].filter(x => x && x !== '10');
      if (ms.some(x => us.includes(x)) && ms.some(x => !us.includes(x))) errors.push('SI and US units cannot be mixed in one order.');
    }
    if (sr.includes('scaleOrder')) {
      [['SAL', 'SAH'], ['SBL', 'SBH']].forEach(([lo, hi]) => {
        const gl = W.find(g => g.prefix === lo), gh = W.find(g => g.prefix === hi);
        const l = gl && (sw[gl.idx] ?? gl.default), h = gh && (sw[gh.idx] ?? gh.default);
        if (l != null && h != null && +l >= +h) errors.push(`Scaling ${lo}${l} must be lower than ${hi}${h}.`);
      });
    }
    if (sr.includes('gaXorP')) {
      const ga = W.find(g => g.prefix === 'GA'), pp = W.find(g => g.prefix === 'P');
      if (ga && pp && sw[ga.idx] != null && sw[pp.idx] != null) errors.push('Choose either an analogue output signal (GA…) or the RS485 protocol (P1) — not both.');
    }
    if (sr.includes('gaEqualsGb')) {
      const ga = W.find(g => g.prefix === 'GA'), gb = W.find(g => g.prefix === 'GB');
      if (ga && gb && sw[ga.idx] != null && sw[gb.idx] != null && String(sw[ga.idx]) !== String(sw[gb.idx])) errors.push('Output signal 1 and 2 must be equal (GA and GB the same).');
    }
    if (sr.includes('gaOrPRequired')) {
      const ga = W.find(g => g.prefix === 'GA'), pp = W.find(g => g.prefix === 'P');
      if (ga && pp && sw[ga.idx] == null && sw[pp.idx] == null) warnings.push('Output must be stated: an analogue output code (GA…) or Modbus RTU (P1).');
    }
    for (const r of m.swRequiresSw || []) {
      const used = W.some(g => r.prefixes.includes(g.prefix) && sw[g.idx] != null);
      const need = W.find(g => g.prefix === r.requires);
      if (used && need && sw[need.idx] == null) errors.push(r.msg);
    }
    for (const r of m.swValueRules || []) {
      const wg = W.find(g => g.prefix === r.when.prefix);
      if (!wg || sw[wg.idx] == null || !r.when.values.includes(String(sw[wg.idx]))) continue;
      if (r.requireHw) { const gg = H.find(x => x.name === r.requireHw.group); const c = gg ? ((sel[gg.idx] || gg.def || {}).code ?? '') : null; if (gg && !r.requireHw.codes.includes(c)) errors.push(r.msg); }
      if (r.requireSw) { const g2 = W.find(g => g.prefix === r.requireSw.prefix); const v = g2 ? (sw[g2.idx] ?? g2.default) : null; if (g2 && !r.requireSw.values.includes(String(v))) errors.push(r.msg); }
    }
    for (const r of m.swRequired || []) {
      const gg = H.find(x => x.name === r.group), wg = W.find(x => x.prefix === r.prefix);
      if (gg && wg && r.codes.includes((sel[gg.idx] || gg.def || {}).code) && sw[wg.idx] == null) warnings.push(r.msg);
    }
    for (const r of m.swRequiresHw || []) {
      const used = W.some(g => r.prefixes.includes(g.prefix) && sw[g.idx] != null);
      const gg = H.find(x => x.name === r.group);
      if (used && gg && !r.codes.includes((sel[gg.idx] || {}).code)) errors.push(r.msg);
    }
    unknown.forEach(u => { lines.push({ type: 'unknown', group: '—', code: u, desc: 'Not in the ' + p.code + ' ordering guide', price: null }); warnings.push(`“${u}” is not a valid ${p.code} code — ignored in price.`); });
    if (redundant.length) notes.push(`Standard options written explicitly (${redundant.join(', ')}) — per datasheet these have no code; dropped in the normalised code.`);
    if (missing.length) warnings.push(`Required but not specified: ${missing.map(x => x.group).join(', ')}.`);
    // canonical codes
    const hwCodes = H.map(g => { const o = sel[g.idx]; return o && o.code ? o.code : ''; }).join('');
    const swCodes = W.map(g => sw[g.idx] != null && String(sw[g.idx]) !== String(g.default) ? g.prefix + sw[g.idx] : '').join('');
    const hwCode = p.code + (hwCodes ? '-' + hwCodes : '');
    const canonical = p.code + ((hwCodes + swCodes) ? '-' + hwCodes + swCodes : '');
    const hwKey = p.code + '|' + H.map(g => { const o = sel[g.idx]; return o && o.code ? o.code : ''; }).filter(Boolean).sort().join(',');
    let list = hwSum + minAdd, kind = 'configured', stockRef = null;
    if (!opts.noStock && this.stockHW) {
      const st = this.stockHW.get(hwKey);
      if (st) { kind = 'stock'; stockRef = st.stock; list = st.stock.price;
        notes.unshift(`Hardware matches stock configuration ${st.stock.code} (“${st.stock.desc}”) — stock price €${fmt2(st.stock.price)} applies; software setup differences don't change price.`); }
    }
    return { ok: true, kind, model: true, source: m.source, code: (raw || canonical).toUpperCase(), canonical, hwCode, hwKey,
      product: p, desc: p.name, cat: p.cat, list, configured: hwSum, minAdd, maxAdd, lines, swLines, missing, warnings, notes, errors,
      stockAlts: p.stock.filter(s => s !== stockRef).map(s => Object.assign({ shared: 0 }, s)), sd: p.baseSpecial != null ? p.baseSpecial : null,
      complete: !missing.length && !unknown.length && !errors.length, sel, sw };
  };

  PriceEngine.prototype.ruleFor = function (prodCode) {
    const rules = this.data.discountRules;
    return rules.find(r => r.products && r.products.includes(prodCode)) || rules.find(r => r.id === 'std');
  };

  /* ---------- Code decoding ---------- */
  PriceEngine.prototype.findProduct = function (n) {
    for (const e of this.prodIndex) if (n.startsWith(e.key)) return e;
    return null;
  };

  PriceEngine.prototype.suggest = function (input, limit = 8) {
    const n = norm(input);
    if (!n) return [];
    const out = [];
    for (const p of this.products) {
      const k = norm(p.code);
      if (k.startsWith(n) || n.startsWith(k)) out.push({ code: p.code, desc: p.name, type: 'product', score: 0 });
      else if (k.includes(n)) out.push({ code: p.code, desc: p.name, type: 'product', score: 1 });
    }
    for (const [k, s] of this.stock) if (k.startsWith(n)) out.push({ code: s.stock.code, desc: 'Stock: ' + s.stock.desc, type: 'stock', score: 0.5 });
    for (const [k, a] of this.acc) if (k.startsWith(n)) out.push({ code: a.code, desc: a.desc, type: 'item', score: 0.7 });
    out.sort((a, b) => a.score - b.score || a.code.length - b.code.length);
    return out.slice(0, limit);
  };

  // DP segmentation of option string
  function segment(prod, rest) {
    const opts = [];
    for (const g of prod.groups) for (const o of g.opts) opts.push({ n: norm(o.code), o, gi: g.idx });
    opts.sort((a, b) => b.n.length - a.n.length);
    const memo = new Map();
    let calls = 0;
    function best(i, used, last) {
      if (i >= rest.length) return { cost: 0, items: [] };
      const key = i + '|' + used + '|' + last;
      if (memo.has(key)) return memo.get(key);
      if (++calls > 200000) return { cost: 1e9, items: [] };
      let res = null;
      const consider = (cost, item, ni, nu, nl) => {
        const r = best(ni, nu, nl);
        const c = cost + r.cost;
        if (!res || c < res.cost) res = { cost: c, items: [item].concat(r.items) };
      };
      for (const x of opts) {
        if (used & (1 << x.gi)) continue;
        if (rest.startsWith(x.n, i)) consider(x.gi < last ? 3 : 0, { type: 'opt', text: x.n, opt: x.o, gi: x.gi }, i + x.n.length, used | (1 << x.gi), x.gi);
      }
      for (const p of PARAMS) {
        p.re.lastIndex = i;
        const m = p.re.exec(rest);
        if (m) consider(1, { type: 'param', text: m[0], label: p.label(m) }, i + m[0].length, used, last);
      }
      consider(50, { type: 'unknown', text: rest[i] }, i + 1, used, last);
      memo.set(key, res);
      return res;
    }
    const r = best(0, 0, -1);
    // merge consecutive unknown chars
    const items = [];
    for (const it of r.items) {
      const prev = items[items.length - 1];
      if (it.type === 'unknown' && prev && prev.type === 'unknown') prev.text += it.text;
      else items.push(Object.assign({}, it));
    }
    return items;
  }

  /** Decode any code: configured product, stock config, or accessory/item. */
  PriceEngine.prototype.decode = function (input, opts) {
    opts = opts || {};
    const raw = String(input || '').trim();
    const n = norm(raw);
    if (!n) return { ok: false, error: 'Enter a part code.' };

    // 1) exact accessory / item code
    if (this.acc.has(n)) {
      const a = this.acc.get(n);
      return { ok: true, kind: 'item', code: a.code, desc: a.desc, list: a.price, sd: a.sd, product: null,
               usedWith: [...a.products], warnings: a.price === 0 ? ['Listed at 0 € — service/programme item; check conditions in the description.'] : [], lines: [] };
    }
    // 2) product
    const hit = this.findProduct(n);
    if (!hit) {
      let sug = [];
      for (let k = n.length; k >= 2 && !sug.length; k--) sug = this.suggest(n.slice(0, k));
      return { ok: false, error: `No product or item in the 2027.01 list matches “${raw}”.`, suggestions: sug };
    }
    const p = hit.prod;
    let rest = n.slice(hit.key.length).replace(/^[-_/.]+/, '');
    if (this.models[p.code]) return this.decodeModel(p, this.models[p.code], rest, raw, opts);
    let stockHit = opts.noStock ? null : (this.stock.get(n) || this.stock.get(norm(p.code) + '-' + rest));
    const items = rest ? segment(p, rest) : [];
    const lines = [{ type: 'base', code: p.code, desc: p.name, price: p.base }];
    const usedG = new Set();
    const warnings = [], notes = [];
    for (const it of items) {
      if (it.type === 'opt') {
        usedG.add(it.gi);
        lines.push({ type: 'opt', group: p.groups[it.gi].name, code: it.opt.code, desc: it.opt.desc, price: it.opt.price, sd: it.opt.sd });
      } else if (it.type === 'param') {
        lines.push({ type: 'param', group: 'Software setup', code: it.text, desc: it.label + ' — no price impact', price: 0 });
      } else if (stockHit) {
        lines.push({ type: 'param', group: 'Stock code segment', code: it.text, desc: 'Fixed setting of this stock configuration', price: 0 });
      } else {
        lines.push({ type: 'unknown', group: '—', code: it.text, desc: 'Not recognised for ' + p.code, price: null });
        warnings.push(`Segment “${it.text}” is not a valid ${p.code} option in the 2027.01 list — price excludes it.`);
      }
    }
    // missing groups
    const missing = [];
    let minAdd = 0, maxAdd = 0;
    for (const g of p.groups) {
      if (usedG.has(g.idx)) continue;
      if (g.opts.length === 1) {
        const o = g.opts[0];
        if (o.price === 0) lines.push({ type: 'assumed', group: g.name, code: o.code, desc: o.desc + ' (only choice — assumed)', price: 0 });
        else notes.push(`Optional add-on not in code: ${g.name} ${o.code} (${o.desc}) +€${fmt2(o.price)}.`);
        continue;
      }
      const prices = g.opts.map(o => o.price);
      const mn = Math.min(...prices), mx = Math.max(...prices);
      minAdd += mn; maxAdd += mx;
      missing.push({ group: g.name, min: mn, max: mx, opts: g.opts });
    }
    const configured = lines.reduce((s, l) => s + (l.price || 0), 0);
    const hwKey = p.code + '|' + items.filter(it => it.type === 'opt').map(it => it.text).sort().join(',');
    let hwStock = false;
    if (!stockHit && !opts.noStock && this.stockHW && !items.some(it => it.type === 'unknown')) {
      const st = this.stockHW.get(hwKey);
      if (st) { stockHit = st; hwStock = true; }
    }
    if (missing.length) {
      const costly = missing.filter(m => m.max > 0);
      if (costly.length) warnings.push(`Not specified: ${costly.map(m => m.group).join(', ')} — price could rise by up to €${fmt2(maxAdd - minAdd)} depending on choice.`);
      const free = missing.filter(m => m.max === 0);
      if (free.length) notes.push(`Not specified (all choices free): ${free.map(m => m.group).join(', ')}.`);
    }
    let list = configured + minAdd;
    let kind = 'configured';
    if (stockHit) {
      kind = 'stock'; list = stockHit.stock.price;
      notes.unshift(hwStock
        ? `Hardware matches stock configuration ${stockHit.stock.code} (“${stockHit.stock.desc}”) — stock price €${fmt2(stockHit.stock.price)} applies; the software/setup part of the code has no price impact.`
        : `Exact stock configuration “${stockHit.stock.desc}” — stock price €${fmt2(stockHit.stock.price)} applies (configured equivalent €${fmt2(configured)}).`);
    }
    const stockAlts = p.stock.filter(s => !stockHit || s !== stockHit.stock).map(s => {
      const nn = norm(s.code);
      const shared = items.filter(it => it.type === 'opt' && nn.includes(it.text)).length;
      return Object.assign({ shared }, s);
    });
    return {
      ok: true, kind, code: raw.toUpperCase(), product: p, desc: p.name, cat: p.cat,
      list, configured, minAdd, maxAdd, lines, missing, warnings, notes, stockAlts, hwKey, errors: [],
      swLines: lines.filter(l => l.type === 'param'),
      sd: p.baseSpecial != null ? p.baseSpecial : null,
      complete: missing.length === 0 && !lines.some(l => l.type === 'unknown'),
    };
  };

  /* ---------- Discount, landed cost, selling price ---------- */
  PriceEngine.prototype.discount = function (prodCode, qty, sd, S) {
    if (sd != null) return { basic: 0, qtyDisc: 0, special: sd, total: sd, rule: 'Special discount (replaces basic + quantity)', tierQty: null };
    const r = this.ruleFor(prodCode);
    const basic = r.id === 'std' ? S.basicDiscount : r.basic;
    let qd = 0, next = null;
    const tiers = this.tiersFor(r, S);
    for (let i = 0; i < tiers.length; i++) {
      if (qty >= tiers[i][0]) qd = tiers[i][1];
      else { next = { qty: tiers[i][0], disc: tiers[i][1] }; break; }
    }
    const total = (r.id === 'std' && S.qtyTiers) || S.discountMode === 'add' ? basic + qd : 100 * (1 - (1 - basic / 100) * (1 - qd / 100));
    return { basic, qtyDisc: qd, special: null, total, rule: r.name, next, overMax: r.maxQty && qty > r.maxQty, ruleObj: r };
  };

  /** Purchase quantity tiers: sensors use the admin-set tiers (points added to basic), families use the price-list rule. */
  PriceEngine.prototype.tiersFor = function (r, S) {
    if (r.id === 'std' && S && Array.isArray(S.qtyTiers)) return [[1, 0]].concat(S.qtyTiers.filter(t => +t.qty > 1).map(t => [+t.qty, +t.disc || 0]).sort((a, b) => a[0] - b[0]));
    return r.tiers;
  };
  PriceEngine.prototype.landed = function (netEUR, cat, S, listEUR) {
    const fx = S.fx * (1 + S.fxBuffer / 100);
    const bcd = (S.bcd && S.bcd[cat] != null) ? S.bcd[cat] : 7.5;
    const exw = netEUR * fx;
    const cif = exw * (1 + S.freight / 100);
    const duty = cif * bcd / 100 * (1 + S.sws / 100);
    const other = exw * (S.clearing + S.bank) / 100;
    const cal = +S.calibration || 0;
    const total = cif + duty + other + cal;
    const igst = (cif + duty) * S.igst / 100;
    // Customer direct-import parity: what a customer would pay buying at international list and importing
    const lexw = (listEUR || 0) * S.fx;
    const lcif = lexw * (1 + S.freight / 100);
    const parity = lcif + lcif * bcd / 100 * (1 + S.sws / 100) + lexw * S.clearing / 100;
    return { fx, bcd, exw, freight: cif - exw, duty, other, cal, total, igst, parity };
  };

  const roundUp = (v, step) => step > 1 ? Math.ceil(v / step) * step : Math.round(v * 100) / 100;

  PriceEngine.prototype.evaluate = function (price, landed, ch, S, lim) {
    lim = lim || { t: ch.target, w: ch.floor };
    const gm = price > 0 ? (price - landed) / price * 100 : -Infinity;
    const deductions = price * ((ch.commission || 0) + (ch.fee || 0) + S.warranty) / 100 + price * S.coc / 100 * S.creditDays / 365;
    const contribution = price - landed - deductions;
    let level = 'rep';
    if (price < landed * (1 + (S.minMarkup != null ? +S.minMarkup : 2.5) / 100) - 1e-9) level = 'loss';
    else if (lim.wp != null ? price < lim.wp - 1e-9 : gm < lim.w - 1e-9) level = 'director';
    else if (lim.tp != null ? price < lim.tp - 1e-9 : gm < lim.t - 1e-9) level = 'manager';
    return { price, gm, markup: (price - landed) / landed * 100, contribution, contribPct: contribution / price * 100, deductions, level, approval: S.approvals[level] };
  };

  /* ---------- Quantity slabs ---------- */
  const slabLabel = s => s.max ? (s.min === s.max ? String(s.min) : s.min + '–' + s.max) : s.min + '+';
  PriceEngine.prototype.slabOf = function (qty, slabs) { let i = 0; slabs.forEach((s, k) => { if (qty >= s.min) i = k; }); return i; };
  /** Target and walk-away gross margins (%) for a channel in slab i. */
  PriceEngine.prototype.slabGM = function (ch, i, S) {
    const sl = S.slabs[i], p = Math.min(100, Math.max(0, +sl.p || 0)) / 100;
    let w1 = ch.walk1 != null ? +ch.walk1 : (ch.target + ch.floor) / 2;
    w1 = Math.min(ch.target, Math.max(ch.floor, w1));
    const shift = (w1 - ch.floor) * p;
    return { t: ch.target - shift, w: w1 - shift };
  };

  /* ---------- Austria special net prices (exact hardware match only) ---------- */
  PriceEngine.prototype.specialKey = function (dec) {
    if (!dec || !dec.ok) return null;
    if (dec.kind === 'item') return 'I|' + norm(dec.code);
    return dec.hwKey || null;
  };
  const spCache = new WeakMap();
  PriceEngine.prototype.specialMap = function (list) {
    if (!list || !list.length) return null;
    if (spCache.has(list)) return spCache.get(list);
    const m = new Map();
    for (const e of list) { const d = this.decode(e.code); const k = this.specialKey(d); if (k && !(d.errors && d.errors.length) && +e.net > 0) m.set(k, e); }
    spCache.set(list, m); return m;
  };
  PriceEngine.prototype.specialFor = function (dec, S) { const m = this.specialMap(S.special); return m ? m.get(this.specialKey(dec)) || null : null; };

  /** Check a list of special-price rows ({code, net, note}) for the admin table. */
  PriceEngine.prototype.checkSpecials = function (list, S) {
    const seen = new Map();
    return list.map((e, i) => {
      const d = this.decode(e.code), k = this.specialKey(d);
      const r = { i, e, d, key: k, status: 'ok', msg: '' };
      if (!d.ok) { r.status = 'bad'; r.msg = d.error || 'Code not recognised'; return r; }
      if (d.errors && d.errors.length) { r.status = 'bad'; r.msg = 'Not orderable: ' + d.errors[0]; return r; }
      if (!(+e.net > 0)) { r.status = 'bad'; r.msg = 'No valid price'; return r; }
      if (seen.has(k)) { r.status = 'warn'; r.msg = 'Same hardware as row ' + (seen.get(k) + 1) + ' — this later row wins'; }
      seen.set(k, i);
      if (!d.complete) { r.status = 'warn'; r.msg = (r.msg ? r.msg + '; ' : '') + 'Code incomplete — only this exact hardware gets the price'; }
      const std = this.discount(d.product ? d.product.code : null, 1, d.sd, S);
      r.list = d.list; r.stdNet = d.list * (1 - std.total / 100); r.vsList = (1 - e.net / d.list) * 100; r.hw = d.hwCode || d.canonical || d.code;
      return r;
    });
  };

  /** Turn spreadsheet rows (arrays of cell strings) into special-price entries. */
  PriceEngine.prototype.parseSpecialRows = function (rows) {
    const out = [], skipped = [];
    const num = v => { let t = String(v == null ? '' : v).replace(/[€\s]|EUR/gi, ''); if (/^\d{1,3}(\.\d{3})*,\d+$/.test(t)) t = t.replace(/\./g, '').replace(',', '.'); else if (/^\d+,\d{1,4}$/.test(t)) t = t.replace(',', '.'); else t = t.replace(/,/g, ''); return /^-?\d+(\.\d+)?$/.test(t) ? +t : NaN; };
    for (const row of rows) {
      const cells = row.map(c => String(c == null ? '' : c).trim());
      if (!cells.some(Boolean)) continue;
      let ci = -1;
      for (let j = 0; j < cells.length; j++) { const c = cells[j]; if (!c || !/[A-Z]/i.test(c) || !/\d/.test(c) || /\s{2,}/.test(c)) continue; const d = this.decode(c); if (d.ok) { ci = j; break; } }
      if (ci < 0) { skipped.push(cells.filter(Boolean).join(' | ')); continue; }
      let net = NaN, note = [];
      for (let j = ci + 1; j < cells.length; j++) { const v = num(cells[j]); if (isNaN(net) && !isNaN(v) && v > 0) net = v; else if (cells[j] && isNaN(v)) note.push(cells[j]); }
      out.push({ code: norm(cells[ci]), net: isNaN(net) ? 0 : Math.round(net * 100) / 100, note: note.join(' · ').slice(0, 120) });
    }
    return { rows: out, skipped };
  };

  /** CSV / TSV / semicolon text → rows */
  function parseDelimited(text) {
    text = String(text).replace(/^\uFEFF/, '');
    const first = text.split(/\r?\n/).find(l => l.trim()) || '';
    const cnt = ch => first.split(ch).length - 1;
    const dl = cnt('\t') ? '\t' : cnt(';') > cnt(',') ? ';' : ',';
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; continue; }
      if (c === '"') q = true; else if (c === dl) { row.push(cur); cur = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cur); rows.push(row); row = []; cur = ''; } else cur += c;
    }
    if (cur || row.length) { row.push(cur); rows.push(row); }
    return rows;
  }

  /** Full price build-up for one line (slab-based). */
  PriceEngine.prototype.price = function (dec, qty, chId, S, opts = {}) {
    qty = Math.max(1, Math.floor(+qty || 1));
    const tq = Math.max(1, Math.floor(+opts.tierQty || qty));
    const prodCode = dec.product ? dec.product.code : null;
    const sp = this.specialFor(dec, S);
    const disc = sp ? { basic: 0, qtyDisc: 0, special: null, specialPrice: sp, total: (1 - sp.net / dec.list) * 100, rule: 'Special price from E+E Austria' }
                    : this.discount(prodCode, tq, dec.sd, S);
    const net = sp ? +sp.net : dec.list * (1 - disc.total / 100);
    const cat = dec.product ? dec.product.cat : (opts.cat || 'Humidity');
    const L = this.landed(net, cat, S, dec.list);
    const ch = S.channels.find(c => c.id === chId) || S.channels[0];
    const si = this.slabOf(tq, S.slabs), lim = this.slabGM(ch, si, S);
    const target = roundUp(L.total / (1 - lim.t / 100), S.rounding);
    const floor = roundUp(L.total / (1 - lim.w / 100), S.rounding);
    let opening = roundUp(target * (1 + S.headroom / 100), S.rounding);
    let capped = false;
    if (L.parity > 0 && opening > L.parity && target <= L.parity) { opening = Math.max(target, roundUp(L.parity, S.rounding)); capped = true; }
    lim.tp = target; lim.wp = floor;
    const bands = { opening: this.evaluate(opening, L.total, ch, S, lim), target: this.evaluate(target, L.total, ch, S, lim), floor: this.evaluate(floor, L.total, ch, S, lim) };
    let nudge = null;
    const nx = S.slabs[si + 1];
    if (nx && !opts.noNudge && nx.min <= tq * 1.5 + 5) {
      const r2 = this.price(dec, nx.min, chId, S, { noNudge: true, cat: opts.cat });
      nudge = { qty: nx.min, slab: slabLabel(nx), target2: r2.bands.target.price, unitSaving: target - r2.bands.target.price, landedSaving: L.total - r2.L.total };
    }
    return { qty, disc, net, L, ch, lim, si, slab: slabLabel(S.slabs[si]), bands, nudge, special: sp, openingCappedByParity: capped,
             parityWarn: target > L.parity && L.parity > 0 };
  };

  /** All quantity slabs for a decoded item; the slab containing `qty` is priced at qty itself. */
  PriceEngine.prototype.ladder = function (dec, chId, S, qty) {
    qty = Math.max(1, Math.floor(+qty || 1)); const cur = this.slabOf(qty, S.slabs);
    return S.slabs.map((s, i) => Object.assign({ q: i === cur ? qty : s.min, label: slabLabel(s), current: i === cur }, this.price(dec, i === cur ? qty : s.min, chId, S, { noNudge: true })));
  };

  /* ---------- Public (locked) mode: selling-price factors without cost data ---------- */
  PriceEngine.prototype.discState = function (prodCode, qty, sd, F) {
    if (sd != null) return { key: 'sd:' + sd, next: null };
    const r = this.ruleFor(prodCode);
    let ti = 0, next = null;
    const tiers = r.id === 'std' && F && F.stdTiers ? F.stdTiers.map(q => [q]) : r.tiers;
    tiers.forEach((t, i) => { if (qty >= t[0]) ti = i; else if (!next) next = t[0]; });
    return { key: r.id + ':' + ti, next, overMax: r.maxQty && qty > r.maxQty, rule: r };
  };

  PriceEngine.prototype.publicFactors = function (S) {
    const states = {};
    for (const r of this.data.discountRules) this.tiersFor(r, S).forEach((t, i) => { states[r.id + ':' + i] = this.discount(r.products ? r.products[0] : null, t[0], null, S).total; });
    const sds = new Set();
    for (const p of this.products) { if (p.baseSpecial != null) sds.add(p.baseSpecial); for (const a of p.acc) if (a.sd != null) sds.add(a.sd); }
    for (const v of sds) states['sd:' + v] = v;
    const cats = [...new Set(Object.keys(S.bcd).concat(this.products.map(p => p.cat).filter(Boolean)))];
    const S0 = Object.assign({}, S, { calibration: 0 });
    const k0 = 1 - S.channels[0].target / 100;   // reference scaling — keeps raw landed factors out of the file
    const m = {}, par = {};
    for (const [k, tot] of Object.entries(states)) {
      m[k] = {};
      for (const c of cats) { const L = this.landed(1 - tot / 100, c, S0, 1); par[c] = L.parity; m[k][c] = L.total / k0; }
    }
    const cal = +S.calibration || 0;
    const r = S.channels.map(ch => S.slabs.map((s, i) => { const g = this.slabGM(ch, i, S); return [k0 / (1 - g.t / 100), k0 / (1 - g.w / 100)]; }));
    const c = S.channels.map(ch => S.slabs.map((s, i) => { const g = this.slabGM(ch, i, S); return [cal / (1 - g.t / 100), cal / (1 - g.w / 100)]; }));
    const sp = {};
    const mp = this.specialMap(S.special);
    if (mp) for (const [key, e] of mp) { const d = this.decode(e.code); const L = this.landed(+e.net, d.product ? d.product.cat : 'Humidity', S, d.list); sp[key] = L.total / k0; }
    const mm = 1 + (S.minMarkup != null ? +S.minMarkup : 2.5) / 100;
    return { v: 3, stdTiers: this.tiersFor(this.data.discountRules.find(r => r.id === 'std'), S).map(t => t[0]), bl: k0 * mm, cb: cal * mm, rounding: S.rounding, headroom: S.headroom, gst: S.gst, parity: par, m, r, c, sp, approvals: S.approvals,
      slabs: S.slabs.map(s => ({ min: s.min, max: s.max })), ch: S.channels.map(ch => ({ id: ch.id, name: ch.name })) };
  };

  PriceEngine.prototype.pricePublic = function (dec, qty, chId, F, opts = {}) {
    qty = Math.max(1, Math.floor(+qty || 1));
    const tq = Math.max(1, Math.floor(+opts.tierQty || qty));
    const prodCode = dec.product ? dec.product.code : null;
    const st = this.discState(prodCode, tq, dec.sd, F);
    const cat = dec.product ? dec.product.cat : 'Humidity';
    const ci = Math.max(0, F.ch.findIndex(c => c.id === chId)), ch = F.ch[ci];
    const si = this.slabOf(tq, F.slabs);
    const spb = F.sp && F.sp[this.specialKey(dec)];
    let base, ct = 0, cf = 0;
    if (spb != null) base = spb;
    else { const f = F.m[st.key] && (F.m[st.key][cat] != null ? F.m[st.key][cat] : F.m[st.key]['Humidity']); if (f == null) return null; base = dec.list * f; ct = F.c[ci][si][0]; cf = F.c[ci][si][1]; }
    const target = roundUp(base * F.r[ci][si][0] + ct, F.rounding), floor = roundUp(base * F.r[ci][si][1] + cf, F.rounding);
    const parity = dec.list * (F.parity[cat] || 0);
    let opening = roundUp(target * (1 + F.headroom / 100), F.rounding), capped = false;
    if (parity > 0 && opening > parity && target <= parity) { opening = Math.max(target, roundUp(parity, F.rounding)); capped = true; }
    const block = base * (F.bl || 0) + (spb != null ? 0 : (F.cb || 0));
    const ev = p => this.evaluatePublic(p, target, floor, F, block);
    let nudge = null;
    const nx = F.slabs[si + 1];
    if (nx && !opts.noNudge && nx.min <= tq * 1.5 + 5) {
      const r2 = this.pricePublic(dec, nx.min, chId, F, { noNudge: true });
      nudge = { qty: nx.min, slab: slabLabel(nx), target2: r2.bands.target.price, unitSaving: target - r2.bands.target.price };
    }
    return { qty, ch, si, block, slab: slabLabel(F.slabs[si]), bands: { opening: ev(opening), target: ev(target), floor: ev(floor) }, parity, openingCappedByParity: capped,
             parityWarn: target > parity && parity > 0, nudge, overMax: st.overMax, rule: st.rule };
  };

  PriceEngine.prototype.evaluatePublic = function (price, target, floor, F, block) {
    const level = price >= target - 1e-9 ? 'rep' : price >= floor - 1e-9 ? 'manager' : (block && price < block - 1e-9) ? 'loss' : 'director';
    return { price, level, approval: F.approvals[level], vsTarget: (price / target - 1) * 100 };
  };

  PriceEngine.prototype.ladderPublic = function (dec, chId, F, qty) {
    qty = Math.max(1, Math.floor(+qty || 1)); const cur = this.slabOf(qty, F.slabs);
    return F.slabs.map((s, i) => Object.assign({ q: i === cur ? qty : s.min, label: slabLabel(s), current: i === cur }, this.pricePublic(dec, i === cur ? qty : s.min, chId, F, { noNudge: true })));
  };

  function fmt2(v) { return (Math.round(v * 100) / 100).toFixed(2); }

  /** Build a code from selected option codes (configurator). */
  PriceEngine.prototype.build = function (prod, picks) {
    let s = prod.code + '-';
    for (const g of prod.groups) if (picks[g.idx]) s += picks[g.idx];
    return s.replace(/-$/, '');
  };

  /** Parse pasted RFQ lines: "CODE qty" / "CODE<TAB>qty" / "CODE, qty" / "qty x CODE" */
  PriceEngine.prototype.parseBulk = function (text) {
    const out = [];
    for (let line of String(text).split(/\r?\n/)) {
      line = line.trim();
      if (!line) continue;
      let code = line, qty = 1, m;
      if ((m = line.match(/^(\d+)\s*(?:x|pcs|nos|no\.?)\s+(.+)$/i))) { qty = +m[1]; code = m[2]; }
      else if ((m = line.match(/^(.+?)[\s,;\t]+(\d+)\s*(?:pcs|nos|no\.?|units?)?$/i))) { code = m[1]; qty = +m[2]; }
      out.push({ code: code.replace(/[,;]+$/, '').trim(), qty: Math.max(1, qty) });
    }
    return out;
  };

  /** Free-text catalogue search */
  PriceEngine.prototype.search = function (q, limit = 120) {
    const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const res = [];
    const match = s => terms.every(t => s.toLowerCase().includes(t));
    for (const p of this.products) {
      if (match(p.code + ' ' + p.name + ' ' + p.cat)) res.push({ type: 'product', code: p.code, desc: p.name, price: p.base, cat: p.cat });
      for (const g of p.groups) for (const o of g.opts)
        if (match(p.code + ' ' + g.name + ' ' + o.code + ' ' + o.desc)) res.push({ type: 'option', code: p.code + ' › ' + o.code, desc: g.name + ': ' + o.desc, price: o.price, cat: p.cat, prod: p.code });
      for (const s of p.stock) if (match(s.code + ' ' + s.desc)) res.push({ type: 'stock', code: s.code, desc: s.desc, price: s.price, cat: p.cat });
    }
    for (const a of this.acc.values()) if (match(a.code + ' ' + a.desc)) res.push({ type: 'item', code: a.code, desc: a.desc, price: a.price, sd: a.sd, cat: [...a.products].slice(0, 4).join(', ') });
    return res.slice(0, limit);
  };

  const api = { PriceEngine, DEFAULT_SETTINGS, norm, roundUp, parseDelimited, slabLabel };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PE = api;
})(typeof window !== 'undefined' ? window : globalThis);
