if ('serviceWorker' in navigator && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost') {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

document.addEventListener('touchmove', e => {
  if (e.touches.length > 1) e.preventDefault();
}, { passive: false });

// ── 備註快速選項 ─────────────────────────────────────
const NoteChips = (() => {
  const LS_KEY = 'budget_note_chips';

  function getCustom() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '[]'); }
    catch { return []; }
  }

  function all() { return [...CONFIG.DEFAULT_NOTE_CHIPS, ...getCustom()]; }

  function add(label) {
    label = label.trim();
    if (!label) return false;
    const chips = getCustom();
    if (CONFIG.DEFAULT_NOTE_CHIPS.includes(label) || chips.includes(label)) return false;
    chips.push(label);
    localStorage.setItem(LS_KEY, JSON.stringify(chips));
    return true;
  }

  function remove(label) {
    localStorage.setItem(LS_KEY, JSON.stringify(getCustom().filter(c => c !== label)));
  }

  // exclude：這頁已有其他入口的標籤（掃描確認頁的訂購平台）不重複顯示
  function render(inputId, { exclude = [] } = {}) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const next = input.nextElementSibling;
    if (next?.classList.contains('note-chip-row')) next.remove();
    const chips = all().filter(c => !exclude.includes(c));
    if (!chips.length) return;
    const row = document.createElement('div');
    row.className = 'note-chip-row chip-row';
    row.innerHTML = chips.map(c =>
      `<button type="button" class="chip note-chip" data-chip="${c}">${c}</button>`
    ).join('');
    input.after(row);
    row.querySelectorAll('.note-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const inp = document.getElementById(inputId);
        if (!inp) return;
        const cur  = inp.value.trim();
        const tag  = `[${btn.dataset.chip}]`;
        inp.value = cur ? cur + ' ' + tag : tag;
      });
    });
  }

  return { all, getCustom, add, remove, render };
})();
window.NoteChips = NoteChips;

// 匯入前的負責人暫存：發票明細沒有 payer 欄，Bear 代付以備註標籤 [🐨Bear付] 記錄，
// 「匯入月度帳本」（JS importToMonthly / import_to_monthly.py）讀到標籤就寫 D=🐨 Bear
// 我的優惠券折抵（2026-11-08 Sin）：看到發票／刷卡才知道用了券時，在待處理填，存成備註標籤 [🎟️折抵100]；
//   匯入月度帳本時（App importToMonthly／importSingleCC、import_to_monthly.py 同規則）主列記原價（實付＋折抵）、
//   另記一筆 −折抵（共用「-」＝算 Sin）。品項逐項分帳（部分）不支援
window.CouponTag = (() => {
  const RE = /\s*\[🎟️折抵(\d+(?:\.\d+)?)\]/;
  const of    = note => { const m = String(note || '').match(RE); return m ? parseFloat(m[1]) : 0; };
  const strip = note => String(note || '').replace(RE, '').trim();
  const apply = (note, n) => { const base = strip(note); return n > 0 ? (base ? `${base} [🎟️折抵${n}]` : `[🎟️折抵${n}]`) : base; };
  const rowNote = (paid, coupon) => `🎟️ 我的優惠券折抵（原價 ${paid + coupon}，實付 ${paid}）`;
  return { of, strip, apply, rowNote };
})();

window.PayerTag = (() => {
  const TAG = '[🐨Bear付]';
  const has   = note => (note || '').includes(TAG);
  const strip = note => (note || '').split(TAG).join('').replace(/\s{2,}/g, ' ').trim();
  const apply = (note, payer) => {
    const base = strip(note);
    return payer === '🐨 Bear' ? (base ? `${base} ${TAG}` : TAG) : base;
  };
  const payerOf = note => has(note) ? '🐨 Bear' : '🌟 Star';
  return { TAG, has, strip, apply, payerOf };
})();

window.AppMonth = (() => {
  const now = new Date();
  let _y = now.getFullYear(), _m = now.getMonth() + 1;
  function get() { return { year: _y, month: _m }; }
  function set(y, m) { _y = y; _m = m; }
  return { get, set };
})();

document.addEventListener('DOMContentLoaded', () => {
  const verEl = document.getElementById('login-version');
  if (verEl) verEl.textContent = `v${CONFIG.APP_VERSION}`;
  const navVerEl = document.getElementById('nav-version');
  if (navVerEl) navVerEl.textContent = `v${CONFIG.APP_VERSION}`;

  document.getElementById('btn-clear-cache')?.addEventListener('click', async () => {
    if (confirm('確定清除所有快取？App 將重新載入。')) await Auth.clearCache();
  });

  Auth.init((email) => {
    document.getElementById('screen-login').classList.add('hidden');
    document.getElementById('screen-app').classList.remove('hidden');

    const inited = new Set();
    const tabModules = { home: Home, ledger: Ledger, stats: Stats, pending: Pending };

    Router.init();

    Router.onNavigate = (tab) => {
      if (!inited.has(tab) && tabModules[tab]) {
        tabModules[tab].init();
        inited.add(tab);
      } else if (inited.has(tab) && tabModules[tab]?.activate) {
        tabModules[tab].activate(window.AppMonth.get());
      }
    };

    window.Home     = Home;
    window.Ledger   = Ledger;
    window.Pending  = Pending;
    window.Settings = Settings;

    // 初始化首頁
    tabModules.home.init();
    inited.add('home');

    // 捷徑「大戶看完開BUD」用 ?goal 開啟 → 直接到 ⬇ 當月：記上個月等級＋下載帳單
    if (new URLSearchParams(location.search).has('goal')) {
      history.replaceState(null, '', location.pathname);
      if (email === CONFIG.EMAIL_WHITELIST[0]) Importer.open();
    }

    // 每月固定項目（房租／交通費）：當月第一次開 App 時補建
    //   PWA 無背景排程，只能在開啟時觸發；localStorage 記已檢查月份避免每次開都打 API，
    //   Sheets 端本身幂等，換裝置或清快取重跑也不會重複新增。
    (async () => {
      const { year, month } = window.AppMonth.get();
      const ym  = `${year}-${String(month).padStart(2, '0')}`;
      const KEY = 'budget_recurring_checked';
      if (localStorage.getItem(KEY) === ym) return;
      try {
        const created = await Sheets.ensureMonthlyPlaceholders(year, month);
        localStorage.setItem(KEY, ym);
        if (created.length) Home.reload();
      } catch { /* 沒網路或權限不足就下次開 App 再試，不擋啟動 */ }
    })();
  });
});
