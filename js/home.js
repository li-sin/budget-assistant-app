const Home = (() => {
  const now = new Date();
  let _year  = now.getFullYear();
  let _month = now.getMonth() + 1;
  let _bearMonthly = 0;
  let _payYear     = 0;
  let _payMonth    = 0;
  let _allRepayments = [];

  function _fmt(n) { return '$' + Math.abs(n).toLocaleString('zh-TW'); }
  function _ym()   { return `${_year}-${String(_month).padStart(2, '0')}`; }
  function _ymLabel() {
    return `${_year} 年 ${String(_month).padStart(2, '0')} 月`;
  }
  function _isSin() {
    return Auth.getEmail() === CONFIG.EMAIL_WHITELIST[0];
  }

  function _updateMonthLabel() {
    document.getElementById('home-month').textContent = _ymLabel();
  }

  function _renderSummary(rows, settlement, paid) {
    // 花費卡排除中獎等收入（負金額、沒有類別）；抵銷（有類別）照扣；結算 net 仍用全部列
    const spend    = rows.filter(r => r.amount >= 0 || !!r.category);
    const total    = spend.reduce((s, r) => s + r.amount,    0);
    const sinTotal = spend.reduce((s, r) => s + r.sinShare,  0);
    _bearMonthly   = spend.reduce((s, r) => s + r.bearShare, 0);
    // 月淨值：Bear欠Sin（Sin付的bearShare） - Sin欠Bear（Bear付的sinShare）
    const b2s = rows.filter(r => r.payer !== '🐨 Bear').reduce((s, r) => s + r.bearShare, 0);
    const s2b = rows.filter(r => r.payer === '🐨 Bear').reduce((s, r) => s + r.sinShare, 0);
    const net = b2s - s2b - paid;

    document.getElementById('home-total').textContent = _fmt(total);
    document.getElementById('home-sin').textContent   = _fmt(sinTotal);
    document.getElementById('home-bear').textContent  = _fmt(_bearMonthly);

    const settEl = document.getElementById('home-settlement');
    settEl.textContent = _fmt(net);
    settEl.className   = `settlement-val ${net > 0 ? 'amount-expense' : net < 0 ? 'amount-income' : ''}`;

    const cumLbl = document.getElementById('home-cumul-label');
    if (cumLbl) cumLbl.textContent = `累計到 ${_month} 月 Bear 淨負擔 ▸`;
    const cumEl = document.getElementById('home-cumulative');
    if (settlement > 0) {
      cumEl.textContent = `Bear 欠 ${_fmt(settlement)}`;
      cumEl.className   = 'settlement-val settlement-cumul amount-expense';
    } else if (settlement < 0) {
      cumEl.textContent = `Sin 欠 ${_fmt(-settlement)}`;
      cumEl.className   = 'settlement-val settlement-cumul amount-income';
    } else {
      cumEl.textContent = '已結清 ✓';
      cumEl.className   = 'settlement-val settlement-cumul';
    }
  }

  function _renderList(rows) {
    const el = document.getElementById('home-list');
    if (!rows.length) {
      el.innerHTML = '<div class="empty-state"><span>📭</span><p>本月尚無記錄</p></div>';
      return;
    }
    const sorted = [...rows].sort((a, b) => b.date.localeCompare(a.date));
    el.innerHTML = sorted.map(r => {
      const mmdd = r.date.slice(5).replace('-', '/');
      const cat  = r.category || '💳';
      let sub = mmdd;
      if (r.payer === '🐨 Bear') sub += '　Bear付';
      else if (r.shared === '-')  sub += '　個人';
      return `
        <div class="list-item" data-row="${r.rowIndex}" style="cursor:pointer">
          <span class="list-item-icon">${cat}</span>
          <div class="list-item-body">
            <div class="list-item-title">${r.item || '（未命名）'}</div>
            <div class="list-item-sub">${sub}</div>
          </div>
          <div class="list-item-right amount-expense">${_fmt(r.amount)}</div>
        </div>`;
    }).join('');

    el.querySelectorAll('.list-item[data-row]').forEach(item => {
      item.addEventListener('click', () => {
        window.Ledger?.jumpTo({ rowIndex: parseInt(item.dataset.row, 10) });
      });
    });
  }

  function _setLoading() {
    document.getElementById('home-total').textContent      = '…';
    document.getElementById('home-settlement').textContent = '…';
    document.getElementById('home-sin').textContent        = '…';
    document.getElementById('home-bear').textContent       = '…';
    document.getElementById('home-cumulative').textContent = '…';
    document.getElementById('home-list').innerHTML = '<div class="spinner"></div>';
  }

  async function _loadImportBadge() {
    window.Importer?.loadBadge(document.getElementById('home-import-badge'), _year, _month);
  }

  async function _load() {
    _loadImportBadge();
    _setLoading();
    try {
      const ym = _ym();
      const [rows, settlement, repayments] = await Promise.all([
        Sheets.getMonthlyData(_year, _month),
        Sheets.getSettlementUpTo(ym),
        Sheets.getRepayments(),   // 讀不到就整頁顯示錯誤；當成 0 會看起來像沒還過
      ]);
      const monthRepayment = repayments.find(r => r.ym === ym);
      const paid = monthRepayment?.amount || 0;
      _renderSummary(rows, settlement, paid);
      _renderList(rows);
    } catch (e) {
      if (e.message !== 'auth_expired') {
        document.getElementById('home-list').innerHTML =
          `<div class="empty-state"><span>⚠️</span><p>${e.message}</p></div>`;
      }
    }
  }

  // ── Payment Modal ─────────────────────────────────────────────

  function _buildPaymentModal() {
    if (document.getElementById('payment-modal')) return;
    const el = document.createElement('div');
    el.id = 'payment-modal';
    el.className = 'modal-overlay hidden';
    el.innerHTML = `
      <div class="modal-sheet">
        <div class="modal-header">
          <span class="modal-title" id="payment-modal-title">記錄還款</span>
          <button class="modal-close" id="payment-close">✕</button>
        </div>
        <div class="modal-body" id="payment-modal-body">
          <div class="spinner"></div>
        </div>
        <div class="modal-footer">
          <button class="btn-secondary" id="payment-cancel">取消</button>
          <button class="btn-primary" id="payment-submit">儲存</button>
        </div>
      </div>
    `;
    document.body.appendChild(el);
    document.getElementById('payment-close').addEventListener('click',  _closePaymentModal);
    document.getElementById('payment-cancel').addEventListener('click', _closePaymentModal);
    el.addEventListener('click', e => { if (e.target === el) _closePaymentModal(); });
    document.getElementById('payment-submit').addEventListener('click', _submitPayment);
  }

  function _payYm() {
    return `${_payYear}-${String(_payMonth).padStart(2, '0')}`;
  }

  function _payYmLabel() {
    return `${_payYear} 年 ${String(_payMonth).padStart(2, '0')} 月`;
  }

  async function _renderPaymentBody() {
    const body = document.getElementById('payment-modal-body');
    const ym   = _payYm();

    // 讀不到就顯示錯誤，不當成 0（會變成「多還」、結清後全部被刪）
    let rows;
    try { rows = await Sheets.getMonthlyData(_payYear, _payMonth); }
    catch (e) { body.innerHTML = `<div class="empty-state"><span>⚠️</span><p>${e.message}</p></div>`; return; }
    // 月淨值：Bear欠Sin（Sin付的bearShare） - Sin欠Bear（Bear付的sinShare）
    const b2s       = rows.filter(r => r.payer !== '🐨 Bear').reduce((s, r) => s + r.bearShare, 0);
    const s2b       = rows.filter(r => r.payer === '🐨 Bear').reduce((s, r) => s + r.sinShare, 0);
    const netBear   = b2s - s2b;
    const repayment = _allRepayments.find(r => r.ym === ym);
    const paid      = repayment?.amount || 0;
    const remain    = netBear - paid;

    // 結清快照：剩餘 0 → 拍（或更新）快照；剩餘不是 0 且有快照 → 列出結清後的變動
    const settled = paid > 0 && Math.abs(remain) < 0.5;
    let changesHtml = '';
    let changes = [];
    const snap = await Sheets.getSettleSnapshot(ym).catch(() => null);
    if (settled) {
      if (!snap || Math.round(snap.net) !== Math.round(netBear)
          || JSON.stringify(snap.entries) !== JSON.stringify(Sheets.settleEntries(rows).map(e => e.slice(0, 7)))) {
        Sheets.saveSettleSnapshot(ym, rows).catch(e => console.warn('結清快照沒存到', e));
      }
    } else if (snap && paid > 0) {
      changes = Sheets.diffSettleSnapshot(snap, rows);
      const sum = changes.reduce((s, c) => s + (c.after - c.before), 0);
      const gap = Math.round(remain - sum);   // 快照當時就沒剛好 0 的差，獨立列出來
      const tagOf = { mod: ['改了', 'chg-mod'], add: ['新增', 'chg-add'], del: ['刪除', 'chg-del'] };
      const sign = n => (n > 0 ? '+' : n < 0 ? '−' : '') + _fmt(Math.abs(n)).replace('$', '');
      const money = n => (n < 0 ? '−' : '') + _fmt(Math.abs(n));
      const line = (c, i) => {
        const [t, cls] = tagOf[c.kind];
        const d = String(c.date).slice(5).replace('-', '/');
        const desc = c.kind === 'mod'
          ? `Bear 負擔 ${money(c.before)} → ${money(c.after)}${c.oldAmount !== c.amount ? `（金額 ${c.oldAmount} → ${c.amount}）` : ''}`
          : c.kind === 'add' ? `結清後才加的帳，Bear 負擔 ${money(c.after)}` : `原本 Bear 負擔 ${money(c.before)}`;
        const d2 = c.after - c.before;
        return `<div class="settle-chg${c.rowIndex ? ' settle-chg-link' : ''}" data-i="${i}">
            <div><span class="chg-tag ${cls}">${t}</span>${d} ${c.item}<div class="settle-chg-sub">${desc}</div></div>
            <div class="${d2 > 0 ? 'amount-expense' : 'amount-income'}">${sign(d2)}</div>
          </div>`;
      };
      changesHtml = `
        <div class="settle-changes">
          <div class="settle-changes-title">⚠ ${snap.at.slice(5, 10).replace('-', '/')} 結清後有 ${changes.length} 筆變動，差 ${sign(Math.round(remain))}</div>
          <div class="settle-chg-sub">結清當時的快照 vs 現在${changes.some(c => c.rowIndex) ? '，點一筆跳到明細' : ''}${snap.source && snap.source !== 'app' ? `（快照來源：${snap.source}）` : ''}</div>
          ${changes.map(line).join('')}
          ${gap ? `<div class="settle-chg"><div class="settle-chg-sub">${gap < 0 ? `結清後又還了 ${_fmt(-gap)}` : `結清時還差 ${_fmt(gap)}`}</div><div>${sign(gap)}</div></div>` : ''}
          <div class="settle-chg"><div class="settle-chg-sub">合計</div><div><strong>${sign(Math.round(remain))}</strong></div></div>
        </div>`;
    }

    body.innerHTML = `
      <div class="payment-month-pick">
        <button class="month-btn" id="pay-prev-m">◀</button>
        <span class="payment-month-lbl">${_payYmLabel()}</span>
        <button class="month-btn" id="pay-next-m">▶</button>
      </div>
      <div class="payment-summary">
        <div class="payment-row payment-sub">
          <span class="payment-label">Bear 欠 Sin</span>
          <span class="payment-val">${_fmt(b2s)}</span>
        </div>
        <div class="payment-row payment-sub">
          <span class="payment-label">− Sin 欠 Bear</span>
          <span class="payment-val">${s2b ? '−' : ''}${_fmt(s2b)}</span>
        </div>
        <div class="payment-row">
          <span class="payment-label">月淨欠款</span>
          <span class="payment-val ${netBear > 0 ? 'amount-expense' : 'amount-income'}">${netBear >= 0 ? _fmt(netBear) : 'Sin 欠 ' + _fmt(-netBear)}</span>
        </div>
        <div class="payment-row">
          <span class="payment-label">− 已還款</span>
          <span class="payment-val">${paid ? (paid > 0 ? '−' : '+') : ''}${_fmt(paid)}</span>
        </div>
        ${repayment ? `
        <div class="payment-row">
          <span class="payment-label">最後還款日</span>
          <span class="payment-val">${repayment.lastDate}</span>
        </div>` : ''}
        <div class="payment-row payment-remain">
          <span class="payment-label">剩餘</span>
          <span class="payment-val ${remain > 0 ? 'amount-expense' : remain < 0 ? 'amount-income' : ''}">${remain > 0 ? _fmt(remain) : remain < 0 ? '多還 ' + _fmt(-remain) : '已結清 ✓'}</span>
        </div>
      </div>
      ${changesHtml}
      <div class="section-title" style="margin-top:12px">新增還款</div>
      <label class="field-label">金額</label>
      <div class="amount-wrap">
        <span class="amount-prefix">$</span>
        <input type="number" id="payment-amount" class="field-input amount-input"
               min="0" step="1" inputmode="decimal" placeholder="0">
      </div>
      <div class="payment-quick-chips">
        <button class="chip" data-add="100">+100</button>
        <button class="chip" data-add="500">+500</button>
        <button class="chip" data-add="1000">+1000</button>
        ${remain > 0 ? `<button class="chip" data-add="${Math.round(remain)}">全額 ${_fmt(remain)}</button>` : ''}
      </div>
      <p id="payment-error" class="add-error hidden"></p>
    `;

    document.getElementById('pay-prev-m').addEventListener('click', () => {
      _payMonth--;
      if (_payMonth < 1) { _payMonth = 12; _payYear--; }
      _renderPaymentBody();
    });
    document.getElementById('pay-next-m').addEventListener('click', () => {
      _payMonth++;
      if (_payMonth > 12) { _payMonth = 1; _payYear++; }
      _renderPaymentBody();
    });

    body.querySelectorAll('.settle-chg-link').forEach(el => {
      el.addEventListener('click', () => {
        const c = changes[+el.dataset.i];
        _closePaymentModal();
        window.Ledger?.jumpTo({ rowIndex: c.rowIndex, monthlyDate: c.date });
      });
    });

    body.querySelectorAll('.chip[data-add]').forEach(btn => {
      btn.addEventListener('click', () => {
        const inp = document.getElementById('payment-amount');
        inp.value = (parseFloat(inp.value) || 0) + parseInt(btn.dataset.add, 10);
      });
    });
  }

  async function _openPaymentModal() {
    if (!_isSin()) return;
    _buildPaymentModal();

    // 預設為首頁當前顯示的月份
    _payYear  = _year;
    _payMonth = _month;

    const modal = document.getElementById('payment-modal');
    const body  = document.getElementById('payment-modal-body');
    document.getElementById('payment-modal-title').textContent = '記錄還款';
    body.innerHTML = '<div class="spinner"></div>';
    modal.classList.remove('hidden');

    try {
      _allRepayments = await Sheets.getRepayments();
      await _renderPaymentBody();
    } catch (e) {
      body.innerHTML = `<div class="empty-state"><span>⚠️</span><p>${e.message}</p></div>`;
    }
  }

  function _closePaymentModal() {
    document.getElementById('payment-modal')?.classList.add('hidden');
  }

  async function _submitPayment() {
    const amount = parseFloat(document.getElementById('payment-amount')?.value);
    const errEl  = document.getElementById('payment-error');

    if (!amount || amount <= 0) {
      errEl.textContent = '請輸入還款金額';
      errEl.classList.remove('hidden');
      return;
    }

    const btn = document.getElementById('payment-submit');
    btn.disabled    = true;
    btn.textContent = '儲存中…';
    try {
      await Sheets.upsertRepayment(_payYm(), amount);
      // 這次還完剛好結清 → 立刻拍快照（不用等下次打開視窗）
      try {
        const rows = await Sheets.getMonthlyData(_payYear, _payMonth);
        const net  = rows.reduce((s, r) => s + (r.payer === '🐨 Bear' ? -r.sinShare : r.bearShare), 0);
        const prev = _allRepayments.find(r => r.ym === _payYm())?.amount || 0;
        if (Math.abs(net - prev - amount) < 0.5) await Sheets.saveSettleSnapshot(_payYm(), rows);
      } catch (e) { console.warn('結清快照沒存到', e); }
      _closePaymentModal();
      _load();
    } catch (e) {
      errEl.textContent = '儲存失敗：' + e.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled    = false;
      btn.textContent = '儲存';
    }
  }

  // ── 累計結清（2026-12-21 Sin）：點「累計到 N 月」→ 列出沒結清的月份，一次照月份分開記還款 ──
  let _settleList = [];
  function _buildSettleUpModal() {
    if (document.getElementById('settleup-modal')) return;
    const el = document.createElement('div');
    el.id = 'settleup-modal';
    el.className = 'modal-overlay hidden';
    el.innerHTML = `
      <div class="modal-sheet">
        <div class="modal-header">
          <span class="modal-title" id="settleup-title">結清</span>
          <button class="modal-close" id="settleup-close">✕</button>
        </div>
        <div class="modal-body" id="settleup-body"><div class="spinner"></div></div>
        <div class="modal-footer">
          <button class="btn-secondary" id="settleup-cancel">取消</button>
          <button class="btn-primary" id="settleup-submit">記還款</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    const close = () => el.classList.add('hidden');
    document.getElementById('settleup-close').addEventListener('click', close);
    document.getElementById('settleup-cancel').addEventListener('click', close);
    el.addEventListener('click', e => { if (e.target === el) close(); });
    document.getElementById('settleup-submit').addEventListener('click', _submitSettleUp);
  }

  async function _openSettleUp() {
    _buildSettleUpModal();
    const modal = document.getElementById('settleup-modal');
    const body  = document.getElementById('settleup-body');
    const btn   = document.getElementById('settleup-submit');
    document.getElementById('settleup-title').textContent = `結清到 ${_month} 月`;
    body.innerHTML = '<div class="spinner"></div>';
    btn.classList.add('hidden');
    modal.classList.remove('hidden');
    try {
      const months = await Sheets.getSettleMonths(_ym());
      _settleList = months.filter(m => m.remain !== 0);
      const total = _settleList.reduce((s, m) => s + m.remain, 0);
      const money = n => (n < 0 ? '−' : '') + _fmt(n);
      if (!_settleList.length) {
        body.innerHTML = `<div class="empty-state"><span>✓</span><p>到 ${_month} 月都已結清</p></div>`;
        return;
      }
      const ml = ym => `${parseInt(ym.slice(5), 10)} 月`;
      body.innerHTML = `
        <div class="settle-chg-sub" style="margin-bottom:8px">${total >= 0 ? `Bear 匯一筆 ${_fmt(total)}` : `Sin 退 ${_fmt(-total)}`}，會照月份分開記還款，每個月都歸零</div>
        <div class="payment-summary">
          ${_settleList.map(m => `
          <div class="payment-row">
            <span class="payment-label">${ml(m.ym)}${m.remain < 0 ? '<span class="settle-chg-sub">（Sin 多收，記負的還款）</span>' : ''}</span>
            <span class="payment-val ${m.remain > 0 ? 'amount-expense' : 'amount-income'}">${money(m.remain)}</span>
          </div>`).join('')}
          <div class="payment-row payment-remain">
            <span class="payment-label">合計</span>
            <span class="payment-val ${total > 0 ? 'amount-expense' : total < 0 ? 'amount-income' : ''}">${money(total)}</span>
          </div>
        </div>
        ${months.length > _settleList.length ? `<div class="settle-chg-sub">其他月份已是 0，不列</div>` : ''}
        <p id="settleup-error" class="add-error hidden"></p>`;
      btn.textContent = `記 ${_settleList.length} 筆還款`;
      btn.classList.remove('hidden');
    } catch (e) {
      body.innerHTML = `<div class="empty-state"><span>⚠️</span><p>${e.message}</p></div>`;
    }
  }

  async function _submitSettleUp() {
    const btn = document.getElementById('settleup-submit');
    const errEl = document.getElementById('settleup-error');
    const total = _settleList.reduce((s, m) => s + m.remain, 0);
    const pos = _settleList.filter(m => m.remain > 0).map(m => `${parseInt(m.ym.slice(5), 10)} 月`);
    const t = new Date();
    const md = `${t.getMonth() + 1}/${t.getDate()}`;
    btn.disabled = true;
    btn.textContent = '儲存中…';
    try {
      for (const m of _settleList) {
        await Sheets.upsertRepayment(m.ym, m.remain);
        if (m.remain < 0) {
          await Sheets.addRepaymentNote(m.ym,
            `實還 ${m.paid.toLocaleString('zh-TW')}；多收 ${(-m.remain).toLocaleString('zh-TW')} 在 ${md} 結清時抵${pos.length ? `進 ${pos.join('、')}` : '掉'}，改記 ${(m.paid + m.remain).toLocaleString('zh-TW')} 讓本月歸零`);
        }
        try {
          const [y, mo] = m.ym.split('-').map(Number);
          Sheets.invalidateMonth(m.ym);
          await Sheets.saveSettleSnapshot(m.ym, await Sheets.getMonthlyData(y, mo));
        } catch (e) { console.warn('結清快照沒存到', m.ym, e); }
      }
      document.getElementById('settleup-modal').classList.add('hidden');
      _load();
    } catch (e) {
      // 可能已記了一部分：不讓同一份清單再按一次，重開會重算剩下的
      errEl.textContent = '儲存失敗：' + e.message + '。請關掉重開，會只列還沒記的月份';
      errEl.classList.remove('hidden');
      btn.classList.add('hidden');
    } finally {
      btn.disabled = false;
    }
  }

  // ── Shell ─────────────────────────────────────────────────────

  function _buildShell() {
    document.getElementById('tab-home').innerHTML = `
      <div class="home-nav">
        <button class="month-btn" id="home-prev">◀</button>
        <span id="home-month"></span>
        <button class="month-btn" id="home-next">▶</button>
        ${_isSin() ? `
        <button class="month-btn cardpick-btn" id="home-cardpick" title="刷哪張卡">💳</button>
        <button class="month-btn import-btn" id="home-import" title="下載 / 匯入">
          ⬇<span class="import-badge" id="home-import-badge"></span>
        </button>` : ''}
        <button class="month-btn refresh-btn" id="home-refresh" title="重新載入">↺</button>
      </div>

      <div class="card summary-card">
        <div class="summary-top">
          <div>
            <div class="summary-label">總支出</div>
            <div class="summary-value amount-expense" id="home-total">…</div>
          </div>
          <div class="summary-right">
            <div class="home-settlement-btn">
              <div class="summary-label">本月 Bear 淨負擔 ▸</div>
              <div id="home-settlement" class="settlement-val amount-expense">…</div>
            </div>
            <div class="home-settlement-btn" id="home-cumul-btn">
              <div class="summary-label" id="home-cumul-label" style="margin-top:4px;font-size:11px">累計 Bear 淨負擔 ▸</div>
              <div id="home-cumulative" class="settlement-val settlement-cumul">…</div>
            </div>
          </div>
        </div>
        <div class="summary-bottom">
          <span class="share-item share-item-clickable" data-member="sin">Sin <strong id="home-sin">…</strong></span>
          <span class="share-item share-item-clickable" data-member="bear">Bear <strong id="home-bear">…</strong></span>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;margin:20px 0 8px">
        <div class="section-title" style="margin:0">最近記錄</div>
        <button class="settings-gear-btn" id="home-settings-btn" title="設定">⚙️</button>
      </div>
      <div class="card" id="home-list"></div>

      <button class="fab" id="btn-add">＋</button>
    `;

    document.getElementById('home-prev').addEventListener('click', () => {
      _month--;
      if (_month < 1) { _month = 12; _year--; }
      window.AppMonth.set(_year, _month);
      _updateMonthLabel();
      _load();
    });
    document.getElementById('home-next').addEventListener('click', () => {
      _month++;
      if (_month > 12) { _month = 1; _year++; }
      window.AppMonth.set(_year, _month);
      _updateMonthLabel();
      _load();
    });
    document.getElementById('home-refresh').addEventListener('click', () => {
      Sheets.invalidateMonth(_ym());
      Sheets.invalidateCCStatus();
      _load();
      if (_isSin()) window.CardGoal?.load();
    });
    document.getElementById('home-import')?.addEventListener('click', () => {
      window.Importer?.open(_year, _month);
    });
    document.getElementById('home-cardpick')?.addEventListener('click', () => window.CardPick?.open());
    document.getElementById('home-settings-btn').addEventListener('click', () => {
      window.Settings?.open();
    });
    document.querySelectorAll('.share-item-clickable').forEach(el => {
      el.addEventListener('click', () => window.Ledger?.jumpTo({ member: el.dataset.member }));
    });
    document.querySelector('.home-settlement-btn').addEventListener('click', _openPaymentModal);
    document.getElementById('home-cumul-btn').addEventListener('click', _openSettleUp);
    document.getElementById('btn-add').addEventListener('click', () => {
      window.Add?.open();
    });
  }

  function activate({ year, month }) {
    if (year !== _year || month !== _month) {
      _year = year; _month = month;
      _updateMonthLabel();
      _load();
    }
  }

  function init() {
    _buildShell();
    _updateMonthLabel();
    _load();
    if (_isSin()) window.CardGoal?.load();
  }

  return { init, reload: _load, activate, refreshImportBadge: _loadImportBadge };
})();

window.Home = Home;
