'use strict';

(function () {
  // 题库里允许的六种题型
  const VALID_TYPES = ['single', 'multiple', 'judge', 'blank', 'term', 'essay'];
  const TYPE_LABELS = { single: '单选', multiple: '多选', judge: '判断', blank: '填空', term: '名词解释', essay: '简答' };
  // CSV 备选格式的固定表头
  const CSV_HEADER = ['id', 'type', 'chapter', 'stem', 'options', 'answer', 'explanation', 'tags'];
  const DB_NAME = 'medcards';
  const DB_VERSION = 1;
  const STORE_BANKS = 'banks';
  const PROGRESS_KEY = 'medcards_progress_v1';
  const SETTINGS_KEY = 'medcards_settings_v1';
  const DAILY_KEY = 'medcards_daily_v1';
  const GUIDE_KEY = 'medcards_guide_seen_v1';
  const SHARED_MANIFEST_FILE = 'shared/manifest.json';
  const DEFAULT_NEW_LIMIT = 20;
  const DEFAULT_REVIEW_LIMIT = 100;
  const INTERVALS = [1, 2, 4, 7, 12, 20];
  const MINUTE_MS = 60 * 1000;
  const DAY_MS = 24 * 60 * 60 * 1000;

  let banks = [];
  let db = null;
  let toastTimer = null;
  let study = null;
  let resultState = null;
  let examDateBankId = null;
  let confirmResolve = null;
  let suppressStudyClick = 0;
  let dragStart = null;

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

  // 读取设置（没设置过就用默认值：新卡上限自动、每日复习 100、跟随系统）
  function readSettings() {
    const settings = { dailyNewLimit: DEFAULT_NEW_LIMIT, newLimitMode: 'auto', dailyReviewLimit: DEFAULT_REVIEW_LIMIT, theme: 'system' };
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return settings;
      const saved = JSON.parse(raw);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        if (typeof saved.dailyNewLimit === 'number' && isFinite(saved.dailyNewLimit) && saved.dailyNewLimit >= 0) {
          settings.dailyNewLimit = Math.min(999, Math.floor(saved.dailyNewLimit));
        }
        if (typeof saved.dailyReviewLimit === 'number' && isFinite(saved.dailyReviewLimit) && saved.dailyReviewLimit >= 0) {
          settings.dailyReviewLimit = Math.min(999, Math.floor(saved.dailyReviewLimit));
        }
        if (saved.newLimitMode === 'auto' || saved.newLimitMode === 'manual') settings.newLimitMode = saved.newLimitMode;
        if (saved.theme === 'light' || saved.theme === 'dark' || saved.theme === 'system') settings.theme = saved.theme;
      }
    } catch (error) {
      // 设置读不出来就用默认值
    }
    return settings;
  }

  // 保存设置到 localStorage（key = medcards_settings_v1）
  function saveSettings(settings) {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch (error) {
      showToast('设置保存失败：浏览器本地存储可能已满');
    }
  }

  // 今天的日期字符串 YYYY-MM-DD（按本机日期）
  function getTodayKey() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  // 读取“今天已经学了多少新卡、复习了多少张”（换一天自动清零）
  function readDaily() {
    const today = getTodayKey();
    try {
      const raw = localStorage.getItem(DAILY_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved && saved.date === today && Array.isArray(saved.newIds) && Array.isArray(saved.reviewIds)) {
          return { date: today, newIds: saved.newIds, reviewIds: saved.reviewIds };
        }
      }
    } catch (error) {
      // 今天的记录坏了，就当作今天还没开始
    }
    return { date: today, newIds: [], reviewIds: [] };
  }

  // 写回今天的学习计数
  function saveDaily(daily) {
    try {
      localStorage.setItem(DAILY_KEY, JSON.stringify(daily));
    } catch (error) {
      // 记不下也不挡着复习
    }
  }

  // 主题：给 html 加 data-theme；system 就去掉属性跟随系统
  function applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
    else document.documentElement.removeAttribute('data-theme');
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
    const settings = readSettings();
    const daily = readDaily();
    const newLimit = getDailyNewLimitForBank(bank, progress);
    const newRemaining = Math.max(0, newLimit - countTodayStudied(bank, daily.newIds));
    const reviewRemaining = Math.max(0, settings.dailyReviewLimit - countTodayStudied(bank, daily.reviewIds));
    const todayCount = Math.min(due, reviewRemaining) + Math.min(fresh, newRemaining);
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

  // 数一数这个题库里还有多少张没看过（没有进度记录）
  function countUnseenCards(bank, progress) {
    let unseen = 0;
    for (let i = 0; i < bank.cards.length; i += 1) {
      if (!progress[bank.cards[i].id]) unseen += 1;
    }
    return unseen;
  }

  // 算这个题库今天的新卡上限；自动模式 = 没看过的张数 ÷ 距考试剩余天数（向上取整）
  function getDailyNewLimitForBank(bank, progress) {
    const settings = readSettings();
    if (settings.newLimitMode === 'manual') return settings.dailyNewLimit;
    const unseen = countUnseenCards(bank, progress);
    if (unseen === 0) return 0;
    const days = getDaysUntil(bank.examDate);
    if (days === null || days < 0) return DEFAULT_NEW_LIMIT;
    return Math.min(999, Math.max(1, Math.ceil(unseen / Math.max(1, days))));
  }

  // 今天在这个题库里已经学了多少张新卡 / 复习了多少张
  function countTodayStudied(bank, ids) {
    if (!ids || !ids.length) return 0;
    let count = 0;
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = 0; j < bank.cards.length; j += 1) {
        if (bank.cards[j].id === ids[i]) {
          count += 1;
          break;
        }
      }
    }
    return count;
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
        '<h3 class="subject-title">' + escapeHtml(bank.title) + (bank.shared ? ' <span class="shared-badge">共享</span>' : '') + '</h3>' +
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
      '<div class="subject-actions">' +
        '<button type="button" class="btn btn-primary subject-start" data-bank-id="' + escapeHtml(bank.id) + '">开始复习</button>' +
        '<button type="button" class="btn btn-secondary exam-date-btn" data-bank-id="' + escapeHtml(bank.id) + '">' + (bank.examDate ? '改考试日期' : '设置考试日期') + '</button>' +
      '</div>' +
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

  // 切换首页 / 学习 / 结果 / 导入 / 设置几个页面
  function showView(name) {
    ['home', 'study', 'result', 'import', 'settings'].forEach(function (view) {
      const el = $('view-' + view);
      if (el) el.classList.toggle('hidden', view !== name);
    });
    if (name === 'import') clearImportError();
    if (name === 'home') renderHome();
    if (name === 'settings') fillSettingsForm();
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

  // 从本机题库库删掉一个题库
  function deleteBank(id) {
    return new Promise(function (resolve, reject) {
      const tx = db.transaction(STORE_BANKS, 'readwrite');
      tx.objectStore(STORE_BANKS).delete(id);
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error || new Error('删除题库失败')); };
      tx.onabort = function () { reject(tx.error || new Error('删除题库失败')); };
    });
  }

  // ---------- 共享题库（从网站的 shared/ 文件夹自动加载） ----------

  // 判断一个本地题库是不是“以前导入的、和共享题库一模一样的旧副本”
  function isDuplicateLocalBank(bank, sharedBank) {
    if (!bank || bank.shared) return false;
    if (bank.title !== sharedBank.title) return false;
    if (!Array.isArray(bank.cards) || bank.cards.length !== sharedBank.cards.length) return false;
    const ids = {};
    for (let i = 0; i < sharedBank.cards.length; i += 1) ids[sharedBank.cards[i].id] = true;
    for (let j = 0; j < bank.cards.length; j += 1) {
      if (!ids[bank.cards[j].id]) return false;
    }
    return true;
  }

  // 从网站上的 shared/manifest.json 读取共享题库，自动更新到本机
  async function refreshSharedBanks() {
    if (!db) return;
    let manifest = null;
    try {
      const manifestUrl = new URL(SHARED_MANIFEST_FILE, document.baseURI).href + '?t=' + Date.now();
      const resp = await fetch(manifestUrl, { cache: 'no-store' });
      if (!resp.ok) return;
      manifest = await resp.json();
    } catch (error) {
      return; // 没有共享名单或离线：继续用本机已经有的题库
    }
    if (!manifest || !Array.isArray(manifest.banks)) return;
    let changed = false;

    for (let i = 0; i < manifest.banks.length; i += 1) {
      const entry = manifest.banks[i];
      const file = typeof entry === 'string' ? entry : (entry && entry.file);
      if (typeof file !== 'string' || !file) continue;
      const rawId = (entry && typeof entry === 'object' && entry.id) ? String(entry.id) : file.replace(/\.json$/i, '');
      const sharedId = 'shared:' + rawId;

      try {
        const fileUrl = new URL('shared/' + file, document.baseURI).href + '?t=' + Date.now();
        const resp = await fetch(fileUrl, { cache: 'no-store' });
        if (!resp.ok) continue;
        const data = await resp.json();
        const fallbackTitle = (entry && typeof entry === 'object' && entry.title) ? entry.title : file.replace(/\.json$/i, '');
        const parsed = normalizeBank(data, fallbackTitle);
        const newBank = parsed.bank;
        newBank.id = sharedId;
        newBank.shared = true;
        newBank.sharedFile = file;
        newBank.sourceName = '共享题库';
        newBank.importedAt = -1;

        const oldIndex = banks.findIndex(function (item) { return item.id === sharedId; });
        const oldShared = oldIndex === -1 ? null : banks[oldIndex];
        // 已经在本机设置过的考试日期，不要被共享题库更新冲掉
        let savedExamDate = oldShared && oldShared.examDate ? oldShared.examDate : '';
        if (!savedExamDate) {
          for (let j = 0; j < banks.length; j += 1) {
            if (isDuplicateLocalBank(banks[j], newBank) && banks[j].examDate) {
              savedExamDate = banks[j].examDate;
              break;
            }
          }
        }
        if (savedExamDate) newBank.examDate = savedExamDate;

        const same = oldShared && JSON.stringify(oldShared.cards) === JSON.stringify(newBank.cards);
        if (!same) {
          await putBank(newBank);
          if (oldIndex === -1) banks.push(newBank); else banks[oldIndex] = newBank;
          // 以前本地导入过的同名同题旧副本，改成共享题库后就不留两份了（进度还在，因为进度是按卡片 id 存的）
          for (let j = banks.length - 1; j >= 0; j -= 1) {
            if (isDuplicateLocalBank(banks[j], newBank)) {
              const dupId = banks[j].id;
              try {
                await deleteBank(dupId);
                banks.splice(j, 1);
              } catch (error) {
                // 删不动就先留着
              }
            }
          }
          changed = true;
          if (oldShared) showToast('共享题库已更新：' + newBank.title);
        }
      } catch (error) {
        // 某个共享题库坏了，不影响其它题库
      }
    }

    if (changed) {
      banks.sort(function (a, b) { return (a.importedAt || 0) - (b.importedAt || 0); });
      renderHome();
      if (!$('view-settings').classList.contains('hidden')) fillSettingsForm();
    }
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

  // ---------- 复习（阶段 2） ----------

  // 按间隔表算第 step 档的天数（step 从 1 到 6）
  function intervalDays(step) {
    const normalized = Math.max(1, Math.min(6, step));
    return INTERVALS[normalized - 1];
  }

  // 从题库里挑出这次要复习的卡：到期卡按“每日复习上限”、新卡按“每日新卡上限”；先到期、step 小的在前
  function buildReviewQueue(bank, progress, now) {
    const settings = readSettings();
    const daily = readDaily();
    const newRemaining = Math.max(0, getDailyNewLimitForBank(bank, progress) - countTodayStudied(bank, daily.newIds));
    const reviewRemaining = Math.max(0, settings.dailyReviewLimit - countTodayStudied(bank, daily.reviewIds));
    const dueItems = [];
    const newItems = [];
    for (let i = 0; i < bank.cards.length; i += 1) {
      const card = bank.cards[i];
      const item = progress[card.id];
      if (!item) {
        newItems.push({ card: card, due: 0, step: 0, order: i });
      } else if (typeof item.due === 'number' && item.due <= now) {
        dueItems.push({
          card: card,
          due: item.due,
          step: typeof item.step === 'number' ? item.step : 0,
          order: i
        });
      }
    }
    dueItems.sort(function (a, b) {
      return a.due - b.due || a.step - b.step || a.order - b.order;
    });
    const dueSelected = dueItems.slice(0, reviewRemaining);
    const newSelected = newItems.slice(0, newRemaining).sort(function (a, b) {
      return a.step - b.step || a.order - b.order;
    });
    return dueSelected.concat(newSelected).sort(function (a, b) {
      return a.due - b.due || a.step - b.step || a.order - b.order;
    }).map(function (item) { return item.card.id; });
  }

  // 在当前题库里按 id 找一张卡
  function findCard(bank, cardId) {
    for (let i = 0; i < bank.cards.length; i += 1) {
      if (bank.cards[i].id === cardId) return bank.cards[i];
    }
    return null;
  }

  // 开始一轮复习：按今天的队列开始
  function startReview(bank) {
    const queue = buildReviewQueue(bank, readProgress(), Date.now());
    if (queue.length === 0) {
      showToast('今天没有需要复习的卡片了，休息一下吧。');
      return;
    }
    startSession(bank, queue);
  }

  // 用指定的一串卡片开始一场复习（正常开始 / 再练错题共用）
  function startSession(bank, cardIds) {
    study = {
      bank: bank,
      queue: cardIds.slice(),
      done: 0,
      startAt: Date.now(),
      revealed: false,
      stats: { forgot: 0, fuzzy: 0, good: 0, easy: 0 },
      wrongIds: []
    };
    suppressStudyClick = Date.now() + 300;
    $('toast').classList.remove('show');
    showView('study');
    renderStudy();
  }

  // 把当前这张卡画到学习页上
  function renderStudy() {
    if (!study) return;
    if (study.queue.length === 0) {
      finishStudy();
      return;
    }
    const card = findCard(study.bank, study.queue[0]);
    if (!card) {
      study.queue.shift();
      renderStudy();
      return;
    }
    const total = study.done + study.queue.length;
    $('studyCounter').textContent = '第 ' + (study.done + 1) + ' / 共 ' + total + ' 张';
    const percent = total ? Math.round((study.done / total) * 100) : 0;
    $('studyProgressFill').style.width = percent + '%';
    $('studyProgressTrack').setAttribute('aria-valuenow', String(percent));
    const typeLabel = TYPE_LABELS[card.type] || '题目';
    $('studyChapter').textContent = (card.chapter || '未分类') + ' · ' + typeLabel;
    $('studyStem').textContent = card.stem;

    const optionsEl = $('studyOptions');
    if (card.options && card.options.length) {
      let optionsHtml = '';
      for (let i = 0; i < card.options.length; i += 1) {
        optionsHtml += '<div class="study-option"><span class="option-key">' +
          String.fromCharCode(65 + i) + '</span><span>' + escapeHtml(card.options[i]) + '</span></div>';
      }
      optionsEl.innerHTML = optionsHtml;
      optionsEl.classList.remove('hidden');
    } else {
      optionsEl.innerHTML = '';
      optionsEl.classList.add('hidden');
    }

    $('studyAnswer').classList.add('hidden');
    $('studyAnswerText').innerHTML = '';
    $('studyExplanation').textContent = '';
    $('studyGrades').classList.add('hidden');
    $('studyRevealWrap').classList.remove('hidden');
    $('studyHint').textContent = '点卡片或按空格翻面看答案';
    $('studyCard').style.transform = '';
    study.revealed = false;
    window.scrollTo(0, 0);
  }

  // 把一张卡的答案排成容易读的 HTML
  function formatAnswerHtml(card) {
    const raw = (card.answer || '').trim();
    if (!raw) return '<p class="answer-empty">原文没有给出答案</p>';
    if (card.type === 'single' || card.type === 'multiple') {
      let html = '';
      for (let i = 0; i < raw.length; i += 1) {
        const letter = raw.charAt(i);
        const index = letter.charCodeAt(0) - 65;
        const text = card.options && card.options[index] ? card.options[index] : '';
        html += '<div class="answer-choice"><span class="option-key">' + escapeHtml(letter) +
          '</span><span>' + escapeHtml(text) + '</span></div>';
      }
      return html;
    }
    if (card.type === 'blank' && raw.indexOf('|') !== -1) {
      const parts = raw.split('|');
      let html = '<div class="answer-parts">';
      for (let i = 0; i < parts.length; i += 1) {
        html += '<div class="answer-part"><span class="answer-index">' + (i + 1) +
          '</span><span class="answer-value">' + escapeHtml(parts[i]) + '</span></div>';
      }
      return html + '</div>';
    }
    return '<div class="answer-value">' + escapeHtml(raw) + '</div>';
  }

  // 翻面：显示答案和解析，换成四个评分按钮
  function revealAnswer() {
    if (!study || study.revealed) return;
    const card = findCard(study.bank, study.queue[0]);
    if (!card) return;
    study.revealed = true;
    $('studyAnswerText').innerHTML = formatAnswerHtml(card);
    $('studyExplanation').textContent = card.explanation && card.explanation.trim() ? card.explanation : '暂无解析';
    $('studyAnswer').classList.remove('hidden');
    $('studyRevealWrap').classList.add('hidden');
    $('studyGrades').classList.remove('hidden');
    $('studyHint').textContent = '左滑 = 忘记 · 右滑 = 记住（也可以点下面的四个按钮）';
  }

  // 把学习进度写进 localStorage（key = medcards_progress_v1）
  function saveProgress(progress) {
    try {
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(progress));
    } catch (error) {
      showToast('进度保存失败：浏览器本地存储可能已满');
    }
  }

  // 按四档评分更新进度，然后把下一张推到眼前
  function gradeCurrent(grade) {
    if (!study || !study.revealed) return;
    if (grade !== 'forgot' && grade !== 'fuzzy' && grade !== 'good' && grade !== 'easy') return;
    const cardId = study.queue[0];
    const card = findCard(study.bank, cardId);
    if (!card) return;
    const now = Date.now();
    const progress = readProgress();
    const hadProgress = Object.prototype.hasOwnProperty.call(progress, cardId);
    const old = progress[cardId] || {};
    let step = typeof old.step === 'number' ? old.step : 0;
    let lapses = typeof old.lapses === 'number' ? old.lapses : 0;
    let due;
    if (grade === 'forgot') {
      step = 0;
      lapses += 1;
      due = now + 10 * MINUTE_MS;
    } else if (grade === 'fuzzy') {
      due = now + DAY_MS;
    } else if (grade === 'good') {
      step = Math.min(step + 1, 6);
      due = now + intervalDays(step) * DAY_MS;
    } else {
      step = Math.min(step + 2, 6);
      due = now + intervalDays(step) * DAY_MS;
    }
    progress[cardId] = { step: step, due: due, lapses: lapses, last: now };
    saveProgress(progress);
    const daily = readDaily();
    if (daily.newIds.indexOf(cardId) === -1 && daily.reviewIds.indexOf(cardId) === -1) {
      if (hadProgress) daily.reviewIds.push(cardId);
      else daily.newIds.push(cardId);
      saveDaily(daily);
    }
    study.done += 1;
    study.stats[grade] += 1;
    if (grade === 'forgot' && study.wrongIds.indexOf(cardId) === -1) study.wrongIds.push(cardId);
    study.queue.shift();
    if (grade === 'forgot') study.queue.push(cardId);
    study.revealed = false;
    if (study.queue.length === 0) {
      finishStudy();
    } else {
      renderStudy();
    }
  }

  // 把毫秒变成本次用时的中文写法
  function formatDuration(ms) {
    const totalSeconds = Math.max(0, Math.round(ms / 1000));
    if (totalSeconds < 60) return totalSeconds + ' 秒';
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes < 60) return minutes + ' 分 ' + seconds + ' 秒';
    return Math.floor(minutes / 60) + ' 小时 ' + (minutes % 60) + ' 分';
  }

  // 学习队列走完：算用时、正确率，列出答错的题
  function finishStudy() {
    if (!study) return;
    const finished = study;
    study = null;
    const total = finished.done;
    const right = finished.stats.good + finished.stats.easy;
    const accuracy = total ? Math.round((right / total) * 100) : 0;
    $('resultTime').textContent = formatDuration(Date.now() - finished.startAt);
    $('resultAccuracy').textContent = accuracy + '%';
    $('resultTotal').textContent = total + ' 次';
    let listHtml = '';
    let wrongCount = 0;
    for (let i = 0; i < finished.wrongIds.length; i += 1) {
      const card = findCard(finished.bank, finished.wrongIds[i]);
      if (!card) continue;
      listHtml += '<li>' + escapeHtml(card.stem) + '</li>';
      wrongCount += 1;
    }
    $('resultWrongList').innerHTML = listHtml;
    $('resultNoWrong').classList.toggle('hidden', wrongCount > 0);
    $('resultRetryWrong').classList.toggle('hidden', wrongCount === 0);
    resultState = { bank: finished.bank, wrongIds: finished.wrongIds.slice() };
    showView('result');
  }

  // “再练这些”：只把刚才答错的题重新开一轮
  function retryWrongCards() {
    if (!resultState || resultState.wrongIds.length === 0) return;
    startSession(resultState.bank, resultState.wrongIds.slice());
  }

  // ---------- 考试日期倒计时 ----------

  // 打开“设置考试日期”的对话框
  function openExamDateDialog(bankId) {
    let bank = null;
    for (let i = 0; i < banks.length; i += 1) {
      if (banks[i].id === bankId) {
        bank = banks[i];
        break;
      }
    }
    if (!bank) return;
    examDateBankId = bankId;
    $('examDateSubject').textContent = '科目：' + bank.title;
    $('examDateInput').value = bank.examDate || '';
    updateExamDatePreview();
    const dialog = $('examDateDialog');
    if (typeof dialog.showModal === 'function') dialog.showModal();
  }

  // 关闭“设置考试日期”的对话框
  function closeExamDateDialog() {
    const dialog = $('examDateDialog');
    if (dialog.open) dialog.close();
    examDateBankId = null;
  }

  // 选日期的时候实时显示“还有多少天”
  function updateExamDatePreview() {
    const value = $('examDateInput').value;
    const preview = $('examDatePreview');
    if (!value) {
      preview.textContent = '不设置日期，就不显示倒计时。';
      return;
    }
    const days = getDaysUntil(value);
    if (days === null) {
      preview.textContent = '这个日期格式不对。';
    } else if (days < 0) {
      preview.textContent = '这个日期已经过去了（已过 ' + (-days) + ' 天）。';
    } else if (days === 0) {
      preview.textContent = '考试就是今天，加油！';
    } else {
      preview.textContent = '距离考试还有 ' + days + ' 天。';
    }
  }

  // 把选好的考试日期存进本机的题库记录
  async function saveExamDate() {
    if (!examDateBankId) return;
    let index = -1;
    for (let i = 0; i < banks.length; i += 1) {
      if (banks[i].id === examDateBankId) {
        index = i;
        break;
      }
    }
    if (index === -1) return;
    const value = $('examDateInput').value;
    const updated = Object.assign({}, banks[index], { examDate: value });
    try {
      await putBank(updated);
    } catch (error) {
      showToast('保存考试日期失败：' + error.message);
      return;
    }
    banks[index] = updated;
    closeExamDateDialog();
    renderHome();
    showToast(value ? '已设置考试日期：' + value : '已清除考试日期');
  }

  // 手指或鼠标按下卡片，记住起点
  function onStudyPointerDown(event) {
    if (!study) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    dragStart = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
    try { $('studyCard').setPointerCapture(event.pointerId); } catch (error) { /* 不支持就算了 */ }
  }

  // 拖动卡片时横向跟一点，看得见滑动反馈
  function onStudyPointerMove(event) {
    if (!dragStart || dragStart.id !== event.pointerId) return;
    const dx = event.clientX - dragStart.x;
    const dy = event.clientY - dragStart.y;
    if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
      dragStart.moved = true;
      const shift = Math.max(-90, Math.min(90, dx));
      $('studyCard').style.transform = 'translateX(' + shift + 'px)';
    }
  }

  // 松开手指/鼠标：够远的横向滑动算一次动作
  function onStudyPointerUp(event) {
    if (!dragStart || dragStart.id !== event.pointerId) return;
    const dx = event.clientX - dragStart.x;
    const dy = event.clientY - dragStart.y;
    const moved = dragStart.moved;
    dragStart = null;
    $('studyCard').style.transform = '';
    if (!study) return;
    if (moved && Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy)) {
      suppressStudyClick = Date.now() + 400;
      if (!study.revealed) {
        revealAnswer();
      } else if (dx < 0) {
        gradeCurrent('forgot');
      } else {
        gradeCurrent('good');
      }
    }
  }

  // 拖动被取消时把卡片放回原位
  function onStudyPointerCancel(event) {
    if (dragStart && dragStart.id === event.pointerId) dragStart = null;
    $('studyCard').style.transform = '';
  }

  // 点卡片（没有滑动时）= 翻面看答案
  function onStudyCardClick() {
    if (!study) return;
    if (Date.now() < suppressStudyClick) return;
    if (!study.revealed) revealAnswer();
  }

  // 键盘操作：空格翻面；翻面后 ← 忘记、→ 记住
  function onKeyDown(event) {
    if (!study) return;
    if ($('view-study').classList.contains('hidden')) return;
    if (event.key === ' ' || event.key === 'Spacebar' || event.code === 'Space') {
      event.preventDefault();
      if (!study.revealed) revealAnswer();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      if (!study.revealed) revealAnswer();
      else gradeCurrent('forgot');
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      if (!study.revealed) revealAnswer();
      else gradeCurrent('good');
    }
  }

  // ---------- 设置 ----------

  // 把设置填进设置页的表单
  function fillSettingsForm() {
    const settings = readSettings();
    const isAuto = settings.newLimitMode !== 'manual';
    $('newLimitAuto').checked = isAuto;
    $('manualLimitWrap').classList.toggle('hidden', isAuto);
    $('newLimitAutoHint').textContent = isAuto ? buildAutoLimitHint() : '';
    $('dailyNewLimit').value = String(settings.dailyNewLimit);
    $('dailyReviewLimit').value = String(settings.dailyReviewLimit);
    $('themeSelect').value = settings.theme;
    const daily = readDaily();
    $('limitsHint').textContent = '今天已学新卡 ' + daily.newIds.length + ' 张，已复习 ' + daily.reviewIds.length + ' 张。';
  }

  // 生成“自动新卡上限”的说明文字：每个题库还没看的张数 ÷ 距考试天数
  function buildAutoLimitHint() {
    if (!banks.length) return '还没有题库。设好考试日期后，这里会显示自动算出来的张数。';
    const progress = readProgress();
    const lines = [];
    for (let i = 0; i < banks.length; i += 1) {
      const bank = banks[i];
      const unseen = countUnseenCards(bank, progress);
      const days = getDaysUntil(bank.examDate);
      let line = bank.title + '：还没看过 ' + unseen + ' 张';
      if (unseen === 0) {
        line += '，已经全部学过 → 每天 0 张';
      } else if (days === null) {
        line += '，还没设考试日期 → 先按每天 ' + DEFAULT_NEW_LIMIT + ' 张';
      } else if (days < 0) {
        line += '，考试日期已经过了 → 先按每天 ' + DEFAULT_NEW_LIMIT + ' 张';
      } else if (days === 0) {
        line += '，今天考试 → 每天 ' + getDailyNewLimitForBank(bank, progress) + ' 张';
      } else {
        line += ' ÷ 距考试 ' + days + ' 天 = 每天 ' + getDailyNewLimitForBank(bank, progress) + ' 张（向上取整）';
      }
      lines.push(line);
    }
    return lines.join('\n');
  }

  // 勾选 / 取消“自动计算”时，切换手动输入框并更新说明
  function onNewLimitAutoChange() {
    const isAuto = $('newLimitAuto').checked;
    $('manualLimitWrap').classList.toggle('hidden', isAuto);
    $('newLimitAutoHint').textContent = isAuto ? buildAutoLimitHint() : '';
  }

  // 保存每日新卡上限 / 每日复习上限
  function saveLimits() {
    const auto = $('newLimitAuto').checked;
    const reviewText = $('dailyReviewLimit').value.trim();
    if (!/^\d+$/.test(reviewText) || Number(reviewText) > 999) {
      showToast('每日复习上限要填 0 到 999 之间的整数');
      return;
    }
    const settings = readSettings();
    if (!auto) {
      const newText = $('dailyNewLimit').value.trim();
      if (!/^\d+$/.test(newText) || Number(newText) > 999) {
        showToast('每日新卡上限要填 0 到 999 之间的整数');
        return;
      }
      settings.dailyNewLimit = Number(newText);
    }
    settings.newLimitMode = auto ? 'auto' : 'manual';
    settings.dailyReviewLimit = Number(reviewText);
    saveSettings(settings);
    fillSettingsForm();
    renderHome();
    showToast(auto ? '已保存：每日新卡上限自动计算' : '已保存每日上限');
  }

  // 切换深色模式：存进设置并立刻应用
  function onThemeChange() {
    const settings = readSettings();
    settings.theme = $('themeSelect').value;
    saveSettings(settings);
    applyTheme(settings.theme);
    showToast('外观已切换');
  }

  // 导出进度：下载一份只含进度对象的 JSON
  function exportProgress() {
    const progress = readProgress();
    const blob = new Blob([JSON.stringify(progress, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'medcards-progress-' + getTodayKey() + '.json';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    showToast('已导出进度文件');
  }

  // 检查导入的进度 JSON 是不是我们认识的格式
  function parseProgressText(text) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new Error('这个文件不是 JSON 进度文件。');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('进度文件应该是一个对象。');
    const cleaned = {};
    const ids = Object.keys(raw);
    for (let i = 0; i < ids.length; i += 1) {
      const item = raw[ids[i]];
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('进度格式不对：' + ids[i]);
      const step = Number(item.step);
      const due = Number(item.due);
      const lapses = Number(item.lapses);
      const last = Number(item.last);
      if (!isFinite(step) || !isFinite(due) || !isFinite(lapses) || !isFinite(last)) {
        throw new Error('进度格式不对：' + ids[i]);
      }
      cleaned[ids[i]] = { step: step, due: due, lapses: lapses, last: last };
    }
    return cleaned;
  }

  // 处理用户选中的“导入进度”文件
  function handleProgressFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      let imported;
      try {
        imported = parseProgressText(String(reader.result || ''));
      } catch (error) {
        showToast('导入失败：' + error.message);
        return;
      }
      showConfirm('导入进度', '导入会覆盖当前所有学习进度（题库不受影响）。确定要导入吗？', '导入').then(function (ok) {
        if (!ok) return;
        try {
          localStorage.setItem(PROGRESS_KEY, JSON.stringify(imported));
          localStorage.removeItem(DAILY_KEY);
        } catch (error) {
          showToast('导入失败：浏览器存储写不进去');
          return;
        }
        fillSettingsForm();
        renderHome();
        showToast('进度已导入');
      });
    };
    reader.onerror = function () {
      showToast('进度文件读不出来');
    };
    reader.readAsText(file, 'utf-8');
  }

  // 显示一个页面内确认框；返回 Promise（点确定 = true，取消 / 关闭 = false）
  function showConfirm(title, message, okText) {
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    $('confirmOk').textContent = okText || '确定';
    if (confirmResolve) {
      const oldResolver = confirmResolve;
      confirmResolve = null;
      oldResolver(false);
    }
    return new Promise(function (resolve) {
      confirmResolve = resolve;
      const dialog = $('confirmDialog');
      if (typeof dialog.showModal === 'function') dialog.showModal();
    });
  }

  // 关闭确认框，把结果交给 Promise
  function resolveConfirm(result) {
    const dialog = $('confirmDialog');
    const resolver = confirmResolve;
    confirmResolve = null;
    if (dialog.open) dialog.close();
    if (resolver) resolver(result);
  }

  // 清空学习进度：要点两次确认
  async function handleClearProgress() {
    const first = await showConfirm('清空学习进度', '确定要清空所有学习进度吗？\n只会清掉已学记录，题库还在。', '继续');
    if (!first) return;
    const second = await showConfirm('再次确认', '清空后所有卡片的复习记录都会消失，而且不能恢复。\n真的要清空吗？', '确认清空');
    if (!second) return;
    try {
      localStorage.removeItem(PROGRESS_KEY);
      localStorage.removeItem(DAILY_KEY);
    } catch (error) {
      // ignore
    }
    resultState = null;
    fillSettingsForm();
    renderHome();
    showToast('学习进度已清空');
  }

  // ---------- 基础引导 ----------

  // 打开“基础引导”对话框
  function openGuide() {
    const dialog = $('guideDialog');
    if (!dialog.open) dialog.showModal();
  }

  // 第一次打开网页时自动显示一次基础引导
  function maybeShowGuide() {
    let seen = false;
    try {
      seen = localStorage.getItem(GUIDE_KEY) === '1';
    } catch (error) {
      seen = false;
    }
    if (seen) return;
    try {
      localStorage.setItem(GUIDE_KEY, '1');
    } catch (error) {
      // 存不下就下次再显示
    }
    openGuide();
  }

  // 关闭“基础引导”对话框
  function closeGuide() {
    const dialog = $('guideDialog');
    if (dialog.open) dialog.close();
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

    $('subjectList').addEventListener('click', function (event) {
      let node = event.target;
      while (node && node !== $('subjectList')) {
        if (node.classList && node.classList.contains('subject-start')) break;
        node = node.parentNode;
      }
      if (!node || node === $('subjectList')) return;
      const bankId = node.getAttribute('data-bank-id');
      let bank = null;
      for (let i = 0; i < banks.length; i += 1) {
        if (banks[i].id === bankId) {
          bank = banks[i];
          break;
        }
      }
      if (bank) startReview(bank);
    });

    $('subjectList').addEventListener('click', function (event) {
      let node = event.target;
      while (node && node !== $('subjectList')) {
        if (node.classList && node.classList.contains('exam-date-btn')) break;
        node = node.parentNode;
      }
      if (!node || node === $('subjectList')) return;
      openExamDateDialog(node.getAttribute('data-bank-id'));
    });

    $('examDateInput').addEventListener('input', updateExamDatePreview);
    $('examDateSave').addEventListener('click', saveExamDate);
    $('examDateClear').addEventListener('click', function () {
      $('examDateInput').value = '';
      saveExamDate();
    });
    $('examDateCancel').addEventListener('click', closeExamDateDialog);
    $('examDateDialog').addEventListener('click', function (event) {
      if (event.target === this) closeExamDateDialog();
    });
    $('examDateDialog').addEventListener('close', function () {
      examDateBankId = null;
    });

    $('studyBack').addEventListener('click', function () {
      study = null;
      showView('home');
    });
    $('studyReveal').addEventListener('click', revealAnswer);
    $('studyCard').addEventListener('click', onStudyCardClick);
    $('studyCard').addEventListener('pointerdown', onStudyPointerDown);
    $('studyCard').addEventListener('pointermove', onStudyPointerMove);
    $('studyCard').addEventListener('pointerup', onStudyPointerUp);
    $('studyCard').addEventListener('pointercancel', onStudyPointerCancel);

    const gradeButtons = document.querySelectorAll('#studyGrades [data-grade]');
    for (let i = 0; i < gradeButtons.length; i += 1) {
      gradeButtons[i].addEventListener('click', function () {
        gradeCurrent(this.getAttribute('data-grade'));
      });
    }

    $('resultRetryWrong').addEventListener('click', retryWrongCards);
    $('resultHome').addEventListener('click', function () {
      resultState = null;
      showView('home');
    });

    $('saveLimits').addEventListener('click', saveLimits);
    $('newLimitAuto').addEventListener('change', onNewLimitAutoChange);
    $('themeSelect').addEventListener('change', onThemeChange);
    $('exportProgress').addEventListener('click', exportProgress);
    $('importProgress').addEventListener('click', function () {
      $('progressFileInput').click();
    });
    $('progressFileInput').addEventListener('change', function () {
      const file = this.files && this.files[0];
      if (!file) return;
      handleProgressFile(file);
      this.value = '';
    });
    $('clearProgress').addEventListener('click', handleClearProgress);
    $('confirmOk').addEventListener('click', function () { resolveConfirm(true); });
    $('confirmCancel').addEventListener('click', function () { resolveConfirm(false); });
    $('confirmDialog').addEventListener('click', function (event) {
      if (event.target === this) resolveConfirm(false);
    });
    $('confirmDialog').addEventListener('cancel', function (event) {
      event.preventDefault();
      resolveConfirm(false);
    });

    $('navGuide').addEventListener('click', openGuide);
    $('guideClose').addEventListener('click', closeGuide);
    $('guideDialog').addEventListener('click', function (event) {
      if (event.target === this) closeGuide();
    });

    document.addEventListener('keydown', onKeyDown);
  }

  // 启动应用：打开本地库，拿出题库，画首页
  async function init() {
    applyTheme(readSettings().theme);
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
    refreshSharedBanks().catch(function () {});
    maybeShowGuide();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
