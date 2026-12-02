const $ = (id) => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';

let currentTask = null;
let inputMode = 'demo';
let busy = false;
let scenarioMap = {};
let cmpZoom = 1;

async function api(path, options = {}) {
  const resp = await fetch(path, options);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `请求失败 (${resp.status})`);
  return data;
}

function setBusy(state) {
  busy = state;
  $('start-btn').disabled = state;
  $('reply-btn').disabled = state;
}

function showError(msg) {
  const el = $('form-error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

function setInputMode(mode) {
  inputMode = mode;
  $('demo-picker').hidden = mode !== 'demo';
  $('upload-picker').hidden = mode !== 'upload';
  $('tab-demo').className = mode === 'demo' ? 'button active' : 'button subdued';
  $('tab-upload').className = mode === 'upload' ? 'button active' : 'button subdued';
}

function statusBadgeClass(status) {
  if (status === 'completed') return 'badge ok';
  if (status === 'waiting_for_user') return 'badge warn';
  if (status === 'failed') return 'badge err';
  return 'badge';
}

function renderTask(task) {
  currentTask = task;
  $('task-heading').textContent = task.project_id
    ? `任务 ${task.task_id} · 项目 ${task.project_id}`
    : `任务 ${task.task_id}`;
  const st = $('task-status');
  st.textContent = `${task.status.toUpperCase()} · ${task.provider}/${task.model}`;
  st.className = statusBadgeClass(task.status);

  // Missing info warnings
  const missing = task.missing_info || [];
  const mb = $('missing-banner');
  if (missing.length) {
    mb.hidden = false;
    mb.innerHTML = `<strong>缺失/待核实信息 (${missing.length})：</strong><br>` +
      missing.map((m) => `• [${m.flag || m.field}] ${m.message}`).join('<br>');
  } else {
    mb.hidden = true;
  }

  // Pending question & clickable candidates
  const pending = task.pending_question;
  const pendingPanel = $('pending-panel');
  if (task.status === 'waiting_for_user' && pending) {
    pendingPanel.hidden = false;
    $('pending-question').textContent = pending.question || '请确认后继续当前评审任务：';
    const list = $('candidate-list');
    list.replaceChildren();
    for (const cand of pending.candidates || []) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'candidate-btn';
      if (pending.kind === 'disambiguate_asset') {
        const disp = typeof cand.displacement_m === 'number' ? ` · 位移 ${cand.displacement_m.toFixed(2)}m` : '';
        btn.textContent = `选择 ${cand.tag || cand.guid} (${cand.name || ''}${disp})`;
        btn.addEventListener('click', () => sendReply({ selected_tag: cand.tag, selected_guid: cand.guid }));
      } else {
        btn.textContent = `确认匹配：${cand.tag || cand.name || '候选'} (Rev A → Rev B)`;
        btn.addEventListener('click', () => sendReply({
          reply: '确认匹配并继续',
          confirm_matches: cand.rev_a_guid && cand.rev_b_guid ? [{ rev_a_guid: cand.rev_a_guid, rev_b_guid: cand.rev_b_guid }] : [],
        }));
      }
      list.append(btn);
    }
  } else {
    pendingPanel.hidden = true;
  }

  // Summary (safely rendered Markdown -> HTML)
  if (task.error) {
    $('summary-body').textContent = task.error;
  } else if (task.final_summary) {
    $('summary-body').innerHTML = renderMarkdown(task.final_summary);
  } else if (task.status === 'waiting_for_user' && pending) {
    $('summary-body').textContent = `等待用户确认：${pending.question}`;
  } else {
    $('summary-body').textContent = '执行中…';
  }

  // Interactive before/after comparison SVG map
  if (task.map_preview) {
    cmpZoom = 1;
    renderComparisonMap(task.map_preview);
  } else {
    $('map-card').hidden = true;
  }

  // Verified artifacts ONLY when files actually exist on disk
  const artifacts = (task.artifacts || []).filter((a) => a.verified && a.download_url);
  const artCard = $('artifacts-card');
  if (artifacts.length > 0) {
    artCard.hidden = false;
    const grid = $('artifact-grid');
    grid.replaceChildren();
    for (const art of artifacts) {
      const a = document.createElement('a');
      a.className = 'artifact-link';
      a.href = art.download_url;
      a.download = art.filename;
      a.textContent = `↓ ${art.label} (${art.filename}, ${(art.size_bytes / 1024).toFixed(1)} KB)`;
      grid.append(a);
    }
    const issues = task.issues_preview || [];
    const wrap = $('issues-wrap');
    if (issues.length) {
      wrap.hidden = false;
      const tbody = $('issues-tbody');
      tbody.replaceChildren();
      for (const row of issues) {
        const tr = document.createElement('tr');
        const dist = row.distance_rev_b_m !== '' && row.distance_rev_b_m !== undefined
          ? `${row.distance_rev_a_m}m → ${row.distance_rev_b_m}m`
          : (row.displacement_m ? `Δ ${row.displacement_m}m` : '—');
        const elevClass = row.elevation_note === '待核实高程' ? 'flag-elev' : '';
        const vStatus = row.vertical_status === 'vertical_conflict'
          ? `竖向冲突 (${row.vertical_clearance_m}m)`
          : row.vertical_status === 'vertical_ok'
            ? `竖向满足 (+${row.vertical_clearance_m}m)`
            : row.vertical_status === 'horizontal_clear'
              ? '水平净距满足'
              : (row.vertical_status || row.compliance_status || '—');
        const ruleCls = row.compliance_status === 'violation' ? 'flag-elev' : (row.vertical_status === 'vertical_ok' ? 'flag-ok' : '');
        tr.innerHTML = `
          <td><code>${row.issue_id || ''}</code></td>
          <td><code>${row.asset_tag || ''}</code></td>
          <td>${row.utility_id ? `${row.utility_id} ${row.utility_name || ''}` : '—'}</td>
          <td><code>${dist}</code></td>
          <td class="${ruleCls}"><code>${row.rule_code || ''}</code><br>${vStatus}</td>
          <td class="${elevClass}">${row.elevation_note || '—'}</td>
          <td>${row.summary || ''}</td>
        `;
        tbody.append(tr);
      }
    } else {
      wrap.hidden = true;
    }
  } else {
    artCard.hidden = true;
  }

  // Actual executed tools trace
  const traceEl = $('trace-list');
  traceEl.replaceChildren();
  const calls = task.tool_calls || [];
  if (!calls.length) {
    traceEl.innerHTML = '<p style="color:var(--muted);font-size:12px;">尚未执行工具。</p>';
  } else {
    for (const tc of calls) {
      const box = document.createElement('div');
      box.className = 'tool-step';
      const statusCls = tc.status === 'ok' ? 'badge ok' : (tc.status.includes('needs') ? 'badge warn' : 'badge err');
      box.innerHTML = `
        <div class="tool-step-head">
          <span class="tool-name">#${tc.step} ${tc.name}()</span>
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="${statusCls}">${tc.status}</span>
            <span class="tool-meta">${tc.duration_ms} ms</span>
          </div>
        </div>
        <details class="tool-details">
          <summary>查看输入参数与工具返回 JSON</summary>
          <pre class="tool-json">${escapeHtml(JSON.stringify({ arguments: tc.arguments, result: tc.result }, null, 2))}</pre>
        </details>
      `;
      traceEl.append(box);
    }
  }
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderInlineMarkdown(line) {
  return escapeHtml(line)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
}

function renderMarkdown(text) {
  const lines = String(text || '').split(/\r?\n/);
  const html = [];
  let inList = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      if (inList) { html.push('</ul>'); inList = false; }
      continue;
    }
    if (line.startsWith('### ')) {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<h3>${renderInlineMarkdown(line.slice(4))}</h3>`);
    } else if (line.startsWith('- ')) {
      if (!inList) { html.push('<ul>'); inList = true; }
      html.push(`<li>${renderInlineMarkdown(line.slice(2))}</li>`);
    } else {
      if (inList) { html.push('</ul>'); inList = false; }
      html.push(`<p>${renderInlineMarkdown(line)}</p>`);
    }
  }
  if (inList) html.push('</ul>');
  return html.join('');
}

function renderRecent(tasks) {
  const box = $('recent-tasks');
  box.replaceChildren();
  if (!tasks || !tasks.length) {
    box.textContent = '暂无任务记录';
    return;
  }
  for (const item of tasks) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'button subdued';
    btn.style.cssText = 'text-align:left;font-size:12px;padding:7px 9px;';
    btn.textContent = `${item.task_id} · ${item.status} · ${item.scenario || 'custom'} (${item.artifact_count} files)`;
    btn.addEventListener('click', async () => {
      const full = await api(`/api/agent/tasks/${item.task_id}`);
      renderTask(full);
    });
    box.append(btn);
  }
}

function createSvg(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

function paintGeo(geom, center, style, parent, tooltipText = '') {
  if (!geom) return;
  if (geom.type === 'GeometryCollection') {
    for (const child of geom.geometries || []) paintGeo(child, center, style, parent, tooltipText);
    return;
  }
  const local = ([e, n]) => [e - center[0], center[1] - n];
  const ringPath = (coords, close) => coords.map((pt, i) => {
    const [x, y] = local(pt);
    return `${i ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`;
  }).join('') + (close ? 'Z' : '');

  const coords = geom.coordinates;
  if (!coords || !coords.length) return;
  let node;
  if (geom.type === 'Point') {
    const [cx, cy] = local(coords);
    node = createSvg('circle', { cx, cy, r: 1.1, fill: style.stroke });
  } else {
    const isPoly = geom.type === 'Polygon' || geom.type === 'MultiPolygon';
    const polys = geom.type === 'Polygon' ? [coords] : geom.type === 'MultiPolygon' ? coords : null;
    const lines = geom.type === 'LineString' ? [coords] : coords;
    const d = polys
      ? polys.flatMap((rings) => rings.map((r) => ringPath(r, true))).join('')
      : lines.map((l) => ringPath(l, false)).join('');
    node = createSvg('path', {
      d,
      fill: isPoly ? (style.fill || 'none') : 'none',
      stroke: style.stroke,
      'stroke-width': style.width || 1.4,
      'stroke-dasharray': style.dash || 'none',
      'vector-effect': 'non-scaling-stroke',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'fill-rule': 'evenodd',
    });
  }
  if (tooltipText) {
    node.style.cursor = 'pointer';
    node.addEventListener('mouseenter', () => { $('cmp-tooltip').textContent = tooltipText; });
  }
  parent.append(node);
}

function fitComparisonMap() {
  const mp = currentTask?.map_preview;
  const svg = $('cmp-map');
  if (!mp || !svg.clientHeight) return;
  const aspect = svg.clientWidth / svg.clientHeight;
  const half = (mp.radius_m * 1.12) / cmpZoom;
  const hw = half * Math.max(1, aspect);
  const hh = half * Math.max(1, 1 / aspect);
  svg.setAttribute('viewBox', `${-hw} ${-hh} ${hw * 2} ${hh * 2}`);
}

function renderComparisonMap(mp) {
  $('map-card').hidden = false;
  $('cmp-map-title').textContent = `前后对照平面图 · ${mp.focus_tag} (${mp.crs} · 半径 ${mp.radius_m} m)`;
  const svg = $('cmp-map');
  svg.replaceChildren();
  const center = mp.center;
  const showA = $('toggle-rev-a').checked;
  const showB = $('toggle-rev-b').checked;

  // Clip circle outline
  svg.append(createSvg('circle', {
    cx: 0, cy: 0, r: mp.radius_m, fill: '#14221a66', stroke: '#7c948166',
    'stroke-dasharray': '4 5', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke',
  }));

  const bgStyles = {
    boundary: { stroke: '#a9af77', fill: '#33433844', width: 1.2, dash: '5 4' },
    roads: { stroke: '#b89464', fill: '#574c3e55', width: 1.0 },
    slope: { stroke: '#d99b7c', width: 1.8, dash: '6 3' },
    drainage: { stroke: '#9b9fc7', width: 1.4, dash: '4 4' },
    water: { stroke: '#60b6be', width: 1.5 },
    slurry: { stroke: '#e08c5c', width: 1.6 },
    power: { stroke: '#e5c158', width: 1.4 },
  };
  for (const [lk, geoms] of Object.entries(mp.background || {})) {
    const st = bgStyles[lk] || { stroke: '#8ea396', width: 1 };
    for (const g of geoms) paintGeo(g, center, st, svg);
  }
  for (const g of mp.unchanged || []) {
    paintGeo(g, center, { stroke: '#8ea396', fill: '#4b5e5455', width: 1 }, svg);
  }

  // Highlighted review utilities
  for (const u of mp.utilities || []) {
    const isViol = u.compliance_status === 'violation';
    const st = { stroke: isViol ? '#f87171' : '#38bdf8', width: isViol ? 3.0 : 2.2 };
    const vTxt = u.vertical_status === 'vertical_conflict'
      ? ` | 竖向冲突(${u.vertical_clearance_m}m)`
      : u.vertical_status === 'vertical_ok'
        ? ` | 竖向满足(+${u.vertical_clearance_m}m)`
        : '';
    const tip = `${u.utility_id} ${u.utility_name} [${u.layer}] · 净距 ${u.distance_rev_a_m}m → ${u.distance_rev_b_m}m · ${u.rule_code} · ${u.elevation_note}${vTxt}`;
    paintGeo(u.geometry, center, st, svg, tip);
  }

  // Moved assets (Rev A amber dashed -> Rev B red solid + arrow)
  for (const m of mp.moved || []) {
    const tip = `${m.tag} (${m.name}) · 平面位移 Δ=${m.displacement_m}m · 匹配: ${m.match_method} · Rev B GUID: ${m.rev_b_guid}`;
    if (showA && m.footprint_a) {
      paintGeo(m.footprint_a, center, { stroke: '#f59e0b', fill: '#f59e0b44', width: 2.0, dash: '5 3' }, svg, `${tip} [Rev A 旧版]`);
    }
    if (showB && m.footprint_b) {
      paintGeo(m.footprint_b, center, { stroke: '#ef4444', fill: '#ef444455', width: 2.4 }, svg, `${tip} [Rev B 新版]`);
    }
    if (showA && showB && m.centroid_a && m.centroid_b) {
      const x1 = m.centroid_a[0] - center[0], y1 = center[1] - m.centroid_a[1];
      const x2 = m.centroid_b[0] - center[0], y2 = center[1] - m.centroid_b[1];
      svg.append(createSvg('line', {
        x1, y1, x2, y2, stroke: '#fecaca', 'stroke-width': 2.2, 'vector-effect': 'non-scaling-stroke',
      }));
      const lbl = createSvg('text', {
        x: x2 + 2.5, y: y2 - 2.5, fill: '#fff1f2', stroke: '#19221d', 'stroke-width': 2.4,
        'paint-order': 'stroke', 'font-size': mp.radius_m / 30, 'font-family': 'Consolas, monospace', 'font-weight': '700',
      });
      lbl.textContent = `${m.tag} Δ=${m.displacement_m}m`;
      svg.append(lbl);
    }
  }
  fitComparisonMap();
}

async function refreshConfig() {
  const cfg = await api('/api/agent/config');
  const llm = cfg.llm;
  const badge = $('llm-badge');
  badge.textContent = llm.is_real_llm
    ? `LLM: ${llm.provider} / ${llm.model}`
    : 'Demo Tool Planner (configure LLM_PROVIDER for Ollama/Cloud)';
  badge.className = llm.is_real_llm ? 'badge ok' : 'badge warn';

  const select = $('scenario');
  if (!select.options.length) {
    for (const s of cfg.scenarios) {
      scenarioMap[s.id] = s;
      select.append(new Option(s.label, s.id));
    }
  }
  if (!$('instruction').value.trim()) {
    $('instruction').value = cfg.default_prompt;
  }
  if (!cfg.allow_upload) {
    $('tab-upload').disabled = true;
    $('tab-upload').title = '公开演示模式已禁用上传';
  }
  renderRecent(cfg.recent_tasks);
}

async function sendReply(payload) {
  if (!currentTask || busy) return;
  showError('');
  setBusy(true);
  try {
    const updated = await api(`/api/agent/tasks/${currentTask.task_id}/reply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    $('reply-input').value = '';
    renderTask(updated);
    refreshConfig();
  } catch (err) {
    showError(err.message);
  } finally {
    setBusy(false);
  }
}

$('tab-demo').addEventListener('click', () => setInputMode('demo'));
$('tab-upload').addEventListener('click', () => setInputMode('upload'));
$('scenario').addEventListener('change', () => {
  const s = scenarioMap[$('scenario').value];
  if (s?.default_prompt) $('instruction').value = s.default_prompt;
});
$('toggle-rev-a').addEventListener('change', () => { if (currentTask?.map_preview) renderComparisonMap(currentTask.map_preview); });
$('toggle-rev-b').addEventListener('change', () => { if (currentTask?.map_preview) renderComparisonMap(currentTask.map_preview); });
$('cmp-zoom-in').addEventListener('click', () => { cmpZoom = Math.min(4, cmpZoom * 1.3); fitComparisonMap(); });
$('cmp-zoom-out').addEventListener('click', () => { cmpZoom = Math.max(0.6, cmpZoom / 1.3); fitComparisonMap(); });
$('cmp-zoom-reset').addEventListener('click', () => { cmpZoom = 1; fitComparisonMap(); });
new ResizeObserver(fitComparisonMap).observe($('cmp-map'));

$('agent-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (busy) return;
  showError('');
  setBusy(true);
  try {
    let task;
    if (inputMode === 'upload') {
      const fd = new FormData();
      fd.append('instruction', $('instruction').value.trim());
      if ($('file-rev-a').files[0]) fd.append('rev_a', $('file-rev-a').files[0]);
      if ($('file-rev-b').files[0]) fd.append('rev_b', $('file-rev-b').files[0]);
      if ($('file-gis').files[0]) fd.append('gis', $('file-gis').files[0]);
      const ocrs = $('override-crs').value.trim();
      if (ocrs) {
        fd.append('override_crs', ocrs);
        if ($('override-e').value) fd.append('override_eastings', $('override-e').value);
        if ($('override-n').value) fd.append('override_northings', $('override-n').value);
      }
      task = await api('/api/agent/tasks', { method: 'POST', body: fd });
    } else {
      task = await api('/api/agent/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scenario: $('scenario').value,
          instruction: $('instruction').value.trim(),
        }),
      });
    }
    renderTask(task);
    refreshConfig();
  } catch (err) {
    showError(err.message);
  } finally {
    setBusy(false);
  }
});

$('reply-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const reply = $('reply-input').value.trim();
  if (reply) sendReply({ reply });
});

refreshConfig();
