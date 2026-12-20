/* ============================================================
 * 组会汇报网站 · 主逻辑
 * 数据流：打开网页 → 读 data.js(发布版) 与浏览器本地存档对比，
 * 版本一致用本地(含你的编辑)，版本不一致说明网站被重新发布过，
 * 自动采用最新发布版。所有编辑自动保存在浏览器里。
 * ============================================================ */
(function () {
  'use strict';

  var LS_KEY = 'weeklyReport.v1';

  var AVATAR_COLORS = ['#3b6ef5', '#22a06b', '#e8700a', '#9a5cf5', '#e5484d', '#0aa2c0', '#b8860b', '#d5598b'];

  // 完成度颜色分档：<1 未动(灰)、1-99 进行中(琥珀)、=100 完成(绿)
  function pctColor(p) {
    if (p >= 100) return '#22a06b';
    if (p > 0) return '#e8a020';
    return '#c6cdd7';
  }
  // 旧版三态数据 → 完成度（自动迁移，用户已录的数据不丢）
  function statusToProgress(s) {
    return s === 'done' ? 100 : s === 'doing' ? 50 : 0;
  }
  function taskPct(t) {
    var p = typeof t.progress === 'number' ? t.progress : statusToProgress(t.status);
    return Math.max(0, Math.min(100, Math.round(p)));
  }
  // 就地把旧三态格式转成 progress，返回是否发生了转换
  function normalizeData(data) {
    var changed = false;
    (data.weeks || []).forEach(function (w) {
      Object.keys(w.tasks || {}).forEach(function (mid) {
        (w.tasks[mid] || []).forEach(function (t) {
          if (typeof t.progress !== 'number') {
            t.progress = taskPct(t);
            delete t.status;
            changed = true;
          }
        });
      });
    });
    return changed;
  }

  var state = {
    data: null,        // { dataVersion, settings, members, weeks }
    baseVersion: '',   // 本地数据基于的发布版本号
    dirty: false,      // 是否有未发布的修改
    viewWeek: null,    // 当前查看的周（周一日期字符串）
    editing: null,     // 任务弹窗正在编辑的对象 { monday, memberId, task | null }
    editingPct: 0,     // 弹窗里的完成度
    confirmCb: null
  };

  /* ---------------- 小工具 ---------------- */
  function $(sel) { return document.querySelector(sel); }
  function els(modalId) { return document.getElementById(modalId); }

  function deepClone(obj) { return JSON.parse(JSON.stringify(obj)); }
  function uid(prefix) { return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  function today() { return new Date(); }
  function ymd(d) {
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }
  function parseYmd(s) {
    var p = s.split('-').map(Number);
    return new Date(p[0], p[1] - 1, p[2]);
  }
  function addDays(ymdStr, n) {
    var d = parseYmd(ymdStr);
    d.setDate(d.getDate() + n);
    return ymd(d);
  }
  function addWeeks(ymdStr, n) { return addDays(ymdStr, n * 7); }
  function mondayOf(date) {
    var d = new Date(date);
    var off = (d.getDay() + 6) % 7; // 周一=0
    d.setDate(d.getDate() - off);
    return ymd(d);
  }
  function thisMonday() { return mondayOf(today()); }
  function fmtShort(ymdStr) {
    var p = ymdStr.split('-');
    return Number(p[1]) + '.' + Number(p[2]);
  }
  function weekNumber(monday) {
    var start = state.data.settings && state.data.settings.weekOneStart;
    if (!start) return null;
    var diff = Math.round((parseYmd(monday) - parseYmd(start)) / 86400000);
    if (diff < 0 || diff % 7 !== 0) return null;
    return diff / 7 + 1;
  }
  function weekTitle(monday) {
    var n = weekNumber(monday);
    return n ? '第 ' + n + ' 周' : '一周任务';
  }
  function weekRange(monday) {
    return fmtShort(monday) + ' – ' + fmtShort(addDays(monday, 6));
  }

  function toast(msg) {
    var t = $('#toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(function () { t.classList.add('hidden'); }, 2600);
  }

  function download(filename, text) {
    var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1500);
  }

  /* ---------------- 数据加载 / 保存 ---------------- */
  // 版本号 → 时间戳（形如 "pub-2026-12-07T03:26:16.598Z"，前缀后面的部分是 ISO 时间）
  function versionTime(v) {
    if (typeof v !== 'string') return 0;
    var i = v.indexOf('-');
    var t = Date.parse(i >= 0 ? v.slice(i + 1) : v);
    return isNaN(t) ? 0 : t;
  }

  function loadInitial() {
    var seed = window.SEED_DATA;
    if (!seed || !seed.members || !seed.weeks) {
      seed = { dataVersion: 'empty', settings: { siteTitle: '课题组每周任务汇报', weekOneStart: '' }, members: [], weeks: [] };
    }
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { saved = null; }

    // 本地数据基于的发布版 == 网站当前发布版 → 用本地（保留编辑）
    if (saved && saved.data && saved.seedVersion === seed.dataVersion) {
      var m1 = normalizeData(saved.data);
      return { data: saved.data, baseVersion: seed.dataVersion, dirty: !!saved.dirty, migrated: m1 };
    }
    // 本地比线上还新（刚导出上传、Pages 还没构建完）→ 继续用本地，避免闪回旧数据
    if (saved && saved.data && versionTime(saved.seedVersion) > versionTime(seed.dataVersion)) {
      var m15 = normalizeData(saved.data);
      return { data: saved.data, baseVersion: saved.seedVersion, dirty: !!saved.dirty, migrated: m15 };
    }
    // 否则（第一次打开 / 网站被重新发布 / 本地损坏）→ 用发布版
    var clone = deepClone(seed);
    var m2 = normalizeData(clone);
    return { data: clone, baseVersion: seed.dataVersion, dirty: false, migrated: m2 };
  }

  function persist() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        seedVersion: state.baseVersion,
        data: state.data,
        dirty: state.dirty
      }));
    } catch (e) {
      toast('保存失败：浏览器存储不可用（是否用隐私模式打开？）');
    }
  }

  function save() {
    state.dirty = true;
    persist();
    renderDirtyTip();
  }

  /* ---------------- 数据访问 ---------------- */
  function sortedWeeks() {
    return state.data.weeks.slice().sort(function (a, b) { return a.monday < b.monday ? -1 : 1; });
  }
  function findWeek(monday) {
    for (var i = 0; i < state.data.weeks.length; i++) {
      if (state.data.weeks[i].monday === monday) return state.data.weeks[i];
    }
    return null;
  }
  function currentWeek() { return findWeek(state.viewWeek); }
  function weekTasks(week, memberId) {
    if (!week || !week.tasks || !week.tasks[memberId]) return [];
    return week.tasks[memberId];
  }
  function ensureTasks(week) {
    if (!week.tasks) week.tasks = {};
    return week.tasks;
  }

  function memberTasksOf(monday, memberId) {
    var w = findWeek(monday);
    return w ? weekTasks(w, memberId) : [];
  }

  function memberColor(memberId) {
    var idx = state.data.members.findIndex(function (m) { return m.id === memberId; });
    return AVATAR_COLORS[(idx < 0 ? 0 : idx) % AVATAR_COLORS.length];
  }

  /* ---------------- 进度计算：完成度平均 ---------------- */
  function calcProgress(tasks) {
    if (!tasks.length) return { pct: 0, done: 0, doing: 0, todo: 0, total: 0 };
    var sum = 0, done = 0, doing = 0, todo = 0;
    tasks.forEach(function (t) {
      var p = taskPct(t);
      sum += p;
      if (p >= 100) done++;
      else if (p > 0) doing++;
      else todo++;
    });
    return { pct: Math.round(sum / tasks.length), done: done, doing: doing, todo: todo, total: tasks.length };
  }

  /* ---------------- 渲染 ---------------- */
  function renderAll() {
    renderHeader();
    renderDirtyTip();
    renderStats();
    renderBoard();
  }

  function renderHeader() {
    document.title = state.data.settings.siteTitle || '每周任务汇报';
    $('#siteTitle').textContent = state.data.settings.siteTitle || '课题组每周任务汇报';

    var weeks = sortedWeeks();
    var idx = weeks.findIndex(function (w) { return w.monday === state.viewWeek; });
    $('#weekName').textContent = idx >= 0 ? weekTitle(state.viewWeek) : '暂无记录';
    $('#weekRange').textContent = weekRange(state.viewWeek);

    var isThis = state.viewWeek === thisMonday();
    $('#currentWeekBadge').classList.toggle('hidden', !isThis);
    $('#btnThisWeek').classList.toggle('hidden', isThis);
    $('#btnPrevWeek').disabled = idx <= 0;
    $('#btnNextWeek').disabled = idx === -1 || idx >= weeks.length - 1;
  }

  function renderDirtyTip() {
    $('#dirtyTip').classList.toggle('hidden', !state.dirty);
  }

  function renderStats() {
    var week = currentWeek();
    var all = [];
    if (week) {
      state.data.members.forEach(function (m) {
        all = all.concat(weekTasks(week, m.id));
      });
    }
    var p = calcProgress(all);
    $('#statTotal').textContent = p.total;
    $('#statDone').textContent = p.done;
    $('#statDoing').textContent = p.doing;
    $('#statTodo').textContent = p.todo;
    $('#statPercent').textContent = p.pct + '%';
    $('#statBar').style.width = p.pct + '%';
  }

  function renderBoard() {
    var board = $('#board');
    board.textContent = '';

    if (!state.data.members.length) {
      var tip = document.createElement('div');
      tip.className = 'task-empty';
      tip.style.gridColumn = '1 / -1';
      tip.style.padding = '40px 0';
      tip.textContent = '还没有成员：点上方「管理成员」添加组员，然后就能给他们安排任务啦';
      board.appendChild(tip);
      return;
    }

    state.data.members.forEach(function (m) {
      board.appendChild(buildMemberCard(m));
    });
  }

  function buildMemberCard(m) {
    var tasks = memberTasksOf(state.viewWeek, m.id);
    var p = calcProgress(tasks);

    var card = document.createElement('div');
    card.className = 'member-card';

    // 头部：头像 + 名字 + 计数
    var head = document.createElement('div');
    head.className = 'member-head';

    var avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.style.background = memberColor(m.id);
    avatar.textContent = (m.name || '?').trim().charAt(0) || '?';
    head.appendChild(avatar);

    var info = document.createElement('div');
    info.className = 'member-info';
    var name = document.createElement('div');
    name.className = 'member-name';
    name.textContent = m.name;
    var count = document.createElement('div');
    count.className = 'member-count';
    count.textContent = p.total ? '完成 ' + p.done + ' / ' + p.total + ' 项' : '本周暂无任务';
    info.appendChild(name);
    info.appendChild(count);
    head.appendChild(info);
    card.appendChild(head);

    // 进度条
    var line = document.createElement('div');
    line.className = 'progress-line';
    var track = document.createElement('div');
    track.className = 'progress-track';
    var fill = document.createElement('div');
    fill.className = 'progress-fill';
    fill.style.width = p.pct + '%';
    track.appendChild(fill);
    var pct = document.createElement('div');
    pct.className = 'progress-pct';
    pct.textContent = p.pct + '%';
    line.appendChild(track);
    line.appendChild(pct);
    card.appendChild(line);

    // 任务列表
    var list = document.createElement('div');
    list.className = 'task-list';
    if (!tasks.length) {
      var empty = document.createElement('div');
      empty.className = 'task-empty';
      empty.textContent = '暂无任务';
      list.appendChild(empty);
    } else {
      tasks.forEach(function (t) {
        list.appendChild(buildTaskItem(m.id, t));
      });
    }
    card.appendChild(list);

    // 添加任务按钮
    var addBtn = document.createElement('button');
    addBtn.className = 'add-task';
    addBtn.textContent = '+ 添加任务';
    addBtn.addEventListener('click', function () { openTaskModal(m.id, null); });
    card.appendChild(addBtn);

    return card;
  }

  function buildTaskItem(memberId, task) {
    var p = taskPct(task);
    var item = document.createElement('div');
    item.className = 'task-item' + (p >= 100 ? ' done' : '');

    // 完成度圆环（点击打开编辑，可设 0-100%）
    var ring = document.createElement('button');
    ring.className = 'pct-ring' + (p >= 100 ? ' full' : '');
    ring.style.setProperty('--p', p);
    ring.style.setProperty('--ring-c', pctColor(p));
    ring.title = '完成度 ' + p + '%，点击设置';
    ring.addEventListener('click', function () { openTaskModal(memberId, task); });
    item.appendChild(ring);

    // 百分比数字（点击同样打开编辑）
    var pctText = document.createElement('button');
    pctText.className = 'task-pct' + (p >= 100 ? ' full' : (p > 0 ? ' mid' : ''));
    pctText.textContent = p + '%';
    pctText.title = '点击设置完成度';
    pctText.addEventListener('click', function () { openTaskModal(memberId, task); });
    item.appendChild(pctText);

    // 文本
    var main = document.createElement('div');
    main.className = 'task-main';
    var title = document.createElement('div');
    title.className = 'task-title';
    title.textContent = task.title;
    main.appendChild(title);
    if (task.note) {
      var note = document.createElement('div');
      note.className = 'task-note';
      note.textContent = task.note;
      main.appendChild(note);
    }
    item.appendChild(main);

    // 编辑 / 删除
    var ops = document.createElement('div');
    ops.className = 'task-ops';
    var edit = document.createElement('button');
    edit.className = 'icon-btn';
    edit.title = '编辑';
    edit.textContent = '✎';
    edit.addEventListener('click', function () { openTaskModal(memberId, task); });
    var del = document.createElement('button');
    del.className = 'icon-btn del';
    del.title = '删除';
    del.textContent = '🗑';
    del.addEventListener('click', function () {
      confirmDlg('确定删除任务「' + task.title + '」吗？', function () {
        var arr = memberTasksOf(state.viewWeek, memberId);
        var i = arr.indexOf(task);
        if (i >= 0) arr.splice(i, 1);
        save();
        renderStats();
        renderBoard();
      }, '删除任务');
    });
    ops.appendChild(edit);
    ops.appendChild(del);
    item.appendChild(ops);

    return item;
  }

  /* ---------------- 弹窗通用 ---------------- */
  function showModal(id) { els(id).classList.remove('hidden'); }
  function hideModal(id) { els(id).classList.add('hidden'); }

  function confirmDlg(text, cb, title) {
    $('#confirmTitle').textContent = title || '确认操作';
    $('#confirmText').textContent = text;
    state.confirmCb = cb;
    showModal('confirmModal');
  }

  /* ---------------- 任务弹窗 ---------------- */
  function openTaskModal(memberId, task) {
    state.editing = { monday: state.viewWeek, memberId: memberId, task: task || null };
    state.editingPct = task ? taskPct(task) : 0;
    $('#taskModalTitle').textContent = task ? '编辑任务' : '添加任务';
    $('#taskTitle').value = task ? task.title : '';
    $('#taskNote').value = task ? (task.note || '') : '';
    syncPctEditor();
    showModal('taskModal');
    setTimeout(function () { $('#taskTitle').focus(); }, 50);
  }

  function setEditingPct(v) {
    v = Number(v);
    if (isNaN(v)) v = 0;
    state.editingPct = Math.max(0, Math.min(100, Math.round(v)));
    syncPctEditor();
  }

  function syncPctEditor() {
    $('#progressRange').value = state.editingPct;
    if (document.activeElement !== $('#progressNum')) $('#progressNum').value = state.editingPct;
    document.querySelectorAll('#quickPct button').forEach(function (b) {
      b.classList.toggle('active', Number(b.getAttribute('data-p')) === state.editingPct);
    });
  }

  function saveTaskModal() {
    if (!state.editing) return;
    var title = $('#taskTitle').value.trim();
    if (!title) {
      toast('请填写任务名称');
      $('#taskTitle').focus();
      return;
    }
    var week = findWeek(state.editing.monday);
    if (!week) { toast('请先开启一周'); return; }

    var tasks = ensureTasks(week);
    if (!tasks[state.editing.memberId]) tasks[state.editing.memberId] = [];

    if (state.editing.task) {
      state.editing.task.title = title;
      state.editing.task.note = $('#taskNote').value.trim();
      state.editing.task.progress = state.editingPct;
    } else {
      tasks[state.editing.memberId].push({
        id: uid('t'),
        title: title,
        note: $('#taskNote').value.trim(),
        progress: state.editingPct
      });
    }
    save();
    if (state.viewWeek === state.editing.monday) {
      renderStats();
      renderBoard();
    }
    hideModal('taskModal');
    toast('已保存');
  }

  /* ---------------- 周操作 ---------------- */
  function switchWeek(monday) {
    if (!findWeek(monday)) return;
    state.viewWeek = monday;
    renderAll();
  }

  function openNewWeekModal() {
    var candidate = addWeeks(state.viewWeek || thisMonday(), 1);
    var tm = thisMonday();
    if (candidate < tm) candidate = tm; // 落后很多周时，直接开到本周
    if (findWeek(candidate)) {
      switchWeek(candidate);
      toast('该周已经存在，已切换过去');
      return;
    }
    state._newWeekMonday = candidate;
    $('#newWeekTitle').textContent = '开启 ' + weekTitle(candidate);
    $('#newWeekDesc').textContent = '新的一周：' + weekTitle(candidate) + '（' + weekRange(candidate) + '）';
    showModal('newWeekModal');
  }

  function createNewWeek() {
    var monday = state._newWeekMonday;
    if (!monday || findWeek(monday)) { hideModal('newWeekModal'); return; }

    var week = { monday: monday, tasks: {} };
    state.data.members.forEach(function (m) { week.tasks[m.id] = []; });

    // 带任务：把查看周中未完成的任务复制到新周
    if ($('#carryTasks').checked) {
      var src = currentWeek();
      if (src) {
        state.data.members.forEach(function (m) {
          weekTasks(src, m.id).forEach(function (t) {
            if (taskPct(t) < 100) {
              week.tasks[m.id].push(deepClone(t));
            }
          });
        });
      }
    }

    state.data.weeks.push(week);
    state.dirty = true;
    persist();
    state.viewWeek = monday;
    hideModal('newWeekModal');
    renderAll();
    toast('已开启 ' + weekTitle(monday) + (week.tasks ? '' : ''));
  }

  /* ---------------- 成员管理弹窗 ---------------- */
  function openMemberModal() {
    renderMemberModal();
    showModal('memberModal');
  }

  function renderMemberModal() {
    var list = $('#memberList');
    list.textContent = '';

    var siteField = document.createElement('label');
    siteField.className = 'field';
    var s1 = document.createElement('span');
    s1.textContent = '网站标题';
    var sInput = document.createElement('input');
    sInput.type = 'text';
    sInput.maxLength = 30;
    sInput.value = state.data.settings.siteTitle || '';
    sInput.addEventListener('input', function () {
      state.data.settings.siteTitle = sInput.value;
      save();
      renderHeader();
    });
    siteField.appendChild(s1);
    siteField.appendChild(sInput);
    list.appendChild(siteField);

    state.data.members.forEach(function (m) {
      var row = document.createElement('div');
      row.className = 'member-row';
      var input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 20;
      input.value = m.name;
      input.addEventListener('input', function () {
        m.name = input.value;
        save();
      });
      var del = document.createElement('button');
      del.className = 'btn danger ghost';
      del.textContent = '删除';
      del.addEventListener('click', function () {
        confirmDlg('确定删除成员「' + (m.name || '未命名') + '」吗？TA 在所有周里的任务也会一起删除。', function () {
          state.data.members = state.data.members.filter(function (x) { return x.id !== m.id; });
          state.data.weeks.forEach(function (w) {
            if (w.tasks && w.tasks[m.id]) delete w.tasks[m.id];
          });
          save();
          renderMemberModal();
          renderStats();
          renderBoard();
        }, '删除成员');
      });
      row.appendChild(input);
      row.appendChild(del);
      list.appendChild(row);
    });

    if (!state.data.members.length) {
      var none = document.createElement('p');
      none.className = 'modal-note';
      none.textContent = '还没有成员，在下面输入姓名添加。';
      list.appendChild(none);
    }
  }

  function addMember() {
    var input = $('#newMemberName');
    var name = input.value.trim();
    if (!name) { toast('请输入姓名'); return; }
    state.data.members.push({ id: uid('m'), name: name });
    input.value = '';
    save();
    renderMemberModal();
    renderBoard();
  }

  /* ---------------- 导入导出 ---------------- */
  function exportDataJs() {
    var payload = deepClone(state.data);
    payload.dataVersion = 'pub-' + new Date().toISOString();
    var text =
      '// ============================================================\n' +
      '// 组会汇报网站 · 发布数据文件（由网页「导出 data.js」按钮生成）\n' +
      '// 用法：用这个文件覆盖 weekly-report/data.js，然后重新发布网站。\n' +
      '// ============================================================\n' +
      'window.SEED_DATA = ' + JSON.stringify(payload, null, 2) + ';\n';
    download('data.js', text);

    // 本地数据与导出内容一致：升级本地基准版本，清掉“未发布”提示
    state.baseVersion = payload.dataVersion;
    state.dirty = false;
    persist();
    renderDirtyTip();
    toast('已导出 data.js，请用它覆盖网站里的同名文件并发布');
  }

  function exportBackup() {
    var payload = deepClone(state.data);
    payload.dataVersion = state.baseVersion;
    var text = JSON.stringify({ app: 'weekly-report', exportedAt: new Date().toISOString(), data: payload }, null, 2);
    download('组会任务备份-' + ymd(today()) + '.json', text);
    toast('备份已下载');
  }

  function importBackup(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var obj = JSON.parse(reader.result);
        var data = obj && obj.data ? obj.data : obj;
        if (!data || !Array.isArray(data.members) || !Array.isArray(data.weeks)) throw new Error('bad');
        state.data = data;
        if (!state.data.settings) state.data.settings = { siteTitle: '课题组每周任务汇报', weekOneStart: '' };
        state.baseVersion = data.dataVersion || 'import-' + new Date().toISOString();
        state.dirty = true;
        persist();
        var weeks = sortedWeeks();
        state.viewWeek = weeks.length ? weeks[weeks.length - 1].monday : null;
        renderAll();
        toast('导入成功');
      } catch (e) {
        toast('导入失败：文件格式不对');
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  function resetToPublished() {
    confirmDlg('恢复发布版会丢弃当前浏览器里的所有修改，回到网站上最新发布的数据。确定吗？', function () {
      try { localStorage.removeItem(LS_KEY); } catch (e) {}
      location.reload();
    }, '恢复发布版');
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    // 周导航
    $('#btnPrevWeek').addEventListener('click', function () {
      var weeks = sortedWeeks();
      var i = weeks.findIndex(function (w) { return w.monday === state.viewWeek; });
      if (i > 0) switchWeek(weeks[i - 1].monday);
    });
    $('#btnNextWeek').addEventListener('click', function () {
      var weeks = sortedWeeks();
      var i = weeks.findIndex(function (w) { return w.monday === state.viewWeek; });
      if (i >= 0 && i < weeks.length - 1) switchWeek(weeks[i + 1].monday);
    });
    $('#btnThisWeek').addEventListener('click', function () {
      if (findWeek(thisMonday())) switchWeek(thisMonday());
      else toast('本周还没有记录，点「开启新一周」创建');
    });
    $('#btnNewWeek').addEventListener('click', openNewWeekModal);
    $('#btnConfirmNewWeek').addEventListener('click', createNewWeek);

    // 工具栏
    $('#btnMembers').addEventListener('click', openMemberModal);
    $('#btnAddMember').addEventListener('click', addMember);
    $('#newMemberName').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') addMember();
    });
    $('#btnExportJs').addEventListener('click', exportDataJs);
    $('#btnBackup').addEventListener('click', exportBackup);
    $('#btnImport').addEventListener('click', function () { $('#fileImport').click(); });
    $('#fileImport').addEventListener('change', function (e) {
      if (e.target.files && e.target.files[0]) importBackup(e.target.files[0]);
      e.target.value = '';
    });
    $('#btnReset').addEventListener('click', resetToPublished);
    $('#dirtyTipClose').addEventListener('click', function () {
      $('#dirtyTip').classList.add('hidden');
    });

    // 任务弹窗：完成度滑块 / 数字 / 快捷档位
    $('#progressRange').addEventListener('input', function (e) { setEditingPct(e.target.value); });
    $('#progressNum').addEventListener('input', function (e) { setEditingPct(e.target.value); });
    document.querySelectorAll('#quickPct button').forEach(function (b) {
      b.addEventListener('click', function () { setEditingPct(b.getAttribute('data-p')); });
    });
    $('#taskSaveBtn').addEventListener('click', saveTaskModal);
    $('#taskTitle').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') saveTaskModal();
    });

    // 通用确认弹窗
    $('#confirmOk').addEventListener('click', function () {
      hideModal('confirmModal');
      var cb = state.confirmCb;
      state.confirmCb = null;
      if (cb) cb();
    });

    // 所有弹窗：点取消 / 点遮罩关闭
    document.querySelectorAll('.modal-mask').forEach(function (mask) {
      mask.addEventListener('click', function (e) {
        if (e.target === mask) mask.classList.add('hidden');
      });
    });
    document.querySelectorAll('[data-close]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        btn.closest('.modal-mask').classList.add('hidden');
        // 关闭成员弹窗时刷新主界面（改名等）
        if (btn.closest('#memberModal')) renderAll();
      });
    });

    // Esc 关闭最上层弹窗
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        document.querySelectorAll('.modal-mask:not(.hidden)').forEach(function (m) {
          m.classList.add('hidden');
          if (m.id === 'memberModal') renderAll();
        });
      }
    });
  }

  /* ---------------- 启动 ---------------- */
  function applyData() {
    var loaded = loadInitial();
    state.data = loaded.data;
    state.baseVersion = loaded.baseVersion;
    state.dirty = loaded.dirty;
    // 旧格式数据被转换过：立即写回浏览器，避免旧格式残留
    if (loaded.migrated) persist();

    // 默认查看：本周（若有记录），否则最后一个周
    var tm = thisMonday();
    var weeks = sortedWeeks();
    if (weeks.some(function (w) { return w.monday === tm; })) {
      state.viewWeek = tm;
    } else if (weeks.length) {
      state.viewWeek = weeks[weeks.length - 1].monday;
    } else {
      state.viewWeek = null;
    }
    renderAll();
  }

  // 从 data.js 文本里提取 JSON（文件形如 window.SEED_DATA = {...};）
  function extractSeedJson(text) {
    var m = /window\.SEED_DATA\s*=\s*/.exec(text);
    if (!m) return null;
    var start = text.indexOf('{', m.index);
    var end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try { return JSON.parse(text.slice(start, end + 1)); } catch (e) { return null; }
  }

  function init() {
    bindEvents();
    applyData();

    // 浏览器会把 data.js 缓存最长 10 分钟，导致刚上传时“看不到更新”。
    // 这里用带时间戳的请求绕过缓存拿最新发布版，发现新版本就立即切换。
    fetch('data.js?v=' + Date.now(), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.text() : null; })
      .then(function (text) {
        if (!text) return;
        // 用户正开着弹窗时不打扰，下次刷新再说
        if (document.querySelector('.modal-mask:not(.hidden)')) return;
        var fresh = extractSeedJson(text);
        if (!fresh || !fresh.members || !fresh.weeks) return;
        var page = window.SEED_DATA;
        if (page && page.dataVersion === fresh.dataVersion) return;
        window.SEED_DATA = fresh;
        applyData();
      })
      .catch(function () { /* 拿不到就保持现状（例如直接双击打开网页时） */ });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
