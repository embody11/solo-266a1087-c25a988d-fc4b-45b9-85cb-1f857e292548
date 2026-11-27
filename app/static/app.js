/* Orders index operations console — no frameworks, no external assets. */
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var state = null;
  var actionPending = {};

  // Shared snapshot as currently *displayed*: the payload plus the moment this
  // tab received it, so we can age it locally even if the network stalls.
  var viewSample = null;   // { meta, receivedAt }
  var latestMeta = null;   // newest sampling metadata seen (may be newer than viewSample)
  var fetchError = null;
  var receipt = null;      // operation receipt waiting for a newer sample
  var receiptHideTimer = null;

  var POLL_MS = 2000;
  var FALLBACK_STALE_S = 5;

  // -------------------------------------------------------------------------
  // API helpers
  // -------------------------------------------------------------------------

  function api(path, body) {
    var opts = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? "{}" : JSON.stringify(body)
    };
    return fetch(path, opts).then(function (resp) {
      return resp.json().catch(function () { return { ok: false, error: { message: "非 JSON 响应" } }; })
        .then(function (data) {
          if (!resp.ok || data.ok === false) {
            var err = (data && data.error) || {};
            var e = new Error(err.message || ("HTTP " + resp.status));
            e.code = err.code;
            e.data = data;
            throw e;
          }
          return data;
        });
    });
  }

  function toast(message, kind) {
    var el = document.createElement("div");
    el.className = "toast t-" + (kind || "info");
    el.textContent = message;
    $("toast-stack").appendChild(el);
    setTimeout(function () {
      el.style.transition = "opacity .4s";
      el.style.opacity = "0";
      setTimeout(function () { el.remove(); }, 420);
    }, 5200);
  }

  function withButton(id, key, fn, options) {
    options = options || {};
    var btn = $(id);
    btn.addEventListener("click", function () {
      if (actionPending[key]) return;
      actionPending[key] = true;
      var original = btn.innerHTML;
      btn.dataset.busy = "1";
      btn.innerHTML = '<span class="spinner"></span>' + btn.textContent.trim();
      fn()
        .then(function (data) {
          if (data && data.message) {
            var kind = data.reused || data.already_ready || data.already_absent ? "info" : "success";
            toast(data.message, kind);
          }
          // A successful receipt is shown immediately; status panels keep the
          // previous sample until a sampling round that *started after* this
          // receipt completes.
          registerReceipt(data, options.receiptMessage);
        })
        .catch(function (err) {
          toast(err.message || String(err), "error");
          // A server-side refusal still returns a receipt with observed_at;
          // show it (implies "no state change").
          if (err.data) registerReceipt(err.data, null);
        })
        .finally(function () {
          actionPending[key] = false;
          delete btn.dataset.busy;
          btn.innerHTML = original;
          refresh();
        });
    });
  }

  // -------------------------------------------------------------------------
  // Actions
  // -------------------------------------------------------------------------

  withButton("btn-hold-begin", "holdBegin", function () {
    return api("/api/hold/begin", {});
  });
  withButton("btn-hold-commit", "holdCommit", function () {
    return api("/api/hold/commit", {}).then(function (d) {
      toast("暂留订单已提交，其它等待中的建索引流程将继续推进", "success");
      return d;
    });
  }, { receiptMessage: "暂留订单已提交" });
  withButton("btn-hold-rollback", "holdRollback", function () {
    return api("/api/hold/rollback", {}).then(function (d) {
      toast("暂留事务已回滚，未提交订单已撤销", "info");
      return d;
    });
  }, { receiptMessage: "暂留事务已回滚" });

  withButton("btn-quick-order", "quickOrder", function () {
    return api("/api/orders", {}).then(function (d) {
      var box = document.createElement("div");
      box.className = "ok-box";
      box.setAttribute("data-testid", "quick-order-success");
      box.innerHTML = "✅ 新事务已提交：<strong>" + esc(d.order.order_no) +
        "</strong>（id=" + d.order.id + "，" + fmtMoney(d.order.amount) +
        "），耗时 <strong>" + d.elapsed_ms + " ms</strong>" +
        '<div class="receipt-hint" data-testid="quick-order-hint">' +
        "已收到操作回执；表内状态将在操作完成后启动的新一轮采样更新。</div>";
      var qr = $("quick-result");
      qr.innerHTML = "";
      qr.appendChild(box);
      toast("新订单已在独立事务中提交（" + d.elapsed_ms + " ms）", "success");
      return d;
    }).catch(function (err) {
      $("quick-result").innerHTML =
        '<div class="err-box" data-testid="quick-order-error">❌ ' + esc(err.message) + "</div>";
      throw err;
    });
  }, { receiptMessage: "新订单已提交" });

  withButton("btn-index-create", "create", function () {
    return api("/api/index/create", {});
  }, { receiptMessage: "已发起建索引" });
  withButton("btn-index-retry", "retry", function () {
    return api("/api/index/retry", {});
  }, { receiptMessage: "已发起重试建索引" });
  withButton("btn-index-cancel", "cancel", function () {
    return api("/api/index/cancel", {});
  }, { receiptMessage: "已发送取消信号" });
  withButton("btn-index-cleanup", "cleanup", function () {
    return api("/api/index/cleanup", {});
  }, { receiptMessage: "已发起清理" });

  // -------------------------------------------------------------------------
  // Receipts (operation ack -> wait for a sample started afterwards)
  // -------------------------------------------------------------------------

  function registerReceipt(data, fallbackMessage) {
    // Keep the receipt even for 4xx refusals (they carry observed_at): nothing
    // changed, so its watermark is already satisfied below.
    if (!data) return;
    var observed = data.observed_at ? Date.parse(data.observed_at) : NaN;
    var refused = data.ok === false;
    // A no-op receipt ("reused in-flight build", "already ready", cancel that
    // signalled nothing) changed no state, so there is nothing to wait for.
    var noop = refused ||
      !!(data.reused || data.already_ready || data.already_absent) ||
      (data.signalled_pids !== undefined &&
       !(data.signalled_pids && data.signalled_pids.length) &&
       !data.canceled_queued);
    if (receiptHideTimer) { clearTimeout(receiptHideTimer); receiptHideTimer = null; }
    receipt = {
      observedAt: isFinite(observed) ? observed : null,
      message: data.message ||
        (data.error && data.error.message) ||
        fallbackMessage || (refused ? "操作被拒绝" : "操作已受理"),
      kind: noop ? "info" : "success",
      at: Date.now(),
      satisfied: noop || !isFinite(observed)
    };
    renderReceipt();
    if (receipt.satisfied) scheduleReceiptHide();
  }

  function scheduleReceiptHide() {
    if (receiptHideTimer) clearTimeout(receiptHideTimer);
    var target = receipt;
    receiptHideTimer = setTimeout(function () {
      if (receipt === target) {
        receipt = null;
        renderReceipt();
      }
    }, 6000);
  }

  function renderReceipt() {
    var panel = $("receipt-panel");
    if (!panel) return;
    if (!receipt) {
      panel.className = "receipt-panel hidden";
      panel.innerHTML = "";
      return;
    }
    var hint;
    if (receipt.satisfied) {
      hint = "状态已由操作完成后启动的新采样更新。";
    } else if (fetchError) {
      hint = "暂时读不到共享采样，仍显示上一份状态；连接恢复后会自动更新。";
    } else if (latestMeta && latestMeta.error) {
      hint = "最近一轮采样失败，仍显示上一份状态；采样恢复后会自动更新。";
    } else {
      hint = "已收到操作回执。等待操作完成后启动的新一轮采样刷新状态…";
    }
    var cls = receipt.satisfied ? "receipt-done" : "receipt-pending";
    panel.className = "receipt-panel " + cls;
    panel.setAttribute("data-testid", "receipt-panel");
    panel.setAttribute("data-satisfied", receipt.satisfied ? "1" : "0");
    panel.innerHTML =
      "<div class='receipt-head'><span class='receipt-dot'></span>" +
      "<strong>" + (receipt.satisfied ? "状态已刷新" : "操作回执") + "</strong>" +
      "<span>" + esc(receipt.message) + "</span></div>" +
      "<div class='receipt-hint'>" + esc(hint) + "</div>";
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function esc(v) {
    if (v === null || v === undefined) return "";
    return String(v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmtMoney(v) {
    if (v === null || v === undefined) return "-";
    return "¥" + Number(v).toFixed(2);
  }
  function fmtAge(s) {
    if (s === null || s === undefined) return "-";
    s = Number(s);
    if (s < 60) return (Math.round(s * 10) / 10) + " 秒";
    var m = Math.floor(s / 60), sec = Math.round(s % 60);
    if (m < 60) return m + " 分 " + sec + " 秒";
    return Math.floor(m / 60) + " 时 " + (m % 60) + " 分";
  }

  function render(s) {
    state = s;
    document.documentElement.dataset.phase = s.index.phase;
    renderChips(s);
    renderPhase(s);
    renderMeta(s);
    renderHold(s);
    renderBuild(s);
    renderBlockers(s);
    renderCommands(s);
    renderOrders(s);
    renderButtons(s);
    $("raw-json").textContent = JSON.stringify(s, null, 2);
  }

  function renderChips(s) {
    var db = $("db-chip");
    db.className = "chip chip-ok";
    db.textContent = "数据库：已连接";
    var w = $("worker-chip");
    if (s.worker && s.worker.alive) {
      w.className = "chip chip-ok";
      w.textContent = "执行器 worker：在线" +
        (s.worker.info && s.worker.info.host ? "（" + s.worker.info.host + "）" : "");
    } else {
      // Sampling is independent from the executor, so the sample still shows
      // the index/order state while the executor is down.
      w.className = "chip chip-bad";
      w.textContent = "执行器 worker：离线（操作不会被执行，采样仍在继续）";
    }
  }

  function renderPhase(s) {
    var idx = s.index;
    var badge = $("phase-badge");
    badge.dataset.phase = idx.phase;
    badge.className = "badge badge-" + idx.phase;
    var live = (idx.phase === "building" || idx.phase === "waiting_old_tx" || idx.phase === "cleaning");
    badge.innerHTML = (live ? '<span class="pulse"></span>' : "") + esc(idx.phase_label);
  }

  function renderMeta(s) {
    var idx = s.index;
    function flag(v) {
      return v ? '<span class="flag-ok">true ✓</span>' : '<span class="flag-bad">false</span>';
    }
    $("index-meta").innerHTML =
      "<dt>索引名</dt><dd><code>" + esc(idx.name) + "</code>（表 <code>" + esc(idx.table) + "</code>）</dd>" +
      "<dt>目录存在</dt><dd>" + (idx.exists ? "是" : "否") + "</dd>" +
      "<dt>indisvalid</dt><dd>" + flag(idx.valid) + " <span class='hint' style='display:inline'>（能否被查询使用）</span></dd>" +
      "<dt>indisready</dt><dd>" + flag(idx.ready) + "</dd>" +
      "<dt>大小</dt><dd>" + esc(idx.size_pretty || "-") + "</dd>" +
      "<dt>定义</dt><dd>" + (idx.definition ? "<code>" + esc(idx.definition) + "</code>" : "—") + "</dd>";
  }

  function renderHold(s) {
    var h = s.hold;
    var panel = $("hold-panel");
    var begin = $("btn-hold-begin"), commit = $("btn-hold-commit"), rollback = $("btn-hold-rollback");
    if (h && h.active) {
      panel.classList.remove("hidden");
      panel.classList.add("hold-open");
      var oid = h.order_id, no = h.order_no;
      panel.innerHTML =
        '<div class="kv">' +
        "<dt>事务状态</dt><dd><span class='state-pill state-idleintx'>● " + esc(h.state || "idle in transaction") + "</span>（连接仍开着，订单未提交）</dd>" +
        "<dt>后端 PID</dt><dd><code>" + esc(h.backend_pid) + "</code></dd>" +
        "<dt>已持续</dt><dd><strong>" + fmtAge(h.xact_age_s) + "</strong></dd>" +
        "<dt>暂留订单</dt><dd>" + esc(no || "") + "（id=" + esc(oid) + "，" + fmtMoney(h.amount) + "，客户：" + esc(h.customer_name) + "）</dd>" +
        "</div>";
      begin.disabled = true;
      commit.disabled = false;
      rollback.disabled = false;
      begin.textContent = "已有暂留事务进行中";
    } else {
      panel.classList.add("hidden");
      panel.classList.remove("hold-open");
      panel.innerHTML = "";
      begin.disabled = !!actionPending.holdBegin;
      commit.disabled = true;
      rollback.disabled = true;
      begin.textContent = "开启事务并写入订单（暂不提交）";
      if (h && h.status === "lost") {
        panel.classList.remove("hidden");
        panel.innerHTML = "⚠️ 之前的暂留事务已不存在（服务/执行器重启会导致数据库回滚未提交事务），库中已无该未提交订单。";
      }
    }
  }

  function renderBuild(s) {
    var b = s.build, panel = $("build-panel");
    if (b) {
      panel.classList.remove("hidden");
      panel.classList.add("build-live");
      panel.innerHTML =
        '<div class="kv">' +
        "<dt>构建会话</dt><dd>PID <code>" + esc(b.pid) + "</code> · " + esc(b.application_name || "") +
          (b.command_id ? " · 命令 #" + b.command_id : "") + "</dd>" +
        "<dt>语句时长</dt><dd>" + fmtAge(b.query_age_s) + "</dd>" +
        "<dt>等待事件</dt><dd>" + (b.wait_event_type ? esc(b.wait_event_type) + " / <strong>" + esc(b.wait_event) + "</strong>" : "无（可能正在扫描/排序索引数据）") + "</dd>" +
        "<dt>当前语句</dt><dd><code>" + esc((b.query || "").slice(0, 300)) + "</code></dd>" +
        "</div>";
    } else if (s.cleanup_session) {
      var d = s.cleanup_session;
      panel.classList.remove("hidden");
      panel.classList.remove("build-live");
      panel.innerHTML =
        '<div class="kv"><dt>清理会话</dt><dd>PID <code>' + esc(d.pid) + "</code> · 已执行 " +
        fmtAge(d.query_age_s) + "</dd><dt>等待事件</dt><dd>" +
        (d.wait_event ? esc(d.wait_event_type) + " / <strong>" + esc(d.wait_event) + "</strong>（旧事务结束后会自动完成）" : "无") +
        "</dd></div>";
    } else {
      panel.classList.add("hidden");
      panel.innerHTML = "";
    }
  }

  function renderBlockers(s) {
    var tbody = $("blockers-table").querySelector("tbody");
    var rows = s.blockers || [];
    var building = s.index.phase === "building" || s.index.phase === "waiting_old_tx" || s.index.phase === "cleaning";
    $("blockers-hint").textContent = building
      ? "下列持有旧快照/事务的会话结束后，CONCURRENTLY 的等待阶段才会越过；期间新的短事务仍可提交。"
      : "当前没有进行中的索引 DDL；下表展示库中现存的事务会话。";

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:#94a3b8">没有打开的事务会话</td></tr>';
      return;
    }
    tbody.innerHTML = rows.map(function (r) {
      var judgement;
      if (r.blocks_build && (s.index.phase === "waiting_old_tx" || s.index.phase === "cleaning")) {
        judgement = '<span class="tag tag-block">阻挡 DDL</span>';
      } else {
        judgement = '<span class="tag tag-other">旧事务</span>';
      }
      if (r.is_hold) judgement += '<span class="tag tag-hold">本页暂留</span>';
      return "<tr class='" + (r.is_hold ? "is-hold" : "") + "'>" +
        "<td><code>" + esc(r.pid) + "</code></td>" +
        "<td>" + esc(r.application_name || r.usename || "") + "</td>" +
        "<td><span class='state-pill state-" + esc((r.state || "").replace(/\s/g, "")) + "'>" + esc(r.state || "") + "</span></td>" +
        "<td class='num'>" + fmtAge(r.xact_age_s) + "</td>" +
        "<td>" + (r.wait_event ? esc(r.wait_event_type) + "/" + esc(r.wait_event) : "-") + "</td>" +
        "<td>" + judgement + "</td>" +
        "<td title='" + esc(r.query || "") + "'>" + esc((r.query || "").slice(0, 80)) + "</td>" +
        "</tr>";
    }).join("");
  }

  var CMD_LABELS = {
    hold_begin: "开启暂留事务", hold_commit: "提交暂留订单", hold_rollback: "回滚暂留订单",
    index_create: "发起建索引", index_cleanup: "清理无效索引"
  };

  function renderCommands(s) {
    var ul = $("command-log");
    var cmds = s.commands || [];
    if (!cmds.length) {
      ul.innerHTML = '<li class="st-queued">暂无操作记录</li>';
      return;
    }
    ul.innerHTML = cmds.map(function (c) {
      var result = "";
      if (c.result) {
        try {
          var r = c.result;
          var bits = [];
          if (r.reused) bits.push("沿用已有任务");
          if (r.already_ready) bits.push("索引已可用");
          if (r.already_absent) bits.push("索引本就不存在");
          if (r.created) bits.push("创建成功");
          if (r.cleaned) bits.push("残留已删除");
          if (r.held) bits.push("已暂留订单 " + (r.order && r.order.order_no));
          if (r.committed) bits.push("已提交");
          if (r.rolled_back) bits.push("已回滚");
          if (r.pid) bits.push("PID " + r.pid);
          if (bits.length) result = '<div class="cmd-result">' + esc(bits.join(" · ")) + "</div>";
        } catch (e) { /* ignore */ }
      }
      return '<li class="st-' + esc(c.status) + '">' +
        '<div class="cmd-head">' +
        '<span class="cmd-name">#' + c.id + " " + esc(CMD_LABELS[c.cmd] || c.cmd) + "</span>" +
        '<span class="cmd-status">' + esc(c.status) + "</span>" +
        (c.backend_pid ? "<span>PID " + esc(c.backend_pid) + "</span>" : "") +
        '<span class="cmd-time">' + esc(c.created_text || "") + "</span>" +
        "</div>" +
        result +
        (c.error ? '<div class="cmd-error">' + esc(c.error) + "</div>" : "") +
        "</li>";
    }).join("");
  }

  function renderOrders(s) {
    $("order-count").textContent = Number(s.order_count || 0).toLocaleString();
    var tb = $("recent-orders").querySelector("tbody");
    var orders = s.recent_orders || [];
    if (!orders.length) {
      tb.innerHTML = '<tr><td colspan="6" style="text-align:center;color:#94a3b8">暂无订单</td></tr>';
      return;
    }
    tb.innerHTML = orders.map(function (o) {
      return "<tr><td>" + esc(o.id) + "</td><td><code>" + esc(o.order_no) + "</code></td>" +
        "<td>" + esc(o.customer_name) + "</td><td class='num'>" + fmtMoney(o.amount) + "</td>" +
        "<td>" + esc(o.status) + "</td><td>" + esc((o.created_at || "").replace("T", " ").slice(0, 19)) + "</td></tr>";
    }).join("");
  }

  function renderButtons(s) {
    var phase = s.index.phase;
    var create = $("btn-index-create");
    var retry = $("btn-index-retry");
    var cancel = $("btn-index-cancel");
    var cleanup = $("btn-index-cleanup");
    var guide = $("action-guidance");

    // Defaults by phase; busy clicks keep their spinner via dataset.busy.
    function setBtn(btn, disabled, text) {
      if (btn.dataset.busy) return; // click handler restores later
      btn.disabled = disabled;
      if (text) btn.textContent = text;
    }

    if (phase === "absent") {
      setBtn(create, false, "发起建索引");
      setBtn(retry, false, "重试建索引（=重新发起）");
      setBtn(cancel, true, "取消构建");
      setBtn(cleanup, true, "清理无效索引");
      guide.className = "guidance g-info";
      guide.textContent = "当前没有同名索引，可以发起 CREATE INDEX CONCURRENTLY；若库中存在旧事务，构建会停在等待阶段，但不影响新订单提交。";
    } else if (phase === "building" || phase === "waiting_old_tx") {
      setBtn(create, false, "再次发起（沿用在途构建）");
      setBtn(retry, true, "重试建索引");
      setBtn(cancel, false, "取消构建");
      setBtn(cleanup, true, "清理无效索引（构建中，禁止清理）");
      guide.className = "guidance " + (phase === "waiting_old_tx" ? "g-warn" : "g-info");
      guide.textContent = phase === "waiting_old_tx"
        ? "构建正在等待上表中的旧事务结束。此时点“发起建索引”不会新建第二个任务；新订单请用左侧按钮验证可正常提交。也可以提交/回滚本页暂留订单让构建继续。"
        : "索引正在构建中，重复发起会沿用同一在途任务；活动构建会话不能被当作残留清理。";
    } else if (phase === "cleaning") {
      setBtn(create, true, "发起建索引");
      setBtn(retry, true, "重试建索引（等待清理完成）");
      setBtn(cancel, true, "取消构建");
      setBtn(cleanup, true, "清理进行中…");
      guide.className = "guidance g-warn";
      guide.textContent = "DROP INDEX CONCURRENTLY 正在清理残留；若在等待旧事务，结束对应事务后会自动完成，完成前不能重试。";
    } else if (phase === "invalid") {
      setBtn(create, true, "发起建索引（需先清理）");
      setBtn(retry, true, "重试建索引（需先清理）");
      setBtn(cancel, true, "取消构建");
      setBtn(cleanup, false, "清理无效索引");
      guide.className = "guidance g-danger";
      guide.textContent = "pg_index 显示该索引 indisvalid=false 且没有活动构建会话：这是取消/失败留下的无效索引。请先清理；清理完成（索引消失）后重试按钮才会解锁。";
    } else if (phase === "ready") {
      setBtn(create, true, "索引已存在且可用");
      setBtn(retry, true, "重试建索引");
      setBtn(cancel, true, "取消构建");
      setBtn(cleanup, true, "清理无效索引");
      guide.className = "guidance g-ok";
      guide.textContent = "索引有效（indisvalid=true, indisready=true），重启 web 后仍会按数据库实况显示成功；有效索引会被保留，不会清理。";
    }
  }

  // -------------------------------------------------------------------------
  // Shared-sample freshness
  // -------------------------------------------------------------------------

  function sampleAgeSeconds() {
    if (!viewSample) return null;
    var base = Number(viewSample.meta.age_s || 0);
    return base + (Date.now() - viewSample.receivedAt) / 1000;
  }

  function freshness() {
    if (!viewSample) {
      return { stale: true, reason: "no_sample", age: null, limit: FALLBACK_STALE_S };
    }
    var meta = viewSample.meta;
    var age = sampleAgeSeconds();
    var limit = Number(meta.stale_after_s) || FALLBACK_STALE_S;
    var reason = null;
    if (meta.ok === false) reason = "sampling_failed";
    else if (age > limit) reason = "too_old";
    return { stale: !!reason, reason: reason, age: age, limit: limit, meta: meta };
  }

  function updateFreshness() {
    var f = freshness();
    var chip = $("sample-chip");
    var banner = $("stale-banner");
    document.documentElement.dataset.stale = f.stale ? "1" : "0";

    // The web/DB link is judged separately from the sample's freshness: the
    // executor being down does not affect either of them.
    var db = $("db-chip");
    if (fetchError) {
      db.className = "chip chip-bad";
      db.textContent = "数据库：不可达（Web/数据库连接失败）";
    } else {
      db.className = "chip chip-ok";
      db.textContent = "数据库：已连接";
    }

    if (!viewSample) {
      chip.className = "chip chip-unknown";
      chip.textContent = "共享采样：等待首轮采集…";
    } else if (f.stale) {
      chip.className = "chip chip-bad";
      chip.textContent = "共享采样：已过期" +
        (f.age !== null ? "（" + fmtAge(f.age) + "前）" : "");
    } else {
      chip.className = "chip chip-ok";
      chip.textContent = "共享采样：seq " + (f.meta.seq || 0) +
        " · " + fmtAge(f.age) + "前";
    }

    if (!banner) return;
    if (!f.stale) {
      banner.className = "stale-banner hidden";
      banner.innerHTML = "";
      return;
    }
    if (f.reason === "no_sample" && !fetchError) {
      // "No sample yet" is a waiting state, not an expired one.
      banner.className = "stale-banner hidden";
      banner.innerHTML = "";
      return;
    }
    var detail;
    if (f.reason === "no_sample") {
      detail = "尚未收到共享采样，首轮采集完成后会自动显示。";
    } else if (f.reason === "sampling_failed") {
      detail = "最近一轮采样失败，页面仍显示上一份状态（seq " +
        (f.meta.seq || 0) + "，约 " + fmtAge(f.age) + "前）；采样恢复后会自动更新。";
    } else if (f.meta.in_progress) {
      detail = "新一轮采样仍在进行（已超过 " + f.limit + " 秒），页面继续显示上一份状态" +
        "（seq " + (f.meta.seq || 0) + "，约 " + fmtAge(f.age) + "前）；采样完成后会自动更新。";
    } else {
      detail = "页面数据距采样开始已超过 " + f.limit +
        " 秒（约 " + fmtAge(f.age) + "），已标记为过期；采样恢复后会自动更新。";
    }
    if (fetchError) detail = "无法读取共享采样（Web/数据库不可达）。" + detail;
    banner.className = "stale-banner";
    banner.innerHTML = "<strong>数据已过期</strong><span>" + esc(detail) + "</span>";
    banner.setAttribute("data-reason", f.reason || "");
  }

  // -------------------------------------------------------------------------
  // Polling: one shared DB snapshot, no per-tab catalog scans
  // -------------------------------------------------------------------------

  function applyStatus(data) {
    if (!data || data.ok === false) {
      fetchError = (data && data.error && data.error.message) || "状态接口异常";
      updateFreshness();
      renderReceipt();
      return;
    }
    fetchError = null;
    latestMeta = data.sample || null;

    if (!data.available) {
      // No payload has ever been stored. Keep the "waiting" presentation.
      viewSample = null;
      updateFreshness();
      updateUnavailableUi();
      renderReceipt();
      return;
    }

    var meta = data.sample || {};
    var sampledAt = meta.sampled_at ? Date.parse(meta.sampled_at) : NaN;

    if (receipt && !receipt.satisfied && receipt.observedAt !== null) {
      // Only a round that *started after* the receipt may replace the status
      // shown for the action; rounds that began earlier are ignored.  A failed
      // round does not count either (it carries no new payload).
      if (meta.ok === false || !isFinite(sampledAt) || sampledAt <= receipt.observedAt) {
        updateFreshness();
        renderReceipt();
        return;
      }
      receipt.satisfied = true;
      scheduleReceiptHide();
    }

    viewSample = { meta: meta, receivedAt: Date.now() };
    render(data);
    updateFreshness();
    renderReceipt();
  }

  function updateUnavailableUi() {
    $("worker-chip").className = "chip chip-unknown";
    $("worker-chip").textContent = "执行器：等待采样…";
    var badge = $("phase-badge");
    badge.className = "badge badge-muted";
    badge.textContent = "等待首轮采样…";
  }

  var pollTimer = null;

  function schedulePoll() {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(poll, POLL_MS);
  }

  function poll() {
    if (document.hidden) {
      // Background tabs do not poll; refresh immediately when focused again.
      schedulePoll();
      return;
    }
    refresh().finally(schedulePoll);
  }

  function refresh() {
    return fetch("/api/status", { cache: "no-store" })
      .then(function (r) { return r.json(); })
      .then(function (s) {
        applyStatus(s);
      })
      .catch(function (err) {
        fetchError = err && err.message ? err.message : "网络错误";
        updateFreshness();
        renderReceipt();
      });
  }

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refresh();
  });

  // Age the displayed sample locally between polls (slow sampling / failed
  // polling must still flip the page to "expired" at 5s).
  setInterval(updateFreshness, 500);

  refresh();
  schedulePoll();
})();
