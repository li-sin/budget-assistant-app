// 「⬇ 下載 / 匯入」裡的回饋達標，沒確認的在格子和各頁 ⬇ 按鈕加紅點（入口只有 Sin 看得到）：所選月份往回 3 個月，SPORT、大戶有沒有加碼
// 月份＝刷卡的月份。SPORT 達標由 iPhone 捷徑「SPORT提醒」自動寫（card-goal-receiver）；大戶等級讀不到，自己點
const CardGoal = (() => {
  const CARDS = {
    SPORT: ['達標', '沒達標'],
    大戶:  ['大戶Plus', '大戶', '沒有'],
  };
  const GOOD = ['達標', '大戶Plus', '大戶'];
  let _rows = [];
  let _open = null;   // 正在選的格子 { ym, card }
  let _msg  = '';
  let _loaded = false;   // 還沒讀到試算表前不亮紅點
  let _err  = '';   // 讀試算表失敗的訊息
  let _end  = new Date();   // 最新一列是哪個月

  // end 往回 n 個月，新的在前
  function months(n, end) {
    return Array.from({ length: n }, (_, i) => {
      const d = new Date(end.getFullYear(), end.getMonth() - i, 1);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    });
  }
  const _mon = ym => parseInt(ym.slice(5), 10);
  const _payMon = ym => (_mon(ym) + 1) % 12 + 1;   // 兩張卡都是次次月初看得到回饋
  // 達標的那個月，哪幾天的帳有加碼
  // SPORT：官網寫「自每月1日計算至當月月底」
  // 大戶：ym 做到 → 下個月升等；每期帳單看「帳單當月、前一個月」較高的等級 → 下個月和下下個月的帳單都算。結帳日每月 2 日 → ym/3 起，到下下個月 2 日
  //   （官網沒定義「帳單月份」，這裡當成結帳日所在的月份；看入帳日，最後一兩天刷的可能算到下一期）
  const CLOSE = 2;
  function range(ym, card) {
    const y = +ym.slice(0, 4), m = _mon(ym) - 1;
    const [from, to] = card === 'SPORT' ? [new Date(y, m, 1), new Date(y, m + 1, 0)]
      : [new Date(y, m, CLOSE + 1), new Date(y, m + 2, CLOSE)];
    const f = d => `${d.getMonth() + 1}/${d.getDate()}`;
    return `${f(from)}–${f(to)}`;
  }
  const _find = (ym, card) => _rows.find(r => r.ym === ym && r.card === card && r.status);

  function _cell(ym, card) {
    const r = _find(ym, card);
    const thisYm = months(1, new Date())[0];
    const due = todo().some(t => t.ym === ym && t.card === card);
    const none = due ? `還沒確認<small>${_ask(ym, card)}</small>` : ym === thisYm ? '進行中' : ym > thisYm ? '還沒到' : '沒紀錄';
    const cls = !r ? (due ? ' due' : '') : GOOD.includes(r.status) ? ' good' : ' bad';
    const on = _open && _open.ym === ym && _open.card === card ? ' open' : '';
    const kcal = card === 'SPORT' && r && r.kcal ? `<small>${r.kcal.toLocaleString('zh-TW')} 大卡</small>` : '';
    const days = r && GOOD.includes(r.status) ? `<small>${range(ym, card)} 的帳</small>` : '';
    return `<button class="goal-cell${cls}${on}" data-ym="${ym}" data-card="${card}" aria-label="${_mon(ym)} 月 ${card}">${r ? r.status : none}${kcal}${days}</button>`;
  }

  function _render() {
    const el = document.getElementById('importer-goal');
    if (!el) return;
    const ms = months(3, _end);
    el.innerHTML = `
      <div class="goal-grid">
        <span></span><span class="goal-head">SPORT</span><span class="goal-head">大戶</span>
        ${ms.map(ym => `
          <span class="goal-month">${_mon(ym)} 月<small>${_payMon(ym)} 月初看回饋</small></span>
          ${Object.keys(CARDS).map(c => _cell(ym, c)).join('')}
          ${_open && _open.ym === ym ? `
          <div class="goal-pick">
            <span>${_mon(ym)} 月 ${_open.card}</span>
            ${CARDS[_open.card].map(s => `<button class="chip" data-status="${s}">${s}</button>`).join('')}
            ${_find(ym, _open.card) ? '<button class="chip" data-status="">清除</button>' : ''}
          </div>` : ''}`).join('')}
      </div>
      ${_msg ? `<div class="goal-msg">${_msg}</div>` : ''}`;
    el.querySelectorAll('.goal-cell').forEach(b => b.addEventListener('click', () => {
      const same = _open && _open.ym === b.dataset.ym && _open.card === b.dataset.card;
      _open = same ? null : { ym: b.dataset.ym, card: b.dataset.card };
      _msg = '';
      _render();
    }));
    el.querySelectorAll('.goal-pick .chip').forEach(b => b.addEventListener('click', () => _save(b.dataset.status)));
  }

  async function _save(status) {
    const { ym, card } = _open;
    document.querySelectorAll('.goal-pick .chip').forEach(b => { b.disabled = true; });
    try {
      await Sheets.saveCardGoal(ym, card, status);
      _open = null;
      await load();
    } catch (e) {
      _msg = '⚠️ 沒存到：' + e.message;
      _render();
    }
  }

  async function show(year, month) {
    _end = new Date(year, month - 1, 1);
    _open = null;
    await load();
  }

  // ── 還沒確認（紅點）：前兩個月沒有紀錄的（這個月還在進行，不算）──
  // 上個月從哪天起算「該記了」，兩張卡不同：
  // SPORT 運動資料 5 號前要上傳 → 1 號就亮，還來得及到大咖按「更新運動數據」（只開 App 不算；捷徑會補記）；大戶等級第 2 個營業日才更新 → 9 號 20:00 跟捷徑提醒同時
  const DUE = { SPORT: { day: 1, hour: 0 }, 大戶: { day: 9, hour: 20 } };
  const _ask = (ym, card, now = new Date()) => card === '大戶' ? '是什麼等級'
    : ym === months(2, now)[1] && now.getDate() <= 5 ? '5 號前按更新' : '有沒有達標';
  const _started = (card, now) => {
    const { day, hour } = DUE[card];
    return now >= new Date(now.getFullYear(), now.getMonth(), day, hour);
  };
  function todo(now = new Date()) {
    const [last, prev] = months(3, now).slice(1);
    return [last, prev].flatMap(ym => Object.keys(CARDS)
      .filter(c => !_find(ym, c) && (ym !== last || _started(c, now)))
      .map(card => ({ ym, card })));
  }

  // ⬇ 按鈕的紅點跟著那一頁顯示的月份（data-ym 由 Importer.loadBadge 寫）：
  // 看那個月自己的紀錄；當月還在進行，改看上個月，月初打開 App 才提醒得到
  function paint() {
    const [now, last] = months(2, new Date());
    const due = new Set(_loaded ? todo().map(t => t.ym) : []);
    document.querySelectorAll('.import-btn[data-ym]').forEach(b => {
      b.classList.toggle('goal-due', due.has(b.dataset.ym === now ? last : b.dataset.ym));
    });
  }

  async function load() {
    try {
      _rows = await Sheets.getCardGoals();
      _err = _msg = '';
      _render();
    } catch (e) {
      // 讀不到不能顯示成「沒紀錄」，會以為沒達標
      _err = /Unable to parse range/.test(e.message) ? `試算表還沒有「${CONFIG.TABS.CARD_GOAL}」分頁` : `⚠️ 讀不到：${e.message}`;
      const el = document.getElementById('importer-goal');
      if (el) el.innerHTML = `<div class="goal-msg">${_err}</div>`;
    }
    _loaded = !_err;
    paint();
  }

  // 今天刷卡算哪個達標狀態（給「刷哪張卡」預選）。SPORT 看當月，當月還沒紀錄先用上個月的；
  // 大戶看今天這期帳單適用的兩個月（同 range()：ym/3 起到下下個月 2 日），取高的
  function current(now = new Date()) {
    if (!_loaded) return { err: _err || '還沒讀到' };
    const ms = months(3, now);
    const sp = ms.slice(0, 2).find(ym => _find(ym, 'SPORT'));
    const rank = ['沒有', '大戶', '大戶Plus'];
    const dw = (now.getDate() > CLOSE ? ms.slice(0, 2) : ms.slice(1, 3)).filter(ym => _find(ym, '大戶'))
      .map(ym => ({ ym, lv: Math.max(0, rank.indexOf(_find(ym, '大戶').status)) })).sort((a, b) => b.lv - a.lv)[0];
    const from = [
      sp ? `SPORT ${sp === ms[0] ? '' : '先'}用 ${_mon(sp)} 月紀錄` : 'SPORT 沒有紀錄，先當沒達標',
      dw ? `大戶用 ${_mon(dw.ym)} 月紀錄` : '大戶沒有紀錄，先當沒有',
    ].join('；');
    return { sport: !!sp && _find(sp, 'SPORT').status === '達標', dawho: dw ? dw.lv : 0, from };
  }

  return { show, load, paint, todo, months, range, current };
})();

window.CardGoal = CardGoal;
