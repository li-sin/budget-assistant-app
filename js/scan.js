const Scan = (() => {
  const CATEGORIES = ['🍴', '🛒', '🧋', '⛽', '🎬', '👗', '🏠', '💊', '📚', '🎁', '📦', '💻', '🔌', '🥄', '🔧']   // 💻🔌🥄🔧 是 📦 底下的細分（CONFIG.CAT_SUB）;
  const INVOICE_QUERY_URL = 'https://www.einvoice.nat.gov.tw/portal/btc/audit/btc601w/search';
  const IOS_SAFARI_QUERY_URL = `x-safari-${INVOICE_QUERY_URL}`;
  const ANDROID_CHROME_QUERY_URL = `intent://${INVOICE_QUERY_URL.replace(/^https?:\/\//, '')}#Intent;scheme=https;package=com.android.chrome;end`;

  let _stream    = null;
  let _rafId     = null;
  let _left      = null;  // { invNum, invDate, rand, total }
  let _right     = null;  // { items: [{name, amount}] }
  let _mode = 'idle'; // idle | scanning | confirm
  let _scanIntent = 'qr'; // qr | query

  // ── QR 解析 ──────────────────────────────────────────────────
  // 左側 QR：[invNum10][date7][rand4][sales8][total8][buyId8][sellId8][verify(base64)]:*****:品項數:...
  // 右側 QR：**[name]:[qty]:[price]:[name]:[qty]:[price]:...（純品項列表）

  function _parseLeft(text) {
    if (!/^[A-Z]{2}\d{8}/.test(text)) return null;
    const invNum   = text.slice(0, 10);
    const dateStr  = text.slice(10, 17);
    const rand     = text.slice(17, 21);
    const total    = parseInt(text.slice(29, 37), 16);  // 含稅總計為 hex 編碼（規格書 p.5）
    const sellerId = text.slice(45, 53);                // 賣方統編（規格書固定欄位 46-53 碼）
    if (!invNum || !dateStr || isNaN(total)) return null;

    // 77碼固定欄位後，以冒號分隔：自用區:完整筆數:總筆數:編碼參數:品名:數量:單價:...
    const leftItems = [];
    let orderNote = '';  // qty=0 & price=0 的標示列（如「UBER EATS訂單」）
    const starIdx = text.indexOf(':*');
    if (starIdx !== -1) {
      const afterStar = text.indexOf(':', starIdx + 1);
      if (afterStar !== -1) {
        const fields = text.slice(afterStar + 1).split(':').filter(f => f !== '');
        // fields[0]=完整筆數, fields[1]=總筆數, fields[2]=編碼參數, fields[3+]=品名/數量/單價
        const itemFields = fields.slice(3);
        for (let i = 0; i + 2 < itemFields.length; i += 3) {
          const name  = itemFields[i].trim();
          const qty   = parseInt(itemFields[i + 1], 10);
          const price = parseInt(itemFields[i + 2], 10);
          if (name && !isNaN(qty) && !isNaN(price)) {
            if (qty === 0 && price === 0) {
              // 標示列（如「UBER EATS訂單」），取第一個當 orderNote
              if (!orderNote) orderNote = name;
            } else {
              leftItems.push({ name, qty, price, amount: qty * price });
            }
          }
        }
      }
    }

    return { ..._buildInvResult(invNum, dateStr, rand, total), sellerId, leftItems, orderNote };
  }

  function _parseRight(text) {
    // 右側 QR 以 '**' 開頭，格式：**[name]:[qty]:[price]:...（單價為十進位，規格書 p.6）
    if (!text.startsWith('**')) return null;
    const content = text.slice(2);
    const fields  = content.split(':').filter(f => f !== '');
    // 每 3 個一組：name / qty / price，金額 = qty × price
    const items = [];
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const name  = fields[i].trim();
      const qty   = parseInt(fields[i + 1], 10);
      const price = parseInt(fields[i + 2], 10);
      if (name && !isNaN(qty) && !isNaN(price)) {
        items.push({ name, qty, price, amount: qty * price });
      }
    }
    // '**' 開頭即視為右側 QR（items 可為空，品項全在左側 QR 的情況）
    return { items };
  }

  function _buildInvResult(invNum, dateStr, rand, total) {
    const yyy  = parseInt(dateStr.slice(0, 3), 10);
    const mm   = dateStr.slice(3, 5);
    const dd   = dateStr.slice(5, 7);
    const year = yyy + 1911;
    const dateForSheet = `${year}-${mm}-${dd}`;
    return { invNum, dateForSheet, rand, total };
  }

  // ── 訂購平台（UberEats／蝦皮）：備註標籤 [平台] 是唯一來源，配對信用卡靠它 ──
  const _PLATFORM_ICONS = { UberEats: '🛵', 蝦皮: '🛒' };
  const _compact = v => String(v || '').toLowerCase().replace(/\s+/g, '');

  // 判定方式與 CC_PAY_KEYWORDS 配對一致（不壓空白）：「UBER EATS訂單」這種標示列不算已標，要補 [UberEats]
  function _platformOfNote(note) {
    const n = String(note || '').toLowerCase();
    return CONFIG.DEFAULT_NOTE_CHIPS.find(p => n.includes(p.toLowerCase())) || '';
  }

  function _setPlatformTag(note, platform) {
    let out = String(note || '');
    CONFIG.DEFAULT_NOTE_CHIPS.forEach(p => { out = out.split(`[${p}]`).join(''); });
    out = out.replace(/\s{2,}/g, ' ').trim();
    if (!platform) return out;
    return out ? `${out} [${platform}]` : `[${platform}]`;
  }

  // 店名可能一邊是簡稱、一邊是公司全名（徠品饌堂／徠品饌堂有限公司），短於 3 字只比完全相同
  function _sameShop(a, b) {
    const x = _compact(a), y = _compact(b);
    if (!x || !y) return false;
    if (x === y) return true;
    return Math.min(x.length, y.length) >= 3 && (x.includes(y) || y.includes(x));
  }

  // rows：[{ date, shop, note }]；只看這家店最近 5 筆，偶爾一次外送不會讓之後每張都被選上太久
  function _platformFromHistory(rows, shop) {
    const recent = (rows || [])
      .filter(r => _sameShop(r.shop, shop))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))
      .slice(0, 5);
    const tagged = recent.map(r => _platformOfNote(r.note)).filter(Boolean);
    return tagged.length ? { platform: tagged[0], tagged: tagged.filter(p => p === tagged[0]).length, total: recent.length } : null;
  }

  const _calcBtnHtml = '<button type="button" class="ne-calc-btn sconf-calc" aria-label="計算機">🧮</button>';

  function _escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function _sumItems(items) {
    return items.reduce((sum, it) => sum + (Number(it.amount) || 0), 0);
  }

  function _missingAmount(total, items) {
    return Math.round((Number(total) || 0) - _sumItems(items));
  }

  function _formatQueryDate(date) {
    return date ? date.replace(/-/g, '/') : '';
  }

  function _defaultPayer() {
    const email = (Auth.getEmail() || '').toLowerCase();
    const bearEmail = (CONFIG.EMAIL_WHITELIST?.[1] || '').toLowerCase();
    return email === bearEmail ? '🐨 Bear' : '🌟 Star';
  }

  function _isAndroid() {
    return /Android/i.test(navigator.userAgent);
  }

  function _queryLaunchLinks() {
    if (_isIOS()) {
      return [{ label: '用 Safari 開啟', href: IOS_SAFARI_QUERY_URL }];
    }
    if (_isAndroid()) {
      return [{ label: '用 Chrome 開啟', href: ANDROID_CHROME_QUERY_URL }];
    }

    return [{ label: '開啟查詢頁', href: INVOICE_QUERY_URL, target: '_blank', rel: 'noopener noreferrer external' }];
  }

  async function _copyText(value, btn) {
    const text = String(value ?? '');
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      if (btn) {
        const oldText = btn.textContent;
        btn.textContent = '已複製';
        setTimeout(() => { btn.textContent = oldText; }, 1000);
      }
    } catch {
      alert(`複製失敗，請手動複製：${text}`);
    }
  }

  function _normalizeOcrText(text) {
    return String(text || '')
      .replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/[，,]/g, '')
      .replace(/[：]/g, ':')
      .replace(/[−–—ー－]/g, '-')
      .replace(/(^|[\s$])一\s*(?=\d)/g, '$1-')
      .replace(/-\s+(?=\d)/g, '-')
      .replace(/[|｜]/g, ' ');
  }

  function _compactOcrName(name) {
    return String(name || '')
      .replace(/\s+/g, '')
      .replace(/^[\s\-:：]+/, '')
      .replace(/[\s\-:：]+$/, '')
      .replace(/[^\p{L}\p{N}（）()\-_.#]/gu, '')
      .trim();
  }

  function _isOcrDetailTitle(line) {
    return /消費明細/.test(line.replace(/\s+/g, ''));
  }

  function _isOcrTableHeader(line) {
    const compact = line.replace(/\s+/g, '');
    return /品名/.test(compact) &&
      (/數量|数量/.test(compact)) &&
      (/單價|单價|單价|单价/.test(compact)) &&
      /金額|金额/.test(compact);
  }

  function _extractOcrExpectedCount(lines, detailIdx, headerIdx) {
    const start = Math.max(0, detailIdx >= 0 ? detailIdx - 1 : 0);
    const end = Math.min(lines.length, headerIdx >= 0 ? headerIdx + 1 : start + 6);
    const scope = lines.slice(start, end).join(' ');
    const match = scope.match(/共\s*(\d{1,3})\s*(?:筆|笔|莖|隻)?/);
    return match ? parseInt(match[1], 10) : null;
  }

  function _isOcrTableEnd(line) {
    return /頁\s*\/\s*顯示/.test(line) ||
      /顯示/.test(line) ||
      /上一頁|下一頁|列印/.test(line) ||
      /^\d+\s*(頁|筆)$/.test(line);
  }

  function _extractOcrDetailLines(text) {
    const lines = _normalizeOcrText(text).split(/\r?\n/)
      .map(line => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const detailIdx = lines.findIndex(_isOcrDetailTitle);
    const headerIdx = lines.findIndex((line, idx) => idx >= Math.max(detailIdx, 0) && _isOcrTableHeader(line));
    const expectedCount = _extractOcrExpectedCount(lines, detailIdx, headerIdx);
    if (detailIdx < 0) {
      return { expectedCount, lines: [], foundTable: false };
    }

    const startIdx = headerIdx >= 0 ? headerIdx + 1 : detailIdx + 1;
    const sliced = lines.slice(startIdx);
    const endIdx = sliced.findIndex(_isOcrTableEnd);

    return {
      expectedCount,
      lines: (endIdx >= 0 ? sliced.slice(0, endIdx) : sliced)
        .filter(line => !/^共\s*\d{1,3}\s*(?:筆|笔)?$/.test(line) && !_isOcrTableHeader(line)),
      foundTable: headerIdx >= 0 || sliced.some(line => _parseOcrTableRow(line, Number.MAX_SAFE_INTEGER)),
    };
  }

  function _parseOcrTableRow(line, total) {
    const clean = line.replace(/\s+/g, ' ').trim();
    const row = clean.match(/^(.+?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)\s*$/);
    if (!row) return null;

    const name = _compactOcrName(row[1]);
    const qty = Math.round(parseFloat(row[2]));
    const price = Math.round(parseFloat(row[3]));
    const amount = Math.round(parseFloat(row[4]));
    if (!name || /^\d+$/.test(name)) return null;
    if (!Number.isFinite(qty) || qty === 0 || Math.abs(qty) > 999) return null;
    if (!Number.isFinite(price) || (price !== 0 && Math.abs(price) > Math.max(Math.abs(total) * 2, 99999))) return null;
    if (!Number.isFinite(amount) || (amount !== 0 && Math.abs(amount) > Math.max(Math.abs(total) * 2, 99999))) return null;
    return { name, qty, price, amount, manual: true, ocr: true };
  }

  function _parseOcrNumberLine(line) {
    const clean = String(line || '').replace(/[,，]/g, '').trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(clean)) return null;
    const value = Math.round(parseFloat(clean));
    return Number.isFinite(value) ? value : null;
  }

  function _isOcrHeaderFragment(line) {
    return /^(品名|數量|数量|單價|单價|單价|金額|金额)$/i.test(String(line || '').replace(/\s+/g, ''));
  }

  function _parseOcrColumnRows(lines, total, expectedCount) {
    const cleanLines = lines
      .map(line => line.replace(/\s+/g, ' ').trim())
      .filter(line => line && !_isOcrHeaderFragment(line) && !/^共\s*\d{1,3}\s*(?:筆|笔)?$/.test(line));
    const names = [];
    const nums = [];

    cleanLines.forEach(line => {
      const n = _parseOcrNumberLine(line);
      if (Number.isFinite(n)) {
        nums.push(n);
        return;
      }
      const name = _compactOcrName(line);
      if (name && !/\d/.test(name)) names.push(name);
    });

    const count = Number.isInteger(expectedCount) && expectedCount > 0
      ? expectedCount
      : Math.min(names.length, Math.floor(nums.length / 3));
    if (!(count > 0) || names.length < count || nums.length < count * 3) return [];

    const qtys = nums.slice(0, count);
    const prices = nums.slice(count, count * 2);
    const amounts = nums.slice(count * 2, count * 3);

    return names.slice(0, count).map((name, idx) => {
      const qty = qtys[idx];
      const price = prices[idx];
      const amount = amounts[idx];
      if (
        !Number.isFinite(qty) || !Number.isFinite(price) || !Number.isFinite(amount) ||
        qty === 0 ||
        Math.abs(qty) > 999 ||
        (price !== 0 && Math.abs(price) > Math.max(Math.abs(total) * 2, 99999)) ||
        (amount !== 0 && Math.abs(amount) > Math.max(Math.abs(total) * 2, 99999))
      ) return null;
      return { name, qty, price, amount, manual: true, ocr: true };
    }).filter(Boolean);
  }

  function _parseOcrItems(text, total) {
    const { expectedCount, lines, foundTable } = _extractOcrDetailLines(text);
    const seen = new Set();
    const result = [];

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const item = _parseOcrTableRow(line, total);
      if (!item) {
        const name = _compactOcrName(line);
        const qty = _parseOcrNumberLine(lines[idx + 1]);
        const price = _parseOcrNumberLine(lines[idx + 2]);
        const amount = _parseOcrNumberLine(lines[idx + 3]);
        if (
          name && !/\d/.test(name) &&
          Number.isFinite(qty) && Number.isFinite(price) && Number.isFinite(amount) &&
          qty !== 0 &&
          Math.abs(qty) <= 999 &&
          Math.abs(price) <= Math.max(Math.abs(total) * 2, 99999) &&
          Math.abs(amount) <= Math.max(Math.abs(total) * 2, 99999)
        ) {
          const key = `${name}|${qty}|${price}|${amount}`;
          if (!seen.has(key)) {
            seen.add(key);
            result.push({ name, qty, price, amount, manual: true, ocr: true });
          }
          idx += 3;
        }
        continue;
      }
      const key = `${item.name}|${item.qty}|${item.price}|${item.amount}`;
      if (!seen.has(key)) {
        seen.add(key);
        result.push(item);
      }
    }

    if (!result.length || (Number.isInteger(expectedCount) && result.length < expectedCount)) {
      _parseOcrColumnRows(lines, total, expectedCount).forEach(item => {
        const key = `${item.name}|${item.qty}|${item.price}|${item.amount}`;
        if (!seen.has(key)) {
          seen.add(key);
          result.push(item);
        }
      });
    }

    return { items: result, expectedCount, foundTable };
  }

  function _cleanQueryMetaShop(value) {
    return String(value || '')
      .replace(/^(營業人名稱|賣方營業人名稱|賣方名稱|店家名稱|商店名稱|商家|店名|賣方)\s*[:：]?\s*/i, '')
      .replace(/\s*(統一編號|統編|地址|電話|發票號碼|營業地址).*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function _parseQueryDetailMeta(text) {
    const lines = _normalizeOcrText(text).split(/\r?\n/)
      .map(line => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    const detailIdx = lines.findIndex(_isOcrDetailTitle);
    const metaLines = detailIdx >= 0 ? lines.slice(0, detailIdx) : lines;

    let shopName = '';
    const shopLabelRe = /(營業人名稱|賣方營業人名稱|賣方名稱|店家名稱|商店名稱|商家|店名)/i;
    for (let idx = 0; idx < metaLines.length; idx++) {
      const line = metaLines[idx];
      if (!/(營業人名稱|賣方營業人名稱|賣方名稱|店家名稱|商店名稱|商家|店名)/i.test(line)) continue;
      if (/統一編號|統編|地址|電話/.test(line) && !/名稱/.test(line)) continue;
      const match = line.match(/(?:營業人名稱|賣方營業人名稱|賣方名稱|店家名稱|商店名稱|商家|店名)\s*[:：]?\s*(.+)$/i);
      const sameLineValue = _cleanQueryMetaShop(match?.[1] || line);
      const candidate = sameLineValue || (shopLabelRe.test(line) ? _cleanQueryMetaShop(metaLines[idx + 1] || '') : '');
      if (candidate && /[\p{L}\p{N}]/u.test(candidate) && !/^\d+$/.test(candidate)) {
        shopName = candidate;
        break;
      }
    }

    let total = 0;
    const totalLabelRe = /(發票金額|總金額|总金额|總計|总计|合計|合计|金額|金额|應付金額|实付金额|實付金額|含稅總額|含税总额)/i;
    for (let idx = 0; idx < metaLines.length; idx++) {
      const line = metaLines[idx];
      if (!totalLabelRe.test(line)) continue;
      const nums = [...line.matchAll(/-?\d{1,3}(?:,\d{3})*(?:\.\d+)?|-?\d+(?:\.\d+)?/g)]
        .map(m => Math.round(parseFloat(m[0].replace(/,/g, ''))))
        .filter(n => Number.isFinite(n) && Math.abs(n) > 0);
      if (nums.length) {
        total = nums[nums.length - 1];
        break;
      }
      const nextValue = _parseOcrNumberLine(metaLines[idx + 1]);
      if (nextValue > 0) {
        total = nextValue;
        break;
      }
    }

    // 發票號碼／日期／隨機碼借用發票資訊 OCR 的 regex（查詢明細頁文字通常也帶這三項）
    const info = _parseInvoiceInfoText(text);
    return { shopName, total, invNum: info.invNum, dateForSheet: info.dateForSheet, rand: info.rand };
  }

  function _loadImageForOcr(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('圖片讀取失敗'));
      };
      img.src = url;
    });
  }

  async function _preprocessOcrImage(file, mode = 'binary') {
    const img = await _loadImageForOcr(file);
    const maxSide = 2600;
    const baseScale = mode === 'legacy' ? 2 : 2.4;
    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    const scale = Math.min(baseScale, maxSide / Math.max(naturalW, naturalH));
    const width = Math.max(1, Math.round(naturalW * scale));
    const height = Math.max(1, Math.round(naturalH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('無法建立 OCR 圖片處理器');

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, width, height);

    const imageData = ctx.getImageData(0, 0, width, height);
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      const gray = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      const contrast = mode === 'legacy' ? 1.45 : (mode === 'binary-strong' ? 1.55 : 1.35);
      const contrasted = Math.max(0, Math.min(255, (gray - 128) * contrast + 128));
      const threshold = mode === 'binary-strong' ? 168 : 176;
      const value = mode === 'soft' ? contrasted : (contrasted > threshold ? 255 : 0);
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
    }
    ctx.putImageData(imageData, 0, 0);
    return canvas;
  }

  async function _readClipboardImage() {
    if (!navigator.clipboard?.read) {
      throw new Error('此瀏覽器不支援直接貼上圖片，請改用上傳截圖');
    }
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imageType = item.types.find(type => type.startsWith('image/'));
      if (imageType) return item.getType(imageType);
    }
    throw new Error('剪貼簿沒有圖片，請先複製截圖或改用上傳截圖');
  }

  async function _readClipboardText() {
    if (!navigator.clipboard?.readText) {
      throw new Error('此瀏覽器不支援直接貼上文字，請手動改用上傳截圖');
    }
    const text = await navigator.clipboard.readText();
    if (!String(text || '').trim()) throw new Error('剪貼簿沒有文字，請先複製明細文字');
    return text;
  }

  function _scoreOcrCandidate(candidate, total) {
    const parsed = candidate.parsed || { items: [] };
    let score = parsed.foundTable ? 30 : 0;
    score += Math.min(parsed.items.length, 20) * 5;
    if (Number.isInteger(parsed.expectedCount)) {
      if (parsed.items.length === parsed.expectedCount) score += 80;
      else score -= Math.abs(parsed.items.length - parsed.expectedCount) * 12;
    }
    const itemTotal = _sumItems(parsed.items);
    if (total && itemTotal === total) score += 25;
    score += Math.max(0, Math.min(100, Number(candidate.confidence) || 0)) / 4;
    return score;
  }

  async function _recognizeOcrSource(source, label, total, onStatus) {
    onStatus?.(`OCR ${label}辨識中…`);
    const res = await window.Tesseract.recognize(source, 'chi_tra+eng', {
      tessedit_pageseg_mode: '6',
      preserve_interword_spaces: '1',
      user_defined_dpi: '300',
      logger: msg => {
        if (msg.status === 'recognizing text') {
          onStatus?.(`OCR ${label}${Math.round((msg.progress || 0) * 100)}%`);
        } else if (msg.status) {
          onStatus?.(`OCR ${label}${msg.status}`);
        }
      },
    });
    const text = res?.data?.text || '';
    return {
      label: label.trim() || '原圖',
      text,
      confidence: res?.data?.confidence,
      parsed: _parseOcrItems(text, total),
    };
  }

  async function _runOcr(file, total, onStatus) {
    if (!window.Tesseract?.recognize) {
      throw new Error('OCR 套件尚未載入，請確認網路後重試');
    }
    onStatus?.('OCR 圖片前處理中…');
    const sources = [];
    try {
      sources.push({ label: '黑白新版 ', source: await _preprocessOcrImage(file, 'binary') });
    } catch {
      sources.push({ label: '原圖 ', source: file });
    }

    onStatus?.('OCR 載入中…');
    const candidates = [];
    for (const item of sources) {
      candidates.push(await _recognizeOcrSource(item.source, item.label, total, onStatus));
    }
    const variants = candidates.map(candidate => ({
      label: candidate.label,
      text: candidate.text,
      confidence: candidate.confidence,
      score: _scoreOcrCandidate(candidate, total),
      ...candidate.parsed,
    }));
    return { variants, text: variants[0]?.text || '', ...(variants[0] || { items: [] }) };
  }

  function _pad2(value) {
    return String(value || '').padStart(2, '0');
  }

  function _formatInvoiceDate(year, month, day) {
    const yyyy = Number(year) < 1000 ? Number(year) + 1911 : Number(year);
    const mm = Number(month);
    const dd = Number(day);
    if (!yyyy || !(mm >= 1 && mm <= 12) || !(dd >= 1 && dd <= 31)) return '';
    return `${yyyy}-${_pad2(mm)}-${_pad2(dd)}`;
  }

  function _parseInvoiceInfoText(text) {
    const normalized = _normalizeOcrText(text).toUpperCase();
    const compact = normalized.replace(/\s+/g, '');
    const lines = normalized.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

    const invMatch = normalized.match(/[A-Z]{2}\s*[-－]?\s*\d{8}/);
    const invNum = invMatch ? invMatch[0].replace(/[^A-Z0-9]/g, '') : '';

    let dateForSheet = '';
    let dateMatch = normalized.match(/\b(20\d{2})\s*[\/.-]\s*(\d{1,2})\s*[\/.-]\s*(\d{1,2})\b/);
    if (!dateMatch) {
      const dateLine = lines.find(line =>
        /日期|DATE|開立|时间|時間/i.test(line) &&
        !/\d{2,3}\s*年\s*\d{1,2}\s*-\s*\d{1,2}\s*月/.test(line)
      );
      dateMatch = dateLine?.match(/(\d{3,4})\s*[年\/.-]\s*(\d{1,2})\s*[月\/.-]\s*(\d{1,2})/);
      if (!dateMatch) dateMatch = dateLine?.replace(/\s+/g, '').match(/(\d{3,4})(\d{2})(\d{2})/);
    }
    if (dateMatch) dateForSheet = _formatInvoiceDate(dateMatch[1], dateMatch[2], dateMatch[3]);

    const randScope = lines.find(line => /隨機碼|随机码|隨機|随机|RAND/i.test(line)) || '';
    let randMatch = randScope.match(/(?:隨機碼|随机码|隨機|随机|RAND)?\D*(\d{4})(?!\d)/i);
    if (!randMatch) {
      const totalishLine = lines.find(line => /總計|总计|TOTAL/i.test(line) && /\b\d{4}\b/.test(line)) || '';
      randMatch = totalishLine.match(/\b(\d{4})\b(?=.*(?:總計|总计|TOTAL))/i);
    }
    const rand = randMatch ? randMatch[1] : '';

    const sellerScope = lines.find(line => /賣方|卖方|統編|统一编号|統一編號|店家統編/.test(line)) || '';
    const sellerMatch = sellerScope.match(/(?:賣方|卖方|統編|统一编号|統一編號|店家統編)?\D*(\d{8})(?!\d)/);
    const sellerId = sellerMatch ? sellerMatch[1] : '';

    let total = 0;
    const totalLine = lines.find(line => /總金額|总金额|總計|总计|合計|合计|金額|金额|TOTAL/i.test(line));
    const totalMatch = totalLine?.match(/(?:總金額|总金额|總計|总计|合計|合计|金額|金额|TOTAL)\s*[:：]?\s*(\d{1,6})(?!\d)/i);
    if (totalMatch) total = parseInt(totalMatch[1], 10) || 0;

    const titleIdx = lines.findIndex(line => /電子發票|發票證明聯|发票证明/.test(line));
    const shopCandidates = lines
      .slice(0, titleIdx >= 0 ? titleIdx : Math.min(lines.length, 5))
      .map(line => line.replace(/\s+/g, '').trim())
      .filter(line =>
        /[\u4e00-\u9fff]/.test(line) &&
        !/電子|發票|證明|证明|隨機碼|随机码|賣方|卖方|總計|总计|統編|统一/.test(line) &&
        !/^\d/.test(line)
      );
    const shopName = shopCandidates[0] || '';

    return { invNum, dateForSheet, rand, sellerId, total, shopName, rawText: text || '' };
  }

  function _captureVideoFrame(video) {
    const canvas = document.createElement('canvas');
    const width = video.videoWidth || 1280;
    const height = video.videoHeight || 720;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('無法建立發票資訊擷取畫布');
    ctx.drawImage(video, 0, 0, width, height);
    return new Promise((resolve, reject) => {
      canvas.toBlob(blob => {
        if (blob) resolve(blob);
        else reject(new Error('無法擷取目前相機畫面'));
      }, 'image/png');
    });
  }

  async function _recognizeInvoiceInfoImage(image, onStatus) {
    if (!window.Tesseract?.recognize) throw new Error('OCR 套件尚未載入，請確認網路後重試');
    onStatus?.('辨識發票資訊中…');
    const res = await window.Tesseract.recognize(image, 'chi_tra+eng', {
      tessedit_pageseg_mode: '6',
      preserve_interword_spaces: '1',
      logger: msg => {
        if (msg.status === 'recognizing text') {
          onStatus?.(`辨識發票資訊 ${Math.round((msg.progress || 0) * 100)}%`);
        }
      },
    });
    return _parseInvoiceInfoText(res?.data?.text || '');
  }

  // ── 鏡頭掃描 UI ──────────────────────────────────────────────
  function _buildScanOverlay() {
    if (document.getElementById('scan-overlay')) return;
    const el = document.createElement('div');
    el.id = 'scan-overlay';
    el.className = 'scan-overlay hidden';
    el.innerHTML = `
      <div class="scan-header">
        <span class="scan-title">掃描發票 QR Code</span>
        <button class="modal-close" id="scan-close">✕</button>
      </div>
      <div class="scan-viewport">
        <video id="scan-video" autoplay playsinline muted></video>
        <div class="scan-frame"></div>
      </div>
      <div class="scan-progress">
        <span id="scan-left-status" class="scan-dot">○ 左側 QR</span>
        <span id="scan-right-status" class="scan-dot">○ 右側 QR</span>
      </div>
      <div class="scan-actions">
        <button class="btn-secondary scan-query-btn" id="scan-query-mode">用查詢明細記帳</button>
        <button class="btn-secondary scan-query-btn hidden" id="scan-capture-info">拍下發票資訊</button>
        <button class="btn-secondary scan-query-btn hidden" id="scan-qr-mode">返回 QR 掃描</button>
      </div>
      <p id="scan-status" class="scan-status">對準發票，左右兩個 QR Code 都掃</p>
    `;
    document.body.appendChild(el);
    document.getElementById('scan-close').addEventListener('click', async () => {
      // 查詢明細模式的鏡頭只是 OCR 預填，關掉鏡頭應回到確認頁而非整個結束
      if (_scanIntent === 'query') {
        _stopCamera();
        await _showConfirm();
        return;
      }
      stop();
    });
    document.getElementById('scan-query-mode').addEventListener('click', _enterQueryMode);
    document.getElementById('scan-qr-mode').addEventListener('click', _enterQrMode);
    document.getElementById('scan-capture-info').addEventListener('click', _captureQueryInfo);
  }

  function _updateProgress() {
    const lEl = document.getElementById('scan-left-status');
    const rEl = document.getElementById('scan-right-status');
    const queryBtn = document.getElementById('scan-query-mode');
    const captureBtn = document.getElementById('scan-capture-info');
    const qrBtn = document.getElementById('scan-qr-mode');
    const isQuery = _scanIntent === 'query';
    queryBtn?.classList.toggle('hidden', isQuery);
    captureBtn?.classList.toggle('hidden', !isQuery);
    qrBtn?.classList.toggle('hidden', !isQuery);

    if (isQuery) {
      if (lEl) lEl.textContent = '查詢明細模式';
      if (rEl) rEl.textContent = '拍照辨識資訊';
      if (lEl) lEl.classList.add('scan-dot-done');
      if (rEl) rEl.classList.toggle('scan-dot-done', false);
      const statusEl = document.getElementById('scan-status');
      if (statusEl) statusEl.textContent = '對準發票資訊區，按「拍下發票資訊」';
      return;
    }

    if (lEl) lEl.textContent = (_left  ? '✓' : '○') + ' 左側 QR';
    if (rEl) rEl.textContent = (_right ? '✓' : '○') + ' 右側 QR';
    if (lEl) lEl.classList.toggle('scan-dot-done', !!_left);
    if (rEl) rEl.classList.toggle('scan-dot-done', !!_right);

    const statusEl = document.getElementById('scan-status');
    if (!statusEl) return;
    if (_left && _right)       statusEl.textContent = '✓ 掃描完成，準備確認…';
    else if (_left && !_right) statusEl.textContent = '✓ 左側已讀取，繼續掃右側 QR';
    else if (!_left && _right) statusEl.textContent = '✓ 右側已讀取，繼續掃左側 QR';
    else                       statusEl.textContent = '對準發票，左右兩個 QR Code 都掃';
  }

  // 縮小至 640px 寬再解碼，降低 CPU 負擔提升 frame rate
  const DECODE_W = 640;

  // 「用查詢明細記帳」：不拍任何東西，直接進確認頁（發票號碼/日期/隨機碼在該頁填即可，避免二次填寫）
  async function _enterQueryMode() {
    _scanIntent = 'query';
    _left = _emptyQueryLeft();
    _right = { items: [] };
    _stopCamera();
    await _showConfirm();
  }

  function _enterQrMode() {
    _scanIntent = 'qr';
    _left = null;
    _right = null;
    _updateProgress();
  }

  async function _captureQueryInfo() {
    const btn = document.getElementById('scan-capture-info');
    const statusEl = document.getElementById('scan-status');
    const video = document.getElementById('scan-video');
    if (!video || video.readyState < video.HAVE_CURRENT_DATA) {
      if (statusEl) statusEl.textContent = '相機尚未準備好，請稍後再拍';
      return;
    }

    const oldText = btn?.textContent;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '辨識中…';
    }
    try {
      const image = await _captureVideoFrame(video);
      const info = await _recognizeInvoiceInfoImage(image, status => {
        if (statusEl) statusEl.textContent = status;
      });
      _stopCamera();
      // OCR 只做預填：合併回確認頁的發票資訊（OCR 沒讀到的欄位保留原值），已建立的品項留在 _right
      _left = _emptyQueryLeft(_mergeQueryInfo(_left || {}, info));
      _right = _right || { items: [] };
      await _showConfirm();
    } catch (err) {
      if (statusEl) statusEl.textContent = `辨識失敗：${err.message}`;
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = oldText || '拍下發票資訊';
      }
    }
  }

  function _drawFrame(video, canvas, ctx) {
    if (!_stream || _mode !== 'scanning') return;
    if (video.readyState === video.HAVE_ENOUGH_DATA) {
      if (_scanIntent === 'query') {
        _rafId = requestAnimationFrame(() => _drawFrame(video, canvas, ctx));
        return;
      }
      const scale   = DECODE_W / video.videoWidth;
      canvas.width  = DECODE_W;
      canvas.height = Math.round(video.videoHeight * scale);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code    = window.jsQR(imgData.data, imgData.width, imgData.height, {
        inversionAttempts: 'attemptBoth',
      });
      if (code) _onQR(code.binaryData, code.data);
    }
    _rafId = requestAnimationFrame(() => _drawFrame(video, canvas, ctx));
  }

  function _decodeQR(bytes) {
    // jsQR binaryData 可能是普通陣列（非 Uint8Array），TextDecoder 需要 BufferSource
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    // 先嘗試 UTF-8（fatal=true，失敗 throw），失敗改 Big5
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return new TextDecoder('big5').decode(buf);
    }
  }

  function _onQR(bytes, fallbackStr) {
    // binaryData 可能不存在（舊版 jsQR），fallback 到 code.data string
    const text = bytes ? _decodeQR(bytes) : (fallbackStr || '');
    let changed = false;

    if (!_left) {
      const parsed = _parseLeft(text);
      if (parsed) { _left = parsed; changed = true; }
    }

    if (!_right) {
      const parsed = _parseRight(text);
      if (parsed) { _right = parsed; changed = true; }
    }

    if (changed) {
      _updateProgress();
      if (_left && _right) {
        // 兩個都掃到，停止並開確認 Modal
        setTimeout(async () => {
          _stopCamera();
          const statusEl = document.getElementById('scan-status');
          if (statusEl) statusEl.textContent = '查詢商店資訊中…';
          document.getElementById('scan-overlay')?.classList.remove('hidden');
          await _showConfirm();
          document.getElementById('scan-overlay')?.classList.add('hidden');
        }, 300);
      }
    }
  }

  function _stopCamera() {
    cancelAnimationFrame(_rafId);
    _rafId = null;
    if (_stream) {
      _stream.getTracks().forEach(t => t.stop());
      _stream = null;
    }
    document.getElementById('scan-overlay')?.classList.add('hidden');
  }

  // ── ECPay API 查詢公司名稱（用賣方統編，透過 Cloudflare Worker 代理）──
  async function _fetchSellerName(sellerId) {
    if (!sellerId || !/^\d{8}$/.test(sellerId)) return null;
    try {
      const res = await fetch(`${CONFIG.INVOICE_PROXY_URL}seller?id=${sellerId}`);
      if (!res.ok) return null;
      const json = await res.json();
      return json.name || null;
    } catch {
      return null;
    }
  }

  // OCR 結果覆蓋草稿（OCR 沒讀到的欄位保留原本手動輸入的值）
  function _mergeQueryInfo(base = {}, next = {}) {
    const pick = (oldVal, newVal) =>
      (newVal !== undefined && newVal !== null && newVal !== '' && newVal !== 0) ? newVal : (oldVal ?? '');
    return {
      invNum:       pick(base.invNum,       next.invNum),
      dateForSheet: pick(base.dateForSheet, next.dateForSheet),
      rand:         pick(base.rand,         next.rand),
      sellerId:     pick(base.sellerId,     next.sellerId),
      total:        pick(base.total,        next.total) || 0,
      shopName:     pick(base.shopName,     next.shopName),
      rawText:      next.rawText || base.rawText || '',
    };
  }

  // 查詢明細記帳的 _left 初始值：欄位一律留空，交給確認頁手填或由貼上的明細自動解析（號碼／隨機碼在確認頁必填）
  function _emptyQueryLeft(info = {}) {
    return {
      invNum:       (info.invNum || '').toUpperCase().replace(/[^A-Z0-9]/g, ''),
      dateForSheet: info.dateForSheet || '',
      rand:         String(info.rand || '').replace(/\D/g, '').slice(0, 4),
      sellerId:     String(info.sellerId || '').replace(/\D/g, '').slice(0, 8),
      total:        Math.round(parseFloat(info.total || '0')) || 0,
      shopName:     String(info.shopName || '').trim(),
      leftItems:    [],
      orderNote:    '',
    };
  }

  // ── 確認 Modal ────────────────────────────────────────────────
  async function _showConfirm() {
    _mode = 'confirm';
    const isQueryDetailMode = _scanIntent === 'query';
    let invNum     = _left?.invNum       || '';
    let date       = _left?.dateForSheet || '';   // YYYY-MM-DD
    let rand       = _left?.rand         || '';
    let sellerId   = _left?.sellerId     || '';
    let total       = _left?.total      || 0;
    const orderNote = _left?.orderNote  || '';
    let payer       = _defaultPayer();
    const sourceName = isQueryDetailMode ? '手查發票' : '掃描發票';
    // 兩種模式都必有發票號碼，一律寫發票明細
    const submitLabel = '寫入發票明細';
    // 用 OCR 店名優先；沒有時再用賣方統編查名稱；失敗則留空讓使用者手動填
    const shop = isQueryDetailMode ? '' : ((_left?.shopName || '') || await _fetchSellerName(sellerId) || '');
    // 合併左側品項（leftItems）與右側品項（_right.items），去除數量/單價均為 0 的標示列
    const leftItems  = (_left?.leftItems  || []).filter(it => !(it.qty === 0 && it.price === 0));
    const rightItems = _right?.items || [];
    let items = [...leftItems, ...rightItems];
    let ocrItems = [];
    let ocrRawText = '';
    let ocrStatus = '';
    let ocrExpectedCount = null;
    let ocrFoundTable = false;
    let ocrVariants = [];
    let ocrVariantIndex = 0;
    let ocrTextPanelOpen = false;
    let ocrTextDraft = '';

    let el = document.getElementById('scan-confirm-modal');
    if (!el) {
      el = document.createElement('div');
      el.id = 'scan-confirm-modal';
      el.className = 'modal-overlay hidden';
      document.body.appendChild(el);
    }

    const invoiceInfoRows = isQueryDetailMode ? '' : `
          <div class="sconf-row"><span class="sconf-label">發票號碼</span><span class="sconf-val">${_escapeHtml(invNum || '—')}</span></div>
          <div class="sconf-row"><span class="sconf-label">日期</span><span class="sconf-val">${_escapeHtml(date || '—')}</span></div>
          <div class="sconf-row"><span class="sconf-label">金額</span><span class="sconf-val amount-expense">$${total.toLocaleString('zh-TW')}</span></div>
    `;
    el.innerHTML = `
      <div class="modal-sheet">
        <div class="modal-header">
          <span class="modal-title">${isQueryDetailMode ? '確認查詢明細記帳' : '確認發票資訊'}</span>
          <button class="modal-close" id="sconf-close">✕</button>
        </div>
          <div class="modal-body">
          ${invoiceInfoRows}
          <div class="sconf-row"><span class="sconf-label">商店</span><input type="text" id="sconf-shop" class="field-input" style="flex:1;margin-left:8px" value="${_escapeHtml(shop)}"></div>
          ${isQueryDetailMode ? `<div class="sconf-row"><span class="sconf-label">金額</span><input type="number" id="sconf-total" data-calc-label="發票金額" class="field-input" min="1" step="1" inputmode="decimal" style="flex:1;margin-left:8px" value="${total ? Number(total) : ''}" placeholder="可由查詢明細合計">${_calcBtnHtml}</div>` : ''}

          <div class="sconf-platform">
            <div class="sconf-platform-title">訂購平台</div>
            <div class="chip-row sconf-platform-chips">
              ${CONFIG.DEFAULT_NOTE_CHIPS.map(p => `<button type="button" class="chip sconf-platform-chip" data-platform="${_escapeHtml(p)}">${_PLATFORM_ICONS[p] || ''} ${_escapeHtml(p)}</button>`).join('')}
            </div>
            <p class="sconf-platform-hint hidden" id="sconf-platform-hint"></p>
          </div>

          <div id="sconf-missing-wrap"></div>
          <div id="sconf-items-wrap"></div>

          <label class="field-label" style="margin-top:16px">類別</label>
          <div class="chip-row cat-chip-row" id="sconf-cat-chips">
            <button class="chip cat-chip active" data-cat="">✕</button>
            ${CATEGORIES.map(c => `<button class="chip cat-chip${catSubCls(c)}" data-cat="${c}">${c}</button>`).join('')}
          </div>
          <input type="hidden" id="sconf-cat" value="">

          <label class="field-label">負責人</label>
          <div class="chip-row cat-chip-row">
            <button class="chip sconf-payer ${payer === '🌟 Star' ? 'active' : ''}" data-payer="🌟 Star">🌟 Sin</button>
            <button class="chip sconf-payer ${payer === '🐨 Bear' ? 'active' : ''}" data-payer="🐨 Bear">🐨 Bear</button>
          </div>

          <label class="field-label">是否共用</label>
          <div class="chip-row cat-chip-row">
            <button class="chip sconf-shared active" data-shared="是">是</button>
            <button class="chip sconf-shared" data-shared="否">否</button>
            <button class="chip sconf-shared" data-shared="部分">部分</button>
            <button class="chip sconf-shared" data-shared="-">- 個人</button>
            <button class="chip sconf-shared" data-shared="x">x 跳過</button>
          </div>

          <label class="field-label">備註</label>
          <input type="text" id="sconf-note" class="field-input" placeholder="（選填）" value="${_escapeHtml(orderNote)}">

          <p id="sconf-error" class="add-error hidden"></p>
        </div>
        <div class="modal-footer">
          <button class="btn-secondary" id="sconf-cancel">取消</button>
          <button class="btn-primary" id="sconf-submit">${submitLabel}</button>
        </div>
      </div>
    `;

    el.classList.remove('hidden');
    NoteChips.render('sconf-note', { exclude: CONFIG.DEFAULT_NOTE_CHIPS });

    // 訂購平台：備註標籤與按鈕雙向同步；使用者動過就不再自動選
    const platformNoteEl = document.getElementById('sconf-note');
    const platformHintEl = document.getElementById('sconf-platform-hint');
    let platformTouched  = false;
    let platformAuto     = '';    // 目前是系統自動選的平台
    let platformHistory  = null;  // 發票明細歷史（讀取完才有）

    function syncPlatformChips() {
      const cur = _platformOfNote(platformNoteEl.value);
      el.querySelectorAll('.sconf-platform-chip').forEach(c => c.classList.toggle('active', c.dataset.platform === cur));
    }
    function setPlatformHint(text) {
      platformHintEl.textContent = text || '';
      platformHintEl.classList.toggle('hidden', !text);
      el.querySelector('.sconf-platform')?.classList.toggle('is-auto', !!text);   // 只有自動選好才亮黃框
    }
    function refreshPlatformSuggestion() {
      if (platformTouched) return;
      const existing = _platformOfNote(platformNoteEl.value);
      if (existing && existing !== platformAuto) { syncPlatformChips(); return; }   // 備註本來就有標籤
      const shop = document.getElementById('sconf-shop')?.value || '';
      const hit = /uber\s*eats/i.test(orderNote)
        ? { platform: 'UberEats', hint: '發票上有 UBER EATS 訂單標示，已自動選好' }
        : (() => {
            const h = _platformFromHistory(platformHistory, shop);
            return h && { platform: h.platform, hint: `這家店最近 ${h.total} 筆有 ${h.tagged} 筆標 ${h.platform}，已自動選好，不對可以再按一次取消` };
          })();
      platformNoteEl.value = _setPlatformTag(platformNoteEl.value, hit?.platform || '');
      platformAuto = hit?.platform || '';
      setPlatformHint(hit?.hint || '');
      syncPlatformChips();
    }
    el.querySelectorAll('.sconf-platform-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        platformTouched = true;
        const cur = _platformOfNote(platformNoteEl.value);
        platformNoteEl.value = _setPlatformTag(platformNoteEl.value, cur === chip.dataset.platform ? '' : chip.dataset.platform);
        setPlatformHint('');
        syncPlatformChips();
      });
    });
    platformNoteEl.addEventListener('input', () => { platformTouched = true; setPlatformHint(''); syncPlatformChips(); });
    platformNoteEl.nextElementSibling?.addEventListener('click', e => {
      if (e.target.closest('.note-chip')) { platformTouched = true; setPlatformHint(''); syncPlatformChips(); }
    });
    document.getElementById('sconf-shop')?.addEventListener('input', refreshPlatformSuggestion);
    refreshPlatformSuggestion();
    // 歷史只是輔助：讀不到就照常手選，不擋掃描流程
    Sheets.getRange(`${CONFIG.TABS.INVOICE}!B:I`).then(data => {
      platformHistory = (data.values || []).slice(1).map(r => ({ date: r[0] || '', shop: r[2] || '', note: r[7] || '' }));
      refreshPlatformSuggestion();
    }).catch(() => {});

    if (!el.dataset.calcBound) {
      el.dataset.calcBound = '1';
      el.addEventListener('click', e => {
        const btn = e.target.closest('.sconf-calc');
        if (!btn) return;
        const inp = btn.previousElementSibling;
        Calculator.openFor(inp);
      });
    }

    function getOcrCountNote() {
      if (!ocrRawText) return '';
      if (!ocrFoundTable) return '未明確找到「消費明細」表格，請裁切截圖或改用手動補品項。';
      if (Number.isInteger(ocrExpectedCount)) {
        if (ocrItems.length === ocrExpectedCount) return `已對照截圖共 ${ocrExpectedCount} 筆`;
        return `截圖顯示共 ${ocrExpectedCount} 筆，目前解析 ${ocrItems.length} 筆，請補齊或編輯後再使用。`;
      }
      return '未讀到截圖的「共 x 筆」，請確認候選品項數量。';
    }

    function applyOcrVariant(variant, statusPrefix = '已切換') {
      ocrRawText = variant?.text || '';
      ocrItems = (variant?.items || []).filter(it => (it.name || '').trim() && Number.isFinite(Number(it.amount)));
      ocrExpectedCount = Number.isInteger(variant?.expectedCount) ? variant.expectedCount : null;
      ocrFoundTable = !!variant?.foundTable;
      applyQueryDetailMeta(ocrRawText);
      const label = variant?.label ? `「${variant.label}」` : '';
      ocrStatus = ocrItems.length ? `${statusPrefix}${label}，已解析 ${ocrItems.length} 筆候選品項` : `${statusPrefix}${label}，但未解析出品項`;
    }

    function applyQueryDetailMeta(text) {
      if (!isQueryDetailMode || !text) return;
      const meta = _parseQueryDetailMeta(text);
      const shopEl = document.getElementById('sconf-shop');
      const totalEl = document.getElementById('sconf-total');

      if (meta.shopName && shopEl && !shopEl.value.trim()) {
        shopEl.value = meta.shopName;
        refreshPlatformSuggestion();
      }
      if (meta.total > 0 && !(total > 0) && totalEl && !Number(totalEl.value || 0)) {
        total = meta.total;
        totalEl.value = String(meta.total);
      }

      // 發票號碼／日期／隨機碼：只補空欄位，不覆蓋使用者已填的值（避免二次填寫）
      const invEl  = document.getElementById('sconf-inv-num');
      const dateEl = document.getElementById('sconf-date');
      const randEl = document.getElementById('sconf-rand');
      if (meta.invNum && invEl && !invEl.value.trim()) {
        invEl.value = meta.invNum;
        invNum = meta.invNum;
      }
      if (meta.dateForSheet && dateEl && !dateEl.value) {
        dateEl.value = meta.dateForSheet;
        date = meta.dateForSheet;
      }
      if (meta.rand && randEl && !randEl.value.trim()) {
        randEl.value = meta.rand;
        rand = meta.rand;
      }
    }

    function buildTextVariant(text, label = '貼上文字') {
      const parsed = _parseOcrItems(text, total);
      return { label, text, confidence: null, score: null, ...parsed };
    }

    async function handleOcrSource(source) {
      const buttons = Array.from(document.querySelectorAll('.sconf-ocr-action'));
      buttons.forEach(btn => { btn.disabled = true; });
      try {
        const res = await _runOcr(source, total, status => {
          ocrStatus = status;
          const statusEl = document.querySelector('.sconf-ocr-status');
          if (statusEl) statusEl.textContent = status;
        });
        ocrVariants = res.variants?.length ? res.variants : [res];
        ocrVariantIndex = 0;
        applyOcrVariant(ocrVariants[ocrVariantIndex], 'OCR 完成');
        renderItemsAndGuard();
      } catch (err) {
        ocrStatus = `OCR 失敗：${err.message}`;
        renderItemsAndGuard();
      } finally {
        document.querySelectorAll('.sconf-ocr-action').forEach(btn => { btn.disabled = false; });
      }
    }

    function handlePastedText(text) {
      ocrTextDraft = text;
      ocrTextPanelOpen = false;
      ocrVariants = [buildTextVariant(text)];
      ocrVariantIndex = 0;
      applyOcrVariant(ocrVariants[0], '文字解析完成');
      renderItemsAndGuard();
    }

    function cleanOcrItemsForUse() {
      return ocrItems
        .map(it => ({ ...it, name: (it.name || '').trim(), amount: Math.round(Number(it.amount) || 0) }))
        .filter(it => it.name)
        .map(it => ({ ...it, qty: 1, price: it.amount, manual: true, ocr: true }));
    }

    function useOcrItemsIfReady() {
      const cleaned = cleanOcrItemsForUse();
      if (!cleaned.length) return false;
      items = cleaned;
      if (isQueryDetailMode && !(total > 0)) total = _sumItems(cleaned);
      ocrItems = [];
      ocrRawText = '';
      ocrStatus = isQueryDetailMode ? '已使用查詢明細建立品項' : '已使用 OCR 明細取代 QR 品項';
      ocrExpectedCount = null;
      ocrFoundTable = false;
      ocrVariants = [];
      ocrVariantIndex = 0;
      return true;
    }

    function renderItemsAndGuard() {
      if (isQueryDetailMode && document.getElementById('sconf-inv-num')) {
        invNum = (document.getElementById('sconf-inv-num')?.value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        date = document.getElementById('sconf-date')?.value || '';
        rand = (document.getElementById('sconf-rand')?.value || '').replace(/\D/g, '').slice(0, 4);
      }

      const itemsWrap = document.getElementById('sconf-items-wrap');
      const missingWrap = document.getElementById('sconf-missing-wrap');
      const itemTotal = _sumItems(items);
      const totalForUi = total > 0 ? total : itemTotal;
      const missing = total > 0 ? _missingAmount(total, items) : 0;
      const ocrCountNote = getOcrCountNote();

      if (itemsWrap) {
        itemsWrap.innerHTML = items.length ? `
          <div class="section-title" style="margin-top:12px">品項明細</div>
          <div class="sconf-items">
            ${items.map((it, idx) => `
              <div class="sconf-item-row">
                <span class="sconf-item-name">${_escapeHtml(it.name)}${it.qty > 1 ? ` ×${it.qty}` : ''}</span>
                <span class="sconf-item-amount">$${Number(it.amount || 0).toLocaleString('zh-TW')}</span>
                ${it.manual ? `<button class="sconf-item-remove" data-remove-idx="${idx}" aria-label="移除品項">✕</button>` : ''}
              </div>`).join('')}
          </div>` : '';
      }

      if (missingWrap) {
        missingWrap.innerHTML = (missing > 1 || isQueryDetailMode) ? `
          <div class="sconf-warning">
            <div class="sconf-warning-title">${isQueryDetailMode ? '貼上查詢明細建立品項' : 'QR Code 明細可能不完整'}</div>
            <div class="sconf-warning-grid">
              <span>發票總額</span><strong>${totalForUi > 0 ? `$${totalForUi.toLocaleString('zh-TW')}` : '待明細合計'}</strong>
              <span>${isQueryDetailMode ? '目前品項合計' : 'QR 品項合計'}</span><strong>$${itemTotal.toLocaleString('zh-TW')}</strong>
              <span>差額</span><strong class="amount-expense">${total > 0 ? `$${missing.toLocaleString('zh-TW')}` : '—'}</strong>
            </div>
            <p class="sconf-warning-text">${isQueryDetailMode ? '先填發票號碼與隨機碼（都必填），用右側「複製」帶到財政部查詢頁貼上，免手打第二次；查到明細後回來貼上文字或截圖。號碼／日期／隨機碼也會盡量從貼上的內容自動帶入空欄位。' : '若這張發票要做「部分」分帳，建議先查詢完整明細或補上差額品項，避免分帳金額錯誤。'}</p>
            <div class="sconf-query-box">
              ${isQueryDetailMode ? `
                <div class="sconf-copy-row">
                  <span class="sconf-copy-label">發票號碼 <span class="sconf-required">*</span></span>
                  <input type="text" id="sconf-inv-num" class="field-input sconf-copy-input" maxlength="11" value="${_escapeHtml(invNum)}" placeholder="BL-12345678">
                  <button class="btn-secondary sconf-copy-btn" data-copy-target="sconf-inv-num">複製</button>
                </div>
                <div class="sconf-copy-row">
                  <span class="sconf-copy-label">發票日期</span>
                  <input type="date" id="sconf-date" class="field-input sconf-copy-input" value="${_escapeHtml(date)}">
                  <button class="btn-secondary sconf-copy-btn" data-copy-target="sconf-date" data-copy-format="date">複製</button>
                </div>
                <div class="sconf-copy-row">
                  <span class="sconf-copy-label">隨機碼 <span class="sconf-required">*</span></span>
                  <input type="text" id="sconf-rand" class="field-input sconf-copy-input" maxlength="4" inputmode="numeric" value="${_escapeHtml(rand || '')}" placeholder="6336">
                  <button class="btn-secondary sconf-copy-btn" data-copy-target="sconf-rand">複製</button>
                </div>
              ` : [
                  ['發票號碼', invNum],
                  ['發票日期', _formatQueryDate(date)],
                  ['隨機碼', rand || ''],
                  ...(sellerId ? [['賣方統編', sellerId]] : []),
                  ...(total > 0 ? [['總金額', total]] : []),
                ].map(([label, value]) => `
                  <div class="sconf-copy-row">
                    <span class="sconf-copy-label">${label}</span>
                    <code class="sconf-copy-value">${_escapeHtml(value)}</code>
                    <button class="btn-secondary sconf-copy-btn" data-copy="${_escapeHtml(value)}">複製</button>
                  </div>`).join('')}
            </div>
            <div class="sconf-warning-actions">
              ${isQueryDetailMode ? '' : `<button class="btn-secondary" id="sconf-fill-missing" data-missing="${missing}">補差額品項繼續</button>`}
              ${_queryLaunchLinks().map(link => `
                <a class="btn-secondary sconf-query-link" href="${_escapeHtml(link.href)}"${link.target ? ` target="${link.target}"` : ''}${link.rel ? ` rel="${link.rel}"` : ''}>${link.label}</a>
              `).join('')}
              <button class="btn-secondary sconf-share-btn" id="sconf-share-query" aria-label="分享查詢頁" title="分享查詢頁">📤</button>
              ${isQueryDetailMode ? `<button class="btn-secondary" id="sconf-capture-info">📷 拍照辨識</button>` : ''}
            </div>
            <div class="sconf-manual-add">
              <input type="text" id="sconf-manual-name" class="field-input" placeholder="缺漏品項名稱">
              <div class="sconf-amount-calc"><input type="number" id="sconf-manual-amount" data-calc-label="缺漏品項的金額" class="field-input" placeholder="金額" min="1" step="1" inputmode="decimal">${_calcBtnHtml}</div>
              <button class="btn-secondary" id="sconf-add-item">新增品項</button>
            </div>
            <div class="sconf-ocr-box">
              <input type="file" id="sconf-ocr-file" accept="image/*" class="hidden">
              <div class="sconf-ocr-actions">
                <button class="btn-secondary sconf-ocr-action" id="sconf-ocr-paste">貼上截圖</button>
                <button class="btn-secondary sconf-ocr-action" id="sconf-ocr-pick">上傳截圖</button>
                <button class="btn-secondary sconf-ocr-action" id="sconf-text-paste">貼上文字</button>
              </div>
              ${ocrTextPanelOpen ? `
                <div class="sconf-text-paste-box">
                  <textarea id="sconf-text-raw" class="field-input sconf-text-raw" placeholder="貼上消費明細文字">${_escapeHtml(ocrTextDraft)}</textarea>
                  <button class="btn-secondary sconf-ocr-action" id="sconf-text-parse">解析文字</button>
                </div>
              ` : ''}
              <span class="sconf-ocr-status">${_escapeHtml(ocrStatus)}</span>
              <div id="sconf-ocr-wrap">
                ${ocrItems.length ? `
                  ${ocrVariants.length > 1 ? `
                    <div class="sconf-ocr-modes">
                      ${ocrVariants.map((variant, idx) => `
                        <button class="chip sconf-ocr-mode ${idx === ocrVariantIndex ? 'active' : ''}" data-ocr-mode="${idx}">
                          ${_escapeHtml(variant.label || `模式 ${idx + 1}`)}
                          <span>${(variant.items || []).length}筆</span>
                        </button>
                      `).join('')}
                    </div>
                  ` : ''}
                  <div class="sconf-ocr-title">OCR 候選品項</div>
                  ${ocrItems.map((it, idx) => `
                    <div class="sconf-ocr-row" data-ocr-idx="${idx}">
                      <input type="text" class="field-input sconf-ocr-name" value="${_escapeHtml(it.name)}" placeholder="品項名稱">
                      <div class="sconf-amount-calc"><input type="number" data-calc-label="OCR 品項：${_escapeHtml(it.name)}" class="field-input sconf-ocr-amount" value="${Number(it.amount || 0)}" step="1" inputmode="decimal" placeholder="金額">${_calcBtnHtml}</div>
                      <button class="sconf-item-remove sconf-ocr-remove" data-ocr-remove="${idx}" aria-label="移除 OCR 品項">✕</button>
                    </div>
                  `).join('')}
                  ${ocrCountNote ? `<div class="sconf-ocr-empty">${_escapeHtml(ocrCountNote)}</div>` : ''}
                  <div class="sconf-ocr-summary">OCR 合計 $${_sumItems(ocrItems).toLocaleString('zh-TW')} / 發票總額 ${totalForUi > 0 ? `$${totalForUi.toLocaleString('zh-TW')}` : '待明細合計'}</div>
                  <button class="btn-secondary sconf-ocr-use" id="sconf-ocr-use">${isQueryDetailMode ? '使用查詢明細' : '使用 OCR 明細'}</button>
                ` : ocrRawText ? `<p class="sconf-ocr-empty">${_escapeHtml(ocrCountNote || 'OCR 未解析出品項，請改用手動補品項或補差額。')}</p>` : ''}
              </div>
            </div>
          </div>` : '';
      }

      el.querySelectorAll('.sconf-copy-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          let value = btn.dataset.copy;
          if (btn.dataset.copyTarget) {
            value = document.getElementById(btn.dataset.copyTarget)?.value || '';
            if (btn.dataset.copyFormat === 'date') value = _formatQueryDate(value);
          }
          _copyText(value, btn);
        });
      });

      document.getElementById('sconf-share-query')?.addEventListener('click', async e => {
        if (navigator.share) {
          try {
            await navigator.share({ title: '財政部電子發票查詢', url: INVOICE_QUERY_URL });
            return;
          } catch (err) {
            if (err?.name === 'AbortError') return;
          }
        }
        await _copyText(INVOICE_QUERY_URL, e.currentTarget);
      });

      // 手機用：拍發票資訊區做 OCR 預填。先把目前欄位與已建立品項存回 _left/_right，回來才不會白填
      document.getElementById('sconf-capture-info')?.addEventListener('click', async () => {
        _left = _emptyQueryLeft({
          invNum:       document.getElementById('sconf-inv-num')?.value || '',
          dateForSheet: document.getElementById('sconf-date')?.value    || '',
          rand:         document.getElementById('sconf-rand')?.value    || '',
          sellerId:     _left?.sellerId || '',
          total:        document.getElementById('sconf-total')?.value   || total || 0,
          shopName:     document.getElementById('sconf-shop')?.value    || '',
        });
        _right = { items: items.slice() };
        el.classList.add('hidden');
        await _launchCamera('query', { preserveData: true });
      });

      document.getElementById('sconf-fill-missing')?.addEventListener('click', e => {
        const amount = parseInt(e.currentTarget.dataset.missing, 10);
        if (!(amount > 0)) return;
        items = [...items, { name: '未列明細差額', qty: 1, price: amount, amount, manual: true }];
        renderItemsAndGuard();
      });

      document.getElementById('sconf-add-item')?.addEventListener('click', () => {
        const nameEl = document.getElementById('sconf-manual-name');
        const amountEl = document.getElementById('sconf-manual-amount');
        const name = nameEl?.value.trim() || '';
        const amount = Math.round(parseFloat(amountEl?.value || '0'));
        if (!name || !(amount > 0)) {
          alert('請輸入缺漏品項名稱與有效金額');
          return;
        }
        items = [...items, { name, qty: 1, price: amount, amount, manual: true }];
        renderItemsAndGuard();
      });

      document.getElementById('sconf-ocr-pick')?.addEventListener('click', () => {
        document.getElementById('sconf-ocr-file')?.click();
      });

      document.getElementById('sconf-ocr-paste')?.addEventListener('click', async () => {
        try {
          const image = await _readClipboardImage();
          await handleOcrSource(image);
        } catch (err) {
          ocrStatus = err.message;
          renderItemsAndGuard();
        }
      });

      document.getElementById('sconf-ocr-file')?.addEventListener('change', async e => {
        const file = e.target.files?.[0];
        if (!file) return;
        await handleOcrSource(file);
        e.target.value = '';
      });

      document.getElementById('sconf-text-paste')?.addEventListener('click', async () => {
        try {
          const text = await _readClipboardText();
          handlePastedText(text);
        } catch (err) {
          ocrTextPanelOpen = true;
          ocrStatus = `${err.message}；也可以直接貼到下方文字框後按解析文字`;
          renderItemsAndGuard();
        }
      });

      document.getElementById('sconf-text-parse')?.addEventListener('click', () => {
        const text = document.getElementById('sconf-text-raw')?.value || '';
        if (!text.trim()) {
          ocrStatus = '請先貼上消費明細文字';
          renderItemsAndGuard();
          return;
        }
        handlePastedText(text);
      });

      el.querySelectorAll('.sconf-ocr-mode').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.dataset.ocrMode, 10);
          if (!ocrVariants[idx]) return;
          ocrVariantIndex = idx;
          applyOcrVariant(ocrVariants[idx]);
          renderItemsAndGuard();
        });
      });

      el.querySelectorAll('.sconf-ocr-row').forEach(row => {
        const idx = parseInt(row.dataset.ocrIdx, 10);
        row.querySelector('.sconf-ocr-name')?.addEventListener('input', e => {
          if (ocrItems[idx]) ocrItems[idx].name = e.target.value.trim();
        });
        row.querySelector('.sconf-ocr-amount')?.addEventListener('input', e => {
          const amount = Math.round(parseFloat(e.target.value || '0'));
          if (ocrItems[idx]) {
            ocrItems[idx].amount = amount;
            ocrItems[idx].price = amount;
          }
        });
      });

      el.querySelectorAll('.sconf-ocr-remove').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.dataset.ocrRemove, 10);
          ocrItems = ocrItems.filter((_, itemIdx) => itemIdx !== idx);
          renderItemsAndGuard();
        });
      });

      document.getElementById('sconf-ocr-use')?.addEventListener('click', () => {
        if (!useOcrItemsIfReady()) {
          alert('請先確認 OCR 候選品項名稱與金額');
          return;
        }
        renderItemsAndGuard();
      });

      el.querySelectorAll('.sconf-item-remove').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.dataset.removeIdx, 10);
          items = items.filter((_, itemIdx) => itemIdx !== idx);
          renderItemsAndGuard();
        });
      });
    }

    renderItemsAndGuard();

    // 類別 chips
    el.querySelectorAll('.cat-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        el.querySelectorAll('.cat-chip').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('sconf-cat').value = btn.dataset.cat;
      });
    });

    // 是否共用 chips
    let _shared = '是';
    el.querySelectorAll('.sconf-shared').forEach(btn => {
      btn.addEventListener('click', () => {
        el.querySelectorAll('.sconf-shared').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        _shared = btn.dataset.shared;
      });
    });

    el.querySelectorAll('.sconf-payer').forEach(btn => {
      btn.addEventListener('click', () => {
        el.querySelectorAll('.sconf-payer').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        payer = btn.dataset.payer;
      });
    });

    document.getElementById('sconf-close').addEventListener('click',  _closeConfirm);
    document.getElementById('sconf-cancel').addEventListener('click', _closeConfirm);
    el.addEventListener('click', e => { if (e.target === el) _closeConfirm(); });

    document.getElementById('sconf-submit').addEventListener('click', async () => {
      const category  = document.getElementById('sconf-cat').value;
      const note      = document.getElementById('sconf-note').value.trim();
      const shopValue = document.getElementById('sconf-shop').value.trim();
      const btn       = document.getElementById('sconf-submit');
      btn.disabled    = true;
      btn.textContent = '檢查中…';

      const errEl = document.getElementById('sconf-error');
      errEl.classList.add('hidden');

      try {
        if (isQueryDetailMode) {
          invNum = (document.getElementById('sconf-inv-num')?.value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
          date = document.getElementById('sconf-date')?.value || '';
          rand = (document.getElementById('sconf-rand')?.value || '').replace(/\D/g, '').slice(0, 4);
          const inputTotal = Math.round(parseFloat(document.getElementById('sconf-total')?.value || '0'));
          total = inputTotal > 0 ? inputTotal : 0;
        }

        if (ocrItems.length) {
          useOcrItemsIfReady();
        }

        const effectiveTotal = total > 0 ? total : _sumItems(items);
        // 發票號碼是發票明細 C 欄與品項明細 L 欄的主鍵，缺號碼寫不進兩張明細表；
        // 隨機碼是財政部查詢頁的必要欄位，填了才能用旁邊的「複製」免手打第二次
        if (isQueryDetailMode && !/^[A-Z]{2}\d{8}$/.test(invNum)) {
          errEl.textContent = '請填發票號碼（2 個英文字母 + 8 位數字，如 BL12345678）';
          errEl.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = submitLabel;
          return;
        }
        if (isQueryDetailMode && !/^\d{4}$/.test(rand)) {
          errEl.textContent = '請填隨機碼（4 位數字）';
          errEl.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = submitLabel;
          return;
        }
        if (isQueryDetailMode && !date) {
          errEl.textContent = '請確認日期';
          errEl.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = submitLabel;
          return;
        }
        if (!shopValue) {
          errEl.textContent = '請填商店名稱';
          errEl.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = submitLabel;
          return;
        }
        if (!(effectiveTotal > 0)) {
          errEl.textContent = items.length
            ? '請確認品項金額'
            : '請貼上查詢明細解析品項，或手動輸入金額';
          errEl.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = submitLabel;
          return;
        }
        const missing = _missingAmount(total, items);
        if (missing > 1 && _shared === '部分') {
          errEl.textContent = isQueryDetailMode
            ? '品項合計仍小於發票總額；請先貼上查詢明細、補齊品項或改成非部分分帳'
            : 'QR 品項合計仍小於發票總額；請先補齊品項或使用「補差額品項繼續」再做部分分帳';
          errEl.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = submitLabel;
          return;
        }

        // 重複發票號碼檢查
        let noteToWrite = note;
        const dups = /^[A-Z]{2}\d{8}$/.test(invNum) ? await Sheets.checkDuplicateInvoice(invNum) : [];
        if (dups.length > 0) {
          const dupInfo = dups.map(d => `${d.date} ${d.shop}`).join('、');
          const ok = window.confirm(`⚠️ 發票 ${invNum} 已有記錄：\n${dupInfo}\n\n確定繼續記錄？（備註將自動加入原始發票連結）`);
          if (!ok) {
            btn.disabled = false;
            btn.textContent = submitLabel;
            return;
          }
          // 備註加入第一筆重複記錄的 HYPERLINK
          const dup = dups[0];
          const invGid = CONFIG.INVOICE_SHEET_ID;
          const invNumFormula = invNum.replace(/"/g, '""');
          const invSheet = CONFIG.TABS.INVOICE.replace(/'/g, "''");
          const link = `HYPERLINK("#gid=${invGid}&range=C"&MATCH("${invNumFormula}",'${invSheet}'!$C:$C,0),"重複:${invNumFormula}")`;
          noteToWrite = note ? `="${note.replace(/"/g, '""')}"&"｜"&${link}` : `=${link}`;
        }

        btn.textContent = '寫入中…';

        // 寫入發票明細，取得列號
        const invRowIndex = await Sheets.appendInvoiceRow(
          sourceName, date, invNum, shopValue, effectiveTotal, '開立', category, _shared, noteToWrite
        );

        // 寫入品項明細，取得第一筆列號
        let firstItemRow = null;
        if (items.length) {
          const invoiceInfo = { carrier: sourceName, date, invNum, shop: shopValue };
          firstItemRow = await Sheets.appendItemRows(invoiceInfo, items);
        }

        // 關閉確認 Modal，進入歸屬填寫頁
        el.classList.add('hidden');
        _showAttribution({ date, invNum, shop: shopValue, total: effectiveTotal, category, note, shared: _shared, payer, items, invRowIndex, firstItemRow, source: sourceName });
      } catch (e) {
        errEl.textContent = '寫入失敗：' + e.message;
        errEl.classList.remove('hidden');
        btn.disabled = false;
        btn.textContent = submitLabel;
      }
    });
  }

  function _closeConfirm() {
    document.getElementById('scan-confirm-modal')?.classList.add('hidden');
    _mode = 'idle';
    _scanIntent = 'qr';
    _left = null;
    _right = null;
  }

  // ── 歸屬填寫頁 ───────────────────────────────────────────────
  // shared: 是/否/部分/-/x；items: [{name, amount}]
  function _showAttribution({ date, invNum, shop, total, category, note, shared, payer, items, invRowIndex, firstItemRow, source = '掃描發票' }) {
    let el = document.getElementById('scan-attr-modal');
    if (!el) {
      el = document.createElement('div');
      el.id = 'scan-attr-modal';
      el.className = 'modal-overlay hidden';
      document.body.appendChild(el);
    }

    // 可在歸屬頁直接修改 shared / payer
    let currentShared = shared;
    let currentPayer  = payer;

    const SHARED_OPTS    = ['是', '否', '部分', '-', 'x'];
    const itemOwners     = {};  // idx → '🌟 Sin'|'🐨 Bear'|'共用'|'部分'
    const itemCustomAmounts = {}; // idx → Bear 負擔金額（僅 '部分' 時有效）

    // 偵測平台訂單（備註含 CC_PAY_KEYWORDS；不受 shared 影響）
    const isPlatformOrder = CONFIG.CC_PAY_KEYWORDS.some(
      kw => note.toLowerCase().includes(kw.toLowerCase())
    );

    function _needsItemAttribution() { return currentShared === '部分'; }

    function _updateSubmitBtn() {
      const btn = document.getElementById('sattr-submit');
      if (!btn) return;
      btn.textContent = isPlatformOrder && currentShared !== 'x' ? '確認（待 CC 配對）' : '確認匯入';
    }

    function _renderItemSection() {
      const wrap    = document.getElementById('attr-items-wrap');
      const titleEl = document.getElementById('sattr-section-title');
      if (!wrap) return;

      if (_needsItemAttribution() && items.length) {
        if (titleEl) titleEl.classList.remove('hidden');
        wrap.innerHTML = items.map((it, idx) => `
          <div class="attr-item-row" data-idx="${idx}">
            <span class="attr-item-name">${it.name}</span>
            <span class="attr-item-amt">$${it.amount}</span>
            <div class="chip-row attr-owner-chips" style="margin:4px 0 0 0">
              <button class="chip attr-owner${itemOwners[idx] === '🌟 Sin' ? ' active' : ''}" data-owner="🌟 Sin">🌟 Sin</button>
              <button class="chip attr-owner${itemOwners[idx] === '🐨 Bear' ? ' active' : ''}" data-owner="🐨 Bear">🐨 Bear</button>
              <button class="chip attr-owner${itemOwners[idx] === '共用' ? ' active' : ''}" data-owner="共用">共用</button>
              <button class="chip attr-owner${itemOwners[idx] === '部分' ? ' active' : ''}" data-owner="部分">部分</button>
            </div>
            <div class="partial-bear-wrap${itemOwners[idx] === '部分' ? '' : ' hidden'}" id="partial-wrap-${idx}">
              <div class="amount-wrap" style="margin-top:6px">
                <span class="amount-prefix">$</span>
                <input type="number" id="partial-input-${idx}" class="field-input amount-input partial-bear-input"
                       data-idx="${idx}" data-calc-label="Bear 負擔：${_escapeHtml(it.name)} $${it.amount}" value="${itemCustomAmounts[idx] ?? ''}" min="0" step="1" inputmode="decimal"
                       placeholder="Bear 負擔">
              </div>
            </div>
          </div>`).join('');

        wrap.querySelectorAll('.attr-owner').forEach(btn => {
          btn.addEventListener('click', () => {
            const row = btn.closest('.attr-item-row');
            const idx = parseInt(row.dataset.idx);
            row.querySelectorAll('.attr-owner').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            itemOwners[idx] = btn.dataset.owner;
            const wrapEl = document.getElementById(`partial-wrap-${idx}`);
            if (wrapEl) wrapEl.classList.toggle('hidden', itemOwners[idx] !== '部分');
            if (itemOwners[idx] !== '部分') delete itemCustomAmounts[idx];
            else Calculator.promptFor(document.getElementById(`partial-input-${idx}`));
          });
        });

        wrap.querySelectorAll('.partial-bear-input').forEach(input => {
          Calculator.attach(input);
          input.addEventListener('input', () => {
            itemCustomAmounts[parseInt(input.dataset.idx)] = parseFloat(input.value);
          });
        });
      } else {
        if (titleEl) titleEl.classList.add('hidden');
        wrap.innerHTML = `<p style="color:#8E8E93;font-size:14px;margin:8px 0">
          ${currentShared === '是' ? '整張發票 Sin & Bear 各半' :
            currentShared === '否' ? 'Sin 代墊，Bear 全欠' :
            currentShared === '-' ? '個人消費，不計入分帳' :
            'x 跳過，不匯入帳本'}
        </p>`;
      }
    }

    el.innerHTML = `
      <div class="modal-sheet">
        <div class="modal-header">
          <span class="modal-title">歸屬 & 匯入</span>
          <button class="modal-close" id="sattr-close">✕</button>
        </div>
        <div class="modal-body">
          <div class="sconf-row"><span class="sconf-label">發票</span><span class="sconf-val">${invNum}</span></div>
          <div class="sconf-row"><span class="sconf-label">商店</span><span class="sconf-val">${shop || '—'}</span></div>
          <div class="sconf-row"><span class="sconf-label">金額</span><span class="sconf-val amount-expense">$${total.toLocaleString('zh-TW')}</span></div>
          <div class="sconf-row">
            <span class="sconf-label">負責人</span>
            <div class="chip-row" id="sattr-payer-chips" style="justify-content:flex-end;gap:6px;flex:1">
              <button class="chip${currentPayer === '🌟 Star' ? ' active' : ''}" data-payer="🌟 Star">🌟 Sin</button>
              <button class="chip${currentPayer === '🐨 Bear' ? ' active' : ''}" data-payer="🐨 Bear">🐨 Bear</button>
            </div>
          </div>
          <div class="sconf-row" style="align-items:flex-start">
            <span class="sconf-label">是否共用</span>
            <div class="chip-row" id="sattr-shared-chips" style="justify-content:flex-end;flex-wrap:wrap;gap:6px;flex:1">
              ${SHARED_OPTS.map(opt => `<button class="chip${currentShared === opt ? ' active' : ''}" data-shared="${opt}">${opt}</button>`).join('')}
            </div>
          </div>
          <div id="sattr-section-title" class="section-title${_needsItemAttribution() ? '' : ' hidden'}" style="margin-top:12px">逐項歸屬</div>
          <div id="attr-items-wrap"></div>
          <p id="sattr-error" class="add-error hidden"></p>
        </div>
        <div class="modal-footer">
          <button class="btn-secondary" id="sattr-skip">略過</button>
          <button class="btn-primary" id="sattr-submit">${isPlatformOrder && currentShared !== 'x' ? '確認（待 CC 配對）' : '確認匯入'}</button>
        </div>
      </div>
    `;

    _renderItemSection();
    el.classList.remove('hidden');

    // 負責人 chip 事件
    el.querySelectorAll('#sattr-payer-chips .chip').forEach(btn => {
      btn.addEventListener('click', () => {
        currentPayer = btn.dataset.payer;
        el.querySelectorAll('#sattr-payer-chips .chip')
          .forEach(b => b.classList.toggle('active', b.dataset.payer === currentPayer));
      });
    });

    // 是否共用 chip 事件
    el.querySelectorAll('#sattr-shared-chips .chip').forEach(btn => {
      btn.addEventListener('click', () => {
        currentShared = btn.dataset.shared;
        el.querySelectorAll('#sattr-shared-chips .chip')
          .forEach(b => b.classList.toggle('active', b.dataset.shared === currentShared));
        _renderItemSection();
        _updateSubmitBtn();
      });
    });

    document.getElementById('sattr-close').addEventListener('click', _closeAttribution);
    document.getElementById('sattr-skip').addEventListener('click', () => {
      _closeAttribution();
      alert(`發票 ${invNum} 已寫入，可至待處理頁面填寫歸屬後匯入。`);
    });

    document.getElementById('sattr-submit').addEventListener('click', async () => {
      const errEl = document.getElementById('sattr-error');
      errEl.classList.add('hidden');

      // 部分共用：確認所有品項都有歸屬
      if (_needsItemAttribution()) {
        const missing = items.some((_, idx) => !itemOwners[idx]);
        if (missing) {
          errEl.textContent = '請先選擇所有品項的歸屬';
          errEl.classList.remove('hidden');
          return;
        }
        const missingPartial = items.some((_, idx) => itemOwners[idx] === '部分' && !(itemCustomAmounts[idx] >= 0));
        if (missingPartial) {
          errEl.textContent = '請填入「部分」品項的 Bear 負擔金額';
          errEl.classList.remove('hidden');
          return;
        }
      }

      const btn = document.getElementById('sattr-submit');
      btn.disabled    = true;
      btn.textContent = isPlatformOrder && currentShared !== 'x' ? '儲存中…' : '匯入中…';

      try {
        // 若 shared 有異動，先更新已寫入的發票明細列
        if (currentShared !== shared) {
          await Sheets.updateInvoiceShared(invRowIndex, currentShared);
        }

        // 平台訂單：只存品項歸屬，不寫月度帳本，等待 CC 配對
        if (isPlatformOrder && currentShared !== 'x') {
          if (_needsItemAttribution() && firstItemRow != null) {
            for (let idx = 0; idx < items.length; idx++) {
              const isPartial = itemOwners[idx] === '部分';
              await Sheets.updateItemRow(firstItemRow + idx, isPartial ? '共用' : itemOwners[idx], isPartial ? (itemCustomAmounts[idx] || 0) : null);
            }
          }
          _closeAttribution();
          window.Add?.close();   // 收掉底下殘留的新增支出 modal（掃描/查詢明細是從那裡進來的）
          alert(`✓ 品項已儲存\n請至「待處理」頁面選擇對應 CC 明細後匯入帳本`);
          return;
        }

        // 一般訂單：計算分攤後直接寫入月度帳本
        let sinShare, bearShare;

        if (currentShared === '是') {
          sinShare  = Math.floor(total / 2);
          bearShare = total - sinShare;
        } else if (currentShared === '否') {
          sinShare  = total;
          bearShare = 0;
        } else if (currentShared === '-' || currentShared === 'x') {
          sinShare  = total;
          bearShare = 0;
        } else if (currentShared === '部分') {
          bearShare = items.reduce((sum, it, idx) => {
            const owner = itemOwners[idx];
            if (owner === '🐨 Bear') return sum + it.amount;
            if (owner === '共用')    return sum + Math.floor(it.amount / 2);
            if (owner === '部分')    return sum + (itemCustomAmounts[idx] || 0);
            return sum;
          }, 0);
          sinShare = total - bearShare;

          if (firstItemRow != null) {
            for (let idx = 0; idx < items.length; idx++) {
              const isPartial = itemOwners[idx] === '部分';
              await Sheets.updateItemRow(firstItemRow + idx, isPartial ? '共用' : itemOwners[idx], isPartial ? (itemCustomAmounts[idx] || 0) : null);
            }
          }
        }

        await Sheets.appendMonthlyFromScan({ date, shop, amount: total, shared: currentShared, category, note, invNum, invRowIndex, payer: currentPayer, source, sinShare, bearShare });

        _closeAttribution();
        window.Add?.close();   // 收掉底下殘留的新增支出 modal
        alert(`✓ 發票 ${invNum} 已匯入月度帳本`);
      } catch (e) {
        errEl.textContent = '匯入失敗：' + e.message;
        errEl.classList.remove('hidden');
        btn.disabled    = false;
        btn.textContent = isPlatformOrder && currentShared !== 'x' ? '確認（待 CC 配對）' : '確認匯入';
      }
    });
  }

  function _closeAttribution() {
    document.getElementById('scan-attr-modal')?.classList.add('hidden');
    _mode = 'idle';
    _scanIntent = 'qr';
    _left = null;
    _right = null;
  }

  // ── 選主後鏡頭（iOS 直接用 environment，Android 枚舉選最高解析度）──
  function _isIOS() {
    return /iP(hone|ad|od)/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }

  async function _openBestBackCamera() {
    // iOS：getUserMedia 中間不能有多餘 await，否則被視為非使用者手勢，相機全黑
    if (_isIOS()) {
      return navigator.mediaDevices.getUserMedia({
        video: { facingMode: { exact: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    }

    // Android：先取得權限，再枚舉鏡頭選最高解析度（避免三星廣角）
    const tempStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    tempStream.getTracks().forEach(t => t.stop());

    const devices     = await navigator.mediaDevices.enumerateDevices();
    const videoDevices = devices.filter(d => d.kind === 'videoinput');

    let bestStream = null;
    let bestMaxW   = 0;
    for (const dev of videoDevices) {
      try {
        const s = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: dev.deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        const track = s.getVideoTracks()[0];
        const caps  = track.getCapabilities?.() || {};
        const maxW  = caps.width?.max || track.getSettings().width || 0;
        if (maxW > bestMaxW) {
          if (bestStream) bestStream.getTracks().forEach(t => t.stop());
          bestStream = s;
          bestMaxW   = maxW;
        } else {
          s.getTracks().forEach(t => t.stop());
        }
      } catch { /* 跳過無法開啟的鏡頭 */ }
    }

    if (!bestStream) {
      bestStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    }
    return bestStream;
  }

  // ── 鏡頭啟動（intent: qr = 掃 QR、query = 拍發票資訊做 OCR 預填）────
  async function _launchCamera(intent, { preserveData = false } = {}) {
    if (!preserveData) {
      _left  = null;
      _right = null;
    }
    _mode  = 'scanning';
    _scanIntent = intent;

    _buildScanOverlay();
    const overlay = document.getElementById('scan-overlay');
    overlay.classList.remove('hidden');
    _updateProgress();

    try {
      _stream = await _openBestBackCamera();
    } catch (e) {
      // 不自動關閉 overlay：桌機沒鏡頭時仍要讓使用者按「用查詢明細記帳」手動輸入
      document.getElementById('scan-status').textContent = intent === 'query'
        ? '無法開啟鏡頭，請按 ✕ 返回確認頁手動填寫'
        : '無法開啟鏡頭，可改按下方「用查詢明細記帳」直接記帳';
      return;
    }

    // 嘗試啟用連續自動對焦（Android Chrome 支援）
    const track = _stream.getVideoTracks()[0];
    if (track && typeof track.applyConstraints === 'function') {
      const caps = track.getCapabilities?.() || {};
      if (caps.focusMode?.includes?.('continuous')) {
        track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
      }
    }

    const video = document.getElementById('scan-video');
    video.srcObject = _stream;
    video.play().catch(() => {});  // iOS PWA 需要明確呼叫 play()

    let canvas = document.getElementById('scan-canvas');
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.id = 'scan-canvas';
      canvas.style.display = 'none';
      document.body.appendChild(canvas);
    }

    video.addEventListener('loadedmetadata', () => {
      video.play().catch(() => {});
      _rafId = requestAnimationFrame(() => _drawFrame(video, canvas, canvas.getContext('2d')));
    }, { once: true });
  }

  // ── 公開 API ──────────────────────────────────────────────────
  async function start() {
    await _launchCamera('qr');
  }

  // 「查詢明細記帳」直接入口：完全不碰鏡頭，一按就到確認頁（發票資訊在該頁填／自動解析）
  async function startQueryDetail() {
    _scanIntent = 'query';
    _left  = _emptyQueryLeft();
    _right = { items: [] };
    _buildScanOverlay();   // 只建 DOM 不開鏡頭，供 📷 拍照辨識時共用（保持 hidden）
    document.getElementById('scan-overlay')?.classList.add('hidden');
    await _showConfirm();
  }

  function stop() {
    _stopCamera();
    _mode = 'idle';
  }

  return { start, startQueryDetail, stop };
})();

window.Scan = Scan;
