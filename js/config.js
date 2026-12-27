const CONFIG = {
  APP_VERSION: '3.31.0',
  // 📦 底下的細分類（11/08 新增；12/20 Sin：少用，平常收起，點 📦 才展開）
  CAT_SUB: ['💻', '🔌', '🥄', '🔧'],
  // 紅利折抵算 Sin 的標記（發票備註；帳本公式 sheets.js _invRowFormulas 看它）
  REBATE_SIN_TAG: '[折抵算Sin]',
  CLIENT_ID: '320535010458-j5ud52freto8277f0qp0lr4919b86br4.apps.googleusercontent.com',
  SHEET_ID: '1T2G8leVwJ8EES1GzEcL1bD_NLHe46ylmPPijc-VoKmo',
  SCOPES: 'https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly',
  INVOICE_PROXY_URL: 'https://invoice-proxy.lovelisa00000.workers.dev/',
  EMAIL_WHITELIST: [
    'lovelisa00000@gmail.com',
    'z1237277@gmail.com',
    'ashleyzhanya@gmail.com',
  ],
  TABS: {
    MONTHLY:    '月度帳本',
    SETTLEMENT: 'Bear結算',
    CC:         '信用卡明細',
    INVOICE:    '發票明細',
    ITEMS:      '品項明細',
    RULES:      '商店分類規則',
    MANUAL_LINK: '手記配對',  // 先記的手動帳 ↔ 之後到的發票／信用卡：A 類型(inv/cc) B 鍵 C 決定(same/not/reverted) D 手記鍵 E 建立時間
    CUSTODY:    '代管款',
    CARD_GOAL:  '回饋達標',  // A 月份(刷卡月) B 卡(SPORT/大戶) C 狀態 D 大卡 E 更新時間 F 來源(捷徑/手動)；捷徑由 card-goal-receiver 寫，顯示在 ⬇ 下載／匯入
    SETTLE_SNAP: '結清快照', // 每月結清當下的帳：A 月份 B 拍照時間 C 淨欠款 D 來源 E 明細 JSON [[key,日期,項目,金額,付款人,共用,Bear負擔]]   // 家人放在 Sin 這邊的錢（媽媽禮金）：存入正數、用掉負數，加總＝餘額
  },
  SETTLEMENT_CELL: 'D3',  // 淨額 = B3(Bear欠Sin) - C3(Sin欠Bear)
  MONTHLY_SHEET_ID: 1410303165,   // 月度帳本工作表的數字 ID（從 Sheets URL #gid= 取得）
  INVOICE_SHEET_ID: 1016861424,   // 發票明細
  ITEMS_SHEET_ID:   3922285,      // 品項明細
  DEFAULT_NOTE_CHIPS: ['UberEats', '蝦皮'],
  // App 建立的發票備註含以下關鍵字時，視為信用卡付款平台，自動比對信用卡明細
  CC_PAY_KEYWORDS: ['ubereats', '蝦皮'],
  // 信用卡待填的常吃品項：刷卡店名含 match 任一字串就帶入（比對時不分全半形、大小寫，忽略空白）；價格變動改這裡
  // who：'Sin'／'Bear'＝算那個人；'half'＝兩人平分；'larger'＝算目前金額比較多的人（一樣多算 Sin）
  // group：同組只能選一個；scaleOf：打折（同組已選那項的價格 × factor，算給同一個人）
  // requires：店名還要含這些字才套用（Uber Eats 版放前面）；fees:'half'＝刷卡扣掉品項後的外送費、服務費兩人平分
  SHOP_PRESETS: [
    {
      match: ['ounuo', 'onopoke', 'onepoke'], requires: ['優步'], name: 'One Poké（Uber Eats）', category: '🍴', fees: 'half',
      pairMin: 300,   // 刷卡 ≥ 300 當兩人份、自動選「部分」（一個人吃約 250；2026-12-20 Sin）
      items:  [{ who: 'Sin', icon: '🍣', name: '鮭魚', price: 240 }, { who: 'Bear', icon: '🐟', name: '鮪魚', price: 215 }],
      addons: [
        // Uber Eats 的味噌湯固定買一送一、兩碗共 45（2026-11-08 Sin）：只有 Bear 喝算 Bear，兩人都喝就平分
        { icon: '🍲', name: '味噌湯 Bear 喝', price: 45, who: 'Bear', group: 'soup' },
        { icon: '🍲', name: '味噌湯兩人都喝', price: 45, who: 'half', group: 'soup' },
      ],
    },
    {
      match: ['ounuo', 'onopoke', 'onepoke'], name: 'One Poké', category: '🍴',
      items:  [{ who: 'Sin', icon: '🍣', name: '鮭魚', price: 175 }, { who: 'Bear', icon: '🐟', name: '鮪魚', price: 155 }],
      addons: [{ icon: '🧈', name: '有加豆腐', price: 25, who: 'Sin' }, { icon: '🍲', name: '加味噌湯', price: 30, who: 'Bear' }, { icon: '🛍️', name: '有買袋子', price: 1, who: 'larger' }],
    },
  ],
};

// ── 📦 細分類：按鈕列平常收起，點 📦 才展開；下拉選單縮排在 📦 底下 ──
//   按鈕加 catSubCls(c)；CSS 把「父層沒 .cat-open、自己也沒選中」的 .cat-sub 藏起來
//   快速選盤（.cat-pick-grid，點了就存）：還沒展開時點 📦 只展開不存，再點一次才選 📦
const catSubCls   = c => CONFIG.CAT_SUB.includes(c) ? ' cat-sub' : '';
const catOptLabel = c => CONFIG.CAT_SUB.includes(c) ? `　└ ${c}` : (c || '（未分類）');
document.addEventListener('click', e => {
  const btn = e.target.closest?.('[data-cat]');
  const box = btn?.parentElement;
  if (!box || !box.querySelector('.cat-sub')) return;
  const cat = btn.dataset.cat;
  if (cat === '📦' && box.classList.contains('cat-pick-grid') && !box.classList.contains('cat-open')) {
    box.classList.add('cat-open');
    e.stopPropagation();
    e.preventDefault();
    return;
  }
  if (cat === '📦' || CONFIG.CAT_SUB.includes(cat)) box.classList.add('cat-open');
  else box.classList.remove('cat-open');
}, true);
