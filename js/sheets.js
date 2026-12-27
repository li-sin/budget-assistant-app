const Sheets = (() => {
  const BASE = `https://sheets.googleapis.com/v4/spreadsheets/${CONFIG.SHEET_ID}`;

  function _authHeader() {
    return { Authorization: `Bearer ${Auth.getToken()}` };
  }

  const _isDev = location.hostname === '127.0.0.1' || location.hostname === 'localhost';

  async function _apiError(res, label) {
    if (res.status === 401) { if (!_isDev) Auth.logout(); throw new Error('auth_expired'); }
    if (!res.ok) {
      let detail = '';
      try { detail = ': ' + ((await res.json()).error?.message || ''); } catch {}
      throw new Error(`Sheets API ${res.status}${detail}`);
    }
  }

  // 5xx：1→2→4 秒；429（每分鐘讀取額度）：Retry-After 優先，否則 2→4→8→16 秒＋隨機延遲，
  // 避免並行請求同時醒來又一起撞額度。429 代表請求未被執行，寫入重試也不會重複寫。
  // maxRetries＝0：5xx 不重試（刪除列用，重送會刪到下一列）；429 照樣重試。
  async function _fetchRetry(url, opts, maxRetries = 3) {
    for (let i = 0; ; i++) {
      const res = await fetch(url, opts);
      const is429 = res.status === 429;
      const limit = is429 ? 4 : maxRetries;
      if ((!is429 && res.status < 500) || i >= limit) return res;
      let wait;
      if (is429) {
        const ra = parseInt(res.headers.get('Retry-After'), 10);
        wait = (ra > 0 ? ra * 1000 : 2000 * 2 ** i) + Math.random() * 1000;
      } else {
        wait = 1000 * 2 ** i;
      }
      await new Promise(r => setTimeout(r, wait));
    }
  }

  async function _get(range) {
    const url = `${BASE}/values/${encodeURIComponent(range)}`;
    const res = await _fetchRetry(url, { headers: _authHeader() });
    await _apiError(res);
    return res.json();
  }

  async function _append(range, values) {
    const url = `${BASE}/values/${encodeURIComponent(range)}:append`
      + '?valueInputOption=USER_ENTERED&insertDataOption=OVERWRITE';
    const res = await _fetchRetry(url, {
      method: 'POST',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ values }),
    });
    await _apiError(res);
    return res.json();
  }

  async function _update(range, values) {
    const url = `${BASE}/values/${encodeURIComponent(range)}`
      + '?valueInputOption=USER_ENTERED';
    const res = await _fetchRetry(url, {
      method: 'PUT',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ range, values }),
    });
    await _apiError(res);
    return res.json();
  }

  async function _batchUpdate(dataArr) {
    const url = `${BASE}/values:batchUpdate`;
    const res = await _fetchRetry(url, {
      method: 'POST',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data: dataArr }),
    });
    await _apiError(res);
    return res.json();
  }

  // ── Sheet 行數自動擴充 ────────────────────────────────────────
  // tabName → numeric sheet gid（供 insertDimension 用）
  const _tabGids = {
    [CONFIG.TABS.INVOICE]: CONFIG.INVOICE_SHEET_ID,
    [CONFIG.TABS.ITEMS]:   CONFIG.ITEMS_SHEET_ID,
    [CONFIG.TABS.MONTHLY]: CONFIG.MONTHLY_SHEET_ID,
  };
  const _rowCapCache = {};  // { tabName: { maxRow, ts } }

  async function _ensureRowCapacity(tabName, neededRow) {
    const gid = _tabGids[tabName];
    if (!gid) return;
    const CACHE_MS = 2 * 60 * 1000;
    const cached = _rowCapCache[tabName];
    let maxRow = cached && (Date.now() - cached.ts < CACHE_MS) ? cached.maxRow : 0;

    if (!maxRow) {
      // 查詢目前 sheet 行數上限
      const metaUrl = `https://sheets.googleapis.com/v4/spreadsheets/${CONFIG.SHEET_ID}`
        + '?fields=sheets(properties(sheetId,gridProperties(rowCount)))';
      const r = await _fetchRetry(metaUrl, { headers: _authHeader() });
      if (!r.ok) return;
      const meta = await r.json();
      const sp = (meta.sheets || []).find(s => s.properties.sheetId === gid);
      maxRow = sp?.properties?.gridProperties?.rowCount ?? 0;
      _rowCapCache[tabName] = { maxRow, ts: Date.now() };
    }

    if (neededRow <= maxRow) return;

    // 不夠用 → insertDimension 補 1000 行
    const addRows = neededRow - maxRow + 1000;
    const extUrl = `https://sheets.googleapis.com/v4/spreadsheets/${CONFIG.SHEET_ID}:batchUpdate`;
    const r2 = await _fetchRetry(extUrl, {
      method: 'POST',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          insertDimension: {
            range: { sheetId: gid, dimension: 'ROWS', startIndex: maxRow, endIndex: maxRow + addRows },
            inheritFromBefore: true,
          },
        }],
      }),
    });
    if (r2.ok) {
      _rowCapCache[tabName] = { maxRow: maxRow + addRows, ts: Date.now() };
    }
  }

  // ── 月度帳本 ──────────────────────────────────────────────────

  function _parseRow(r, rowIndex) {
    return {
      rowIndex,
      date:       r[0]  || '',
      item:       r[1]  || '',
      amount:     parseFloat(r[2])  || 0,
      payer:      r[3]  || '',
      shared:     r[4] === '部分共用' ? '部分' : (r[4] || ''),
      category:   r[5]  || '',
      sinShare:   parseFloat(r[6])  || 0,
      bearShare:  parseFloat(r[7])  || 0,
      note:       r[8]  || '',
      source:     r[9]  || '',
      sourceLink: r[10] || '',
      importedAt: r[11] || '',
    };
  }

  function _formulaText(value) {
    return String(value ?? '').replace(/"/g, '""');
  }

  function _sheetRef(name) {
    return `'${String(name).replace(/'/g, "''")}'`;
  }

  function _asInvoiceNumber(value) {
    const compact = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const m = compact.match(/[A-Z]{2}\d{8}/);
    return m ? m[0] : '';
  }

  function _dynamicInvoiceLink(invNum, display = invNum, targetCol = 'C') {
    const q = _formulaText(invNum);
    return `=HYPERLINK("#gid=${CONFIG.INVOICE_SHEET_ID}&range=${targetCol}"&MATCH("${q}",${_sheetRef(CONFIG.TABS.INVOICE)}!$C:$C,0),"${_formulaText(display)}")`;
  }

  function _dynamicItemsLink(invNum, display = invNum) {
    const q = _formulaText(invNum);
    // 品項明細沒有這張發票（如 QR 未帶品項）時 MATCH 為 #N/A，退回顯示純號碼
    return `=IFERROR(HYPERLINK("#gid=${CONFIG.ITEMS_SHEET_ID}&range=G"&MATCH("${q}",${_sheetRef(CONFIG.TABS.ITEMS)}!$L:$L,0),"${_formulaText(display)}"),"${_formulaText(display)}")`;
  }

  function _dynamicCCLink(ccGid, date, shop, amount, display = '→') {
    const normalizedAmount = Number(String(amount ?? '').replace(/,/g, ''));
    const key = _formulaText(`${date}|${shop}|${Math.round(normalizedAmount || 0)}`);
    const cc = _sheetRef(CONFIG.TABS.CC);
    return `=HYPERLINK("#gid=${ccGid}&range=A"&MATCH("${key}",ARRAYFORMULA(IFERROR(TEXT(${cc}!$B:$B,"yyyy-mm-dd"),SUBSTITUTE(${cc}!$B:$B,"/","-"))&"|"&${cc}!$D:$D&"|"&IFERROR(ROUND(VALUE(${cc}!$E:$E),0),${cc}!$E:$E)),0),"${_formulaText(display)}")`;
  }

  const CACHE_TTL = 5 * 60 * 1000;  // 5 分鐘
  const _inflightMonthly = {};  // ym key → Promise；同月併發請求共享同一次 fetch（存入後 Home/Ledger 同時 reload 只打一次 API）

  async function getMonthlyData(year, month) {
    const ym  = `${year}-${String(month).padStart(2, '0')}`;
    const key = `ba_monthly_${ym}`;
    const hit = sessionStorage.getItem(key);
    if (hit) {
      const { ts, data } = JSON.parse(hit);
      if (Date.now() - ts < CACHE_TTL) return data;
    }

    if (_inflightMonthly[key]) return _inflightMonthly[key];
    const p = (async () => {
      try {
        const data = await _get(`${CONFIG.TABS.MONTHLY}!A:L`);
        const rows = (data.values || []).slice(1);  // skip header
        const filtered = rows
          .map((r, i) => _parseRow(r, i + 2))  // rowIndex: header=1, data starts at 2
          .filter(r => r.date.startsWith(ym));

        sessionStorage.setItem(key, JSON.stringify({ ts: Date.now(), data: filtered }));
        return filtered;
      } finally {
        // 只清自己：invalidateMonth 作廢舊請求後可能已有新請求佔住這個 key
        if (_inflightMonthly[key] === p) delete _inflightMonthly[key];
      }
    })();
    _inflightMonthly[key] = p;
    return p;
  }

  // ── 信用卡明細 ───────────────────────────────────────────────

  function _normalizeDate(v) {
    return String(v || '').replace(/^'/, '').trim();
  }

  // 首頁徽章每次切月都要問一次下載家數，而這裡是整表讀 CC!A:L（_get 沒有快取），
  // 所以整表只讀一次、就地攤成「每個帳單月份的各家筆數」，之後切月直接查表。
  // 下載完成後由 Importer 呼叫 invalidateCCStatus() 作廢。
  let _ccStatusPromise = null;

  function _fetchCCStatusMap() {
    if (!_ccStatusPromise) {
      _ccStatusPromise = _get(`${CONFIG.TABS.CC}!A:L`).then(data => {
        const map = {};
        const skips = {};
        (data.values || []).slice(1).forEach((r, i) => {
          const bank = r[0] || '';
          const billMonth = _normalizeDate(r[11]);
          if (!bank || !billMonth) return;
          if ((r[7] || '') === '略過') {
            if (!skips[billMonth]) skips[billMonth] = {};
            skips[billMonth][bank] = i + 2;
            return;
          }
          if (!map[billMonth]) map[billMonth] = {};
          map[billMonth][bank] = (map[billMonth][bank] || 0) + 1;
        });
        return { map, skips };
      }).catch(e => {
        _ccStatusPromise = null;
        throw e;
      });
    }
    return _ccStatusPromise;
  }

  function invalidateCCStatus() {
    _ccStatusPromise = null;
  }

  async function getCreditCardImportStatus(year, month) {
    const ym = `${year}-${String(month).padStart(2, '0')}`;
    const banks = ['台新', '星展', '永豐', '富邦'];
    const { map, skips } = await _fetchCCStatusMap();
    const counts = map[ym] || {};
    const skipMap = skips[ym] || {};
    return banks.map(bank => ({
      bank,
      count: counts[bank] || 0,
      skipped: !!skipMap[bank],
      skipRow: skipMap[bank] || 0,
    }));
  }

  async function skipCCBank(year, month, bank, reason = '無帳單') {
    const ym = `${year}-${String(month).padStart(2, '0')}`;
    const colA = await _get(`${CONFIG.TABS.CC}!A:A`);
    const nextRow = (colA.values || []).length + 1;
    await _update(`${CONFIG.TABS.CC}!A${nextRow}:M${nextRow}`, [[
      bank, '', '', '', 0, '', '', '略過', '', '', '', ym, reason,
    ]]);
    const gids = await _fetchSheetIds();
    const ccGid = gids[CONFIG.TABS.CC];
    await _fetchRetry(`${BASE}:batchUpdate`, {
      method: 'POST',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          updateDimensionProperties: {
            range: { sheetId: ccGid, dimension: 'ROWS', startIndex: nextRow - 1, endIndex: nextRow },
            properties: { hiddenByUser: true },
            fields: 'hiddenByUser',
          },
        }],
      }),
    });
    invalidateCCStatus();
  }

  async function unskipCCBank(skipRowIndex) {
    const gids = await _fetchSheetIds();
    const ccGid = gids[CONFIG.TABS.CC];
    const url = `${BASE}:batchUpdate`;
    const res = await _fetchRetry(url, {
      method: 'POST',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          deleteDimension: {
            range: {
              sheetId: ccGid,
              dimension: 'ROWS',
              startIndex: skipRowIndex - 1,
              endIndex: skipRowIndex,
            },
          },
        }],
      }),
    }, 0);   // 刪列不自動重送：第一次其實有成功的話，再送會多刪一列
    await _apiError(res, 'unskipCCBank');
    invalidateCCStatus();
  }

  function invalidateMonth(ym) {
    sessionStorage.removeItem(`ba_monthly_${ym}`);
    delete _inflightMonthly[`ba_monthly_${ym}`];  // 飛行中的舊請求作廢，之後的呼叫重新 fetch
  }

  // ── Bear結算 ──────────────────────────────────────────────────

  async function getSettlement() {
    const data = await _get(`${CONFIG.TABS.SETTLEMENT}!${CONFIG.SETTLEMENT_CELL}`);
    return parseFloat(data.values?.[0]?.[0] ?? '0') || 0;
  }

  // 累計到某月（2026-12-21 Sin）：月份明細 A:D 淨額 − 還款記錄 G:H 已還，只算月份 ≤ ym
  async function getSettlementUpTo(ym) {
    const data = await _get(`${CONFIG.TABS.SETTLEMENT}!A7:H`);
    const num = v => parseFloat(String(v ?? '').replace(/[$,]/g, '')) || 0;
    const isYm = v => /^\d{4}-\d{2}$/.test(String(v ?? '').trim());
    let sum = 0;
    for (const r of data.values || []) {
      if (isYm(r[0]) && r[0].trim() <= ym) sum += num(r[3]);
      if (isYm(r[6]) && r[6].trim() <= ym) sum -= num(r[7]);
    }
    return Math.round(sum);
  }

  // ── 新增月度帳本列 ────────────────────────────────────────────
  // row: 長度 12 的陣列，對應 A~L 欄
  // [date, item, amount, payer, shared, category, sinShare, bearShare, note, source, sourceLink, importedAt]

  // gh：選填 [G, H] 靜態值（逃生口，如中獎獎金自訂分配）；省略時 G/H 交給 buffer 公式
  async function appendMonthlyRow(row, gh = null) {
    const data = await _get(`${CONFIG.TABS.MONTHLY}!A:A`);
    const lastRow = (data.values || []).length;
    const nextRow = lastRow + 1;
    await _ensureRowCapacity(CONFIG.TABS.MONTHLY, nextRow);
    const tab = CONFIG.TABS.MONTHLY;
    const updates = [
      { range: `${tab}!A${nextRow}:F${nextRow}`, values: [[row[0], row[1], row[2], row[3], row[4], row[5]]] },
      { range: `${tab}!I${nextRow}:L${nextRow}`, values: [[row[8], row[9], row[10], row[11]]] },
    ];
    if (gh) updates.push({ range: `${tab}!G${nextRow}:H${nextRow}`, values: [gh] });
    await _batchUpdate(updates);
    const ym = (row[0] || '').slice(0, 7);
    if (ym) invalidateMonth(ym);
  }

  // ── 先記再連發票（手記配對）───────────────────────────────
  //  手動記帳先記（當下分好帳），之後發票／信用卡到了：同金額、日期差 1 天內 → 待處理問「是不是同一筆」。
  //  還沒回答的發票／信用卡匯入時跳過（避免記兩次）；「是」＝發票 J／信用卡 K 標已匯入、用手記那筆的分帳；
  //  「不是」＝之後照常匯入。決定記在「手記配對」頁，同一個鍵以最後一筆為準。Python import_to_monthly.py 同規則。
  const _MANUAL_EXCLUDE_RE = /房租|交通費/;   // 每月固定帳，不會有對應發票
  function _dayIdx(s) {
    const m = _normalizeDate(s).replace(/\//g, '-').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 864e5 : null;
  }
  function manualKeyOf(m) { return [m.date, m.item, Math.round(m.amount), m.importedAt || ''].join('|'); }
  function ccKeyOf(date, shop, amount) { return [_normalizeDate(date).replace(/\//g, '-'), shop, Math.round(amount)].join('|'); }

  async function getManualLinks() {
    try {
      const data = await _get(`${CONFIG.TABS.MANUAL_LINK}!A:D`);
      const map = {};
      (data.values || []).slice(1).forEach(r => { if (r[0] && r[1]) map[`${r[0]}|${r[1]}`] = { decision: r[2] || '', manualKey: r[3] || '' }; });
      return map;
    } catch { return {}; }   // 頁面不存在時當作沒有任何決定
  }

  async function appendManualLink({ kind, key, decision, manualKey = '' }) {
    const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
    await _append(`${CONFIG.TABS.MANUAL_LINK}!A:E`, [[kind, key, decision, manualKey, d.slice(0, 16).replace('T', ' ')]]);
  }

  // rows：月度帳本列（含 date/item/amount/source/sourceLink/importedAt）
  const _COUPON_TAG = '🎟️ 我的優惠券折抵';
  function manualRowsForMatch(rows) {
    // 同一天、同項目的「我的優惠券折抵」負數列：發票／刷卡是實付，所以用原價＋折抵去比
    const coupons = {};
    rows.forEach(r => {
      if (r.source === '手動記帳' && r.amount < 0 && (r.note || '').includes(_COUPON_TAG)) {
        const k = `${r.date}|${r.item}`;
        coupons[k] = (coupons[k] || 0) + r.amount;
      }
    });
    return rows
      .filter(r => r.source === '手動記帳' && r.amount > 0 && !_MANUAL_EXCLUDE_RE.test(r.item || '') && _dayIdx(r.date) !== null)
      .map(r => ({ ...r, matchAmount: r.amount + (coupons[`${r.date}|${r.item}`] || 0) }));
  }

  // 這筆發票／信用卡要不要先問：還沒決定過，且有同金額、日期差 1 天內、還沒跟同類配過的手記帳 → 回傳候選手記
  function manualCandidates(kind, key, date, amount, manualRows, links) {
    if (links[`${kind}|${key}`]) return [];
    const d = _dayIdx(date);
    if (d === null || !(amount > 0)) return [];
    const paired = new Set(Object.entries(links)
      .filter(([k, v]) => k.startsWith(kind + '|') && v.decision === 'same').map(([, v]) => v.manualKey));
    return manualRows.filter(m => (m.matchAmount ?? m.amount) === amount && Math.abs(_dayIdx(m.date) - d) <= 1 && !paired.has(manualKeyOf(m)));
  }

  async function _manualMatchContext() {
    const [mData, links] = await Promise.all([_get(`${CONFIG.TABS.MONTHLY}!A:L`), getManualLinks()]);
    const rows = (mData.values || []).slice(1).map(r => ({
      date: r[0] || '', item: r[1] || '', amount: parseFloat(r[2]) || 0, note: r[8] || '', source: r[9] || '', sourceLink: r[10] || '', importedAt: r[11] || '',
    }));
    return { manualRows: manualRowsForMatch(rows), links };
  }

  async function setCCImported(rowIndex, value) {
    await _update(`${CONFIG.TABS.CC}!K${rowIndex}`, [[!!value]]);
  }

  // 刪手動記帳前呼叫：若它已和發票／信用卡配成同一筆，把那筆改回未匯入並記 reverted，回傳還原了幾筆
  async function revertManualLinks(manualRow) {
    const links = await getManualLinks();
    const mk = manualKeyOf(manualRow);
    const hits = Object.entries(links).filter(([, v]) => v.decision === 'same' && v.manualKey === mk);
    if (!hits.length) return 0;
    const [invData, ccData] = await Promise.all([_get(`${CONFIG.TABS.INVOICE}!C:C`), _get(`${CONFIG.TABS.CC}!A:E`)]);
    for (const [k] of hits) {
      const [kind, ...rest] = k.split('|');
      const key = rest.join('|');
      if (kind === 'inv') {
        const idx = (invData.values || []).findIndex(r => (r[0] || '') === key);
        if (idx > 0) await updateInvoiceImported(idx + 1, false);
      } else {
        const idx = (ccData.values || []).findIndex((r, i) => i > 0 && ccKeyOf(r[1], r[3] || '', parseFloat(r[4]) || 0) === key);
        if (idx > 0) await setCCImported(idx + 1, false);
      }
      await appendManualLink({ kind, key, decision: 'reverted', manualKey: mk });
    }
    return hits.length;
  }

  // ── 代管款（媽媽禮金）：A 日期、B 對象、C 項目、D 金額（存入＋／用掉－）、E 備註、F 建立時間 ──
  async function getCustodyRecords() {
    const data = await _get(`${CONFIG.TABS.CUSTODY}!A:F`);
    return (data.values || []).slice(1)
      .filter(r => r[0] && r[3] !== undefined && r[3] !== '')
      .map(r => ({ date: r[0], who: r[1] || '', item: r[2] || '', amount: parseFloat(String(r[3]).replace(/,/g, '')) || 0, note: r[4] || '' }));
  }

  async function appendCustody({ date, who, item, amount, note = '' }) {
    const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
    await _append(`${CONFIG.TABS.CUSTODY}!A:F`, [[date, who, item, amount, note, d.slice(0, 16).replace('T', ' ')]]);
  }

  // ── 修改月度帳本指定列 ────────────────────────────
  async function updateMonthlyRow(rowIndex, row) {
    const range = `${CONFIG.TABS.MONTHLY}!A${rowIndex}:L${rowIndex}`;
    await _update(range, [row]);
    const ym = (row[0] || '').slice(0, 7);
    if (ym) invalidateMonth(ym);
  }

  // ── 明細 inline 編輯：決定 G/H 怎麼處理（純邏輯，不碰 Sheets）──────
  // keep    ＝不動 G/H（金額／付款人／共用都沒變，保留公式或手動覆蓋）
  // formula ＝還原逐列公式，依新值重算（矩陣見 decisions.md「月度帳本 G/H 計算矩陣」）
  // static  ＝「部分」：Bear 金額來自備註，只能寫靜態值（K 空白時公式算不出來）
  function resolveEditShares(orig, next) {
    const changed = next.amount !== orig.amount || next.payer !== orig.payer || next.shared !== orig.shared;
    if (next.shared !== '部分') return { mode: changed ? 'formula' : 'keep' };

    const note = String(next.note || '').replace(/,/g, '').trim();
    let bear = null;
    if (next.amount < 0) {
      // 中獎獎金列（負金額）：自訂分配記在備註「自訂：Bear 分 N」，H＝-N
      const m = note.match(/Bear 分 (\d+(?:\.\d+)?)/);
      if (m) bear = -parseFloat(m[1]) || 0;
    } else if (/^\d+(\.\d+)?(\s|$)/.test(note)) {
      // 開頭是 Bear 金額；外送帳後面會接「🛵 外送費…」（2026-12-20）
      bear = parseFloat(note);
    }
    if (bear === null) {
      // 舊資料的備註不是金額且這次沒動到分帳相關欄位：不擋、也不動 G/H
      if (!changed && next.note === orig.note) return { mode: 'keep' };
      return { error: '選「部分」時，請填 Bear 負擔金額（數字）' };
    }
    if (next.amount >= 0 && bear > next.amount) return { error: 'Bear 負擔金額不能大於總金額' };
    return { mode: 'static', sin: next.amount - bear, bear };
  }

  // 與 ensure_capacity.py _monthly_g_formula／_monthly_h_formula 同一份公式，改動要一起改
  function _monthlyGHFormulas(r) {
    const bear = '🐨 Bear';
    const items = _sheetRef(CONFIG.TABS.ITEMS);
    const g = `=IF(C${r}="","",IF(E${r}="是",ROUNDDOWN(C${r}/2,0),IF(E${r}="否",IF(D${r}="${bear}",C${r},0),IF(E${r}="-",C${r},IF(E${r}="部分",IF(K${r}="","",IF(K${r}="→",IFERROR(C${r}-VALUE(I${r}),""),C${r}-SUMPRODUCT((${items}!$L:$L=K${r})*IFERROR(VALUE(${items}!$H:$H),0)))),"")))))`;
    const h = `=IF(C${r}="","",IF(E${r}="是",C${r}-G${r},IF(E${r}="否",IF(D${r}="${bear}",0,C${r}),IF(E${r}="-",0,IF(E${r}="部分",IF(K${r}="","",C${r}-G${r}),"")))))`;
    return [g, h];
  }

  // 只寫有編輯的欄位：C 沒改就不碰（保留 =16500+3693 這種算式），J:L 來源／連結／匯入時間一律不碰
  async function updateMonthlyEdit(rowIndex, { date, item, amount, payer, shared, category, note }, { writeAmount, shares }) {
    const tab = CONFIG.TABS.MONTHLY;
    const data = [
      { range: `${tab}!A${rowIndex}:B${rowIndex}`, values: [[date, item]] },
      { range: `${tab}!D${rowIndex}:F${rowIndex}`, values: [[payer, shared, category]] },
      { range: `${tab}!I${rowIndex}`, values: [[note]] },
    ];
    if (writeAmount) data.push({ range: `${tab}!C${rowIndex}`, values: [[amount]] });
    if (shares.mode === 'formula') data.push({ range: `${tab}!G${rowIndex}:H${rowIndex}`, values: [_monthlyGHFormulas(rowIndex)] });
    if (shares.mode === 'static')  data.push({ range: `${tab}!G${rowIndex}:H${rowIndex}`, values: [[shares.sin, shares.bear]] });
    await _batchUpdate(data);
    invalidateMonth(date.slice(0, 7));
  }

  // ── 刪除月度帳本指定列 ────────────────────────────
  async function deleteMonthlyRow(rowIndex, ym) {
    const url = `${BASE}:batchUpdate`;
    const res = await _fetchRetry(url, {
      method: 'POST',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          deleteDimension: {
            range: {
              sheetId: CONFIG.MONTHLY_SHEET_ID,
              dimension: 'ROWS',
              startIndex: rowIndex - 1,  // 0-based
              endIndex: rowIndex,
            },
          },
        }],
      }),
    }, 0);   // 刪列不自動重送：第一次其實有成功的話，再送會多刪一列
    if (res.status === 401) { if (!_isDev) Auth.logout(); throw new Error('auth_expired'); }
    if (!res.ok) throw new Error(`Sheets API ${res.status}`);
    if (ym) invalidateMonth(ym);
    return res.json();
  }

  // ── 發票明細 ──────────────────────────────────────
  function _parseInvoiceRow(r, rowIndex) {
    return {
      rowIndex,
      carrier:   r[0]  || '',
      date:      r[1]  || '',
      invNum:    r[2]  || '',
      shop:      r[3]  || '',
      amount:    parseFloat(r[4]) || 0,
      status:    r[5]  || '',
      category:  r[6]  || '',
      shared:    r[7] === '部分共用' ? '部分' : (r[7] || ''),
      note:      r[8]  || '',
      imported:  r[9]  || '',
      bearShare: r[10] || '',
    };
  }

  async function getInvoiceData() {
    const data = await _get(`${CONFIG.TABS.INVOICE}!A:K`);
    return (data.values || []).slice(1).map((r, i) => _parseInvoiceRow(r, i + 2));
  }

  // ── 品項明細 ──────────────────────────────────────
  function _parseItemRow(r, rowIndex) {
    return {
      rowIndex,
      carrier:     r[0]  || '',
      date:        r[1]  || '',
      invNum:      r[2]  || '',
      shop:        r[3]  || '',
      itemName:    r[4]  || '',
      itemAmount:  parseFloat(r[5]) || 0,
      attribution: r[6]  || '',
      bearShare:   r[7]  || '',
      custom:      r[8]  || '',
      note:        r[9]  || '',
      invStatus:   r[10] || '',
    };
  }

  async function getItemData() {
    const data = await _get(`${CONFIG.TABS.ITEMS}!A:K`);
    return (data.values || []).slice(1).map((r, i) => _parseItemRow(r, i + 2));
  }

  async function updateItemRow(rowIndex, attribution, customBearAmount = null) {
    await _update(`${CONFIG.TABS.ITEMS}!G${rowIndex}`, [[attribution]]);
    if (customBearAmount !== null) {
      await _update(`${CONFIG.TABS.ITEMS}!I${rowIndex}`, [[customBearAmount]]);
    }
  }

  // ── 重複發票號碼查詢（兩段式：先查 C:C 定位，再單列取日期/商店）──
  async function checkDuplicateInvoice(invNum) {
    const data = await _get(`${CONFIG.TABS.INVOICE}!C:C`);
    const rows = (data.values || []).slice(1);
    const matches = rows
      .map((r, i) => ({ rowIndex: i + 2, invNum: r[0] || '' }))
      .filter(r => r.invNum === invNum);
    if (matches.length === 0) return [];
    const details = await Promise.all(
      matches.map(async m => {
        const d = await _get(`${CONFIG.TABS.INVOICE}!B${m.rowIndex}:D${m.rowIndex}`);
        const r = ((d.values || [[]])[0]) || [];
        return { rowIndex: m.rowIndex, date: r[0] || '', invNum: r[1] || invNum, shop: r[2] || '' };
      })
    );
    return details;
  }

  // ── 新增發票明細列（掃描發票用）──────────────────────
  // A=載具 B=日期(YYYY-MM-DD) C=發票號碼(HYPERLINK→品項明細G欄) D=商店
  // E=金額 F=狀態 G=類別 H=是否共用 I=備註 J=已匯入
  async function appendInvoiceRow(carrier, date, invNum, shop, amount, status, category, shared, note) {
    const data      = await _get(`${CONFIG.TABS.INVOICE}!A:A`);
    const lastRow   = (data.values || []).length;
    const newRow    = lastRow + 1;
    const invLink   = _dynamicItemsLink(invNum);
    const row = [carrier, date, invLink, shop, amount, status, category, shared, note, false];
    await _ensureRowCapacity(CONFIG.TABS.INVOICE, newRow);
    await _update(`${CONFIG.TABS.INVOICE}!A${newRow}`, [row]);
    return newRow;
  }

  // ── 新增品項明細列（掃描發票用）──────────────────────
  // A=載具 B=日期(YYYY-MM-DD) C=發票號碼(HYPERLINK→發票明細H欄) D=商店
  // E=品項名稱 F=品項金額 G=歸屬(空=未處理) H=Bear負擔(公式) I=自訂 J=備註
  async function appendItemRows(invoiceInfo, items) {
    const { carrier, date, invNum, shop } = invoiceInfo;
    const data    = await _get(`${CONFIG.TABS.ITEMS}!A:A`);
    const lastRow = (data.values || []).length;
    const rows    = items.map(({ name, amount }, idx) => {
      const r       = lastRow + 1 + idx;
      const invLink = _dynamicInvoiceLink(invNum, invNum, 'H');
      const bearFormula = `=IF(I${r}<>"",I${r},IF(G${r}="🌟 Sin",0,IF(G${r}="🐨 Bear",F${r},IF(G${r}="共用",ROUND(F${r}/2,0),0))))`;
      return [carrier, date, invLink, shop, name, amount, '', bearFormula, '', ''];
    });
    const startRow = lastRow + 1;
    const endRow = lastRow + rows.length;
    await _ensureRowCapacity(CONFIG.TABS.ITEMS, endRow);
    await _batchUpdate([
      { range: `${CONFIG.TABS.ITEMS}!A${startRow}:J${endRow}`, values: rows },
      { range: `${CONFIG.TABS.ITEMS}!L${startRow}:L${endRow}`, values: rows.map(() => [invNum]) },
    ]);
    return lastRow + 1;  // 第一筆品項的列號
  }

  // ── 新增單筆整體品項（無品項→部分 時，讓公式鏈生效）─────
  async function appendSyntheticItemRow(invoiceInfo, { itemName, itemAmount, attribution, customAmount, note = '' }) {
    const { carrier, date, invNum, shop } = invoiceInfo;
    const data    = await _get(`${CONFIG.TABS.ITEMS}!A:A`);
    const r       = (data.values || []).length + 1;
    const invLink = _dynamicInvoiceLink(invNum, invNum, 'H');
    const bearFormula = `=IF(I${r}<>"",I${r},IF(G${r}="🌟 Sin",0,IF(G${r}="🐨 Bear",F${r},IF(G${r}="共用",ROUND(F${r}/2,0),0))))`;
    const row = [carrier, date, invLink, shop, itemName, itemAmount, attribution, bearFormula, customAmount, note];
    await _batchUpdate([
      { range: `${CONFIG.TABS.ITEMS}!A${r}:J${r}`, values: [row] },
      { range: `${CONFIG.TABS.ITEMS}!L${r}:L${r}`, values: [[invNum]] },
    ]);
  }

  // ── 勾選發票明細已匯入（J欄 = TRUE）────────────────────
  async function markInvoiceImported(rowIndex) {
    await _update(`${CONFIG.TABS.INVOICE}!J${rowIndex}`, [[true]]);
  }

  async function setInvoiceImported(rowIndex, imported) {
    await _update(`${CONFIG.TABS.INVOICE}!J${rowIndex}`, [[!!imported]]);
  }

  // ── 發票來源匯入月度帳本 ────────────────────────────
  // 有 invNum 時寫 VLOOKUP 公式（C/E/G/H），發票明細改動後月度帳本自動同步。
  // 無 invNum 時寫靜態值，G/H 沿用 ensure_capacity 的 buffer 公式。
  // ── 月度帳本「發票列」公式（App 匯入、平台連結、Python import_to_monthly.py 三處同一套）──
  //   2026-12-21 Sin 定（公式做法）：發票只要連了刷卡，金額一律用刷卡金額（多＝運費、少＝紅利折抵）；
  //   分帳照發票：是＝平分、否＝Bear、-＝Sin、部分＝發票 Bear 負擔＋差額一半。零頭都算 Bear（INT 往下取）。
  //   刷卡比發票少時預設平分；發票備註有 [折抵算Sin] → 折抵全算 Sin（Bear 照原價）。
  //   舊公式是「刷卡 > 發票+1 才用刷卡金額」、ROUND 四捨五入，舊列不改。
  const REBATE_SIN_TAG = CONFIG.REBATE_SIN_TAG;
  function _invRowFormulas(r) {
    const inv = `'${CONFIG.TABS.INVOICE}'`, cc = `'${CONFIG.TABS.CC}'`;
    const IA  = `IFERROR(VLOOKUP(K${r},${inv}!$C:$E,3,0),0)`;
    const M   = `MATCH(K${r},${cc}!$I:$I,0)`;
    const sinR = `AND(C${r}<${IA},ISNUMBER(SEARCH("${REBATE_SIN_TAG}",IFERROR(VLOOKUP(K${r},${inv}!$C:$I,7,0),""))))`;
    const d   = `(C${r}-${IA})`;
    return {
      cFormula: `=IFERROR(IF(ISNUMBER(${M}),INDEX(${cc}!$E:$E,${M}),IFERROR(VLOOKUP(K${r},${inv}!$C:$E,3,0),"")),"")`,
      eFormula: `=IFERROR(VLOOKUP(K${r},${inv}!$C:$H,6,0),"")`,
      gFormula: `=IFERROR(IF(C${r}="","",C${r}-H${r}),"")`,
      // 「否」＝代墊，要看 D 欄付款人：Bear 付→H=0
      hFormula: `=IFERROR(IF(E${r}="是",IF(${sinR},${IA}-INT(${IA}/2),C${r}-INT(C${r}/2)),IF(E${r}="否",IF(D${r}="🐨 Bear",0,IF(${sinR},${IA},C${r})),IF(E${r}="-",0,IF(E${r}="部分",IFERROR(VLOOKUP(K${r},${inv}!$C:$K,9,0),0)+IF(${sinR},0,${d}-INT(${d}/2)),0)))),"")`,
    };
  }

  async function appendMonthlyFromInvoice({ date, shop, amount, shared, category, note = '', invNum, invRowIndex, source = '發票', payer = '🌟 Star' }) {
    const now        = new Date();
    const importedAt = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
    // 無發票號碼時 K 欄留空：_dynamicInvoiceLink('') 會產生 MATCH("") → #N/A
    const sourceLink = invNum ? _dynamicInvoiceLink(invNum) : '';

    // 讀 A 欄定位最後列
    const data   = await _get(`${CONFIG.TABS.MONTHLY}!A:A`);
    const lastRow = (data.values || []).length;
    const nextRow = lastRow + 1;
    const tab     = CONFIG.TABS.MONTHLY;
    const invSheet = CONFIG.TABS.INVOICE;

    const ccSheet  = CONFIG.TABS.CC;
    const batchData = [];
    if (invNum) {
      const { cFormula, eFormula, gFormula, hFormula } = _invRowFormulas(nextRow);

      batchData.push(
        { range: `${tab}!A${nextRow}:F${nextRow}`, values: [[date, shop, cFormula, payer || '🌟 Star', eFormula, category]] },
        { range: `${tab}!G${nextRow}:H${nextRow}`, values: [[gFormula, hFormula]] },
      );
    } else {
      // 無發票號碼 → 靜態值，G/H 由 buffer 公式計算
      batchData.push(
        { range: `${tab}!A${nextRow}:F${nextRow}`, values: [[date, shop, amount, payer || '🌟 Star', shared, category]] },
      );
    }
    batchData.push({ range: `${tab}!I${nextRow}:L${nextRow}`, values: [[note, source, sourceLink, importedAt]] });

    await _batchUpdate(batchData);

    const ym = (date || '').slice(0, 7);
    if (ym) invalidateMonth(ym);
    // 無發票明細列（查詢明細記帳未填發票號碼）時沒有可勾選的 J 欄
    if (invRowIndex) await markInvoiceImported(invRowIndex);
  }

  // ── 掃描發票直接匯入月度帳本 ────────────────────────────
  // shared: 是/否/部分/-/x；G/H 由月度帳本公式自動計算。
  async function appendMonthlyFromScan(args) {
    return appendMonthlyFromInvoice({ ...args, source: args.source || '掃描發票' });
  }

  // ── 還款記錄（Bear結算 tab G~I 欄）────────────────────────
  // G=月份(YYYY-MM), H=已還金額（累計，同月累加）, I=最後還款日(YYYY-MM-DD)
  async function upsertRepayment(ym, amount) {
    const tab   = CONFIG.TABS.SETTLEMENT;
    const today = new Date();
    const dateStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
    const data  = await _get(`${tab}!G7:I`);
    const rows  = data.values || [];
    const idx   = rows.findIndex(r => r[0] === ym);
    if (idx >= 0) {
      const rowNum  = 7 + idx;
      const current = parseFloat(rows[idx][1]) || 0;
      await _update(`${tab}!G${rowNum}:I${rowNum}`, [[ym, current + amount, dateStr]]);
    } else {
      const lastRow = Math.max(rows.length + 6, 6);  // data 從第 7 列起
      await _update(`${tab}!G${lastRow + 1}:I${lastRow + 1}`, [[ym, amount, dateStr]]);
    }
  }

  // ── 結清快照（2026-12-21 Sin）─────────────────────────────────
  //  某月「有還款、剩餘 0」時存下當時每筆帳的 Bear 負擔；之後剩餘又不是 0，
  //  拿現在的帳跟快照比，列出改了／新增／刪除。一個月一列，明細 JSON 放 E 欄。
  //  key＝日期｜項目｜建立時間（L 欄），金額改了也對得上同一筆；同 key 重複加 #n。
  function settleContrib(r) {
    return r.payer === '🐨 Bear' ? -(r.sinShare || 0) : (r.bearShare || 0);
  }
  function settleEntries(rows) {
    const seen = {};
    return rows.map(r => {
      const base = `${r.date}|${r.item || ''}|${r.importedAt || ''}`;
      seen[base] = (seen[base] || 0) + 1;
      const key = seen[base] > 1 ? `${base}#${seen[base]}` : base;
      return [key, r.date, r.item || '', r.amount || 0, r.payer || '', r.shared || '', Math.round(settleContrib(r) * 100) / 100, r.rowIndex];
    });
  }
  async function getSettleSnapshot(ym) {
    let data;
    try { data = await _get(`${CONFIG.TABS.SETTLE_SNAP}!A2:E`); }
    catch { return null; }   // 分頁還沒建：當作沒有快照
    const row = (data.values || []).find(r => r[0] === ym);
    if (!row) return null;
    let entries = [];
    try { entries = JSON.parse(row[4] || '[]'); } catch { return null; }
    return { ym, at: row[1] || '', net: parseFloat(row[2]) || 0, source: row[3] || '', entries };
  }
  async function saveSettleSnapshot(ym, rows, source = 'app') {
    const tab = CONFIG.TABS.SETTLE_SNAP;
    const entries = settleEntries(rows).map(e => e.slice(0, 7));   // rowIndex 會變，不存
    const net = Math.round(entries.reduce((s, e) => s + e[6], 0));
    const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
    const values = [[ym, d.slice(0, 16).replace('T', ' '), net, source, JSON.stringify(entries)]];
    const data = await _get(`${tab}!A2:A`);
    const idx = (data.values || []).findIndex(r => r[0] === ym);
    const rowNum = idx >= 0 ? idx + 2 : (data.values || []).length + 2;
    // RAW：月份「2026-08」不能被轉成日期（Bear結算 G 欄就是這樣變成序號的）
    const url = `${BASE}/values/${encodeURIComponent(`${tab}!A${rowNum}:E${rowNum}`)}?valueInputOption=RAW`;
    const res = await _fetchRetry(url, {
      method: 'PUT',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ values }),
    });
    await _apiError(res);
  }
  // 信用卡回饋達標（⬇ 下載／匯入）：每月每張卡一列
  async function getCardGoals() {
    const data = await _get(`${CONFIG.TABS.CARD_GOAL}!A2:F`);
    return (data.values || []).filter(r => r[0]).map(r => ({
      ym: r[0], card: r[1] || '', status: r[2] || '',
      kcal: parseInt(String(r[3] || '').replace(/,/g, ''), 10) || 0, source: r[5] || '',
    }));
  }
  // status 空字串＝清除：來源也清掉，捷徑之後才能再寫
  async function saveCardGoal(ym, card, status) {
    const tab  = CONFIG.TABS.CARD_GOAL;
    const rows = (await _get(`${tab}!A2:F`)).values || [];
    const idx  = rows.findIndex(r => r[0] === ym && r[1] === card);
    const rowNum = (idx >= 0 ? idx : rows.length) + 2;
    const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString();
    const kcal = idx >= 0 && status === rows[idx][2] ? rows[idx][3] || '' : '';
    // RAW：月份「2026-12」不能被轉成日期
    const url = `${BASE}/values/${encodeURIComponent(`${tab}!A${rowNum}:F${rowNum}`)}?valueInputOption=RAW`;
    const res = await _fetchRetry(url, {
      method: 'PUT',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ values: [[ym, card, status, kcal, d.slice(0, 16).replace('T', ' '), status ? '手動' : '']] }),
    });
    await _apiError(res);
  }
  // 快照 vs 現在：只列 Bear 負擔有變的（改了／新增／刪除），diff 加總＝現在淨欠款 − 快照淨欠款
  function diffSettleSnapshot(snap, rows) {
    const now  = new Map(settleEntries(rows).map(e => [e[0], e]));
    const then = new Map(snap.entries.map(e => [e[0], e]));
    const out = [];
    for (const [k, e] of now) {
      const old = then.get(k);
      if (!old) { if (e[6]) out.push({ kind: 'add', date: e[1], item: e[2], before: 0, after: e[6], rowIndex: e[7], amount: e[3], oldAmount: null }); }
      else if (Math.abs(old[6] - e[6]) >= 0.5) out.push({ kind: 'mod', date: e[1], item: e[2], before: old[6], after: e[6], rowIndex: e[7], amount: e[3], oldAmount: old[3] });
    }
    for (const [k, o] of then) {
      if (!now.has(k) && o[6]) out.push({ kind: 'del', date: o[1], item: o[2], before: o[6], after: 0, rowIndex: null, amount: null, oldAmount: o[3] });
    }
    return out.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }

  // 累計結清（2026-12-21 Sin）：到 ym 為止每月 淨額／已還／剩餘（月份明細 A:D、還款記錄 G:H）
  async function getSettleMonths(ym) {
    const data = await _get(`${CONFIG.TABS.SETTLEMENT}!A7:H`);
    const num = v => parseFloat(String(v ?? '').replace(/[$,]/g, '')) || 0;
    const isYm = v => /^\d{4}-\d{2}$/.test(String(v ?? '').trim());
    const net = {}, paid = {};
    for (const r of data.values || []) {
      if (isYm(r[0])) net[r[0].trim()] = num(r[3]);
      if (isYm(r[6])) paid[r[6].trim()] = (paid[r[6].trim()] || 0) + num(r[7]);
    }
    return [...new Set([...Object.keys(net), ...Object.keys(paid)])]
      .filter(m => m <= ym).sort()
      .map(m => ({ ym: m, net: net[m] || 0, paid: paid[m] || 0, remain: Math.round((net[m] || 0) - (paid[m] || 0)) }));
  }
  // 還款記錄 J 欄備註（同列已有就用「；」接在後面）
  async function addRepaymentNote(ym, text) {
    const tab  = CONFIG.TABS.SETTLEMENT;
    const data = await _get(`${tab}!G7:J`);
    const idx  = (data.values || []).findIndex(r => r[0] === ym);
    if (idx < 0) return;
    const old = (data.values[idx][3] || '').trim();
    await _update(`${tab}!J${7 + idx}`, [[old ? `${old}；${text}` : text]]);
  }

  // ── Bear結算還款記錄（G7:I 起，每月一行）───────────────────────
  async function getRepayments() {
    const data = await _get(`${CONFIG.TABS.SETTLEMENT}!G7:I`);
    return (data.values || [])
      .filter(r => r[0] && r[1])
      .map(r => ({
        ym:       r[0] || '',   // YYYY-MM
        amount:   parseFloat(r[1]) || 0,
        lastDate: r[2] || '',   // YYYY-MM-DD（最後一次還款日）
      }));
  }

  // ── 信用卡待填 ──────────────────────────────────────────────
  function _parseCCRow(r, rowIndex) {
    return {
      rowIndex,
      bank:     r[0] || '',
      txDate:   r[1] || '',
      shop:     r[3] || '',
      amount:   parseFloat(r[4]) || 0,
      category: r[6] || '',
      shared:   r[7] || '',
      note:     r[9] || '',
      imported: r[10] || '',
    };
  }

  async function getCCPendingData() {
    const data = await _get(`${CONFIG.TABS.CC}!A:L`);
    return (data.values || []).slice(1)
      .map((r, i) => _parseCCRow(r, i + 2))
      .filter(r => r.shared === '' && r.imported !== 'TRUE' && r.shop !== '' && r.amount > 0);
  }

  async function updateCCShared(rowIndex, shared, note) {
    await _batchUpdate([
      { range: `${CONFIG.TABS.CC}!H${rowIndex}`, values: [[shared]] },
      { range: `${CONFIG.TABS.CC}!J${rowIndex}`, values: [[note]] },
    ]);
  }

  async function updateInvoiceShared(rowIndex, shared) {
    await _update(`${CONFIG.TABS.INVOICE}!H${rowIndex}`, [[shared]]);
  }

  // 發票明細 J 欄（已匯入 checkbox）。解除匯入時務必連同月度帳本那列一起刪，
  // 只把旗標改回 FALSE 會讓同一筆被重複匯入（Python patch_undo_import.py 同樣是兩件一起做）。
  async function updateInvoiceImported(rowIndex, value) {
    await _update(`${CONFIG.TABS.INVOICE}!J${rowIndex}`, [[!!value]]);
  }

  // ── 取得全部信用卡明細（掃描/CC 配對用）────────────────────────
  async function getCCAllData() {
    const data = await _get(`${CONFIG.TABS.CC}!A:L`);
    return (data.values || []).slice(1)
      .map((r, i) => ({
        rowIndex: i + 2,
        bank:    r[0] || '',
        txDate:  _normalizeDate(r[1]),
        shop:    r[3] || '',
        amount:  parseFloat(r[4]) || 0,
        category: r[6] || '',
        shared:  r[7] || '',
        matched: _asInvoiceNumber(r[8]),
        note:    r[9] || '',
        imported: r[10] || '',
        billMonth: r[11] || '',
      }))
      .filter(r => r.amount > 0 && r.txDate);
  }

  // ── 將信用卡明細連結至掃描發票（H='x', I=發票號碼連結）──────────────
  async function linkCCToInvoice(ccRowIndex, invNum, invRowIndex) {
    const cellVal = invNum ? _dynamicInvoiceLink(invNum) : invNum;
    await _batchUpdate([
      { range: `${CONFIG.TABS.CC}!H${ccRowIndex}`, values: [['x']] },
      { range: `${CONFIG.TABS.CC}!I${ccRowIndex}`, values: [[cellVal]] },
    ]);
  }

  // ── 讀商店分類規則 A:C，回傳平台 mapping ──────────────────────
  // 回傳: { 'UberEats': ['優步', '優食', ...], '蝦皮': ['樂購蝦皮'] }
  // 內建平台商家預設（永豐等新來源的 CC 商店字串），與 Sheet 第三欄合併，
  //   Sheet 仍可再擴充其他平台/商家；UberEats CC 出現「優步福爾摩沙…」與「優食－…」兩種字串。
  const _BUILTIN_PLATFORM_MERCHANTS = { 'UberEats': ['優步', '優食'] };
  async function getRulesData() {
    const map = {};
    for (const [p, kws] of Object.entries(_BUILTIN_PLATFORM_MERCHANTS)) map[p] = [...kws];
    try {
      const data = await _get(`${CONFIG.TABS.RULES}!A:C`);
      (data.values || []).slice(1).forEach(r => {
        const keyword  = (r[0] || '').trim();
        const platform = (r[2] || '').trim();
        if (keyword && platform && !(map[platform] || []).includes(keyword)) {
          (map[platform] = map[platform] || []).push(keyword);
        }
      });
    } catch { /* 讀取失敗仍回傳內建預設 */ }
    return map;
  }

  // ── 平台訂單配對 CC 後寫入月度帳本 ───────────────────────────
  // G/H 由 appendMonthlyFromInvoice 的 inline 公式計算（含外送費 50/50 分攤）
  async function linkPlatformToCC({ inv, cc, payer = '🌟 Star' }) {
    await linkCCToInvoice(cc.rowIndex, inv.invNum, inv.rowIndex);
    await appendMonthlyFromInvoice({
      date: inv.date,
      shop: inv.shop,
      category: inv.category || '',
      invNum: inv.invNum,
      invRowIndex: inv.rowIndex,
      source: inv.carrier === '手查發票' ? '手查發票' : '掃描發票',
      payer: payer || '🌟 Star',
    });
  }

  let _sheetIdCache = null;
  async function _fetchSheetIds() {
    if (_sheetIdCache) return _sheetIdCache;
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${CONFIG.SHEET_ID}?fields=sheets.properties`;
    const res = await _fetchRetry(url, { headers: _authHeader() });
    if (res.status === 401) { if (!_isDev) Auth.logout(); throw new Error('auth_expired'); }
    if (!res.ok) throw new Error(`Sheets API ${res.status}`);
    const data = await res.json();
    _sheetIdCache = {};
    (data.sheets || []).forEach(s => { _sheetIdCache[s.properties.title] = s.properties.sheetId; });
    return _sheetIdCache;
  }

  // ── 每月固定項目：缺就補（幂等；匯入流程與 App 啟動都會呼叫）──────
  //   房租底價固定 16,500（2026-03 起連續驗證）。電費台電雙月一期，房仲轉來後由 Sin
  //   併進房租總額當作實付金額，故偶數月備註預先起頭，提示補上總額與電費金額。
  //   交通費金額每月不同，只建當月最後一天的待填提醒列，不預填金額。
  //   項目比對用 includes 而非完全相等：使用者改過項目名稱（如「房租+電費」）時
  //   仍視為已存在，寧可略過也不要重複新增。
  const RENT_BASE = '16500';
  async function ensureMonthlyPlaceholders(year, month, onProgress) {
    const log = onProgress || (() => {});
    const ym  = `${year}-${String(month).padStart(2, '0')}`;

    const abRaw = await _get(`${CONFIG.TABS.MONTHLY}!A:B`);
    const monthItems = (abRaw.values || []).slice(1)
      .filter(r => (r[0] || '').startsWith(ym))
      .map(r => r[1] || '');
    const has = name => monthItems.some(it => it.includes(name));

    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;

    const rows = [], created = [];

    if (has('房租')) {
      log('[固定項目] 房租已存在，略過');
    } else {
      const note = month % 2 === 0 ? '⚡ 本期含電費，收到後補上總額（電費 ）' : '';
      rows.push([`${ym}-01`, '房租', RENT_BASE, '🌟 Star', '是', '🏠', note, '手動記帳', '', stamp]);
      created.push('房租');
    }

    const transportKey = `交通費 ${ym}`;
    if (has(transportKey)) {
      log('[固定項目] 交通費已存在，略過');
    } else {
      const lastDay = new Date(year, month, 0).getDate();
      rows.push([`${ym}-${lastDay}`, `[待填] ${transportKey}`, '', '🌟 Star', '-', '⛽', '悠遊卡', '手動記帳', '', '']);
      created.push('交通費');
    }

    if (rows.length) {
      const colA = await _get(`${CONFIG.TABS.MONTHLY}!A:A`);
      const next = (colA.values || []).length + 1;
      const tab = CONFIG.TABS.MONTHLY;
      const end = next + rows.length - 1;
      await _batchUpdate([
        { range: `${tab}!A${next}:F${end}`, values: rows.map(r => r.slice(0, 6)) },
        { range: `${tab}!I${next}:L${end}`, values: rows.map(r => r.slice(6)) },
      ]);
      invalidateMonth(ym);
      created.forEach(n => log(`[固定項目] 新增 ${n}`));
    }
    return created;
  }

  async function importToMonthly(year, month, onProgress) {
    const ym  = `${year}-${String(month).padStart(2, '0')}`;
    const now = new Date();
    const importedAt = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
    const sid = CONFIG.SHEET_ID;
    const log = msg => onProgress?.(msg);

    log('讀取 Sheet 資訊…');
    const gids   = await _fetchSheetIds();
    const invGid = gids[CONFIG.TABS.INVOICE];
    const ccGid  = gids[CONFIG.TABS.CC];

    // ── Step 1: 發票明細 → 月度帳本 ───────────────────────────
    log('[Step 1] 讀取發票明細 + 品項明細…');
    let manualCtx = { manualRows: [], links: {} };
    try { manualCtx = await _manualMatchContext(); } catch { /* 讀不到就不擋 */ }
    let heldManual = 0;   // 對到先記的手動帳、還沒在待處理確認的筆數
    const [invRaw, itemRaw] = await Promise.all([
      _get(`${CONFIG.TABS.INVOICE}!A:K`),
      _get(`${CONFIG.TABS.ITEMS}!A:K`),
    ]);
    const itemMap = {};
    (itemRaw.values || []).slice(1).forEach(r => {
      const num = r[2] || '';
      if (num) (itemMap[num] = itemMap[num] || []).push(r);
    });
    const invRows    = (invRaw.values || []).slice(1);
    const toImportInv = [];
    for (let i = 0; i < invRows.length; i++) {
      const r = [...invRows[i]];
      while (r.length < 11) r.push('');
      const date = r[1].replace(/^'/, '').replace(/\//g, '-');
      if (r[5] === '作廢') continue;
      if (!['是','否','部分','-'].includes(r[7])) continue;
      if (!r[6]) continue;
      if (r[9] === 'TRUE' || r[9] === 'True') continue;
      // 2026-12-21 公式做法：Uber／蝦皮發票不再等平台待配對，填好就匯入；
      //   帳本金額是公式，之後連上刷卡會自動改成刷卡金額（含外送費／折抵）
      if (!date.startsWith(ym)) continue;
      if (r[7] === '部分') {
        const its = itemMap[r[2]] || [];
        if (!its.length || its.some(it => !(it[6] || '').trim())) continue;
      }
      if (manualCandidates('inv', r[2] || '', date, parseFloat(r[4]) || 0, manualCtx.manualRows, manualCtx.links).length) { heldManual++; continue; }
      toImportInv.push({ rowIndex: i + 2, r });
    }
    log(`[Step 1] 待匯入 ${toImportInv.length} 筆`);

    const invMonthlyRows  = [];
    const invMarkRanges   = [];
    for (const { rowIndex, r } of toImportInv) {
      const date = r[1].replace(/^'/, '');
      const link = _dynamicInvoiceLink(r[2] || '→');
      const payer = PayerTag.payerOf(r[8]);
      const coupon = r[7] !== '部分' ? CouponTag.of(r[8]) : 0;   // 我的優惠券：主列記原價，另記 −折抵算 Sin
      const paid = parseFloat(r[4]) || 0;
      // 有發票號碼 → 寫公式（與 Python import_to_monthly.py 一致，2026-12-21）；f＝之後依列號補公式
      invMonthlyRows.push({ f: !!r[2], coupon, paid,
        row: [date, r[3]||'', coupon ? paid + coupon : (r[4]||'0'), payer, r[7], r[6]||'', CouponTag.strip(r[8]), '發票', link, importedAt] });
      if (coupon) invMonthlyRows.push({ f: false, row: [date, r[3]||'', -coupon, payer, '-', r[6]||'', CouponTag.rowNote(paid, coupon), '手動記帳', '', importedAt] });
      invMarkRanges.push({ range: `${CONFIG.TABS.INVOICE}!J${rowIndex}`, values: [[true]] });
    }
    if (invMonthlyRows.length) {
      const colA = await _get(`${CONFIG.TABS.MONTHLY}!A:A`);
      const next = (colA.values || []).length + 1;
      const tab = CONFIG.TABS.MONTHLY;
      const end = next + invMonthlyRows.length - 1;
      await _ensureRowCapacity(tab, end);
      const rowsOut = invMonthlyRows.map((o, i) => {
        if (!o.f) return { r: o.row, gh: null };
        const fm = _invRowFormulas(next + i);
        const r = [...o.row];
        r[2] = o.coupon ? o.row[2] : fm.cFormula;   // 有優惠券：C 記原價（同 Python）
        r[4] = fm.eFormula;
        return { r, gh: [fm.gFormula, fm.hFormula] };
      });
      const data = [
        { range: `${tab}!A${next}:F${end}`, values: rowsOut.map(o => o.r.slice(0, 6)) },
        { range: `${tab}!I${next}:L${end}`, values: rowsOut.map(o => o.r.slice(6)) },
      ];
      rowsOut.forEach((o, i) => { if (o.gh) data.push({ range: `${tab}!G${next + i}:H${next + i}`, values: [o.gh] }); });
      await _batchUpdate(data);
      await _batchUpdate(invMarkRanges);
      invalidateMonth(ym);
    }
    log(`[Step 1] 完成，匯入 ${invMonthlyRows.length} 筆`);

    // ── Step 2: 信用卡明細 → 月度帳本 ─────────────────────────
    log('[Step 2] 讀取信用卡明細…');
    const ccRaw  = await _get(`${CONFIG.TABS.CC}!A:K`);
    const ccRows = (ccRaw.values || []).slice(1);

    const invForDedup = [];
    invRows.forEach(r => {
      const sh = r[7] || '';
      if (sh === 'x' || sh === '') return;
      const d = (r[1] || '').replace(/^'/, '').replace(/\//g, '-');
      const a = parseFloat(r[4]) || 0;
      const platform = CONFIG.CC_PAY_KEYWORDS.some(kw => (r[8] || '').toLowerCase().includes(kw.toLowerCase()));
      if (d && a) invForDedup.push({ date: d, amount: a, platform });
    });

    const toImportCC = [];
    let unresPartial = 0;
    for (let i = 0; i < ccRows.length; i++) {
      const r = [...ccRows[i]];
      while (r.length < 11) r.push('');
      const date = r[1].replace(/^'/, '').replace(/\//g, '-');
      if (!['是','否','-','部分'].includes(r[7])) continue;
      if (r[10]==='TRUE' || r[10]==='True') continue;
      if (_asInvoiceNumber(r[8])) continue;
      if (!date.startsWith(ym)) continue;
      if (manualCandidates('cc', ccKeyOf(r[1], r[3] || '', parseFloat(r[4]) || 0), date, parseFloat(r[4]) || 0, manualCtx.manualRows, manualCtx.links).length) { heldManual++; continue; }
      if (r[7] === '部分') {
        const bearAmt = parseFloat((r[9]||'').replace(',',''));
        if (isNaN(bearAmt)) { unresPartial++; continue; }
        toImportCC.push({ rowIndex: i+2, r, bearOverride: bearAmt, date });
      } else {
        toImportCC.push({ rowIndex: i+2, r, bearOverride: null, date });
      }
    }
    if (unresPartial) log(`[Step 2] ⚠ ${unresPartial} 筆「部分」備註未填金額，略過`);
    if (heldManual) log(`⚠ ${heldManual} 筆對到先記的手動帳，先跳過；請到待處理「先記的帳」確認是不是同一筆`);
    log(`[Step 2] 待匯入（篩前）${toImportCC.length} 筆`);

    const ccMonthlyRows = [];
    const ccMarkRanges  = [];
    let   skippedSuspect = 0;
    for (const { rowIndex, r, bearOverride, date } of toImportCC) {
      const amt = parseFloat(r[4]) || 0;
      const ccDate = new Date(date);
      const hasSuspect = invForDedup.some(inv =>
        Math.abs((ccDate - new Date(inv.date)) / 86400000) <= (inv.platform ? 5 : 1) && amt === inv.amount
      );
      if (hasSuspect) { skippedSuspect++; continue; }
      let sin = '', bear = '';
      if (bearOverride !== null) {
        sin = String(Math.round(amt) - bearOverride);
        bear = String(bearOverride);
      }
      const link = _dynamicCCLink(ccGid, date, r[3] || '', r[4] || 0);
      const coupon = bearOverride === null ? CouponTag.of(r[9]) : 0;   // 我的優惠券：主列記原價，另記 −折抵算 Sin
      ccMonthlyRows.push([date, r[3]||'', coupon ? amt + coupon : (r[4]||'0'), '🌟 Star', r[7], r[6]||'', sin, bear, coupon ? CouponTag.strip(r[9]) : (r[9]||''), '信用卡', link, importedAt]);
      if (coupon) ccMonthlyRows.push([date, r[3]||'', -coupon, '🌟 Star', '-', r[6]||'', '', '', CouponTag.rowNote(amt, coupon), '手動記帳', '', importedAt]);
      ccMarkRanges.push({ range: `${CONFIG.TABS.CC}!K${rowIndex}`, values: [[true]] });
    }
    if (ccMonthlyRows.length) {
      const colA = await _get(`${CONFIG.TABS.MONTHLY}!A:A`);
      const next = (colA.values || []).length + 1;
      const tab = CONFIG.TABS.MONTHLY;
      const end = next + ccMonthlyRows.length - 1;
      const batchData = [
        { range: `${tab}!A${next}:F${end}`, values: ccMonthlyRows.map(r => r.slice(0, 6)) },
        { range: `${tab}!I${next}:L${end}`, values: ccMonthlyRows.map(r => r.slice(8)) },
      ];
      ccMonthlyRows.forEach((r, i) => {
        if (r[6] !== '' || r[7] !== '') {
          batchData.push({ range: `${tab}!G${next + i}:H${next + i}`, values: [[r[6], r[7]]] });
        }
      });
      await _batchUpdate(batchData);
      await _batchUpdate(ccMarkRanges);
      invalidateMonth(ym);
    }
    if (skippedSuspect) log(`[Step 2] ⚠ ${skippedSuspect} 筆疑似與發票重複，待確認（見待處理 tab）`);
    log(`[Step 2] 完成，匯入 CC ${ccMonthlyRows.length} 筆`);

    // ── Step 3: 每月固定項目（房租／交通費）──────────────────────
    log('[Step 3] 固定項目…');
    await ensureMonthlyPlaceholders(year, month, log);

    return { invoices: invMonthlyRows.length, cc: ccMonthlyRows.length, skippedSuspect };
  }

  // ── F20 刪除：發票明細整列刪除 ──────────────────────────────
  async function deleteInvoiceRow(rowIndex) {
    const url = `${BASE}:batchUpdate`;
    const res = await _fetchRetry(url, {
      method: 'POST',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: [{
          deleteDimension: {
            range: {
              sheetId: CONFIG.INVOICE_SHEET_ID,
              dimension: 'ROWS',
              startIndex: rowIndex - 1,
              endIndex: rowIndex,
            },
          },
        }],
      }),
    }, 0);   // 刪列不自動重送：第一次其實有成功的話，再送會多刪一列
    if (res.status === 401) { if (!_isDev) Auth.logout(); throw new Error('auth_expired'); }
    if (!res.ok) throw new Error(`Sheets API ${res.status}`);
    return res.json();
  }

  // ── F20 刪除：品項明細多列刪除（降序避免 index 位移）──────────
  async function deleteItemRows(rowIndices) {
    if (!rowIndices.length) return;
    const sorted = [...rowIndices].sort((a, b) => b - a);
    const url = `${BASE}:batchUpdate`;
    const res = await _fetchRetry(url, {
      method: 'POST',
      headers: { ..._authHeader(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requests: sorted.map(rowIndex => ({
          deleteDimension: {
            range: {
              sheetId: CONFIG.ITEMS_SHEET_ID,
              dimension: 'ROWS',
              startIndex: rowIndex - 1,
              endIndex: rowIndex,
            },
          },
        })),
      }),
    }, 0);   // 刪列不自動重送：第一次其實有成功的話，再送會多刪一列
    if (res.status === 401) { if (!_isDev) Auth.logout(); throw new Error('auth_expired'); }
    if (!res.ok) throw new Error(`Sheets API ${res.status}`);
    return res.json();
  }

  // ── Sub-tab：更新信用卡明細 G（類別）/ H（共用）/ J（備註）──
  async function updateCCFields(rowIndex, { category, shared, note } = {}) {
    const updates = [];
    if (category !== undefined) updates.push({ range: `${CONFIG.TABS.CC}!G${rowIndex}`, values: [[category]] });
    if (shared   !== undefined) updates.push({ range: `${CONFIG.TABS.CC}!H${rowIndex}`, values: [[shared]] });
    if (note     !== undefined) updates.push({ range: `${CONFIG.TABS.CC}!J${rowIndex}`, values: [[note]] });
    if (updates.length) await _batchUpdate(updates);
  }

  // ── F20 編輯：更新發票明細 G/H/I 欄 ─────────────────────────
  async function updateInvoiceFields(rowIndex, { category, shared, note } = {}) {
    const updates = [];
    if (category !== undefined) updates.push({ range: `${CONFIG.TABS.INVOICE}!G${rowIndex}`, values: [[category]] });
    if (shared   !== undefined) updates.push({ range: `${CONFIG.TABS.INVOICE}!H${rowIndex}`, values: [[shared]] });
    if (note     !== undefined) updates.push({ range: `${CONFIG.TABS.INVOICE}!I${rowIndex}`, values: [[note]] });
    if (updates.length) await _batchUpdate(updates);
  }

  // ── F20 編輯：更新品項明細 G/I/J 欄 ─────────────────────────
  async function updateItemFields(rowIndex, { attribution, customAmount, note } = {}) {
    const updates = [];
    if (attribution  !== undefined) updates.push({ range: `${CONFIG.TABS.ITEMS}!G${rowIndex}`, values: [[attribution]] });
    if (customAmount !== undefined) updates.push({ range: `${CONFIG.TABS.ITEMS}!I${rowIndex}`, values: [[customAmount]] });
    if (note         !== undefined) updates.push({ range: `${CONFIG.TABS.ITEMS}!J${rowIndex}`, values: [[note]] });
    if (updates.length) await _batchUpdate(updates);
  }

  // ── F20 編輯：同步更新月度帳本指定列的 E（共用）或 F（類別）──
  async function updateMonthlyFields(rowIndex, { shared, category, payer } = {}, ym) {
    const updates = [];
    if (payer    !== undefined) updates.push({ range: `${CONFIG.TABS.MONTHLY}!D${rowIndex}`, values: [[payer]] });
    if (shared   !== undefined) updates.push({ range: `${CONFIG.TABS.MONTHLY}!E${rowIndex}`, values: [[shared]] });
    if (category !== undefined) updates.push({ range: `${CONFIG.TABS.MONTHLY}!F${rowIndex}`, values: [[category]] });
    if (updates.length) {
      await _batchUpdate(updates);
      if (ym) invalidateMonth(ym);
    }
  }

  // ── F20 刪除/編輯：找出連結某發票的 CC 列（兩段式，只讀 I:I 定位）──
  async function getCCForInvoice(invNum) {
    // 發票號碼無效（#N/A、空白）時 target 會是 ''，會跟所有「未綁發票」的 CC 列配對成功，
    // 逐列讀 A:E 瞬間打出數百次請求 → 429。無效號碼直接視為未綁定。
    const target = _asInvoiceNumber(invNum);
    if (!target) return [];
    const iData = await _get(`${CONFIG.TABS.CC}!I:I`);
    const iRows = (iData.values || []).slice(1);
    const matches = iRows
      .map((r, i) => ({ rowIndex: i + 2, matched: _asInvoiceNumber(r[0]) }))
      .filter(r => r.matched === target);
    if (!matches.length) return [];
    return await Promise.all(matches.map(async m => {
      const d = await _get(`${CONFIG.TABS.CC}!A${m.rowIndex}:E${m.rowIndex}`);
      const r = ((d.values || [[]])[0]) || [];
      return {
        rowIndex: m.rowIndex, bank: r[0] || '',
        txDate: _normalizeDate(r[1]).replace(/\//g, '-'),
        shop: r[3] || '', amount: parseFloat(r[4]) || 0,
      };
    }));
  }

  // ── F20 CC 月度帳本 G/H 直接更新（CC 配對靜態值同步）─────────
  async function updateMonthlyGH(rowIndex, sinShare, bearShare, ym) {
    await _batchUpdate([
      { range: `${CONFIG.TABS.MONTHLY}!G${rowIndex}`, values: [[sinShare]] },
      { range: `${CONFIG.TABS.MONTHLY}!H${rowIndex}`, values: [[bearShare]] },
    ]);
    if (ym) invalidateMonth(ym);
  }

  // ── F20 解除配對：清 CC H/I 欄 + 重設 K=FALSE ───────────────
  async function unlinkCC(ccRowIndex) {
    await _batchUpdate([
      { range: `${CONFIG.TABS.CC}!H${ccRowIndex}`, values: [['']] },
      { range: `${CONFIG.TABS.CC}!I${ccRowIndex}`, values: [['']] },
      { range: `${CONFIG.TABS.CC}!K${ccRowIndex}`, values: [[false]] },
    ]);
  }

  // ── 依日期+金額找 CC 明細列（CC月度刪除用）───────────────────
  async function findCCRowByDateAmount(date, amount) {
    const data = await _get(`${CONFIG.TABS.CC}!B:E`);
    const rows  = (data.values || []).slice(1);
    const target = Math.round(amount);
    const tDate  = new Date(date);
    for (let i = 0; i < rows.length; i++) {
      const r   = rows[i];
      const amt = Math.round(parseFloat(r[3]) || 0);
      if (amt !== target) continue;
      const rDate = new Date(r[0] || '');
      const diff  = Math.abs((rDate - tDate) / 86400000);
      if (diff <= 3) return { rowIndex: i + 2 };
    }
    return null;
  }

  // ── 重設 CC 已匯入 K=FALSE（CC月度刪除用）───────────────────
  async function resetCCImported(ccRowIndex) {
    await _batchUpdate([
      { range: `${CONFIG.TABS.CC}!K${ccRowIndex}`, values: [[false]] },
    ]);
  }

  // ── 發票明細 sub-tab 資料（date = YYYYMMDD）──────────────────
  async function getInvoiceSheetData(year, month) {
    const data = await _get(`${CONFIG.TABS.INVOICE}!A:K`);
    const ym = `${year}-${String(month).padStart(2, '0')}`;
    return (data.values || []).slice(1)
      .map((r, i) => _parseInvoiceRow(r, i + 2))
      .filter(r => r.date.startsWith(ym));
  }

  // ── CC明細 sub-tab 資料（txDate = YYYY-MM-DD）────────────────
  async function getCCSheetData(year, month) {
    const data = await _get(`${CONFIG.TABS.CC}!A:L`);
    const ym = `${year}-${String(month).padStart(2, '0')}`;
    return (data.values || []).slice(1).map((r, i) => ({
      rowIndex:     i + 2,
      bank:         r[0]  || '',
      txDate:       (r[1] || '').replace(/^'/, '').replace(/\//g, '-'),
      entryDate:    r[2]  || '',
      shop:         r[3]  || '',
      amount:       parseFloat(r[4]) || 0,
      country:      r[5]  || '',
      category:     r[6]  || '',
      shared:       r[7]  || '',
      matched:      _asInvoiceNumber(r[8]),
      note:         r[9]  || '',
      posted:       r[10] === 'TRUE' || r[10] === true,
      billingMonth: r[11] || '',
    })).filter(r => r.txDate.startsWith(ym));
  }

  // ── Gmail 載具抓取：檢查與批次寫入 ──────────────────────────

  // carrierKeyword: 若提供，只計算 A 欄（載具）含該關鍵字的列
  async function countRawInvoicesForMonth(year, month, carrierKeyword = null) {
    const ym   = `${year}-${String(month).padStart(2, '0')}`;
    const data = await _get(`${CONFIG.TABS.INVOICE}!A:B`);
    return (data.values || []).slice(1)
      .filter(r => {
        const date    = (r[1] || '').replace(/^'/, '').replace(/\//g, '-');
        const carrier = r[0] || '';
        return date.startsWith(ym) && (!carrierKeyword || carrier.includes(carrierKeyword));
      })
      .length;
  }

  async function writeInvoicesFromGmail(invoices, items, onProgress) {
    const log = m => onProgress?.(m);

    // 0. 讀商店分類規則（對齊 Python fetch_invoices.py lookup_category）
    let invRulesRows = [];
    try {
      const rd = await _get(`${CONFIG.TABS.RULES}!A:B`);
      invRulesRows = (rd.values || []).slice(1)
        .map(r => [(r[0] || '').trim().toUpperCase(), (r[1] || '').trim()])
        .filter(([k]) => k);
    } catch (e) { log(`⚠ 讀取商店分類規則失敗：${e.message}，類別留空`); }
    function _invLookupCategory(seller) {
      const su = (seller || '').toUpperCase();
      for (const [kw, cat] of invRulesRows) { if (su.includes(kw)) return cat; }
      return '';
    }

    // 1. 讀取既有發票號碼（C 欄 FORMATTED_VALUE = 顯示文字 = invNum）
    log('檢查既有發票號碼…');
    const existingData = await _get(`${CONFIG.TABS.INVOICE}!C:C`);
    const existingNums = new Set(
      (existingData.values || []).slice(1).map(r => (r[0] || '').trim()).filter(Boolean)
    );

    const newInvoices = invoices.filter(inv => !existingNums.has(inv.invNum));
    if (!newInvoices.length) {
      log('所有發票已存在，略過寫入');
      return { invoices: 0, items: 0 };
    }

    // 2. 讀取既有品項 invNum（L 欄 = 純發票號碼 helper）
    const existingItemData = await _get(`${CONFIG.TABS.ITEMS}!L:L`);
    const existingItemNums = new Set(
      (existingItemData.values || []).slice(1).map(r => (r[0] || '').trim()).filter(Boolean)
    );
    const itemsByInv = {};
    for (const it of items) {
      if (!existingItemNums.has(it.invNum)) {
        (itemsByInv[it.invNum] = itemsByInv[it.invNum] || []).push(it);
      }
    }

    // 3. 批次寫入發票明細（C 欄先寫純文字，等品項寫完後再更新 HYPERLINK）
    const invColA   = await _get(`${CONFIG.TABS.INVOICE}!A:A`);
    let invLastRow  = (invColA.values || []).length;
    const invRows   = [], invRowMap = {};
    for (const inv of newInvoices) {
      invLastRow++;
      invRowMap[inv.invNum] = invLastRow;
      const _cat    = _invLookupCategory(inv.seller);
      invRows.push([
        inv.carrier, "'" + inv.date, inv.invNum,
        inv.seller, inv.amount, inv.status,
        _cat, inv.shared, inv.note || '', false,
      ]);
    }
    const invStart = invLastRow - invRows.length + 1;
    await _update(`${CONFIG.TABS.INVOICE}!A${invStart}:J${invLastRow}`, invRows);
    log(`  → 發票明細：寫入 ${invRows.length} 筆`);

    // 4. 批次寫入品項明細
    const itemColA   = await _get(`${CONFIG.TABS.ITEMS}!A:A`);
    let itemLastRow  = (itemColA.values || []).length;
    const itemRows   = [], helperRows = [];
    const firstItemRowByInv = {};
    for (const inv of newInvoices) {
      for (const it of itemsByInv[inv.invNum] || []) {
        itemLastRow++;
        if (!(inv.invNum in firstItemRowByInv)) firstItemRowByInv[inv.invNum] = itemLastRow;
        const invLink     = _dynamicInvoiceLink(inv.invNum, inv.invNum, 'H');
        const bearFormula = `=IF(I${itemLastRow}<>"",I${itemLastRow},IF(G${itemLastRow}="🌟 Sin",0,IF(G${itemLastRow}="🐨 Bear",F${itemLastRow},IF(G${itemLastRow}="共用",ROUND(F${itemLastRow}/2,0),0))))`;
        itemRows.push([inv.carrier, "'" + inv.date, invLink, inv.seller, it.name, it.amount, '', bearFormula, '', '']);
        helperRows.push([inv.invNum]);
      }
    }
    let writtenItems = 0;
    if (itemRows.length) {
      const itemStart = itemLastRow - itemRows.length + 1;
      await _ensureRowCapacity(CONFIG.TABS.ITEMS, itemLastRow);
      await _batchUpdate([
        { range: `${CONFIG.TABS.ITEMS}!A${itemStart}:J${itemLastRow}`, values: itemRows },
        { range: `${CONFIG.TABS.ITEMS}!L${itemStart}:L${itemLastRow}`, values: helperRows },
      ]);
      writtenItems = itemRows.length;
      log(`  → 品項明細：寫入 ${writtenItems} 筆`);

      // 5. 更新發票明細 C 欄為 HYPERLINK → 品項明細（有品項的發票才更新）
      const cUpdates = Object.entries(firstItemRowByInv)
        .filter(([invNum]) => invRowMap[invNum])
        .map(([invNum]) => ({
          range: `${CONFIG.TABS.INVOICE}!C${invRowMap[invNum]}`,
          values: [[_dynamicItemsLink(invNum)]],
        }));
      if (cUpdates.length) {
        await _batchUpdate(cUpdates);
        log(`  → 發票明細 C 欄連結：更新 ${cUpdates.length} 筆`);
      }
    }

    return { invoices: invRows.length, items: writtenItems };
  }

  // ── CC 明細：從 Gmail.fetchCCForMonth() 回傳的交易寫入 Sheets ──

  // ── CC ↔ 發票自動配對（port Python match.py match_cc_with_invoices）──
  //  開立發票：金額±1、日期±3 且「唯一候選」→ CC I 欄填發票連結、H 原空才填 'x'
  //  作廢發票（cc金額>0）：金額±1、日期±3 且唯一候選 → I 欄填「號碼(作廢)」連結、H='x'
  //  根治誤配（2026-06-16，App+Python match.py 一致）：
  //   ① 跳過平台商家（UberEats/蝦皮）——訂單金額含運費/小費，常與他店發票±1 巧合誤配，
  //      一律走 F18 平台待配對手動連。
  //   ② 預載 Sheet 上已連結的發票號碼，一張發票永不重複連（跨多次執行去重）。
  //   ③ 一筆 CC 命中多張候選發票 → 留白不連，避免任選一張造成張冠李戴。
  function _parseDateObj(s) {
    const m = _normalizeDate(s).replace(/\//g, '-').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  // 平台商家：禁止自動金額配對（改走平台待配對）。蝦皮原本用 ±10 容差，現一併跳過。
  const _MATCH_SKIP_MERCHANTS = ['優步', '優食', 'UBER', 'UBEREATS', '蝦皮', '樂購蝦皮', 'SHOPEE'];
  function _isPlatformMerchant(shop) {
    const su = (shop || '').toUpperCase();
    return _MATCH_SKIP_MERCHANTS.some(k => su.includes(k.toUpperCase()));
  }

  async function matchCCWithInvoices(onProgress) {
    const log = m => onProgress?.(m);
    const [invData, ccData] = await Promise.all([
      _get(`${CONFIG.TABS.INVOICE}!A:F`),
      _get(`${CONFIG.TABS.CC}!A:I`),
    ]);
    const opened = [], voided = [];
    (invData.values || []).slice(1).forEach(r => {
      const d   = _parseDateObj(r[1]);
      const amt = parseFloat(String(r[4] || '').replace(/,/g, '')) || 0;
      const num = (r[2] || '').trim();
      if (!d || !amt || !num) return;
      (r[5] === '作廢' ? voided : opened).push({ d, amt, num, shopee: (r[3] || '').includes('蝦皮') });
    });
    if (!opened.length && !voided.length) { log('→ 發票配對：無發票可比對'); return 0; }

    const _days = (a, b) => Math.abs((a - b) / 86400000);
    const updates = [];
    const ccRows = (ccData.values || []).slice(1);
    // 根治②：預載 Sheet 上已連結的發票號碼，避免跨執行把同一張發票連到多筆 CC
    const matchedInv = new Set();
    for (const r of ccRows) {
      const num = _asInvoiceNumber(r[8]);
      if (num) matchedInv.add(num);
    }
    for (let i = 0; i < ccRows.length; i++) {
      const r = ccRows[i];
      const rowNum = i + 2;
      if ((r[8] || '').trim()) continue;            // I 欄已連結
      const ccD   = _parseDateObj(r[1]);
      const ccAmt = parseFloat(String(r[4] || '').replace(/,/g, '')) || 0;
      if (!ccD || !ccAmt) continue;
      const shop  = r[3] || '';
      // 蝦皮例外（2026-12-20 Sin：蝦皮改用發票記帳）：只連蝦皮自己開的發票，
      //   發票在刷卡後 0~10 天、金額差 ≤1、唯一才連；賣家自開的發票留給「🔗 連結發票」手動選
      //   （試算 36 筆刷卡連上 15 筆、0 錯；放寬到所有賣家會把 181 連到飲料店發票）
      if (/蝦皮/.test(shop)) {
        const sc = opened.filter(inv => inv.shopee && !matchedInv.has(inv.num)
          && (inv.d - ccD) / 86400000 >= 0 && (inv.d - ccD) / 86400000 <= 10 && Math.abs(ccAmt - inv.amt) <= 1);
        if (sc.length === 1) {
          updates.push({ range: `${CONFIG.TABS.CC}!I${rowNum}`, values: [[_dynamicInvoiceLink(sc[0].num)]] });
          if (!(r[7] || '').trim()) updates.push({ range: `${CONFIG.TABS.CC}!H${rowNum}`, values: [['x']] });
          matchedInv.add(sc[0].num);
        }
        continue;
      }
      if (_isPlatformMerchant(shop)) continue;      // 根治①：平台訂單不自動金額配對
      // 根治③：收集所有符合的開立發票候選，唯一才連、多張留白
      const cands = opened.filter(inv =>
        !matchedInv.has(inv.num) && _days(ccD, inv.d) <= 3 && Math.abs(ccAmt - inv.amt) <= 1);
      let matched = false;
      if (cands.length === 1) {
        const inv = cands[0];
        updates.push({ range: `${CONFIG.TABS.CC}!I${rowNum}`, values: [[_dynamicInvoiceLink(inv.num)]] });
        if (!(r[7] || '').trim()) updates.push({ range: `${CONFIG.TABS.CC}!H${rowNum}`, values: [['x']] });
        matchedInv.add(inv.num); matched = true;
      }
      if (!matched && ccAmt > 0) {
        const vcands = voided.filter(inv =>
          !matchedInv.has(inv.num) && _days(ccD, inv.d) <= 3 && Math.abs(ccAmt - inv.amt) <= 1);
        if (vcands.length === 1) {
          const inv = vcands[0];
          updates.push({ range: `${CONFIG.TABS.CC}!I${rowNum}`, values: [[_dynamicInvoiceLink(inv.num, `${inv.num}(作廢)`)]] });
          updates.push({ range: `${CONFIG.TABS.CC}!H${rowNum}`, values: [['x']] });
          matchedInv.add(inv.num);
        }
      }
    }
    const count = updates.filter(u => u.range.includes('!I')).length;
    if (updates.length) await _batchUpdate(updates);
    log(`→ 發票配對：連結 ${count} 筆`);
    return count;
  }

  // ── F32 刷退沖銷（2026-08-12）─────────────────────────────────
  //  信用卡退費（負數列）現行只會被自動標 x、不進月度帳本，但「原本那筆消費」
  //  沒有任何機制跟著標掉——實測 4,559 張發票裡作廢只有 2 張，靠發票作廢去
  //  標消費列的舊路徑幾乎不會觸發，等於實質上沒有沖銷機制。
  //
  //  配對規則：商店名完全相同 + 金額絕對值相同 + 消費日 ≤ 退費日 + 間隔 ≤ 40 天。
  //  分流（寫入與顯示共用這一份，避免兩套規則各自漂移——2026-06-16 誤配事故的成因之一）：
  //    auto        ＝ 唯一候選 + 間隔 ≤20 天 + 消費列可安全改（見 _refundBlockReason）
  //    needConfirm ＝ 其餘，附上原因交給待處理頁讓使用者決定，系統不自作主張
  const REFUND_AUTO_DAYS = 20;   // 這天數內、其他條件都乾淨才自動標
  const REFUND_MAX_DAYS  = 40;   // 超過就不再視為同一筆交易的刷退
  const REFUND_LOGGED_TAG = '↩️ 已記退款';   // 刷退列備註有這個＝帳本已記退款抵銷

  // 回傳阻擋自動處理的原因；空字串代表可自動。
  // 'x' 不算阻擋——作廢發票路徑（matchCCWithInvoices 先跑）已經把消費列標成 x，
  // 這裡要接手把兩列的備註補上（含發票號碼），H 再寫一次 x 是無害的冪等操作。
  function _refundBlockReason(buy) {
    if (buy.shared === '部分') return '共用值為「部分」，備註欄放的是 Bear 負擔金額，不自動改';
    if (buy.shared !== '' && buy.shared !== 'x') return `消費列已填共用值「${buy.shared}」，不覆蓋你的判斷`;
    if (buy.imported === 'TRUE') return '消費列已匯入月度帳本，標 x 不會把帳本那筆扣回';
    if (buy.invImported)       return '對應發票已匯入月度帳本，帳本那筆是發票寫入的，標 x 無效';
    return '';
  }

  // rows: _parseCCRow 結果 + matched（I 欄發票號碼）；invImportedByNum: { 發票號碼: true }
  function findRefundPairs(rows, invImportedByNum = {}) {
    const day = s => {
      const m = String(s || '').replace(/^'/, '').match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : null;
    };
    const all = rows.map(r => ({ ...r, _d: day(r.txDate), invImported: !!invImportedByNum[r.matched] }));
    const auto = [], needConfirm = [];

    for (const refund of all.filter(r => r.amount < 0 && r._d !== null)) {
      // 退費列本身被手動改過共用值就不碰（預設是 _autoShared 填的 'x'）
      if (refund.shared !== 'x') continue;
      // 已用「一鍵記退款」在帳本記了抵銷 → 這組處理完了
      if (String(refund.note || '').includes(REFUND_LOGGED_TAG)) continue;
      const cands = all.filter(b => b.amount === -refund.amount && b.shop === refund.shop
        && b._d !== null && b._d <= refund._d && refund._d - b._d <= REFUND_MAX_DAYS);
      if (!cands.length) continue;

      if (cands.length > 1) {
        needConfirm.push({ refund, cands, reason: `找到 ${cands.length} 筆同名同額的消費，系統不替你挑` });
        continue;
      }
      const buy  = cands[0];
      const days = refund._d - buy._d;
      const blocked = _refundBlockReason(buy);
      if (blocked) { needConfirm.push({ refund, buy, days, reason: blocked }); continue; }
      // 已沖銷完成 → 兩邊都不出現。這個判斷必須排在天數檢查「之前」，否則超過
      // 20 天的組合沖銷完仍會被天數規則丟回待確認，永遠清不掉（2026-08-12 實測）。
      if (_refundPairDone(refund, buy)) continue;
      if (days > REFUND_AUTO_DAYS) { needConfirm.push({ refund, buy, days, reason: `間隔 ${days} 天，超過自動處理的 ${REFUND_AUTO_DAYS} 天` }); continue; }
      auto.push({ refund, buy, days });
    }
    return { auto, needConfirm };
  }

  // 備註採「附加」而非覆寫，避免蓋掉既有內容。
  // dedupKey 用「不含發票號碼的基底字串」比對——發票號碼是後來才補上的，
  // 用完整字串去重會因為後綴不同而重複附加同一個標記（2026-08-12 實測）。
  function _appendNote(old, add, dedupKey = add) {
    const o = String(old || '').trim();
    return o.includes(dedupKey) ? o : (o ? `${o}；${add}` : add);
  }

  function _refundMarks(refund, buy) {
    return {
      buyBase:    `↔ 刷退 ${_normalizeDate(refund.txDate)}`,
      refundBase: `↔ 消費 ${_normalizeDate(buy.txDate)}`,
    };
  }

  function refundNotePair(refund, buy) {
    const { buyBase, refundBase } = _refundMarks(refund, buy);
    const invTag = buy.matched ? `／發票 ${buy.matched}` : '';
    return {
      buyNote:    _appendNote(buy.note,    buyBase + invTag,    buyBase),
      refundNote: _appendNote(refund.note, refundBase + invTag, refundBase),
    };
  }

  // 一鍵記退款存檔後：刷退列備註加標記，待處理就不再列這組
  async function markRefundLogged(refund, dateStr) {
    const note = _appendNote(refund.note, `${REFUND_LOGGED_TAG} ${dateStr}`, REFUND_LOGGED_TAG);
    await _update(`${CONFIG.TABS.CC}!J${refund.rowIndex}`, [[note]]);
  }

  // 消費列已標 x 且兩列都留下標記 → 這組沖銷已經完成
  function _refundPairDone(refund, buy) {
    const { buyBase, refundBase } = _refundMarks(refund, buy);
    return buy.shared === 'x'
      && String(buy.note || '').includes(buyBase)
      && String(refund.note || '').includes(refundBase);
  }

  // 讀 CC 全表（含負數列）＋ 發票已匯入狀態，回傳配對結果供待處理頁顯示
  async function getRefundPairs() {
    const [ccData, invData] = await Promise.all([
      _get(`${CONFIG.TABS.CC}!A:L`),
      _get(`${CONFIG.TABS.INVOICE}!A:J`),
    ]);
    const invImported = {}, invRowByNum = {}, invDateByNum = {};
    (invData.values || []).slice(1).forEach((r, i) => {
      const num = (r[2] || '').trim();
      if (!num) return;
      invRowByNum[num]  = i + 2;
      invDateByNum[num] = _normalizeDate(r[1]);
      if (r[9] === 'TRUE' || r[9] === 'True') invImported[num] = true;
    });
    const rows = (ccData.values || []).slice(1).map((r, i) => ({
      ..._parseCCRow(r, i + 2), matched: _asInvoiceNumber(r[8]),
    }));
    const res = findRefundPairs(rows, invImported);
    res.needConfirm.forEach(n => {
      const b = n.buy;
      if (b && b.matched) {
        n.invRowIndex = invRowByNum[b.matched] || null;
        n.invDate     = invDateByNum[b.matched] || '';   // 發票 tab 逐月載入，跳轉要帶月份
      }
    });

    // 「已匯入」那類唯一能做的補救是去月度帳本改，所以要把目標列找出來給跳轉用。
    // 兩種來源找法不同：發票匯入的列 sourceLink 顯示發票號碼；CC 匯入的列
    // sourceLink 是「→」（_dynamicCCLink 的顯示字），只能用日期＋金額比對。
    const _ymd = s => String(s || '').replace(/^'/, '').replace(/\//g, '-').slice(0, 10);
    for (const n of res.needConfirm) {
      const b = n.buy;
      if (!b || !(b.imported === 'TRUE' || b.invImported)) continue;
      const src = b.invImported ? (invDateByNum[b.matched] || '') : b.txDate;
      const m   = _ymd(src).match(/^(\d{4})-(\d{1,2})/);
      if (!m) continue;
      try {
        const monthly = await getMonthlyData(+m[1], +m[2]);
        const hit = b.invImported
          ? monthly.find(r => r.sourceLink === b.matched)
          : monthly.find(r => r.source === '信用卡'
              && _ymd(r.date) === _ymd(b.txDate)
              && Math.abs((r.amount || 0) - b.amount) < 0.5);
        if (hit) {
          n.monthlyRow = hit.rowIndex; n.monthlyDate = hit.date;
          // 一鍵記退款照這列帶項目／類別／怎麼分／誰付
          n.monthlyItem = { item: hit.item, category: hit.category, shared: hit.shared, payer: hit.payer };
        }
      } catch { /* 找不到就退回單純切到月度帳本，不擋住其他項目 */ }
    }
    return res;
  }

  // 套用可自動處理的那批：消費列 H='x'，兩列備註各自附加標記
  async function matchCCRefunds(onProgress) {
    const log = m => onProgress?.(m);
    const { auto, needConfirm } = await getRefundPairs();
    if (!auto.length) {
      log(`→ 刷退沖銷：無可自動處理（待確認 ${needConfirm.length} 筆）`);
      return { applied: 0, needConfirm: needConfirm.length };
    }
    const updates = [];
    for (const { refund, buy } of auto) {
      const { buyNote, refundNote } = refundNotePair(refund, buy);
      updates.push(
        { range: `${CONFIG.TABS.CC}!H${buy.rowIndex}`,    values: [['x']] },
        { range: `${CONFIG.TABS.CC}!J${buy.rowIndex}`,    values: [[buyNote]] },
        { range: `${CONFIG.TABS.CC}!J${refund.rowIndex}`, values: [[refundNote]] },
      );
    }
    await _batchUpdate(updates);
    log(`→ 刷退沖銷：自動標記 ${auto.length} 組（待確認 ${needConfirm.length} 筆）`);
    return { applied: auto.length, needConfirm: needConfirm.length };
  }

  // 待處理頁「確認沖銷」用：與 matchCCRefunds 走同一組寫入動作
  async function applyRefundPair(refund, buy) {
    const { buyNote, refundNote } = refundNotePair(refund, buy);
    await _batchUpdate([
      { range: `${CONFIG.TABS.CC}!H${buy.rowIndex}`,    values: [['x']] },
      { range: `${CONFIG.TABS.CC}!J${buy.rowIndex}`,    values: [[buyNote]] },
      { range: `${CONFIG.TABS.CC}!J${refund.rowIndex}`, values: [[refundNote]] },
    ]);
  }

  async function writeCCFromGmail(transactions, onProgress) {
    const log = m => onProgress?.(m);
    if (!transactions.length) return { written: 0, skipped: 0 };

    // 0. 讀商店分類規則（A=關鍵字, B=類別），用於自動填 G/H 欄
    //    規則同 Python write_to_sheets.py：負數→x、悠遊卡（加值/儲值）→x、類別'-'→'-'
    let rulesRows = [];
    try {
      const rd = await _get(`${CONFIG.TABS.RULES}!A:B`);
      rulesRows = (rd.values || []).slice(1)
        .map(r => [(r[0] || '').trim().toUpperCase(), (r[1] || '').trim()])
        .filter(([k]) => k);
    } catch (e) { log(`⚠ 讀取商店分類規則失敗：${e.message}，類別留空`); }

    function _lookupCategory(shop) {
      const su = shop.toUpperCase();
      for (const [kw, cat] of rulesRows) { if (su.includes(kw)) return cat; }
      return '';
    }
    function _autoShared(shop, amount, category) {
      if (amount < 0 || shop.includes('悠遊卡')) return 'x';
      if (category === '-') return '-';
      return '';
    }

    // 1. 讀既有 CC 明細 A:E，建去重 key set
    log('檢查既有 CC 明細…');
    const existing     = await _get(`${CONFIG.TABS.CC}!A:E`);
    const existingKeys = new Set(
      (existing.values || []).slice(1).map(r => {
        const date = (r[1] || '').replace(/^'/, '').replace(/\//g, '-');
        return `${r[0] || ''}|${date}|${r[3] || ''}|${parseFloat(r[4]) || 0}`;
      })
    );

    // 2. 過濾已存在的交易
    const newTxns = transactions.filter(t => {
      const date = t.txDate.replace(/\//g, '-');
      return !existingKeys.has(`${t.bank}|${date}|${t.shop}|${t.amount}`);
    });
    const skipped = transactions.length - newTxns.length;
    if (!newTxns.length) {
      log(`所有 CC 明細已存在，略過寫入（共 ${skipped} 筆）`);
      return { written: 0, skipped };
    }

    // 3. 取最後一列後 append（G=類別、H=是否共用自動填入）
    const colA    = await _get(`${CONFIG.TABS.CC}!A:A`);
    const lastRow = (colA.values || []).length;
    const rows    = newTxns.map(t => {
      const category = _lookupCategory(t.shop);
      const shared   = _autoShared(t.shop, t.amount, category);
      return [
        t.bank, "'" + t.txDate, "'" + t.entryDate,
        t.shop, t.amount, t.currency || '', category, shared, '', '', false, t.billingMonth || '',
      ];
    });
    const startRow = lastRow + 1;
    await _update(`${CONFIG.TABS.CC}!A${startRow}:L${startRow + rows.length - 1}`, rows);
    log(`→ CC 明細：新寫入 ${rows.length} 筆，略過 ${skipped} 筆`);
    return { written: rows.length, skipped };
  }

  async function getImportCompleteness(year, month) {
    const ym = `${year}-${String(month).padStart(2, '0')}`;
    const [invRaw, ccRaw, itemRaw] = await Promise.all([
      _get(`${CONFIG.TABS.INVOICE}!A:K`),
      _get(`${CONFIG.TABS.CC}!A:K`),
      _get(`${CONFIG.TABS.ITEMS}!A:K`),
    ]);

    const itemMap = {};
    (itemRaw.values || []).slice(1).forEach(r => {
      const num = r[2] || '';
      if (num) (itemMap[num] = itemMap[num] || []).push(r);
    });

    const invRows = (invRaw.values || []).slice(1);
    let invTotal = 0, invImported = 0, invBlocked = 0;
    const invForDedup = [];
    for (let i = 0; i < invRows.length; i++) {
      const r = [...invRows[i]];
      while (r.length < 11) r.push('');
      const date = (r[1] || '').replace(/^'/, '').replace(/\//g, '-');
      if (!date.startsWith(ym)) continue;
      if (r[5] === '作廢') continue;
      if ((r[7] || '') === 'x') continue;
      const isPlatform = CONFIG.CC_PAY_KEYWORDS.some(kw => (r[8] || '').toLowerCase().includes(kw.toLowerCase()));
      const amt = parseFloat(r[4]) || 0;
      if (date && amt) invForDedup.push({ date, amount: amt, platform: isPlatform });
      if (isPlatform) continue;
      invTotal++;
      if (r[9] === 'TRUE' || r[9] === 'True') { invImported++; continue; }
      if (!r[6] || !['是','否','部分','-'].includes(r[7])) { invBlocked++; continue; }
      if (r[7] === '部分') {
        const its = itemMap[r[2]] || [];
        if (!its.length || its.some(it => !(it[6] || '').trim())) { invBlocked++; continue; }
      }
    }

    const ccRows = (ccRaw.values || []).slice(1);
    let ccTotal = 0, ccImported = 0, ccBlocked = 0, ccSuspect = 0;
    for (let i = 0; i < ccRows.length; i++) {
      const r = [...ccRows[i]];
      while (r.length < 11) r.push('');
      const date = (r[1] || '').replace(/^'/, '').replace(/\//g, '-');
      if (!date.startsWith(ym)) continue;
      if ((r[7] || '') === '略過' || (r[7] || '') === 'x') continue;
      if (_asInvoiceNumber(r[8])) continue;
      if (!(r[3] || '').trim() || (parseFloat(r[4]) || 0) <= 0) continue;
      ccTotal++;
      if (r[10] === 'TRUE' || r[10] === 'True') { ccImported++; continue; }
      if (!['是','否','部分','-'].includes(r[7])) { ccBlocked++; continue; }
      if (r[7] === '部分') {
        const bearAmt = parseFloat((r[9] || '').replace(',', ''));
        if (isNaN(bearAmt)) { ccBlocked++; continue; }
      }
      const ccAmt = parseFloat(r[4]) || 0;
      const ccDate = new Date(date);
      const hasSuspect = invForDedup.some(inv =>
        Math.abs((ccDate - new Date(inv.date)) / 86400000) <= (inv.platform ? 5 : 1) && ccAmt === inv.amount
      );
      if (hasSuspect) { ccSuspect++; }
    }

    return {
      inv: { total: invTotal, imported: invImported, blocked: invBlocked },
      cc:  { total: ccTotal,  imported: ccImported,  blocked: ccBlocked, suspect: ccSuspect },
    };
  }

  async function importSingleCC(ccRowIndex) {
    const data = await _get(`${CONFIG.TABS.CC}!A${ccRowIndex}:K${ccRowIndex}`);
    const r = (data.values || [])[0];
    if (!r) throw new Error('找不到 CC 列');
    while (r.length < 11) r.push('');
    const date = (r[1] || '').replace(/^'/, '').replace(/\//g, '-');
    const amt = parseFloat(r[4]) || 0;
    const shared = r[7] || '';
    let sin = '', bear = '';
    if (shared === '部分') {
      const bearAmt = parseFloat((r[9] || '').replace(',', ''));
      if (!isNaN(bearAmt)) {
        sin = String(Math.round(amt) - bearAmt);
        bear = String(bearAmt);
      }
    }
    const now = new Date();
    const importedAt = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
    const gids = await _fetchSheetIds();
    const ccGid = gids[CONFIG.TABS.CC];
    const link = _dynamicCCLink(ccGid, date, r[3] || '', r[4] || 0);
    const coupon = shared !== '部分' ? CouponTag.of(r[9]) : 0;   // 我的優惠券：主列記原價，另記 −折抵算 Sin
    const row = [date, r[3]||'', coupon ? amt + coupon : (r[4]||'0'), '🌟 Star', shared, r[6]||'', sin, bear, coupon ? CouponTag.strip(r[9]) : (r[9]||''), '信用卡', link, importedAt];
    const colA = await _get(`${CONFIG.TABS.MONTHLY}!A:A`);
    const next = (colA.values || []).length + 1;
    const tab = CONFIG.TABS.MONTHLY;
    const batchData = [
      { range: `${tab}!A${next}:F${next}`, values: [row.slice(0, 6)] },
      { range: `${tab}!I${next}:L${next}`, values: [row.slice(8)] },
    ];
    if (coupon) {
      batchData.push(
        { range: `${tab}!A${next + 1}:F${next + 1}`, values: [[date, r[3]||'', -coupon, '🌟 Star', '-', r[6]||'']] },
        { range: `${tab}!I${next + 1}:L${next + 1}`, values: [[CouponTag.rowNote(amt, coupon), '手動記帳', '', importedAt]] },
      );
    }
    if (sin !== '' || bear !== '') {
      batchData.push({ range: `${tab}!G${next}:H${next}`, values: [[sin, bear]] });
    }
    await _batchUpdate(batchData);
    await _update(`${CONFIG.TABS.CC}!K${ccRowIndex}`, [[true]]);
    invalidateMonth(date.slice(0, 7));
  }

  return {
    getRange: _get,  // 原始範圍讀取（含 5xx/429 重試），給需要整表資料的模組用
    getMonthlyData, getCreditCardImportStatus, invalidateCCStatus, getSettlement, getSettlementUpTo, getSettleMonths, addRepaymentNote, getRepayments, appendMonthlyRow, invalidateMonth,
    updateMonthlyRow, updateMonthlyEdit, resolveEditShares, deleteMonthlyRow,
    getCustodyRecords, appendCustody,
    getManualLinks, appendManualLink, manualRowsForMatch, manualCandidates, manualKeyOf, ccKeyOf, setCCImported, revertManualLinks,
    getInvoiceData, getItemData, updateItemRow,
    checkDuplicateInvoice, appendInvoiceRow, appendItemRows, appendSyntheticItemRow,
    markInvoiceImported, setInvoiceImported, appendMonthlyFromInvoice, appendMonthlyFromScan,
    upsertRepayment,
    getCCPendingData, updateCCShared, updateInvoiceShared, updateInvoiceImported,
    getCCAllData, linkCCToInvoice,
    getRefundPairs, matchCCRefunds, applyRefundPair, markRefundLogged,
    getCardGoals, saveCardGoal,
    getSettleSnapshot, saveSettleSnapshot, diffSettleSnapshot, settleEntries,
    getRulesData, linkPlatformToCC,
    importToMonthly, ensureMonthlyPlaceholders,
    countRawInvoicesForMonth, writeInvoicesFromGmail, matchCCWithInvoices,
    deleteInvoiceRow, deleteItemRows,
    updateInvoiceFields, updateItemFields, updateMonthlyFields,
    getCCForInvoice, updateMonthlyGH, unlinkCC,
    findCCRowByDateAmount, resetCCImported,
    getInvoiceSheetData, getCCSheetData,
    updateCCFields,
    writeCCFromGmail,
    skipCCBank, unskipCCBank, getImportCompleteness, importSingleCC,
  };
})();
