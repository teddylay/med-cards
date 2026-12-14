'use strict';

(function () {
  // 题库里允许的六种题型
  const VALID_TYPES = ['single', 'multiple', 'judge', 'blank', 'term', 'essay'];
  // CSV 备选格式的固定表头
  const CSV_HEADER = ['id', 'type', 'chapter', 'stem', 'options', 'answer', 'explanation', 'tags'];
  const DB_NAME = 'medcards';
  const DB_VERSION = 1;
  const STORE_BANKS = 'banks';
  const PROGRESS_KEY = 'medcards_progress_v1';
  const DEFAULT_NEW_LIMIT = 20;

  let banks = [];
  let db = null;
  let toastTimer = null;

  // ---------- 小工具 ----------

  // 按 id 取页面元素
  function $(id) {
    return document.getElementById(id);
  }

  // 把要放进页面的文字转义，避免破坏 HTML
  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 显示一条定时的页面提示
  function showToast(message) {
    const el = $('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.classList.remove('show');
    }, 2600);
  }

  // 读取本机保存的学习进度（读不出来就当空进度）
  function readProgress() {
    try {
      const raw = localStorage.getItem(PROGRESS_KEY);
      const value = raw ? JSON.parse(raw) : {};
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch (error) {
      // 进度坏了就当没有进度
    }
    return {};
  }

  // ---------- 首页数据 ----------

  // 算出一个题库的已学张数、今日待复习张数
  function getBankStats(bank, progress) {
    const now = Date.now();
    let reviewed = 0;
    let due = 0;
    let fresh = 0;
    for (let i = 0; i < bank.cards.length; i += 1) {
      const item = progress[bank.cards[i].id];
      if (!item) {
        fresh += 1;
        continue;
      }
      reviewed += 1;
      if (typeof item.due === 'number' && item.due <= now) due += 1;
    }
    const total = bank.cards.length;
    const todayCount = due + Math.min(fresh, DEFAULT_NEW_LIMIT);
    const percent = total ? Math.round((reviewed / total) * 100) : 0;
    return { total: total, reviewed: reviewed, todayCount: todayCount, percent: percent };
  }

  // 返回距离考试还有几天；日期不对就返回 null
  function getDaysUntil(dateString) {
    const match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(dateString || '').trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const target = new Date(year, month - 1, day);
    if (target.getFullYear() !== year || target.getMonth() !== month - 1 || target.getDate() !== day) return null;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((target.getTime() - today.getTime()) / 86400000);
  }

  // 生成“距考试 N 天”的 HTML
  function examCountdownHtml(examDate) {
    const days = getDaysUntil(examDate);
    if (days === null) return '<span>距考试 <strong>未设置</strong></span>';
    if (days < 0) return '<span>已过考试 <strong>' + (-days) + '</strong> 天</span>';
    if (days === 0) return '<span>距考试 <strong>就是今天</strong></span>';
    return '<span>距考试 <strong>' + days + '</strong> 天</span>';
  }

  // 生成一张科目卡片的 HTML
  function renderSubjectCard(bank, stats) {
    return '<article class="subject-card">' +
      '<div class="subject-top">' +
        '<h3 class="subject-title">' + escapeHtml(bank.title) + '</h3>' +
        '<span class="subject-total">共 ' + stats.total + ' 题</span>' +
      '</div>' +
      '<div class="subject-stats">' +
        '<span>今日待复习 <strong>' + stats.todayCount + '</strong> 张</span>' +
        examCountdownHtml(bank.examDate) +
      '</div>' +
      '<div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + stats.percent + '">' +
        '<div class="progress-fill" style="width:' + stats.percent + '%"></div>' +
      '</div>' +
      '<div class="subject-foot"><span>进度 ' + stats.percent + '%</span><span>' + stats.reviewed + ' / ' + stats.total + ' 已学</span></div>' +
    '</article>';
  }

  // 渲染首页的科目卡片和今日待复习数字
  function renderHome() {
    const progress = readProgress();
    let todayTotal = 0;
    let html = '';
    for (let i = 0; i < banks.length; i += 1) {
      const stats = getBankStats(banks[i], progress);
      todayTotal += stats.todayCount;
      html += renderSubjectCard(banks[i], stats);
    }
    $('subjectList').innerHTML = html;
    $('emptyState').classList.toggle('hidden', banks.length > 0);
    $('todayCount').textContent = String(todayTotal);
    $('todayNote').textContent = banks.length
      ? '到期的复习卡 + 今天的新卡'
      : '导入题库后，这里会显示今天要复习的卡片数量。';
  }

  // ---------- 页面切换 ----------

  // 切换首页 / 导入 / 设置三个页面
  function showView(name) {
    ['home', 'import', 'settings'].forEach(function (view) {
      const el = $('view-' + view);
      if (el) el.classList.toggle('hidden', view !== name);
    });
    if (name === 'import') clearImportError();
    window.scrollTo(0, 0);
  }

  // ---------- 本地题库存储（IndexedDB） ----------

  // 打开浏览器的本地题库库
  function openDatabase() {
    return new Promise(function (resolve, reject) {
      if (!('indexedDB' in window)) {
        reject(new Error('当前浏览器不支持本地题库存储（IndexedDB）'));
        return;
      }
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = function () {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_BANKS)) {
          database.createObjectStore(STORE_BANKS, { keyPath: 'id' });
        }
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { reject(request.error || new Error('打不开本地题库存储')); };
    });
  }

  // 取出所有已经导入的题库
  function getAllBanks() {
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_BANKS, 'readonly');
      const request = tx.objectStore(STORE_BANKS).getAll();
      request.onsuccess = function () { resolve(request.result || []); };
      request.onerror = function () { reject(request.error || new Error('读取本地题库失败')); };
    });
  }

  // 保存一个题库到本机
  function putBank(bank) {
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_BANKS, 'readwrite');
      tx.objectStore(STORE_BANKS).put(bank);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('保存题库失败')); };
      tx.onabort = function () { reject(tx.error || new Error('保存题库失败')); };
    });
  }

  // ---------- 导入错误提示 ----------

  // 在导入页显示一行错误提示
  function showImportError(message) {
    const el = $('importError');
    el.textContent = message;
    el.classList.remove('hidden');
  }

  // 清掉导入页的错误提示
  function clearImportError() {
    const el = $('importError');
    el.textContent = '';
    el.classList.add('hidden');
  }

  // ---------- 题库解析 ----------

  // 根据文字开头判断是 JSON 还是 CSV，然后解析
  function parseAnyBankText(text, fallbackTitle) {
    const content = String(text == null ? '' : text).replace(/^\uFEFF/, '').trim();
    if (!content) throw new Error('内容是空的，没有可导入的题库。');
    if (content.charAt(0) === '{' || content.charAt(0) === '[') {
      return parseJsonBankText(content, fallbackTitle);
    }
    return parseCsvBankText(content, fallbackTitle);
  }

  // 解析 JSON 主格式的题库文字
  function parseJsonBankText(text, fallbackTitle) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new Error('JSON 文字读不懂：请检查括号、引号和逗号是否完整。');
    }
    if (Array.isArray(raw)) {
      raw = {
        meta: { title: fallbackTitle || '未命名题库', examDate: '', version: 1 },
        cards: raw
      };
    }
    return normalizeBank(raw, fallbackTitle);
  }

  // 一个完整的 CSV 解析器：支持引号、转义引号和字段里的换行
  function parseCsvRows(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text.charAt(i);
      if (inQuotes) {
        if (ch === '"') {
          if (text.charAt(i + 1) === '"') {
            field += '"';
            i += 1;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text.charAt(i + 1) === '\n') i += 1;
        row.push(field);
        field = '';
        rows.push(row);
        row = [];
      } else {
        field += ch;
      }
    }
    if (inQuotes) throw new Error('CSV 里有没关上的引号，请检查双引号是否成对。');
    if (field !== '' || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter(function (r) {
      return !(r.length === 1 && r[0].trim() === '');
    });
  }

  // 解析 CSV 备选题库文字（表头固定 8 列，options 和 tags 用 | 分隔）
  function parseCsvBankText(text, fallbackTitle) {
    const rows = parseCsvRows(text);
    if (rows.length === 0) throw new Error('CSV 是空的。');
    const header = rows[0].map(function (cell) { return cell.trim(); });
    const headerOk = header.length === CSV_HEADER.length && header.every(function (cell, i) {
      return cell === CSV_HEADER[i];
    });
    if (!headerOk) {
      throw new Error('CSV 第一行表头不对。应该正好是：' + CSV_HEADER.join(','));
    }
    if (rows.length < 2) throw new Error('CSV 里只有表头，没有题目。');
    const cards = [];
    for (let i = 1; i < rows.length; i += 1) {
      const row = rows[i];
      if (row.length !== CSV_HEADER.length) {
        throw new Error('CSV 第 ' + (i + 1) + ' 行有 ' + row.length + ' 列，应该正好是 8 列。');
      }
      const optionsText = row[4].trim();
      const tagsText = row[7].trim();
      cards.push({
        id: row[0].trim(),
        type: row[1].trim(),
        chapter: row[2].trim(),
        stem: row[3],
        options: optionsText ? optionsText.split('|').map(function (s) { return s.trim(); }) : [],
        answer: row[5],
        explanation: row[6],
        tags: tagsText ? tagsText.split('|').map(function (s) { return s.trim(); }) : [],
        image: null
      });
    }
    return normalizeBank({
      meta: { title: fallbackTitle || '未命名题库', examDate: '', version: 1 },
      cards: cards
    }, fallbackTitle);
  }

  // 把解析出来的题库整理成统一结构，同时检查必填字段
  function normalizeBank(raw, fallbackTitle) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('题库格式不对：最外层应该是一个对象，里面有 meta 和 cards。');
    }
    const meta = raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {};
    const metaTitle = typeof meta.title === 'string' ? meta.title.trim() : '';
    const title = metaTitle || fallbackTitle || '未命名题库';
    const examDate = typeof meta.examDate === 'string' ? meta.examDate.trim() : '';
    const versionNumber = Number(meta.version);
    const version = meta.version === undefined ? 1 : (Number.isFinite(versionNumber) ? versionNumber : meta.version);
    if (!Array.isArray(raw.cards)) {
      throw new Error('题库里找不到题目列表（cards 应该是一个数组）。');
    }
    if (raw.cards.length === 0) throw new Error('这份题库是空的（0 道题）。');
    const seenIds = new Set();
    const cards = [];
    let missingAnswer = 0;
    for (let i = 0; i < raw.cards.length; i += 1) {
      const card = raw.cards[i];
      const where = '第 ' + (i + 1) + ' 题';
      if (!card || typeof card !== 'object' || Array.isArray(card)) throw new Error(where + '：格式不对。');
      const id = typeof card.id === 'string' ? card.id.trim() : String(card.id == null ? '' : card.id).trim();
      if (!id) throw new Error(where + '：缺少 id。');
      if (seenIds.has(id)) throw new Error(where + '：id 重复了（' + id + '）。');
      seenIds.add(id);
      const stem = typeof card.stem === 'string' ? card.stem.trim() : '';
      if (!stem) throw new Error(where + '：缺少题干（stem）。');
      const type = typeof card.type === 'string' ? card.type.trim() : '';
      if (VALID_TYPES.indexOf(type) === -1) {
        throw new Error(where + '：题目类型（type）不对，只能是 single / multiple / judge / blank / term / essay。');
      }
      let options = [];
      if (Array.isArray(card.options)) {
        options = card.options.map(function (option) {
          return typeof option === 'string' ? option.trim() : String(option == null ? '' : option).trim();
        }).filter(function (optionText) { return optionText !== ''; });
      } else if (card.options !== undefined && card.options !== null) {
        throw new Error(where + '：options 应该是一个数组。');
      }
      if ((type === 'single' || type === 'multiple') && options.length < 2) {
        throw new Error(where + '：选择题至少要有 2 个选项。');
      }
      let answer = '';
      if (typeof card.answer === 'string') answer = card.answer;
      else if (card.answer !== undefined && card.answer !== null) answer = String(card.answer);
      if (!answer.trim()) missingAnswer += 1;
      const explanation = typeof card.explanation === 'string' ? card.explanation : '';
      let tags = [];
      if (Array.isArray(card.tags)) {
        tags = card.tags.filter(function (tag) { return typeof tag === 'string' && tag.trim() !== ''; })
          .map(function (tag) { return tag.trim(); });
      }
      const chapter = typeof card.chapter === 'string' && card.chapter.trim() ? card.chapter : '未分类';
      let image = null;
      if (typeof card.image === 'string' && card.image.trim()) image = card.image.trim();
      cards.push({
        id: id,
        type: type,
        chapter: chapter,
        stem: stem,
        options: options,
        answer: answer,
        explanation: explanation,
        tags: tags,
        image: image
      });
    }
    return {
      bank: { title: title, examDate: examDate, version: version, cards: cards },
      missingAnswer: missingAnswer
    };
  }

  // ---------- 导入动作 ----------

  // 把解析好的题库保存起来，然后回到首页
  async function saveParsedBank(parsed, sourceName) {
    if (!db) throw new Error('本地题库存储不可用，没能保存。请换用 Chrome 或 Edge 浏览器再试。');
    const bank = parsed.bank;
    bank.id = 'bank:' + bank.title;
    bank.sourceName = sourceName || '';
    bank.importedAt = Date.now();
    const previous = banks.find(function (item) { return item.id === bank.id; });
    await putBank(bank);
    if (previous) {
      banks[banks.indexOf(previous)] = bank;
    } else {
      banks.push(bank);
    }
    renderHome();
    showView('home');
    let message = (previous ? '已更新「' : '已导入「') + bank.title + '」，共 ' + bank.cards.length + ' 题';
    if (parsed.missingAnswer > 0) message += '（' + parsed.missingAnswer + ' 题没有答案）';
    showToast(message);
  }

  // 处理用户选中的题库文件
  function handleFileSelected(file) {
    clearImportError();
    const name = file.name || '';
    const lowerName = name.toLowerCase();
    if (!lowerName.endsWith('.json') && !lowerName.endsWith('.csv')) {
      $('fileName').textContent = '';
      showImportError('只支持 .json 或 .csv 文件，你选的是「' + name + '」。');
      return;
    }
    $('fileName').textContent = '正在读取「' + name + '」…';
    const reader = new FileReader();
    reader.onload = function () {
      let parsed;
      try {
        const text = String(reader.result || '');
        const fallbackTitle = name.replace(/\.(json|csv)$/i, '');
        parsed = parseAnyBankText(text, fallbackTitle);
      } catch (error) {
        $('fileName').textContent = '';
        showImportError('导入失败：' + error.message);
        return;
      }
      saveParsedBank(parsed, name).catch(function (error) {
        $('fileName').textContent = '';
        showImportError('保存失败：' + error.message);
      });
    };
    reader.onerror = function () {
      $('fileName').textContent = '';
      showImportError('这个文件读不出来，换个文件试试。');
    };
    reader.readAsText(file, 'utf-8');
  }

  // 处理粘贴文本框里的导入
  function handlePasteImport() {
    clearImportError();
    const text = $('pasteInput').value;
    if (!text.trim()) {
      showImportError('还没有粘贴任何文字。请把题库的 JSON 或 CSV 文字粘贴到文本框里。');
      return;
    }
    const typedTitle = $('pasteTitle').value.trim();
    const fallbackTitle = typedTitle || '粘贴的题库';
    let parsed;
    try {
      parsed = parseAnyBankText(text, fallbackTitle);
    } catch (error) {
      showImportError('导入失败：' + error.message);
      return;
    }
    saveParsedBank(parsed, '粘贴的文本').then(function () {
      $('pasteInput').value = '';
      $('pasteTitle').value = '';
    }).catch(function (error) {
      showImportError('保存失败：' + error.message);
    });
  }

  // ---------- 事件绑定与启动 ----------

  // 绑定页面上的按钮和输入框
  function bindEvents() {
    $('navImport').addEventListener('click', function () {
      clearImportError();
      $('fileName').textContent = '';
      showView('import');
    });
    $('navSettings').addEventListener('click', function () {
      showView('settings');
    });
    $('importBack').addEventListener('click', function () {
      showView('home');
    });
    $('settingsBack').addEventListener('click', function () {
      showView('home');
    });
    $('fileInput').addEventListener('change', function () {
      const file = this.files && this.files[0];
      if (!file) return;
      handleFileSelected(file);
      this.value = '';
    });
    $('pasteImport').addEventListener('click', handlePasteImport);
  }

  // 启动应用：打开本地库，拿出题库，画首页
  async function init() {
    bindEvents();
    try {
      db = await openDatabase();
      banks = await getAllBanks();
      banks.sort(function (a, b) { return (a.importedAt || 0) - (b.importedAt || 0); });
    } catch (error) {
      db = null;
      showToast('本地题库存储打不开：' + (error && error.message ? error.message : error));
    }
    renderHome();
    showView('home');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
