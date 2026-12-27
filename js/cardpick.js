// 「💳 刷哪張卡」：選常去的店 → 五張卡的回饋由高到低（入口在首頁，只有 Sin 看得到）
// 官網指定店家、各方案起訖日在 cardrules.js；這裡的 SHOPS 是 Sin 常去、付款方式要特別判斷的店
// 過了方案的 to：該列自動標「已到期，要重查」，不會再被選為第一名
// 列的 need＝還要符合什麼才算（帳單標記、店家登記…），有寫的不會被選為第一名
const CardPick = (() => {
  const { PLANS, STORES, CHECKED, alive } = CardRules;
  const RULE_FROM = '2027-01-01';   // 這天以前先用這天的規則試算
  const WARN_DAYS = 14;             // 到期前幾天開始提醒
  const KEY = 'ba_card_tags';   // 帳單標記掃描結果，只存在這台
  const BILLS = 6;              // 掃最近幾期永豐帳單
  const PAY_TAGS = /^(A|K|C|G)-$/;   // SPORT 官網第六條：明細要顯示 A-/K-/C-/G- 才算指定行動支付

  let _shop = null, _pay = 0, _q = '', _amt = '350', _busy = false, _msg = '';
  let _sport = false, _dawho = 0, _from = '';   // 今天用的達標狀態（可手動改）

  const _row = card => (rate, how, need) => ({ card, rate, how, need: need || '' });
  const R = _row('台新 Richart'), S = _row('永豐 SPORT'), D = _row('永豐大戶'), G = _row('永豐 Green'), E = _row('星展 eco');

  // c＝{ sport: true/false, dawho: 0 沒有/1 大戶/2 大戶Plus, day: 'YYYY-MM-DD' 用哪天的規則, chill: Chill刷名單是否還有效, tagged: SPORT 卡在這家店的帳單出現過 A- }
  const dawho  = (c, need) => D([1, 3.5, 5][c.dawho], ['沒升等，只有基本回饋', '大戶等級，直接刷', '大戶Plus 等級，直接刷'][c.dawho], need);
  const sport5 = (c, how, need) => c.sport ? S(5, how, need) : S(1, '運動沒達標，只有基本回饋');
  const sport2 = (c, need) => S(c.sport ? 2 : 1, c.sport ? '有達標，但這樣付沒有 3% 加碼' : '運動沒達標，只有基本回饋', need);
  const green1 = () => G(1, '不在綠色通路，只有基本回饋');
  const eco = rate => E(rate, rate ? '國內 1%' : '2026 年規則不回饋', '2027 未公布');
  const small = (card, kind) => card(0, `${kind}多半走小額支付平台，沒有回饋`, '看店家');
  const later = () => R(0.3, 'Chill刷新名單要重查', '名單未公布');
  const easy = c => [G(5, '悠遊付綁 Green 卡付'), R(0.3, '悠遊付沒有加碼', '官網沒寫'), sport2(c, '官網沒寫'), dawho(c, '官網沒寫'), eco(1)];
  const food = (c, p) => p === '悠遊付' ? easy(c)
    : p === 'LINE Pay' ? [R(2.3, '先切「Pay著刷」'), sport2(c), dawho(c), green1(), eco(1)]
    : [R(3.3, '先切「好饗刷」'), sport5(c, '用 Apple Pay 感應'), dawho(c), green1(), eco(1)];
  const net = (c, p) => p === '悠遊付' ? easy(c) : [R(3.3, '先切「數趣刷」'), sport2(c), dawho(c), green1(), eco(1)];
  const mall = (c, p) => p === '悠遊付' ? easy(c)
    : [p === 'Apple Pay' ? sport5(c, '用 Apple Pay 感應') : sport2(c), dawho(c), R(0.3, '不在加碼名單'), green1(), eco(1)];
  const none = (r, how) => [S(0, how), D(0, how), G(0, how), R(0, '還沒查到規定', '官網沒寫'), eco(r)];

  // 用大戶卡的悠遊卡付：回饋算在自動加值那一刻，跟在哪家店嗶卡無關（topup＝用自動加值的每期上限算）
  const ezcard = c => [{ ...D([0, 3, 5][c.dawho], ['沒升等，自動加值沒有回饋', '用大戶卡的悠遊卡，自動加值每期最多 100 元', '用大戶卡的悠遊卡，自動加值每期最多 500 元'][c.dawho]), topup: true },
    S(0, '自動加值不算一般消費'), G(0, '自動加值 4% 只給新戶'), R(0, '還沒查到規定', '官網沒寫'), eco(0)];

  // re＝對帳單明細店名（NFKC 後）
  const SHOPS = [
    { name: 'Uber Eats', find: '外送 優步 ubereats', re: /優步|優食|UBER/i, tag: true, pays: ['App 內付款'],
      rows: c => [R(3.3, '先切「好饗刷」'), sport5(c, '用 Apple Pay 付', c.tagged ? '' : '帳單要有 A-'), dawho(c), green1(), eco(1)],
      note: '從 Uber Eats 買全聯、超商的東西，永豐的卡沒有回饋。' },
    { name: 'One Poké', find: 'ono poke 鮭魚', re: /ONO ?POKE/i, pays: ['LINE Pay', 'Apple Pay'], rows: food, note: '店裡能不能感應 Apple Pay 要看店家。' },
    { name: '真飽餐盒', find: '便當', re: /真飽/, pays: ['悠遊付', 'LINE Pay', 'Apple Pay'], rows: food },
    { name: 'Miss Energy', find: 'miss ene', re: /Miss Ene/i, pays: ['LINE Pay', 'Apple Pay'],
      rows: (c, p) => { const a = food(c, p); if (p !== 'LINE Pay') a[0].need = '要登記為餐廳'; return a; } },
    { name: '阿亮水餃', find: '水餃', re: /阿亮/, pays: ['LINE Pay', 'Apple Pay'], rows: food },
    { name: 'World Gym', find: '健身房 運動', re: /WORLD ?GY/i, pays: ['刷卡'],
      rows: c => [c.chill ? R(5, '先切「Chill刷」') : later(), sport5(c, '指定通路，直接刷'), dawho(c), G(5, '綠色通路，不用運動達標'), eco(1)] },
    { name: '得正（門市）', find: '手搖 飲料 烏龍', re: /連加.*得正/, pays: ['LINE Pay', 'Apple Pay'],
      rows: (c, p) => [c.chill ? R(10, '先切「Chill刷」') : p === 'LINE Pay' ? R(2.3, '先切「Pay著刷」') : later(), small(S, '手搖店'), small(D, '手搖店'), small(G, '手搖店'), eco(0)],
      note: '只限獨立門市；從 Uber Eats 點，請看 Uber Eats。' },
    { name: '麥當勞', find: '速食 漢堡', re: /^台灣麥當勞/, pays: ['店內付款'],
      rows: () => [R(3.8, '先切「Pay著刷」，用台新Pay 掃台灣Pay'), small(S, '速食店'), small(D, '速食店'), small(G, '速食店'), eco(0)] },
    { name: '悠遊卡自動加值', find: '公車 捷運 全聯 超商 easycard', re: /自動加值/, pays: ['自動加值'],
      rows: ezcard,
      note: '要用大戶卡那張悠遊卡。' },
    { name: '全聯', find: '超市 px', re: /^全聯/, pays: ['悠遊卡', '悠遊付', '刷卡'],
      rows: (c, p) => { if (p === '悠遊卡') return ezcard(c); const a = none(1, '不算一般消費'); if (p === '悠遊付') a[2] = G(4, '規定寫不限通路', '全聯沒點名'); return a; }, },
    { name: '遠雄廣場', find: 'ifg 商場', re: /遠雄/, pays: ['悠遊付', 'Apple Pay', '刷卡'], rows: mall },
    { name: '蝦皮', find: 'shopee 網購', re: /蝦皮/, pays: ['網購'], rows: net },
    { name: '酷澎', find: 'coupang 網購', re: /COUPA/i, pays: ['網購'], rows: net },
    { name: 'momo', find: '富邦 網購', re: /momo|富邦媒體/i, pays: ['刷卡', '悠遊付'], rows: net },
    { name: 'Claude／ChatGPT', find: 'ai openai anthropic 訂閱', re: /CLAUDE|ANTHROPIC|OPENAI/i, pays: ['訂閱扣款'],
      rows: c => [R(3.3, '先切「數趣刷」'), sport2(c, '官網沒寫'), D(1, '台幣扣款不算國外消費', '官網沒寫'), G(1, '台幣扣款不算國外消費', '官網沒寫'), eco(1)] },
    { name: '迪卡儂', find: 'decathlon 運動用品', re: /迪卡儂|DECATHLON/i, pays: ['Apple Pay', '刷卡'], rows: mall },
    { name: '醫院', find: '國泰 醫療 看診', re: /醫院|醫療/, pays: ['刷卡'], rows: () => none(0, '醫療費不算一般消費') },
  ];

  // ── 官網指定店家（cardrules.js）──
  const _plain = { name: '一般店家', find: '', flags: new Set(), plans: [] };
  function _storeShop(s) {
    const f = s.flags, conv = f.has('conv'), sm = f.has('small'), tsp = s.plans.some(p => p.tspay);
    const mine = s.plans.filter(p => PLANS[p.key].card === '台新 Richart');
    const plans = f.has('food') || f.has('food?') ? [...mine, { key: 'eat', rate: 3.3, need: f.has('food?') ? '要登記為餐廳' : '' }] : mine;
    const named = key => s.plans.find(p => p.key === key);
    const base = card => conv ? card(0, '超商不算一般消費') : small(card, '這類店');
    const ez = conv || f.has('ezcard');
    const rows = (c, p) => {
      if (p === '悠遊卡') return ezcard(c);
      const line = p === 'LINE Pay', easyPay = p === '悠遊付';
      // Richart：LINE Pay 只有 Chill刷、Pay著刷（2.3%）和有標 line 的店；台新Pay 專屬的店要選台新Pay
      const can = easyPay ? [] : plans.filter(x => (p === '台新Pay' || !x.tspay) && (!line || x.key === 'chill' || x.line));
      if (line && !conv) can.push({ key: 'pay', rate: 2.3 });
      const by = (a, b) => (a.need ? 1 : 0) - (b.need ? 1 : 0) || b.rate - a.rate;
      const best = can.filter(x => alive(x.key, c.day)).sort(by)[0], gone = can.filter(x => c.day > PLANS[x.key].to).sort(by)[0];
      const old = gone && (!best || gone.rate > best.rate) ? `；${PLANS[gone.key].name} ${gone.rate}% 已到期` : '';
      const rich = best ? R(best.rate, `先切「${PLANS[best.key].name}」${best.tspay ? '，用台新Pay 付' : ''}${old}`, best.need)
        : easyPay ? R(conv ? 0 : 0.3, '悠遊付沒有加碼', '官網沒寫') : conv ? R(0, '超商不回饋') : R(0.3, `不在加碼名單${old}`, gone ? '名單要重查' : '');
      if (p === '台新Pay') return [rich, ...[S, D, G, E].map(card => card(0, '台新Pay 不適用這張卡，換別的付款方式看'))];
      const sport = conv || sm ? base(S) : easyPay ? sport2(c, '官網沒寫')
        : p === 'Apple Pay' ? sport5(c, '用 Apple Pay 付') : named('sport') && !line ? sport5(c, '指定通路，直接刷') : sport2(c);
      const g = named('green');
      const green = easyPay ? (conv ? G(4, '規定寫不限通路', '超商沒點名') : G(5, '悠遊付綁 Green 卡付'))
        : g && !line ? G(g.rate, '綠色通路，直接刷') : conv || sm ? base(G) : green1();
      return [rich, sport, conv || sm ? base(D) : dawho(c, easyPay ? '官網沒寫' : ''), green, conv ? E(0, '超商可能不回饋', '2027 未公布') : eco(sm ? 0 : 1)];
    };
    const notes = [];
    if (s.plans.some(p => p.key === 'chill')) notes.push('Chill刷要獨立門市或官網；百貨裡的櫃、外送不算。');
    if (f.has('fx')) notes.push('這裡用台幣結帳算；外幣結帳的比例不同，還可能有約 1.5% 手續費。');
    return { name: s.name, find: s.find, re: /$^/, pays: [...(tsp ? ['台新Pay'] : []), ...(conv ? ['悠遊卡'] : []), 'Apple Pay', '刷卡／網購', 'LINE Pay', '悠遊付', ...(ez && !conv ? ['悠遊卡'] : [])], rows, note: notes.join('') };
  }
  const STORE_SHOPS = STORES.map(_storeShop);
  const ALL = [...SHOPS, ...STORE_SHOPS];
  const PLAIN = { ..._storeShop(_plain), note: '餐廳刷 Richart 好饗刷是 3.3%。超商、全聯、醫院、繳費不能這樣算，請搜那個名字。' };

  // 搜尋：店名開頭 → 店名裡有 → 別名／分類（「飼料」「手搖」也找得到）
  const _norm = x => x.normalize('NFKC').toLowerCase().replace(/臺/g, '台').replace(/\s+/g, '');
  function search(q) {
    const k = _norm(q);
    if (!k) return SHOPS;
    const score = s => { const n = _norm(s.name); return n.startsWith(k) ? 0 : n.includes(k) ? 1 : _norm(s.find).includes(k) ? 2 : 9; };
    return ALL.map(s => ({ s, v: score(s) })).filter(x => x.v < 9).sort((a, b) => a.v - b.v).map(x => x.s);
  }

  // ── 期限 ──
  const _ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const _slash = s => s.replace(/-0?/g, '/');
  // 這一列用到哪個方案（Richart 看「先切〇〇刷」，其他卡一張一個方案）
  function _planOf(r) {
    if (r.card === '台新 Richart') { const m = r.how.match(/先切「(.+?)」/); return Object.values(PLANS).find(p => m ? p.name === m[1] : p.name === 'Pay著刷'); }
    return Object.values(PLANS).find(p => p.card === r.card);
  }
  function expiry(day) {
    const left = p => Math.round((new Date(p.to) - new Date(day)) / 864e5);
    const list = Object.values(PLANS).filter(p => p.card !== '星展 eco');
    return { gone: list.filter(p => day > p.to), soon: list.filter(p => day <= p.to && left(p) <= WARN_DAYS) };
  }

  // 單筆估算，沒扣掉這期已經用掉的加碼上限（大戶 400／Plus 1,000、Green 300）
  function _reward(r, a, c) {
    if (r.topup) return Math.min(a * r.rate / 100, [0, 100, 500][c.dawho]);
    if (r.card === '永豐大戶' && r.rate > 1) return a * 0.01 + Math.min(a * (r.rate - 1) / 100, c.dawho === 2 ? 1000 : 400);
    if (r.card === '永豐 Green' && r.rate >= 4) return a * (r.rate - 4) / 100 + Math.min(a * 0.04, 300);
    return a * r.rate / 100;
  }

  function rank(shop, pay, amount, c) {
    return shop.rows(c, pay).map(r => {
      const to = _planOf(r).to;
      return { ...r, to, need: r.need || (c.day > to ? '已到期，要重查' : '') };
    }).map(r => ({ ...r, money: _reward(r, amount, c) }))
      .sort((x, y) => (x.need ? 1 : 0) - (y.need ? 1 : 0) || y.money - x.money || y.rate - x.rate);
  }

  // 同一家店換別的付款方式會更多 → 回傳那個付款方式和最好的卡（只比確定的）
  function betterPay(shop, pay, amount, c) {
    const best = p => { const r = rank(shop, p, amount, c)[0]; return r.need || !r.rate ? null : { pay: p, ...r }; };
    const now = best(pay)?.money || 0;
    return shop.pays.filter(p => p !== pay).map(best).filter(r => r && r.money > now + 1e-9).sort((a, b) => b.money - a.money)[0] || null;
  }

  // ── 帳單標記：只看 SPORT 卡（只有它要 A- 才有加碼），只算有標 tag 的店 ──
  // 帳單交易列只有末四碼、沒有卡名，所以 SPORT 是哪張由 Sin 第一次點選（sport 欄）
  function countTags(txns) {
    const shops = {}, cards = [];
    for (const t of txns) {
      if (!cards.includes(t.last4)) cards.push(t.last4);
      if (t.amount <= 0) continue;
      const s = SHOPS.find(x => x.tag && x.re.test(t.shop.normalize('NFKC')));
      if (!s) continue;
      const by = shops[s.name] = shops[s.name] || {};
      const n = by[t.last4] = by[t.last4] || { yes: 0, no: 0 };
      if (PAY_TAGS.test(t.tag)) n.yes++; else n.no++;
    }
    return { shops, cards: cards.sort() };
  }
  function _saved() {
    try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; }
  }
  const _tagged = (saved, name) => (saved?.shops?.[name]?.[saved.sport]?.yes || 0) > 0;

  async function _scan() {
    if (_busy) return;
    _busy = true; _msg = '讀取永豐帳單…'; _render();
    try {
      const { txns, months, failed } = await Gmail.fetchSinopacTags(BILLS, Importer.loadCCPasswords().sinopac, m => { _msg = m; _paintTags(); });
      if (!months.length) throw new Error(failed[0] || '找不到永豐帳單');
      localStorage.setItem(KEY, JSON.stringify({ months, ...countTags(txns), sport: _saved()?.sport || '' }));
      _msg = failed.length ? `⚠️ ${failed.length} 期沒讀到：${failed[0]}` : '';
    } catch (e) {
      _msg = '⚠️ 沒讀到：' + e.message;
    }
    _busy = false; _render();
  }

  // ── 畫面 ──
  const $ = id => document.getElementById(id);
  const _ctx = () => {
    const now = _ymd(new Date()), day = now < RULE_FROM ? RULE_FROM : now;
    return { sport: _sport, dawho: _dawho, day, chill: alive('chill', day), tagged: _tagged(_saved(), _shop.name) };
  };

  function _build() {
    if ($('cardpick-modal')) return;
    const el = document.createElement('div');
    el.id = 'cardpick-modal';
    el.className = 'modal-overlay hidden';
    el.innerHTML = `
      <div class="modal-sheet">
        <div class="modal-header"><span class="modal-title">💳 刷哪張卡</span><button class="modal-close" id="cardpick-close" aria-label="關閉">✕</button></div>
        <div class="modal-body">
          <div id="cardpick-old" class="goal-msg"></div>
          <input id="cardpick-q" class="field-input" type="search" placeholder="找店家或類別，例如 Nike、手搖、寵物" aria-label="找店家">
          <div id="cardpick-shops" class="chip-row"></div>
          <div id="cardpick-opts"></div>
          <label class="cardpick-line"><span>金額</span><input id="cardpick-amt" class="field-input" type="number" inputmode="numeric" min="1"></label>
          <div id="cardpick-ans"></div>
          <div id="cardpick-list"></div>
          <div id="cardpick-tags"></div>
          <details id="cardpick-rules" class="goal-msg"></details>
        </div>
      </div>`;
    document.body.appendChild(el);
    $('cardpick-close').addEventListener('click', close);
    el.addEventListener('click', e => { if (e.target === el) close(); });
    $('cardpick-q').addEventListener('input', e => { if (!e.isComposing) _search(e.target.value); });
    $('cardpick-q').addEventListener('compositionend', e => _search(e.target.value));   // 注音選完字才搜
    $('cardpick-rules').innerHTML = `<summary>回饋規則和期限（${_slash(CHECKED)} 查官網，指定店家 ${STORES.length} 家）</summary>` + Object.values(PLANS).map(p =>
      `<div class="cardpick-rule"><a href="${p.src}" target="_blank" rel="noopener">${p.card}・${p.name}</a><span>${p.rate}｜${_slash(p.from)}–${_slash(p.to)}</span></div>`).join('');
    $('cardpick-amt').addEventListener('input', e => { _amt = e.target.value; _paintAnswer(); });
  }

  const _chips = (label, opts, cur, act) => `<div class="cardpick-line"><span>${label}</span><div class="chip-row">${
    opts.map((o, i) => `<button class="chip${i === cur ? ' active' : ''}" data-act="${act}" data-i="${i}" aria-pressed="${i === cur}">${o}</button>`).join('')}</div></div>`;

  const MAX_CHIPS = 40;
  // 打字後答案跟著換：目前的店不在結果裡就選第一家；完全找不到就用一般店家算，不留上一家的答案
  function _search(q) {
    _q = q;
    const hit = search(q);
    if (!hit.includes(_shop)) { _shop = hit[0] || PLAIN; _pay = 0; }
    _render();
  }
  function _paintShops() {
    const hit = search(_q), show = hit.slice(0, MAX_CHIPS), el = $('cardpick-shops');
    el.innerHTML = show.map((s, i) => `<button class="chip${s === _shop ? ' active' : ''}" data-i="${i}" aria-pressed="${s === _shop}">${_esc(s.name)}</button>`).join('')
      + (hit.length > MAX_CHIPS ? `<span class="goal-msg">還有 ${hit.length - MAX_CHIPS} 家，再多打幾個字</span>` : '');
    if (!hit.length) el.textContent = `指定店家裡沒有「${_q.trim()}」，下面先當一般店家算`;
    el.querySelectorAll('.chip').forEach(b => b.addEventListener('click', () => { _shop = show[+b.dataset.i]; _pay = 0; _render(); }));
  }
  const _esc = x => x.replace(/&/g, '&amp;').replace(/</g, '&lt;');

  function _paintAnswer() {
    const shop = _shop, a = Number(_amt), ok = a > 0;
    const rows = rank(shop, shop.pays[_pay], ok ? a : 1, _ctx());
    const best = rows[0], win = best.rate > 0 && !best.need;
    const isTop = r => win && !r.need && Math.abs(r.money - best.money) < 1e-9;
    $('cardpick-ans').textContent = win
      ? `刷 ${rows.filter(isTop).map(r => r.card.replace(/^(台新|永豐) ?/, '')).join(' 或 ')}，${best.rate}%` : rows.some(r => r.need === '已到期，要重查') ? '規則已到期，要重查' : '沒有確定有回饋的卡';
    $('cardpick-ans').insertAdjacentHTML('afterbegin', `<small>${_esc(shop.name)}</small>`);
    const alt = betterPay(shop, shop.pays[_pay], ok ? a : 1, _ctx());
    if (alt) $('cardpick-ans').insertAdjacentHTML('beforeend', `<small>店家有收${alt.pay}的話更多：刷 ${alt.card}，${alt.rate}%</small>`);
    $('cardpick-list').innerHTML = rows.map(r => `
      <div class="cardpick-row${isTop(r) ? ' top' : ''}">
        <div><b>${r.card}</b>${r.need ? `<em>${r.need}</em>` : ''}<small>${r.how}${r.rate > 0 && r.card !== '星展 eco' ? `・到 ${_slash(r.to)}` : ''}</small></div>
        <div class="cardpick-rate">${r.rate}%<small>${ok ? `約 ${Math.floor(r.money + 1e-9).toLocaleString('zh-TW')} 元` : '填金額'}</small></div>
      </div>`).join('') + (shop.note ? `<div class="goal-msg">${shop.note}</div>` : '');
  }

  function _paintTags() {
    const el = $('cardpick-tags'), shop = _shop, saved = _saved();
    if (!shop.tag) { el.innerHTML = ''; return; }
    let line = '還沒讀過帳單', pick = '';
    if (saved && !saved.sport) { line = '哪張是 SPORT？點末四碼，選一次就好'; pick = saved.cards.map(c => `<button class="chip" data-card="${c}">${c}</button>`).join(''); }
    else if (saved) {
      const n = saved.shops[shop.name]?.[saved.sport] || { yes: 0, no: 0 };
      line = n.yes ? `✅ 有 A-（${n.yes} 筆），用 Apple Pay 付算 5%`
        : n.no ? `刷過 ${n.no} 筆，都沒有 A-` : `這 ${saved.months.length} 期 SPORT 沒刷過${shop.name}，刷一筆小額，等帳單出來再讀`;
      pick = '<button class="chip" id="cardpick-recard">換卡號</button>';
    }
    el.innerHTML = `<div class="cardpick-taghead"><span>SPORT${saved?.sport ? ` ${saved.sport}` : ''} 帳單有沒有 A-</span>
      <button class="chip" id="cardpick-scan">${_busy ? '讀取中…' : saved ? '重新讀取' : '讀帳單'}</button></div>
      <div class="goal-msg">${line}</div>${pick ? `<div class="chip-row" style="margin-top:8px">${pick}</div>` : ''}<div class="goal-msg" id="cardpick-msg"></div>`;
    $('cardpick-msg').textContent = _msg;   // 錯誤訊息可能含外部文字，不走 innerHTML
    $('cardpick-scan').addEventListener('click', _scan);
    const set = c => { localStorage.setItem(KEY, JSON.stringify({ ...saved, sport: c })); _render(); };
    el.querySelectorAll('[data-card]').forEach(b => b.addEventListener('click', () => set(b.dataset.card)));
    $('cardpick-recard')?.addEventListener('click', () => set(''));
  }

  function _render() {
    if (!$('cardpick-modal')) return;
    const shop = _shop, now = _ymd(new Date()), ex = expiry(now);
    $('cardpick-old').textContent = [
      ex.gone.length ? `⚠️ 已到期，要重查：${ex.gone.map(p => `${p.card} ${p.name}`).join('、')}` : '',
      ex.soon.length ? `⏰ 快到期：${ex.soon.map(p => `${p.name} ${_slash(p.to)}`).join('、')}` : '',
      now < RULE_FROM ? '規則從 2027/1/1 起適用' : ''].filter(Boolean).join('　');
    $('cardpick-amt').value = _amt;
    _paintShops();
    $('cardpick-opts').innerHTML = _chips('怎麼付', shop.pays, _pay, 'pay')
      + _chips('SPORT', ['沒達標', '達標'], _sport ? 1 : 0, 'sport') + _chips('大戶', ['沒有', '大戶', 'Plus'], _dawho, 'dawho')
      + `<div class="goal-msg">${_from}</div>`;
    $('cardpick-opts').querySelectorAll('.chip').forEach(b => b.addEventListener('click', () => {
      const i = +b.dataset.i;
      if (b.dataset.act === 'pay') _pay = i; else if (b.dataset.act === 'sport') _sport = !!i; else _dawho = i;
      _render();
    }));
    _paintAnswer(); _paintTags();
  }

  async function open() {
    _build();
    _q = ''; $('cardpick-q').value = ''; _shop = _shop && SHOPS.includes(_shop) ? _shop : SHOPS[0]; _pay = 0;
    $('cardpick-modal').classList.remove('hidden');
    _from = '讀取回饋達標紀錄…';
    _render();
    await CardGoal.load();
    const s = CardGoal.current();
    if (s.err) { _from = '讀不到回饋達標紀錄，請自己選'; }
    else { _sport = s.sport; _dawho = s.dawho; _from = s.from; }
    _render();
  }
  function close() { $('cardpick-modal')?.classList.add('hidden'); }

  return { open, close, rank, betterPay, countTags, search, expiry, SHOPS, STORE_SHOPS, PLAIN };
})();

window.CardPick = CardPick;
