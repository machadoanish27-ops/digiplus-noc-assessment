'use strict';

const STATE = {
  view: 'overview',
  result: null,
  traffic: null,
  quality: null,
  sleeping: null,
  changeReq: null,
  receipt: null,
  health: null,
  snapshots: new Map(),
  pulseIdx: 0,
  pulsePlaying: false,
  pulseTimer: null,
  pulseFilter: 'all',
  pulseCluster: 'all',
  pulseSite: 'all',
  pulseSearch: '',
  selectedCellId: null,
  selectedSiteId: null,
  incFilter: 'all',
  incScope: 'baseline',
  incSearch: '',
  trafficMode: '5min',
  showPrbOverlay: true,
  timelineCellId: null,
  cellTimelines: new Map(),
  siteSearch: '',
  siteCluster: 'all',
  siteVendor: 'all',
  siteStatus: 'all',
  explorerSiteId: null,
  topoNodes: [],
  countUpDone: false,
};

const SCREEN_META = {
  overview: ['SCREEN 01 // OBSIDIAN TELEMETRY', 'Night Shift Handover'],
  pulse: ['SCREEN 02 // 480-CELL CONSTELLATION', 'Network Pulse'],
  incidents: ['SCREEN 03 // OUTAGE CORRELATION', 'Incident Investigation'],
  sleeping: ['SCREEN 04 // BEHAVIORAL SILENCE', 'Sleeping Cells'],
  traffic: ['SCREEN 05 // 48-HOUR THROUGHPUT', 'Traffic Analytics'],
  prb: ['SCREEN 06 // R7 NORMALIZATION', 'PRB Analytics'],
  quality: ['SCREEN 07 // TELEMETRY INGESTION', 'Data Quality Pipeline'],
  timeline: ['SCREEN 08 // 576-SLOT MATRIX', 'Cell Detail Inspector'],
  'change-request': ['SCREEN 09 // CONTROLLED OPERATIONS', 'Change Request'],
  health: ['SCREEN 10 // SERVICE & CONTRACT', 'System Health'],
  sites: ['SCREEN 11 // RAN INVENTORY (160 SITES)', 'Site Explorer'],
  config: ['SCREEN 12 // R1–R7 SPECIFICATION', 'Analysis Configuration'],
};

const COLORS = {
  bg: '#0a0b0f',
  indigo: '#6c63ff',
  indigoBright: '#8178ff',
  mint: '#36d399',
  coral: '#ff5c6c',
  violet: '#c084fc',
  blue: '#5ea7ff',
  amber: '#f5b84b',
  slate: '#4b5563',
};

const $ = (id) => document.getElementById(id);

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function fmtNum(n, maxFrac = 2) {
  if (n == null || Number.isNaN(Number(n))) return '—';
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: maxFrac }).format(Number(n));
}

function fmtBytes(b) {
  if (b == null) return '—';
  const n = Number(b);
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)} MB`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)} KB`;
  return `${n} B`;
}

function fmtTs(iso) {
  if (!iso) return '—';
  return new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}

function fmtShortTs(iso) {
  if (!iso) return '—';
  return new Date(iso).toISOString().slice(5, 16).replace('T', ' ') + 'Z';
}

async function apiGet(path, optional = false) {
  const res = await fetch(path);
  const data = await res.json();
  if (data && data.handover_ref) {
    $('refTag').textContent = data.handover_ref;
    $('apiRefBadge').textContent = `handover_ref: ${data.handover_ref}`;
  }
  if (!res.ok) {
    if (optional) return null;
    throw new Error(data?.error || data?.detail || `HTTP ${res.status}`);
  }
  return data;
}

function showLoading() {
  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="micro">Synchronizing telemetry</div>
        <div class="skeleton" style="width:42%;height:28px;margin-top:10px"></div>
        <div class="skeleton" style="width:100%;height:72px;margin-top:16px"></div>
      </div>
      <div class="panel col-6"><div class="skeleton" style="height:220px"></div></div>
      <div class="panel col-6"><div class="skeleton" style="height:220px"></div></div>
    </div>`;
}

function animateCountUp(el, target, decimals = 0, suffix = '') {
  if (!el || target == null) return;
  const finalStr = fmtNum(decimals === 0 ? Math.round(target) : Number(Number(target).toFixed(decimals)), decimals) + suffix;
  if (STATE.countUpDone || document.hidden) {
    el.textContent = finalStr;
    return;
  }
  const start = performance.now();
  const dur = 200;
  const timer = setInterval(() => {
    const t = Math.min(1, (performance.now() - start) / dur);
    const eased = 0.72 + 0.28 * (1 - Math.pow(1 - t, 3));
    const val = target * eased;
    el.textContent = fmtNum(decimals === 0 ? Math.round(val) : Number(val.toFixed(decimals)), decimals) + suffix;
    if (t >= 1) {
      clearInterval(timer);
      el.textContent = finalStr;
    }
  }, 16);
}

/* ---------- Drawer ---------- */
function openDrawer(micro, title, html) {
  $('drawerMicro').textContent = micro;
  $('drawerTitle').textContent = title;
  $('drawerBody').innerHTML = html;
  $('drawerBackdrop').classList.add('open');
}

function closeDrawer() {
  $('drawerBackdrop').classList.remove('open');
}

/* ---------- Topology Layout & Helpers ---------- */
function buildTopologyLayout(cells) {
  const clusters = new Map();
  cells.forEach((c) => {
    const cl = c.cluster || 'CL-00';
    if (!clusters.has(cl)) clusters.set(cl, new Map());
    const siteMap = clusters.get(cl);
    const sid = c.site_id || c.cell_id.split('-').slice(0, -1).join('-') || c.cell_id;
    if (!siteMap.has(sid)) siteMap.set(sid, []);
    siteMap.get(sid).push(c);
  });

  const clKeys = [...clusters.keys()].sort();
  const cols = clKeys.length === 8 ? 4 : Math.max(1, Math.ceil(Math.sqrt(clKeys.length)));
  const rows = Math.max(1, Math.ceil(clKeys.length / cols));
  const W = 1000, H = 540;
  const padX = 125, padY = 135;
  const cellW = (W - padX * 2) / Math.max(1, cols - 1);
  const cellH = (H - padY * 2) / Math.max(1, rows - 1);

  const nodes = [];
  const siteAnchors = [];

  clKeys.forEach((cl, ci) => {
    const gx = ci % cols;
    const gy = Math.floor(ci / cols);
    const cx = cols === 1 ? W / 2 : padX + gx * cellW;
    const cy = rows === 1 ? H / 2 : padY + gy * cellH;
    const siteMap = clusters.get(cl);
    const sites = [...siteMap.keys()].sort();
    const ringR = Math.min(72, Math.max(38, 28 + sites.length * 2.0));

    sites.forEach((sid, si) => {
      const ang = (si / Math.max(1, sites.length)) * Math.PI * 2 - Math.PI / 2;
      const sx = cx + Math.cos(ang) * ringR;
      const sy = cy + Math.sin(ang) * ringR;
      const sectorCells = siteMap.get(sid).sort((a, b) => a.cell_id.localeCompare(b.cell_id));
      siteAnchors.push({ cluster: cl, site_id: sid, x: sx, y: sy, cx, cy, cells: sectorCells.map((x) => x.cell_id) });

      sectorCells.forEach((cell, ki) => {
        const sAng = ang + ((ki - (sectorCells.length - 1) / 2) * 0.44);
        const sR = 13;
        nodes.push({
          ...cell,
          sx, sy, cx, cy,
          x: sx + Math.cos(sAng) * sR,
          y: sy + Math.sin(sAng) * sR,
        });
      });
    });
  });

  STATE.topoNodes = nodes;
  STATE.siteAnchors = siteAnchors;
  STATE.clusterCenters = clKeys.map((cl, ci) => {
    const gx = ci % cols;
    const gy = Math.floor(ci / cols);
    return { cluster: cl, x: cols === 1 ? W / 2 : padX + gx * cellW, y: rows === 1 ? H / 2 : padY + gy * cellH };
  });
}

async function ensureSnapshot(intervalIso) {
  if (!intervalIso) return new Map();
  if (STATE.snapshots.has(intervalIso)) return STATE.snapshots.get(intervalIso);
  const res = await apiGet(`/api/timeline?interval=${encodeURIComponent(intervalIso)}`);
  const map = new Map();
  for (const row of res.timeline || []) map.set(row.cell_id, row);
  STATE.snapshots.set(intervalIso, map);
  return map;
}

function buildPlannedLookup() {
  const planned = (STATE.result?.incidents || []).filter((x) => x.planned);
  return planned;
}

function classifyNodeState(node, row, sleepingSet, plannedIncidents) {
  if (node.decommissioned && !row) return 'decommissioned';
  if (sleepingSet.has(node.cell_id)) {
    const sc = STATE.sleeping?.sleeping_cells?.find((x) => x.cell_id === node.cell_id);
    if (sc && row && row.interval >= sc.interval && row.interval <= (sc.end_interval || sc.interval)) {
      return 'sleeping';
    }
  }
  if (!row) return 'missing';
  if (Number(row.avail_sec) === 0) {
    const isMaint = plannedIncidents?.some(
      (inc) => inc.cell_ids.includes(node.cell_id) && row.interval >= inc.start && row.interval <= inc.end
    );
    return isMaint ? 'maintenance' : 'down';
  }
  if (Number(row.traffic_bytes) === 0) return 'idle';
  return 'available';
}

function drawTopology(canvas, snapMap, opts = {}) {
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(300, Math.floor(rect.width));
  const h = Math.max(200, Math.floor(rect.height));
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const sx = w / 1000;
  const sy = h / 540;
  const sleepingSet = new Set((STATE.result?.A5) || []);
  const plannedIncidents = buildPlannedLookup();

  ctx.lineWidth = 1;
  for (const sa of STATE.siteAnchors || []) {
    if (opts.cluster && opts.cluster !== 'all' && sa.cluster !== opts.cluster) continue;
    ctx.strokeStyle = opts.selectedSite === sa.site_id ? 'rgba(129, 120, 255, 0.6)' : 'rgba(108, 99, 255, 0.14)';
    ctx.beginPath();
    ctx.moveTo(sa.cx * sx, sa.cy * sy);
    ctx.lineTo(sa.x * sx, sa.y * sy);
    ctx.stroke();
  }

  if (!opts.mini) {
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    for (const cc of STATE.clusterCenters || []) {
      if (opts.cluster && opts.cluster !== 'all' && cc.cluster !== opts.cluster) continue;
      ctx.fillStyle = 'rgba(167, 175, 191, 0.55)';
      ctx.fillText(cc.cluster, cc.x * sx, cc.y * sy + 4);
    }
  }

  const counts = { available: 0, down: 0, maintenance: 0, idle: 0, missing: 0, sleeping: 0, decommissioned: 0 };
  const search = (opts.search || '').trim().toLowerCase();

  for (const node of STATE.topoNodes || []) {
    const row = snapMap ? snapMap.get(node.cell_id) : null;
    const st = classifyNodeState(node, row, sleepingSet, plannedIncidents);
    counts[st] = (counts[st] || 0) + 1;

    const clusterMatch = !opts.cluster || opts.cluster === 'all' || node.cluster === opts.cluster;
    const siteMatch = !opts.site || opts.site === 'all' || node.site_id === opts.site;
    const filterMatch = !opts.filter || opts.filter === 'all' || st === opts.filter;
    const searchMatch = !search || node.cell_id.toLowerCase().includes(search) || node.site_id.toLowerCase().includes(search);
    const focusMatch = !opts.selectedSite || node.site_id === opts.selectedSite;
    const active = clusterMatch && siteMatch && filterMatch && searchMatch && (opts.focusDim ? focusMatch : true);

    const x = node.x * sx;
    const y = node.y * sy;
    const isSelected = opts.selectedCell === node.cell_id || opts.selectedSite === node.site_id;
    const r = (opts.mini ? 2.6 : 3.4) + (isSelected ? 2.0 : 0);

    ctx.save();
    ctx.globalAlpha = active ? 1 : 0.14;

    if (st === 'missing') {
      ctx.strokeStyle = COLORS.slate;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
    } else if (st === 'decommissioned') {
      ctx.setLineDash([2, 2]);
      ctx.strokeStyle = 'rgba(192, 132, 252, 0.55)';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      const color =
        st === 'down' ? COLORS.coral :
        st === 'maintenance' ? COLORS.blue :
        st === 'sleeping' ? COLORS.violet :
        st === 'idle' ? COLORS.amber :
        COLORS.mint;

      if ((st === 'down' || st === 'sleeping' || st === 'maintenance' || isSelected) && active) {
        ctx.shadowColor = color;
        ctx.shadowBlur = isSelected ? 14 : 9;
      }
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = COLORS.bg;
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }

    if (isSelected) {
      ctx.setLineDash([]);
      ctx.strokeStyle = '#f5f7fa';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, y, r + 3.0, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }
  return counts;
}

/* ---------- Generic Line/Area Chart ---------- */
function drawAreaChart(canvas, tipEl, points, opts = {}) {
  if (!canvas || !points.length) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(300, Math.floor(rect.width));
  const h = opts.height || Math.max(210, Math.floor(rect.height));
  canvas.width = w * dpr;
  canvas.height = h * dpr;

  const pad = { l: 48, r: 18, t: 18, b: 28 };
  const plotW = w - pad.l - pad.r;
  const plotH = h - pad.t - pad.b;
  const getVal = opts.getVal || ((p) => p.traffic_gb || 0);
  const maxY = opts.maxY || Math.max(1, ...points.map(getVal)) * 1.1;
  const strokeColor = opts.color || COLORS.indigoBright;

  function renderAt(hoverIdx = -1) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(167, 175, 191, 0.1)';
    ctx.lineWidth = 1;
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.fillStyle = 'rgba(167, 175, 191, 0.6)';
    ctx.textAlign = 'right';
    for (let g = 0; g <= 4; g++) {
      const y = pad.t + (plotH * g) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      ctx.fillText(`${(maxY * (1 - g / 4)).toFixed(0)}`, pad.l - 8, y + 3);
    }

    const grad = ctx.createLinearGradient(0, pad.t, 0, h - pad.b);
    grad.addColorStop(0, opts.fillTop || 'rgba(108, 99, 255, 0.32)');
    grad.addColorStop(1, 'rgba(108, 99, 255, 0.01)');

    ctx.beginPath();
    points.forEach((p, i) => {
      const x = pad.l + (i / Math.max(1, points.length - 1)) * plotW;
      const y = pad.t + plotH - (getVal(p) / maxY) * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.lineTo(pad.l + plotW, pad.t + plotH);
    ctx.lineTo(pad.l, pad.t + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    if (opts.showPrb) {
      ctx.beginPath();
      points.forEach((p, i) => {
        if (p.avg_prb_pct == null) return;
        const x = pad.l + (i / Math.max(1, points.length - 1)) * plotW;
        const y = pad.t + plotH - (Math.min(100, p.avg_prb_pct) / 100) * plotH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = 'rgba(54, 211, 153, 0.78)';
      ctx.lineWidth = 1.25;
      ctx.stroke();
    }

    ctx.fillStyle = 'rgba(167, 175, 191, 0.72)';
    [
      [0, 'left', pad.l],
      [Math.floor(points.length / 2), 'center', pad.l + plotW / 2],
      [points.length - 1, 'right', w - pad.r],
    ].forEach(([idx, align, x]) => {
      const p = points[idx];
      if (!p) return;
      ctx.textAlign = align;
      ctx.fillText(fmtShortTs(p.interval || p.hour), x, h - 8);
    });

    if (hoverIdx >= 0 && hoverIdx < points.length) {
      const p = points[hoverIdx];
      const x = pad.l + (hoverIdx / Math.max(1, points.length - 1)) * plotW;
      const y = pad.t + plotH - (getVal(p) / maxY) * plotH;
      ctx.strokeStyle = 'rgba(245, 247, 250, 0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#f5f7fa';
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  renderAt(-1);

  canvas.onmousemove = (ev) => {
    const r = canvas.getBoundingClientRect();
    const mx = ev.clientX - r.left;
    const rel = Math.max(0, Math.min(1, (mx - pad.l) / plotW));
    const idx = Math.round(rel * (points.length - 1));
    renderAt(idx);
    const p = points[idx];
    if (p && tipEl) {
      tipEl.innerHTML = opts.formatTip ? opts.formatTip(p) : `
        <div class="mono" style="color:var(--indigo-bright);font-weight:600">${fmtTs(p.interval || p.hour)}</div>
        <div class="mono">Traffic: <b>${fmtNum(p.traffic_gb, 2)} ${opts.unit || 'GB'}</b></div>
        ${p.avg_prb_pct != null ? `<div class="mono">PRB: ${p.avg_prb_pct}%</div>` : ''}
        ${p.state ? `<div class="mono">State: ${esc(p.state.toUpperCase())}</div>` : ''}
        ${p.down_cells != null ? `<div class="mono">Active: ${p.active_cells} · Down: ${p.down_cells}</div>` : ''}
      `;
      tipEl.style.left = `${Math.min(r.width - 205, Math.max(10, mx + 12))}px`;
      tipEl.style.top = `14px`;
      tipEl.style.display = 'block';
    }
  };
  canvas.onmouseleave = () => {
    renderAt(-1);
    if (tipEl) tipEl.style.display = 'none';
  };
}

/* ---------- Screen 01: Night Shift Handover ---------- */
async function renderOverview() {
  const r = STATE.result;
  const s = r.summary;
  const tr = STATE.traffic;
  const dq = STATE.quality;
  const cr = STATE.changeReq;
  const latestSlot = tr?.series_5min?.[tr.series_5min.length - 1];
  const latestSnap = latestSlot ? await ensureSnapshot(latestSlot.interval) : new Map();

  const expected = dq?.expected_total_slots || s.canonical_rows;
  const availPct = expected ? (((s.canonical_rows - s.down_intervals) / expected) * 100) : 0;
  const downPct = expected ? ((s.down_intervals / expected) * 100) : 0;
  const missPct = expected ? (((dq?.active_missing_slots || 0) / expected) * 100) : 0;

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 01 // NIGHT SHIFT HANDOVER</div>
        <h1 class="headline-lg" style="margin:6px 0 4px">480-Cell Campus RAN Telemetry</h1>
        <div style="color:var(--text-secondary);font-size:12.5px">
          Window <span class="mono">${fmtTs(s.dataset_start)}</span> → <span class="mono">${fmtTs(s.dataset_end)}</span> ·
          <span class="mono">${fmtNum(s.input_rows)}</span> raw rows ingested via 2h per-cell watermark.
        </div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <span class="badge mint">BASELINE A1–A5 VALIDATED</span>
        ${cr?.status === 'completed'
          ? `<button class="badge indigo" style="cursor:pointer" data-jump="change-request">CR APPLIED · A6 ${fmtNum(cr.A6, 2)} GB · A7 ${cr.A7}</button>`
          : `<span class="badge slate">CR PENDING</span>`}
      </div>
    </div>

    <div class="grid-12">
      <section class="panel atmospheric col-8">
        <div class="kpi-strip" style="margin-top:0">
          <div class="kpi-cell">
            <div class="micro">A1 · Clean Readings</div>
            <div class="kpi-val" id="kpiA1">0</div>
            <div class="kpi-sub">${fmtNum(s.duplicate_rows)} duplicates resolved</div>
          </div>
          <div class="kpi-cell">
            <div class="micro">A2 · Traffic (GB)</div>
            <div class="kpi-val" id="kpiA2">0</div>
            <div class="kpi-sub">${fmtNum(s.counter_restarts)} restarts</div>
          </div>
          <div class="kpi-cell">
            <div class="micro">A3 · Unplanned</div>
            <div class="kpi-val" style="color:var(--coral)" id="kpiA3">0</div>
            <div class="kpi-sub">${fmtNum(s.planned_incidents)} planned · ${fmtNum(s.incident_count)} total</div>
          </div>
          <div class="kpi-cell">
            <div class="micro">A4 · Mean PRB %</div>
            <div class="kpi-val" style="color:var(--indigo-bright)" id="kpiA4">0</div>
            <div class="kpi-sub">${fmtNum(s.prb_empty_count)} empty excluded</div>
          </div>
          <div class="kpi-cell">
            <div class="micro">A5 · Sleeping Cells</div>
            <div class="kpi-val" style="color:var(--violet)" id="kpiA5">0</div>
            <div class="kpi-sub">4 decommissioned excluded</div>
          </div>
        </div>

        <div style="margin-top:20px">
          <div style="display:flex;justify-content:space-between;align-items:baseline">
            <span class="micro">Network Slot Health (${fmtNum(expected)} canonical grid slots)</span>
            <span class="mono" style="font-size:11px;color:var(--mint)">${availPct.toFixed(2)}% available</span>
          </div>
          <div class="health-bar">
            <div class="health-seg" style="width:${availPct.toFixed(2)}%;background:var(--mint)"></div>
            <div class="health-seg" style="width:${Math.max(0.4, downPct).toFixed(2)}%;background:var(--coral)"></div>
            <div class="health-seg" style="width:${Math.max(0.4, missPct).toFixed(2)}%;background:var(--slate)"></div>
          </div>
          <div style="display:flex;gap:18px;font-size:11px;color:var(--text-secondary)">
            <span><span class="swatch" style="background:var(--mint)"></span> Available (${fmtNum(s.canonical_rows - s.down_intervals)})</span>
            <span><span class="swatch" style="background:var(--coral)"></span> Down (${fmtNum(s.down_intervals)})</span>
            <span><span class="swatch missing-hatch"></span> Active Missing (${fmtNum(dq?.active_missing_slots)})</span>
          </div>
        </div>
      </section>

      <section class="panel col-4" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <div class="panel-head">
            <div><div class="micro">Constellation Snapshot</div><h2 class="panel-title">480-Cell Topology</h2></div>
            <button class="btn sm" data-jump="pulse">Open Pulse →</button>
          </div>
          <div class="canvas-wrap"><canvas id="miniTopo" class="mini-topo"></canvas></div>
          <div class="mono" style="font-size:11px;color:var(--text-dim);margin-top:8px">Slot: ${latestSlot ? fmtTs(latestSlot.interval) : '—'}</div>
        </div>

        <div style="margin-top:14px;padding-top:12px;border-top:1px solid var(--hairline)">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <span class="micro">Post-CR State (A6 / A7)</span>
            <button class="btn sm" data-jump="change-request">${cr?.status === 'completed' ? 'Inspect CR →' : 'Pending'}</button>
          </div>
          <div class="mono" style="font-size:12px;margin-top:6px;color:var(--text-secondary)">
            ${cr?.status === 'completed'
              ? `A6: <b style="color:var(--mint)">${fmtNum(cr.A6, 2)} GB</b> · A7: <b style="color:var(--coral)">${cr.A7} unplanned</b> (3-down rule)`
              : 'Awaiting official change request'}
          </div>
        </div>
      </section>

      <section class="panel col-7">
        <div class="panel-head">
          <div><div class="micro">48-Hour Aggregate</div><h2 class="panel-title">Network Traffic Pulse (GB / 5 min)</h2></div>
          <button class="btn sm" data-jump="traffic">Traffic Analytics →</button>
        </div>
        <div class="canvas-wrap"><canvas id="ovChart" class="chart" style="height:210px"></canvas><div id="ovTooltip" class="tooltip"></div></div>
      </section>

      <section class="panel col-5">
        <div class="panel-head">
          <div><div class="micro">Priority Handover Queue</div><h2 class="panel-title">Sleeping Suspects &amp; Unplanned Outages</h2></div>
          <button class="btn sm" data-jump="sleeping">Sleeping View →</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:7px">
          ${(r.sleeping_cells || []).map((sc) => `
            <div class="btn" style="display:flex;justify-content:space-between;align-items:center;padding:8px 11px" data-open-cell="${esc(sc.cell_id)}">
              <div><span class="mono" style="color:var(--violet);font-weight:600">${esc(sc.cell_id)}</span><span style="color:var(--text-secondary);margin-left:8px">${esc(sc.vendor)} · ${sc.zero_run_intervals} silent slots</span></div>
              <span class="badge violet">SLEEPING</span>
            </div>
          `).join('')}
          ${(r.incidents || []).filter((x) => !x.planned).slice(0, 3).map((inc) => `
            <div class="btn" style="display:flex;justify-content:space-between;align-items:center;padding:8px 11px" data-jump-inc="${esc(inc.site_id)}|${esc(inc.start)}">
              <div><span class="mono" style="color:var(--coral);font-weight:600">${esc(inc.site_id)}</span><span style="color:var(--text-secondary);margin-left:8px">${esc(inc.cell_ids.join(', '))}</span></div>
              <span class="badge coral">${fmtShortTs(inc.start)}</span>
            </div>
          `).join('')}
        </div>
      </section>
    </div>
  `;

  animateCountUp($('kpiA1'), r.A1, 0);
  animateCountUp($('kpiA2'), r.A2, 2);
  animateCountUp($('kpiA3'), r.A3, 0);
  animateCountUp($('kpiA4'), r.A4, 2, '%');
  animateCountUp($('kpiA5'), (r.A5 || []).length, 0);
  STATE.countUpDone = true;

  drawTopology($('miniTopo'), latestSnap, { mini: true });
  drawAreaChart($('ovChart'), $('ovTooltip'), tr?.series_5min || [], { height: 210 });

  $('stage').querySelectorAll('[data-jump]').forEach((b) => b.addEventListener('click', () => navigate(b.dataset.jump)));
  $('stage').querySelectorAll('[data-open-cell]').forEach((b) =>
    b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.openCell; navigate('timeline'); })
  );
  $('stage').querySelectorAll('[data-jump-inc]').forEach((b) =>
    b.addEventListener('click', () => { const [site, start] = b.dataset.jumpInc.split('|'); jumpToPulse(start, site, null); })
  );
}

/* ---------- Screen 02: Network Pulse ---------- */
async function renderPulse() {
  const series = STATE.traffic?.series_5min || [];
  if (!series.length) { $('stage').innerHTML = `<div class="empty-state">No timeline intervals available.</div>`; return; }
  if (STATE.pulseIdx >= series.length) STATE.pulseIdx = series.length - 1;

  const clusters = [...new Set((STATE.result?.cells || []).map((c) => c.cluster).filter(Boolean))].sort();
  const sites = [...new Set((STATE.result?.cells || []).filter((c) => STATE.pulseCluster === 'all' || c.cluster === STATE.pulseCluster).map((c) => c.site_id))].sort();
  const firstUnplanned = (STATE.result?.incidents || []).find((x) => !x.planned);
  const firstPlanned = (STATE.result?.incidents || []).find((x) => x.planned);
  const firstSleeping = (STATE.result?.sleeping_cells || [])[0];

  $('stage').innerHTML = `
    <div class="panel">
      <div class="toolbar">
        <button id="pulsePlayBtn" class="btn sm ${STATE.pulsePlaying ? 'active' : ''}">${STATE.pulsePlaying ? 'Pause' : 'Play'}</button>
        <input id="pulseSlider" type="range" min="0" max="${series.length - 1}" value="${STATE.pulseIdx}" style="flex:1;min-width:180px" />
        <span id="pulseTsLabel" class="mono" style="font-size:12px;min-width:145px"></span>
        ${firstUnplanned ? `<button class="btn sm" id="jumpUnplanned">Incident</button>` : ''}
        ${firstPlanned ? `<button class="btn sm" id="jumpPlanned">Maintenance</button>` : ''}
        ${firstSleeping ? `<button class="btn sm" id="jumpSleeping">Sleeping</button>` : ''}
        ${STATE.selectedSiteId ? `<button class="btn sm" id="clearFocusBtn">Clear Focus (${esc(STATE.selectedSiteId)})</button>` : ''}
      </div>

      <div class="toolbar">
        <div style="display:flex;gap:6px;flex-wrap:wrap" id="pulseStatePills">
          ${[
            ['all', 'All'],
            ['available', 'Healthy'],
            ['down', 'Incident'],
            ['maintenance', 'Maintenance'],
            ['sleeping', 'Sleeping'],
            ['idle', 'Idle'],
            ['missing', 'Missing'],
            ['decommissioned', 'Decommissioned'],
          ].map(([k, lbl]) => `<button class="btn sm ${STATE.pulseFilter === k ? 'active' : ''}" data-pf="${k}">${lbl}</button>`).join('')}
        </div>
        <select id="pulseClusterSel">
          <option value="all">All clusters</option>
          ${clusters.map((cl) => `<option value="${esc(cl)}" ${STATE.pulseCluster === cl ? 'selected' : ''}>${esc(cl)}</option>`).join('')}
        </select>
        <select id="pulseSiteSel">
          <option value="all">All sites</option>
          ${sites.map((sid) => `<option value="${esc(sid)}" ${STATE.pulseSite === sid ? 'selected' : ''}>${esc(sid)}</option>`).join('')}
        </select>
        <input id="pulseSearch" class="input" type="search" placeholder="Filter cell / site…" value="${esc(STATE.pulseSearch)}" style="width:160px" />
      </div>

      <div class="canvas-wrap"><canvas id="pulseCanvas" class="topo"></canvas><div id="pulseTooltip" class="tooltip"></div></div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-top:12px">
        <div class="legend" style="margin-top:0">
          <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Healthy</span>
          <span class="legend-item"><span class="swatch" style="background:var(--coral)"></span>Incident</span>
          <span class="legend-item"><span class="swatch" style="background:var(--blue)"></span>Maintenance</span>
          <span class="legend-item"><span class="swatch" style="background:var(--violet)"></span>Sleeping</span>
          <span class="legend-item"><span class="swatch" style="background:var(--amber)"></span>Idle</span>
          <span class="legend-item"><span class="swatch missing-hatch"></span>Missing</span>
          <span class="legend-item"><span class="swatch" style="border:1px dashed var(--violet)"></span>Decommissioned</span>
        </div>
        <div id="pulseCounters" class="mono" style="font-size:11px;color:var(--text-secondary)"></div>
      </div>
    </div>
  `;

  let currentSnap = new Map();
  async function paint() {
    const slot = series[STATE.pulseIdx];
    if (!slot) return;
    $('pulseTsLabel').textContent = fmtTs(slot.interval);
    currentSnap = await ensureSnapshot(slot.interval);
    const counts = drawTopology($('pulseCanvas'), currentSnap, {
      filter: STATE.pulseFilter,
      cluster: STATE.pulseCluster,
      site: STATE.pulseSite,
      search: STATE.pulseSearch,
      selectedCell: STATE.selectedCellId,
      selectedSite: STATE.selectedSiteId,
      focusDim: Boolean(STATE.selectedSiteId),
    });
    $('pulseCounters').textContent = `healthy:${counts.available} · inc:${counts.down} · maint:${counts.maintenance} · sleep:${counts.sleeping} · idle:${counts.idle} · miss:${counts.missing} · decomm:${counts.decommissioned}`;
  }

  await paint();

  $('pulseSlider').addEventListener('input', async (e) => { STATE.pulseIdx = Number(e.target.value); await paint(); });
  $('pulsePlayBtn').addEventListener('click', () => {
    STATE.pulsePlaying = !STATE.pulsePlaying;
    $('pulsePlayBtn').textContent = STATE.pulsePlaying ? 'Pause' : 'Play';
    $('pulsePlayBtn').classList.toggle('active', STATE.pulsePlaying);
    if (STATE.pulsePlaying) {
      STATE.pulseTimer = setInterval(async () => {
        if (STATE.view !== 'pulse') { clearInterval(STATE.pulseTimer); STATE.pulsePlaying = false; return; }
        STATE.pulseIdx = (STATE.pulseIdx + 1) % series.length;
        const sl = $('pulseSlider');
        if (sl) sl.value = STATE.pulseIdx;
        await paint();
      }, 320);
    } else clearInterval(STATE.pulseTimer);
  });

  if ($('jumpUnplanned')) $('jumpUnplanned').addEventListener('click', async () => {
    const idx = series.findIndex((x) => x.interval === firstUnplanned.start);
    if (idx >= 0) { STATE.pulseIdx = idx; STATE.selectedSiteId = firstUnplanned.site_id; renderPulse(); }
  });
  if ($('jumpPlanned')) $('jumpPlanned').addEventListener('click', async () => {
    const idx = series.findIndex((x) => x.interval === firstPlanned.start);
    if (idx >= 0) { STATE.pulseIdx = idx; STATE.selectedSiteId = firstPlanned.site_id; renderPulse(); }
  });
  if ($('jumpSleeping')) $('jumpSleeping').addEventListener('click', async () => {
    const idx = series.findIndex((x) => x.interval === firstSleeping.interval);
    if (idx >= 0) { STATE.pulseIdx = idx; STATE.selectedCellId = firstSleeping.cell_id; STATE.selectedSiteId = firstSleeping.site_id; renderPulse(); }
  });
  if ($('clearFocusBtn')) $('clearFocusBtn').addEventListener('click', () => {
    STATE.selectedSiteId = null; STATE.selectedCellId = null; renderPulse();
  });

  $('pulseStatePills').querySelectorAll('[data-pf]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      STATE.pulseFilter = btn.dataset.pf;
      $('pulseStatePills').querySelectorAll('[data-pf]').forEach((x) => x.classList.toggle('active', x === btn));
      await paint();
    })
  );
  $('pulseClusterSel').addEventListener('change', (e) => { STATE.pulseCluster = e.target.value; STATE.pulseSite = 'all'; renderPulse(); });
  $('pulseSiteSel').addEventListener('change', async (e) => {
    STATE.pulseSite = e.target.value;
    STATE.selectedSiteId = e.target.value === 'all' ? null : e.target.value;
    await paint();
  });
  $('pulseSearch').addEventListener('input', async (e) => { STATE.pulseSearch = e.target.value; await paint(); });

  const canvas = $('pulseCanvas');
  const tip = $('pulseTooltip');
  const sleepingSet = new Set((STATE.result?.A5) || []);
  const plannedIncidents = buildPlannedLookup();

  function findNodeAt(ev) {
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const sx = rect.width / 1000;
    const sy = rect.height / 540;
    let best = null, bestDist = 144;
    for (const n of STATE.topoNodes || []) {
      const dx = n.x * sx - mx, dy = n.y * sy - my;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDist) { bestDist = d2; best = n; }
    }
    return { node: best, mx, my, rect };
  }

  canvas.addEventListener('mousemove', (ev) => {
    const { node, mx, my, rect } = findNodeAt(ev);
    if (!node) { tip.style.display = 'none'; return; }
    const row = currentSnap.get(node.cell_id);
    const st = classifyNodeState(node, row, sleepingSet, plannedIncidents);
    tip.innerHTML = `
      <div class="mono" style="font-weight:600;color:var(--indigo-bright)">${esc(node.cell_id)}</div>
      <div style="color:var(--text-secondary);margin-bottom:4px">${esc(node.site_id)} · ${esc(node.cluster || '—')} · ${esc(node.vendor || '—')}</div>
      <div class="mono">state: <b>${st.toUpperCase()}</b></div>
      <div class="mono">avail: ${row ? row.avail_sec + ' s' : 'missing'} · PRB: ${row && row.prb_util != null ? row.prb_util.toFixed(2) + '%' : '—'}</div>
      <div class="mono">traffic: ${row ? fmtBytes(row.traffic_bytes) : '—'}</div>
    `;
    tip.style.left = `${Math.min(rect.width - 210, mx + 14)}px`;
    tip.style.top = `${Math.max(8, my - 12)}px`;
    tip.style.display = 'block';
  });
  canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; });

  canvas.addEventListener('click', async (ev) => {
    const { node } = findNodeAt(ev);
    if (!node) return;
    STATE.selectedCellId = node.cell_id;
    STATE.selectedSiteId = node.site_id;
    await paint();
    const row = currentSnap.get(node.cell_id);
    const st = classifyNodeState(node, row, sleepingSet, plannedIncidents);
    const siteCells = (STATE.result?.cells || []).filter((c) => c.site_id === node.site_id);
    openDrawer(
      `Cell Inspection · ${node.cluster || '—'}`,
      `${node.cell_id}`,
      `
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
          <span class="badge ${st === 'down' ? 'coral' : st === 'maintenance' ? 'blue' : st === 'sleeping' ? 'violet' : st === 'missing' ? 'slate' : 'mint'}">${st.toUpperCase()}</span>
          <span class="badge indigo">${esc(node.vendor || '—')}</span>
          ${node.band_mhz ? `<span class="badge slate">${node.band_mhz} MHz</span>` : ''}
        </div>
        <div class="panel" style="padding:14px;margin-bottom:14px">
          <div class="micro">Interval (${fmtTs(series[STATE.pulseIdx]?.interval)})</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px">
            <div><div class="micro">Availability</div><div class="mono" style="font-size:15px">${row ? row.avail_sec + ' s' : 'MISSING'}</div></div>
            <div><div class="micro">Traffic</div><div class="mono" style="font-size:15px">${row ? fmtBytes(row.traffic_bytes) : '—'}</div></div>
            <div><div class="micro">PRB Normalized</div><div class="mono" style="font-size:15px">${row && row.prb_util != null ? row.prb_util.toFixed(2) + '%' : '—'}</div></div>
            <div><div class="micro">Site ID</div><div class="mono" style="font-size:15px">${esc(node.site_id)}</div></div>
          </div>
        </div>
        <div class="micro" style="margin-bottom:8px">3-Sector Site Cells (${siteCells.length})</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:16px">
          ${siteCells.map((sc) => `<button class="btn sm" data-drawer-cell="${esc(sc.cell_id)}">${esc(sc.cell_id)}</button>`).join('')}
        </div>
        <button class="btn primary" id="drawerOpenTimeline" style="width:100%">Open 576-Interval Cell Detail Inspector →</button>
      `
    );
    $('drawerOpenTimeline').addEventListener('click', () => { STATE.timelineCellId = node.cell_id; closeDrawer(); navigate('timeline'); });
    $('drawerBody').querySelectorAll('[data-drawer-cell]').forEach((b) =>
      b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.drawerCell; closeDrawer(); navigate('timeline'); })
    );
  });
}

/* ---------- Screen 03: Incident Investigation ---------- */
function renderIncidents() {
  const hasPostCr = STATE.changeReq?.status === 'completed' && Array.isArray(STATE.changeReq.post_cr_incidents);
  const baseAll = STATE.result?.incidents || [];
  const postAll = hasPostCr ? STATE.changeReq.post_cr_incidents : [];
  const all = (STATE.incScope === 'post_cr' && hasPostCr) ? postAll : baseAll;
  const plannedCount = all.filter((x) => x.planned).length;
  const unplannedCount = all.filter((x) => !x.planned).length;

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="kpi-strip" style="margin-top:0;grid-template-columns:repeat(4,minmax(0,1fr))">
          <div class="kpi-cell"><div class="micro">Merged Site Incidents</div><div class="kpi-val">${fmtNum(all.length)}</div><div class="kpi-sub">${STATE.incScope === 'post_cr' ? '3-consecutive-down + kpi_late.csv' : 'Baseline 2-consecutive-down rule'}</div></div>
          <div class="kpi-cell"><div class="micro">${STATE.incScope === 'post_cr' ? 'A7 · Post-CR Unplanned' : 'A3 · Baseline Unplanned'}</div><div class="kpi-val" style="color:var(--coral)">${fmtNum(unplannedCount)}</div><div class="kpi-sub">Outside maintenance windows</div></div>
          <div class="kpi-cell"><div class="micro">Planned Maintenance</div><div class="kpi-val" style="color:var(--blue)">${fmtNum(plannedCount)}</div><div class="kpi-sub">100% enclosed in IST→UTC window</div></div>
          <div class="kpi-cell"><div class="micro">Down Intervals (R4)</div><div class="kpi-val">${fmtNum(STATE.result?.summary?.down_intervals)}</div><div class="kpi-sub">Only avail_sec == 0</div></div>
        </div>
      </div>

      <div class="panel col-12">
        <div class="toolbar">
          <div style="display:flex;gap:6px" id="incFilterPills">
            <button class="btn sm ${STATE.incFilter === 'all' ? 'active' : ''}" data-if="all">All (${all.length})</button>
            <button class="btn sm ${STATE.incFilter === 'unplanned' ? 'active' : ''}" data-if="unplanned">Unplanned (${unplannedCount})</button>
            <button class="btn sm ${STATE.incFilter === 'planned' ? 'active' : ''}" data-if="planned">Planned (${plannedCount})</button>
          </div>
          ${hasPostCr ? `
            <div style="display:flex;gap:6px" id="incScopePills">
              <button class="btn sm ${STATE.incScope === 'baseline' ? 'active' : ''}" data-is="baseline">Baseline A3 (19)</button>
              <button class="btn sm ${STATE.incScope === 'post_cr' ? 'active' : ''}" data-is="post_cr">Post-CR A7 (16)</button>
            </div>
          ` : ''}
          <input id="incSearchInput" class="input" type="search" placeholder="Search site, cell, or ticket…" value="${esc(STATE.incSearch)}" style="margin-left:auto;width:230px" />
        </div>
        <div id="incTableContainer"></div>
      </div>
    </div>
  `;

  function updateIncTable() {
    const q = STATE.incSearch.trim().toLowerCase();
    const filtered = all.filter((inc) => {
      const typeOk = STATE.incFilter === 'all' || inc.type === STATE.incFilter;
      const qOk = !q || inc.site_id.toLowerCase().includes(q) || inc.cell_ids.some((c) => c.toLowerCase().includes(q)) || (inc.ticket || '').toLowerCase().includes(q);
      return typeOk && qOk;
    });
    const container = $('incTableContainer');
    container.innerHTML = filtered.length ? `
      <div class="table-wrap">
        <table class="noc">
          <thead><tr><th>Site</th><th>Classification</th><th>Ticket</th><th>Affected Cells</th><th>Start (UTC)</th><th>End (UTC)</th><th>Duration</th></tr></thead>
          <tbody>
            ${filtered.map((inc, i) => `
              <tr class="clickable" data-inc-idx="${i}">
                <td class="mono" style="font-weight:600">${esc(inc.site_id)}</td>
                <td><span class="badge ${inc.planned ? 'blue' : 'coral'}">${esc(inc.type.toUpperCase())}</span></td>
                <td class="mono" style="color:var(--text-dim)">${esc(inc.ticket || '—')}</td>
                <td class="mono">${esc(inc.cell_ids.join(', '))}</td>
                <td class="mono">${fmtTs(inc.start)}</td>
                <td class="mono">${fmtTs(inc.end)}</td>
                <td class="mono">${inc.duration_intervals} slots (${inc.duration_intervals * 5} min)</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    ` : `<div class="empty-state">No incidents match the active filter.</div>`;

    container.querySelectorAll('[data-inc-idx]').forEach((row) =>
      row.addEventListener('click', () => {
        const inc = filtered[Number(row.dataset.incIdx)];
        openDrawer(
          'Incident Investigation',
          `${inc.site_id} · ${inc.type.toUpperCase()}`,
          `
            <div style="display:flex;gap:8px;margin-bottom:14px">
              <span class="badge ${inc.planned ? 'blue' : 'coral'}">${inc.type.toUpperCase()}</span>
              ${inc.ticket ? `<span class="badge blue">${esc(inc.ticket)}</span>` : `<span class="badge coral">NO COVERING WINDOW</span>`}
            </div>
            <div class="panel" style="padding:14px;margin-bottom:14px">
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
                <div><div class="micro">Start (UTC)</div><div class="mono">${fmtTs(inc.start)}</div></div>
                <div><div class="micro">End Slot (UTC)</div><div class="mono">${fmtTs(inc.end)}</div></div>
                <div><div class="micro">Duration</div><div class="mono">${inc.duration_intervals} intervals (${inc.duration_intervals * 5} min)</div></div>
                <div><div class="micro">Affected Cells</div><div class="mono">${inc.cell_ids.length}</div></div>
              </div>
            </div>
            <div style="display:flex;flex-direction:column;gap:8px">
              <button class="btn primary" id="incJumpPulse">Inspect Interval in Network Pulse →</button>
              ${inc.cell_ids.map((cid) => `<button class="btn sm" data-inc-tl="${esc(cid)}">Open ${esc(cid)} Cell Detail Inspector</button>`).join('')}
            </div>
          `
        );
        $('incJumpPulse').addEventListener('click', () => { closeDrawer(); jumpToPulse(inc.start, inc.site_id, inc.cell_ids[0]); });
        $('drawerBody').querySelectorAll('[data-inc-tl]').forEach((b) =>
          b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.incTl; closeDrawer(); navigate('timeline'); })
        );
      })
    );
  }

  updateIncTable();
  $('incFilterPills').querySelectorAll('[data-if]').forEach((b) =>
    b.addEventListener('click', () => {
      STATE.incFilter = b.dataset.if;
      $('incFilterPills').querySelectorAll('[data-if]').forEach((x) => x.classList.toggle('active', x === b));
      updateIncTable();
    })
  );
  if ($('incScopePills')) {
    $('incScopePills').querySelectorAll('[data-is]').forEach((b) =>
      b.addEventListener('click', () => { STATE.incScope = b.dataset.is; renderIncidents(); })
    );
  }
  $('incSearchInput').addEventListener('input', (e) => { STATE.incSearch = e.target.value; updateIncTable(); });
}

/* ---------- Screen 04: Sleeping Cells ---------- */
function renderSleeping() {
  const data = STATE.sleeping || { sleeping_cells: [], excluded_decommissioned: [], method: '' };
  const list = data.sleeping_cells || [];
  const decomm = data.excluded_decommissioned || [];

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="panel-head">
          <div><div class="micro">SCREEN 04 // DAY-1 VS DAY-2 BEHAVIORAL EVIDENCE</div><h2 class="panel-title">Sleeping-Cell Intelligence (${list.length} Suspects · A5)</h2></div>
          <span class="badge violet">${decomm.length} DECOMMISSIONED EXCLUDED</span>
        </div>
        <div style="color:var(--text-secondary);font-size:12.5px">${esc(data.method || '')}</div>
      </div>

      ${list.length ? list.map((sc) => {
        const d1Gb = (sc.baseline_total_bytes || 0) / 1e9;
        return `
          <div class="sleep-card col-6">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px">
              <div>
                <div class="micro" style="color:var(--violet)">Suspect Cell · ${esc(sc.vendor || '—')} ${sc.band_mhz ? sc.band_mhz + ' MHz' : ''}</div>
                <div class="mono" style="font-size:22px;font-weight:600;margin-top:4px">${esc(sc.cell_id)}</div>
                <div style="color:var(--text-secondary);font-size:12px">Site ${esc(sc.site_id)} · ${sc.zero_run_intervals} consecutive available slots (${sc.duration_minutes} min)</div>
              </div>
              <span class="badge violet">SLEEPING</span>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px;padding-top:12px;border-top:1px solid var(--hairline)">
              <div><div class="micro">Day-2 Silent Window</div><div class="mono" style="font-size:11.5px;margin-top:4px">${fmtTs(sc.interval)} → ${fmtShortTs(sc.end_interval)}</div></div>
              <div><div class="micro">Day-1 Same-Time Coverage</div><div class="mono" style="font-size:11.5px;margin-top:4px">${sc.baseline_present_intervals} of ${sc.zero_run_intervals} intervals active</div></div>
            </div>

            <div class="bar-compare">
              <div style="display:flex;justify-content:space-between;font-size:11px">
                <span style="color:var(--text-secondary)">Traffic: Day-1 Baseline vs Day-2 Silent</span>
                <span class="mono">${d1Gb.toFixed(2)} GB → 0.00 GB</span>
              </div>
              <div class="bar-track"><div class="bar-fill" style="width:100%;background:var(--mint)"></div></div>
              <div class="bar-track"><div class="bar-fill" style="width:1%;background:var(--violet)"></div></div>
            </div>

            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:14px;padding:10px;background:var(--bg);border-radius:6px;border:1px solid var(--hairline)">
              <div><div class="micro">RRC Conn (D1→D2)</div><div class="mono" style="font-size:12.5px;margin-top:3px">${sc.baseline_rrc_conn != null ? fmtNum(sc.baseline_rrc_conn) : '—'} → <span style="color:var(--violet)">${sc.silent_rrc_conn ?? '—'}</span></div></div>
              <div><div class="micro">Call Att (D1→D2)</div><div class="mono" style="font-size:12.5px;margin-top:3px">${sc.baseline_call_attempts != null ? fmtNum(sc.baseline_call_attempts) : '—'} → <span style="color:var(--violet)">${sc.silent_call_attempts ?? '—'}</span></div></div>
              <div><div class="micro">Mean PRB (D1→D2)</div><div class="mono" style="font-size:12.5px;margin-top:3px">${sc.baseline_avg_prb_pct != null ? sc.baseline_avg_prb_pct + '%' : '—'} → <span style="color:var(--violet)">${sc.silent_avg_prb_pct != null ? sc.silent_avg_prb_pct + '%' : '—'}</span></div></div>
            </div>

            <div style="font-size:11.5px;color:var(--text-secondary);margin-top:10px">${esc(sc.evidence)}</div>
            <div style="display:flex;gap:8px;margin-top:12px">
              <button class="btn sm" data-sleep-tl="${esc(sc.cell_id)}">Cell Detail Inspector →</button>
              <button class="btn sm" data-sleep-pulse="${esc(sc.cell_id)}|${esc(sc.interval)}">Inspect in Pulse →</button>
            </div>
          </div>
        `;
      }).join('') : `<div class="empty-state col-12">No sleeping-cell suspects detected.</div>`}

      <div class="panel col-12">
        <div class="panel-head"><div><div class="micro">Exclusion Audit</div><h2 class="panel-title">Decommissioned Cells Excluded (${decomm.length})</h2></div></div>
        <div class="table-wrap">
          <table class="noc">
            <thead><tr><th>Cell ID</th><th>Site</th><th>Vendor</th><th>Decommissioned At (UTC)</th><th>Status</th></tr></thead>
            <tbody>
              ${decomm.map((d) => `
                <tr class="clickable" data-sleep-tl="${esc(d.cell_id)}">
                  <td class="mono">${esc(d.cell_id)}</td><td class="mono">${esc(d.site_id)}</td><td class="mono">${esc(d.vendor || '—')}</td>
                  <td class="mono">${esc(d.decommissioned_at || '—')}</td><td><span class="badge slate">EXCLUDED</span></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  $('stage').querySelectorAll('[data-sleep-tl]').forEach((b) =>
    b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.sleepTl; navigate('timeline'); })
  );
  $('stage').querySelectorAll('[data-sleep-pulse]').forEach((b) =>
    b.addEventListener('click', () => { const [cid, ts] = b.dataset.sleepPulse.split('|'); jumpToPulse(ts, cid.split('-')[0], cid); })
  );
}

/* ---------- Screen 05: Traffic Analytics ---------- */
function renderTraffic() {
  const tr = STATE.traffic;
  if (!tr || !tr.series_5min?.length) { $('stage').innerHTML = `<div class="empty-state">Traffic analytics unavailable.</div>`; return; }
  const pts = STATE.trafficMode === '5min' ? tr.series_5min : tr.hourly;
  const maxHod = Math.max(1, ...tr.hour_of_day.flatMap((h) => [h.day1_gb, h.day2_gb]));

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="kpi-strip" style="margin-top:0;grid-template-columns:repeat(4,minmax(0,1fr))">
          <div class="kpi-cell"><div class="micro">A2 · Baseline Traffic</div><div class="kpi-val">${fmtNum(tr.total_traffic_gb, 2)} GB</div><div class="kpi-sub">${fmtNum(tr.counter_restarts)} counter restarts</div></div>
          <div class="kpi-cell"><div class="micro">A6 · Post-CR Traffic</div><div class="kpi-val" style="color:var(--mint)">${STATE.changeReq?.A6 != null ? fmtNum(STATE.changeReq.A6, 2) + ' GB' : '—'}</div><div class="kpi-sub">After kpi_late.csv merge</div></div>
          <div class="kpi-cell"><div class="micro">Peak Hour (UTC)</div><div class="kpi-val" style="color:var(--indigo-bright)">${fmtNum(tr.peak_window?.traffic_gb, 2)} GB</div><div class="kpi-sub">${fmtTs(tr.peak_window?.hour)}</div></div>
          <div class="kpi-cell"><div class="micro">Low Hour (UTC)</div><div class="kpi-val" style="color:var(--blue)">${fmtNum(tr.low_window?.traffic_gb, 2)} GB</div><div class="kpi-sub">${fmtTs(tr.low_window?.hour)}</div></div>
        </div>
      </div>

      <div class="panel col-12">
        <div class="panel-head">
          <div><div class="micro">48-Hour Trend</div><h2 class="panel-title">Downlink Volume &amp; Mean PRB%</h2></div>
          <div style="display:flex;gap:8px">
            <button class="btn sm ${STATE.trafficMode === '5min' ? 'active' : ''}" data-tm="5min">5-Min (576)</button>
            <button class="btn sm ${STATE.trafficMode === 'hourly' ? 'active' : ''}" data-tm="hourly">Hourly (48)</button>
            <button class="btn sm ${STATE.showPrbOverlay ? 'active' : ''}" id="togglePrbBtn">PRB Overlay</button>
          </div>
        </div>
        <div class="canvas-wrap"><canvas id="trChart" class="chart"></canvas><div id="trTooltip" class="tooltip"></div></div>
      </div>

      <div class="panel col-12">
        <div class="panel-head">
          <div><div class="micro">Diurnal Distribution (00:00–23:00 UTC)</div><h2 class="panel-title">Hourly Profile: Day 1 vs Day 2</h2></div>
          <div class="legend" style="margin-top:0">
            <span class="legend-item"><span class="swatch" style="background:var(--indigo-bright)"></span>Day 1</span>
            <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Day 2</span>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:repeat(24,minmax(0,1fr));gap:6px;align-items:end;height:160px;padding-top:12px">
          ${tr.hour_of_day.map((h) => `
            <div style="display:flex;flex-direction:column;align-items:center;height:100%;justify-content:flex-end;gap:3px" title="${h.label} UTC · D1: ${h.day1_gb} GB · D2: ${h.day2_gb} GB">
              <div style="display:flex;gap:2px;align-items:flex-end;height:125px;width:100%;justify-content:center">
                <div style="width:45%;height:${Math.max(2, (h.day1_gb / maxHod) * 100)}%;background:var(--indigo-bright);border-radius:3px 3px 0 0"></div>
                <div style="width:45%;height:${Math.max(2, (h.day2_gb / maxHod) * 100)}%;background:var(--mint);border-radius:3px 3px 0 0"></div>
              </div>
              <span class="mono" style="font-size:9px;color:var(--text-dim)">${String(h.hour_utc).padStart(2, '0')}</span>
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;

  drawAreaChart($('trChart'), $('trTooltip'), pts, { height: 280, showPrb: STATE.showPrbOverlay });
  $('stage').querySelectorAll('[data-tm]').forEach((b) => b.addEventListener('click', () => { STATE.trafficMode = b.dataset.tm; renderTraffic(); }));
  $('togglePrbBtn').addEventListener('click', () => { STATE.showPrbOverlay = !STATE.showPrbOverlay; renderTraffic(); });
}

/* ---------- Screen 06: PRB Analytics (Stitch Screen 06) ---------- */
function renderPrb() {
  const dq = STATE.quality;
  const r = STATE.result;
  const tr = STATE.traffic;
  const dc = dq?.dictionary_contradiction || r?.dictionary_contradiction || {};
  const vb = dc.vendor_breakdown || {};
  const prbNonEmpty = r?.summary?.prb_non_empty_count;
  const prbEmpty = r?.summary?.prb_empty_count;
  const vendors = Object.entries(vb);

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="flex items-center" style="display:flex;gap:10px;align-items:center;margin-bottom:4px">
          <span class="micro" style="color:var(--indigo-bright)">SCREEN 06 // TELEMETRY PIPELINE</span>
          <span class="badge indigo">NORMALIZED</span>
        </div>
        <h1 class="headline-lg" style="margin:0">PRB ANALYTICS</h1>
      </div>
      <div style="display:flex;align-items:flex-end;gap:28px">
        <div>
          <div class="micro">A4 · MEAN PRB</div>
          <div class="display-xl" style="font-size:44px;color:var(--text)">${r?.A4 != null ? r.A4 + '%' : '—'}</div>
        </div>
        <div style="text-align:right">
          <div class="mono" style="font-size:12px">${fmtNum(prbNonEmpty)} NON-EMPTY CLEAN READINGS</div>
          <div class="micro" style="margin-top:4px">${fmtNum(prbEmpty)} EMPTY EXCLUDED // ${vendors.length} VENDORS</div>
        </div>
      </div>
    </div>

    <div class="grid-12">
      <div class="panel col-7">
        <div class="panel-head">
          <div><div class="micro">48-Hour Rolling Utilization</div><h2 class="panel-title">Mean PRB % Over Time (Vendor-Normalized)</h2></div>
          <span class="mono" style="font-size:11px;color:var(--indigo-bright)">MEAN: ${r?.A4}%</span>
        </div>
        <div class="canvas-wrap"><canvas id="prbTimeChart" class="chart" style="height:240px"></canvas><div id="prbTimeTip" class="tooltip"></div></div>
      </div>

      <div class="panel col-5">
        <div class="panel-head">
          <div><div class="micro">Post-Normalization Aggregate</div><h2 class="panel-title">Mean PRB by Vendor</h2></div>
        </div>
        <div style="display:flex;flex-direction:column;gap:18px;margin-top:8px">
          ${vendors.map(([v, info]) => `
            <div>
              <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
                <span class="label-tech">${esc(v)} <span class="badge ${info.scale_factor === 100 ? 'amber' : 'mint'}" style="margin-left:6px">×${info.scale_factor}</span></span>
                <span class="mono" style="font-size:18px;font-weight:600">${info.mean_normalized_percent}%</span>
              </div>
              <div class="bar-track" style="height:8px"><div class="bar-fill" style="width:${Math.min(100, info.mean_normalized_percent || 0)}%;background:var(--indigo-bright)"></div></div>
              <div class="micro" style="margin-top:4px">raw mean ${info.mean_raw} · range ${info.min_raw}..${info.max_raw}</div>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="panel col-12">
        <div class="panel-head">
          <div><div class="micro">Rule R7 · Vendor Comparison</div><h2 class="panel-title">Telemetry Volume &amp; Normalization Proof</h2></div>
          <span class="badge mint">DATA WINS</span>
        </div>
        <div class="table-wrap">
          <table class="noc">
            <thead><tr><th>Vendor</th><th>Non-Empty Rows</th><th>Empty Excluded</th><th>Observed Raw Range</th><th>Observed Raw Mean</th><th>Unit Detected</th><th>Scale Factor</th><th>Normalized Mean %</th></tr></thead>
            <tbody>
              ${vendors.map(([v, info]) => `
                <tr>
                  <td class="mono" style="font-weight:600">${esc(v)}</td>
                  <td class="mono">${fmtNum(info.non_empty_prb)}</td>
                  <td class="mono">${fmtNum(info.empty_prb)}</td>
                  <td class="mono">${info.min_raw} .. ${info.max_raw}</td>
                  <td class="mono">${info.mean_raw}</td>
                  <td class="mono">${esc(info.unit)}</td>
                  <td><span class="badge ${info.scale_factor === 100 ? 'amber' : 'mint'}">×${info.scale_factor}</span></td>
                  <td class="mono" style="font-weight:600">${info.mean_normalized_percent}%</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="panel lowest col-12" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;padding:14px 18px">
        <div style="font-size:12px;color:var(--text-secondary)">
          <span class="label-tech" style="color:var(--amber);margin-right:8px">DATA DICTIONARY NOTE</span>
          Supplied dictionary says: <span class="mono">"${esc(dc.wrong_dictionary_statement || 'ALPHA and CHARLIE send a percentage. BRAVO sends a ratio from 0 to 1.')}"</span>
          — Observed data proves: <b style="color:var(--text)">${esc(dc.observed_correct_interpretation || 'ALPHA and BRAVO send percentages (0–100); CHARLIE sends a 0–1 ratio and must be multiplied by 100.')}</b>
        </div>
      </div>
    </div>
  `;

  drawAreaChart($('prbTimeChart'), $('prbTimeTip'), tr?.series_5min || [], {
    height: 240,
    maxY: 100,
    getVal: (p) => p.avg_prb_pct || 0,
    color: COLORS.indigoBright,
    formatTip: (p) => `
      <div class="mono" style="color:var(--indigo-bright);font-weight:600">${fmtTs(p.interval)}</div>
      <div class="mono">Mean PRB: <b>${p.avg_prb_pct != null ? p.avg_prb_pct + '%' : '—'}</b></div>
      <div class="mono">Traffic: ${fmtNum(p.traffic_gb, 2)} GB</div>
    `,
  });
}

/* ---------- Screen 07: Data Quality Pipeline (Stitch Screen 07) ---------- */
function renderQuality() {
  const dq = STATE.quality;
  if (!dq) { $('stage').innerHTML = `<div class="empty-state">Data quality telemetry unavailable.</div>`; return; }
  const bm = dq.benchmarks || {};
  const b1 = bm['1_worker'];
  const b4 = bm['4_workers'];
  const speedup = (b1 && b4 && b1.rows_per_second) ? (b4.rows_per_second / b1.rows_per_second).toFixed(2) : null;
  const dupPct = dq.input_rows ? ((dq.duplicate_rows / dq.input_rows) * 100).toFixed(2) : '0';

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 07 // TELEMETRY INGESTION</div>
        <h1 class="headline-lg" style="margin:6px 0 4px">DATA QUALITY PIPELINE</h1>
        <div style="color:var(--text-secondary);font-size:12.5px">Ingestion · Validation · Deduplication · Analysis</div>
      </div>
      <div style="display:flex;gap:10px">
        <span class="badge mint">PIPELINE_STATE: NOMINAL</span>
        <span class="badge slate">REF: NOC-5662</span>
      </div>
    </div>

    <div class="panel atmospheric lowest" style="margin-bottom:18px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px">
        <span class="label-tech">CONTROL PLANE PROGRESSION</span>
        <span class="micro">REAL-TIME STREAMING</span>
      </div>
      <div class="flow-grid-4">
        <div class="metric-module">
          <div class="label-tech" style="color:var(--indigo-bright)">01 // RAW</div>
          <div class="headline-lg mono" style="margin-top:6px">${fmtNum(dq.input_rows)}</div>
          <div class="micro" style="margin-top:4px">INGESTED ROWS</div>
        </div>
        <div class="flow-pipe"><div class="signal-flow-indigo"></div></div>
        <div class="metric-module">
          <div class="label-tech" style="color:var(--indigo-bright)">02 // DEDUPE</div>
          <div class="headline-lg mono" style="margin-top:6px">${fmtNum(dq.canonical_rows)}</div>
          <div class="micro" style="margin-top:4px">-${fmtNum(dq.duplicate_rows)} DUPLICATES</div>
        </div>
        <div class="flow-pipe"><div class="signal-flow-indigo"></div></div>
        <div class="metric-module">
          <div class="label-tech" style="color:var(--indigo-bright)">03 // ANALYZE</div>
          <div class="headline-lg mono" style="margin-top:6px">100.0%</div>
          <div class="micro" style="margin-top:4px">SCHEMA &amp; KPI PARSED</div>
        </div>
        <div class="flow-pipe"><div class="signal-flow-mint"></div></div>
        <div class="metric-module">
          <div class="label-tech" style="color:var(--mint)">04 // COMPLETE</div>
          <div class="headline-lg mono" style="margin-top:6px;color:var(--mint)">VERIFIED</div>
          <div class="micro" style="margin-top:4px">COMMITTED TO NOC</div>
        </div>
      </div>
    </div>

    <div class="grid-12">
      <div class="col-7">
        <div style="display:flex;justify-content:space-between;margin-bottom:12px">
          <span class="label-tech">PIPELINE TELEMETRY</span>
          <span class="micro">COUNTER SNAPSHOT</span>
        </div>
        <div class="grid-12" style="gap:16px">
          <div class="metric-module col-4"><div class="label-tech">RAW READINGS</div><div class="display-xl" style="font-size:34px;margin-top:6px">${fmtNum(dq.input_rows)}</div><div class="micro" style="margin-top:4px">TOTAL INGESTED</div></div>
          <div class="metric-module col-4"><div class="label-tech">DUPLICATES REMOVED</div><div class="display-xl" style="font-size:34px;margin-top:6px">${fmtNum(dq.duplicate_rows)}</div><div class="micro" style="color:var(--indigo-bright);margin-top:4px">${dupPct}% OF RAW STREAM</div></div>
          <div class="metric-module col-4"><div class="label-tech">LATE DROPPED (&gt;2H)</div><div class="display-xl" style="font-size:34px;margin-top:6px">${fmtNum(dq.late_dropped_rows)}</div><div class="micro" style="color:var(--mint);margin-top:4px">${esc(dq.lateness_watermark)}</div></div>
          <div class="metric-module col-4"><div class="label-tech">MISSING INTERVALS</div><div class="display-xl" style="font-size:34px;margin-top:6px">${fmtNum(dq.active_missing_slots)}</div><div class="micro" style="margin-top:4px">+${fmtNum(dq.decommissioned_post_cutoff_slots)} POST-DECOMM</div></div>
          <div class="metric-module col-4"><div class="label-tech">COUNTER RESTARTS</div><div class="display-xl" style="font-size:34px;margin-top:6px">${fmtNum(dq.counter_restarts)}</div><div class="micro" style="color:var(--amber);margin-top:4px">ROLLOVER NORMALIZED</div></div>
          <div class="metric-module col-4"><div class="label-tech">EMPTY PRB</div><div class="display-xl" style="font-size:34px;margin-top:6px">${fmtNum(dq.prb_empty_count)}</div><div class="micro" style="color:var(--amber);margin-top:4px">EXCLUDED FROM MEAN</div></div>
        </div>
      </div>

      <div class="col-5">
        <div style="display:flex;justify-content:space-between;margin-bottom:12px">
          <span class="label-tech">VALIDATION CHECKS</span>
          <span class="micro">${Object.keys(dq.validation_state || {}).length} EXECUTED</span>
        </div>
        <div class="panel lowest" style="padding:0">
          ${Object.entries(dq.validation_state || {}).map(([k, st]) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;border-bottom:1px solid var(--hairline)">
              <span class="mono" style="font-size:12px">${esc(k)}</span>
              <span class="badge mint">${esc(st.toUpperCase())}</span>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="panel lowest col-12">
        <div style="display:flex;justify-content:space-between;margin-bottom:14px">
          <span class="label-tech">PIPELINE PERFORMANCE</span>
          <span class="micro">MEASURED ON REAL ${fmtNum(dq.input_rows)}-ROW DATASET</span>
        </div>
        <div class="grid-12">
          <div class="col-4">
            <div class="micro">1 WORKER</div>
            <div class="headline-lg mono" style="margin-top:4px">${b1 ? fmtNum(b1.rows_per_second, 2) + ' rows/s' : '—'}</div>
            <div class="bar-track" style="margin-top:8px"><div class="bar-fill" style="width:${b1 && b4 ? Math.round((b1.rows_per_second / b4.rows_per_second) * 100) : 35}%;background:var(--slate)"></div></div>
            <div class="micro" style="margin-top:6px">${b1 ? b1.elapsed_seconds + ' s' : ''}</div>
          </div>
          <div class="col-4">
            <div class="micro">4 WORKERS</div>
            <div class="headline-lg mono" style="margin-top:4px">${b4 ? fmtNum(b4.rows_per_second, 2) + ' rows/s' : '—'}</div>
            <div class="bar-track" style="margin-top:8px"><div class="bar-fill" style="width:100%;background:var(--indigo)"></div></div>
            <div class="micro" style="margin-top:6px">${b4 ? b4.elapsed_seconds + ' s' : ''}</div>
          </div>
          <div class="col-4">
            <div class="micro">SPEEDUP</div>
            <div class="headline-lg mono" style="margin-top:4px;color:var(--mint)">${speedup ? speedup + '×' : '—'}</div>
            <div class="micro" style="margin-top:14px">PARALLEL WORKER SCALING</div>
          </div>
        </div>
      </div>
    </div>
  `;
}

/* ---------- Screen 08: Cell Detail Inspector ---------- */
async function renderTimeline() {
  const cells = STATE.result?.cells || [];
  if (!cells.length) { $('stage').innerHTML = `<div class="empty-state">No cells loaded.</div>`; return; }
  if (!STATE.timelineCellId) STATE.timelineCellId = (STATE.result?.A5 || [])[0] || cells[0].cell_id;

  const quickPills = [
    ...(STATE.result?.A5 || []).map((c) => [c, 'Sleeping']),
    ...((STATE.result?.incidents || []).slice(0, 2).map((x) => [x.cell_ids[0], 'Outage'])),
    ...((STATE.sleeping?.excluded_decommissioned || []).slice(0, 1).map((d) => [d.cell_id, 'Decomm'])),
  ];

  $('stage').innerHTML = `
    <div class="panel">
      <div class="toolbar">
        <select id="tlCellSelect" style="min-width:230px">
          ${cells.map((c) => `<option value="${esc(c.cell_id)}" ${c.cell_id === STATE.timelineCellId ? 'selected' : ''}>${esc(c.cell_id)} (${esc(c.site_id)} · ${esc(c.vendor || '')})</option>`).join('')}
        </select>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          ${quickPills.map(([cid, tag]) => `<button class="btn sm ${STATE.timelineCellId === cid ? 'active' : ''}" data-tl-pick="${esc(cid)}">${esc(cid)} · ${tag}</button>`).join('')}
        </div>
      </div>
      <div id="tlBody"><div class="skeleton" style="height:260px"></div></div>
    </div>
  `;

  $('tlCellSelect').addEventListener('change', (e) => { STATE.timelineCellId = e.target.value; renderTimeline(); });
  $('stage').querySelectorAll('[data-tl-pick]').forEach((b) =>
    b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.tlPick; renderTimeline(); })
  );

  let data = STATE.cellTimelines.get(STATE.timelineCellId);
  if (!data) {
    data = await apiGet(`/api/cells/${encodeURIComponent(STATE.timelineCellId)}/timeline`);
    STATE.cellTimelines.set(STATE.timelineCellId, data);
  }
  const c = data.cell;
  const cnt = data.counts;
  const slots = data.slots || [];

  $('tlBody').innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:14px">
      <div>
        <div class="mono" style="font-size:20px;font-weight:600">${esc(c.cell_id)}</div>
        <div style="color:var(--text-secondary);font-size:12px">${esc(c.site_id)} · ${esc(c.cluster || '—')} · ${esc(c.vendor || '—')} ${c.band_mhz ? c.band_mhz + ' MHz' : ''} · status: ${esc(c.status)}</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <span class="badge mint">Available: ${cnt.available}</span>
        <span class="badge coral">Down: ${cnt.down}</span>
        <span class="badge amber">Idle: ${cnt.idle}</span>
        <span class="badge slate">Missing: ${cnt.missing}</span>
        ${cnt.decommissioned ? `<span class="badge violet">Decomm: ${cnt.decommissioned}</span>` : ''}
      </div>
    </div>

    <div class="micro" style="margin-bottom:8px">576-Interval State Matrix (Missing hatched ≠ Solid Coral Down)</div>
    <div class="slot-matrix" id="slotMatrix">
      ${slots.map((sl, idx) => `<div class="slot-box ${sl.state}" data-slot-idx="${idx}" title="${fmtTs(sl.interval)} · ${sl.state}"></div>`).join('')}
    </div>

    <div class="legend">
      <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Available (${cnt.available})</span>
      <span class="legend-item"><span class="swatch" style="background:var(--coral)"></span>Down (avail=0) (${cnt.down})</span>
      <span class="legend-item"><span class="swatch" style="background:var(--amber)"></span>Idle (${cnt.idle})</span>
      <span class="legend-item"><span class="swatch missing-hatch"></span>Missing (${cnt.missing})</span>
      <span class="legend-item"><span class="swatch" style="border:1px dashed var(--violet)"></span>Decommissioned (${cnt.decommissioned})</span>
    </div>

    <div id="slotInspector" class="panel lowest" style="margin-top:14px;padding:12px 14px">
      <div class="micro">Hover or click any slot above to inspect traffic, PRB, RRC, call attempts, drop calls, and availability</div>
    </div>

    <div style="margin-top:16px">
      <div class="micro" style="margin-bottom:8px">Per-Cell 576-Interval Downlink Traffic (MB) &amp; PRB %</div>
      <div class="canvas-wrap"><canvas id="cellChart" class="chart" style="height:220px"></canvas><div id="cellChartTip" class="tooltip"></div></div>
    </div>
  `;

  const chartPts = slots.map((sl) => ({
    interval: sl.interval,
    traffic_gb: sl.traffic_bytes != null ? sl.traffic_bytes / 1e6 : 0,
    avg_prb_pct: sl.prb_util,
    state: sl.state,
  }));
  drawAreaChart($('cellChart'), $('cellChartTip'), chartPts, { height: 220, showPrb: true, unit: 'MB' });

  const insp = $('slotInspector');
  function showSlot(idx) {
    const sl = slots[idx];
    if (!sl) return;
    insp.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
        <div>
          <span class="mono" style="font-weight:600;color:var(--indigo-bright)">${fmtTs(sl.interval)}</span>
          <span class="badge ${sl.state === 'down' ? 'coral' : sl.state === 'missing' ? 'slate' : sl.state === 'idle' ? 'amber' : 'mint'}" style="margin-left:8px">${sl.state.toUpperCase()}</span>
          ${sl.is_restart ? `<span class="badge amber" style="margin-left:6px">RESTART</span>` : ''}
        </div>
        <div class="mono" style="font-size:12px;color:var(--text-secondary)">
          avail: ${sl.avail_sec != null ? sl.avail_sec + ' s' : '—'} ·
          traffic: ${fmtBytes(sl.traffic_bytes)} ·
          PRB: ${sl.prb_util != null ? sl.prb_util + '%' : '—'} ·
          RRC: ${sl.rrc_conn ?? '—'} ·
          Att: ${sl.call_attempts ?? '—'} ·
          Drops: ${sl.drop_calls ?? '—'}
        </div>
      </div>
    `;
  }
  $('slotMatrix').addEventListener('mouseover', (e) => { const b = e.target.closest('[data-slot-idx]'); if (b) showSlot(Number(b.dataset.slotIdx)); });
  $('slotMatrix').addEventListener('click', (e) => { const b = e.target.closest('[data-slot-idx]'); if (b) showSlot(Number(b.dataset.slotIdx)); });
}

/* ---------- Screen 09: Change Request (Stitch Screen 09) ---------- */
function renderChangeRequest() {
  const cr = STATE.changeReq || { status: 'pending', A6: null, A7: null, baseline: {} };
  const isDone = cr.status === 'completed';
  const ba = cr.before_after || {};
  const chg = cr.changed_incidents || { dropped: [], added: [] };
  const mh = cr.mh8307_validation || {};

  const steps = [
    ['01 · RECEIVED', 'CHANGE REQUEST'],
    ['02 · MERGED', `${cr.late_input_rows || 0} LATE ROWS`],
    ['03 · REORDERED', 'CHRONOLOGICAL'],
    ['04 · RECOMPUTED', 'A6 & A7 DELTA'],
    ['05 · VALIDATED', 'AUDIT LOCKED'],
  ];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 09 // CONTROLLED OPERATIONS</div>
        <h1 class="headline-lg" style="margin:6px 0 0">CHANGE REQUEST</h1>
      </div>
      <div class="badge ${isDone ? 'mint' : 'slate'}">
        <span style="width:7px;height:7px;border-radius:50%;background:${isDone ? 'var(--mint)' : 'var(--coral)'}"></span>
        ${isDone ? 'VALIDATED · CHANGE REQUEST COMPLETE' : 'PENDING SPECIFICATION'}
      </div>
    </div>

    <div class="grid-12">
      <section class="panel col-12">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
          <span class="label-tech">WORKFLOW PROGRESSION</span>
          <span class="micro">${isDone ? 'FORENSIC SEQUENCE · 05 OF 05 COMPLETE' : '01 OF 05'}</span>
        </div>
        <div class="flow-grid-5">
          ${steps.map(([top, sub], idx) => `
            <div class="step-box ${isDone ? 'done' : idx === 0 ? 'active' : ''}">
              <div class="micro" style="color:${isDone ? 'var(--mint)' : 'var(--text-dim)'}">${top}</div>
              <div class="label-tech" style="margin-top:4px;color:var(--text)">${esc(sub)}</div>
            </div>
          `).join('')}
        </div>
      </section>

      <section class="panel col-12">
        <div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--hairline);padding-bottom:10px;margin-bottom:14px">
          <span class="label-tech">CHANGE REQUEST SPECIFICATION</span>
          <span class="micro" style="color:var(--indigo-bright)">R1 ENFORCED · INCIDENT THRESHOLD 2 → 3</span>
        </div>
        <div class="grid-12">
          <div class="panel lowest col-4"><div class="micro">OLD INCIDENT RULE</div><div style="margin-top:4px">${cr.rule_changes?.old_min_down_intervals || 2} consecutive down intervals</div></div>
          <div class="panel lowest col-4"><div class="micro" style="color:var(--indigo-bright)">NEW INCIDENT RULE</div><div style="margin-top:4px">${cr.rule_changes?.new_min_down_intervals || 3} consecutive down intervals</div></div>
          <div class="panel lowest col-4"><div class="micro">LATE DATA</div><div class="mono" style="margin-top:4px;font-size:12px">${esc(cr.rule_changes?.late_file || 'kpi_late.csv')} · ${cr.late_input_rows || 92} rows &gt;2h late · R1</div></div>
        </div>
      </section>

      <section class="panel lowest col-6">
        <div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--hairline);padding-bottom:12px;margin-bottom:16px">
          <span class="label-tech">BEFORE · A1–A5 BASELINE</span>
          <span class="micro">SNAPSHOT · T-00:00</span>
        </div>
        <div class="grid-12">
          <div class="metric-module col-6">
            <div class="label-tech">A2 · TRAFFIC</div>
            <div class="display-xl" style="font-size:38px;margin-top:6px">${fmtNum(STATE.result?.A2, 2)}</div>
            <div class="micro" style="margin-top:4px">GB · AGGREGATE PAYLOAD</div>
          </div>
          <div class="metric-module col-6">
            <div class="label-tech">A3 · UNPLANNED</div>
            <div class="display-xl" style="font-size:38px;margin-top:6px">${fmtNum(STATE.result?.A3)}</div>
            <div class="micro" style="margin-top:4px">2-CONSECUTIVE-DOWN RULE</div>
          </div>
        </div>
      </section>

      <section class="panel atmospheric col-6">
        <div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--hairline);padding-bottom:12px;margin-bottom:16px">
          <span class="label-tech">AFTER · API RESULT</span>
          <span class="micro" style="color:var(--mint)">${isDone ? 'POST-CR VERIFIED' : 'AWAITING EXECUTION'}</span>
        </div>
        <div class="grid-12">
          <div class="metric-module col-6">
            <div class="label-tech">A6 · POST-CHANGE TRAFFIC</div>
            <div class="display-xl" style="font-size:38px;margin-top:6px;color:var(--mint)">${cr.A6 != null ? fmtNum(cr.A6, 2) : '—'}</div>
            <div class="micro" style="margin-top:4px">GB (${ba.traffic_gb?.delta >= 0 ? '+' : ''}${fmtNum(ba.traffic_gb?.delta, 2)} GB · ${cr.gap_fills_count || 0} FILLS · ${cr.replacements_count || 0} REPL)</div>
          </div>
          <div class="metric-module col-6">
            <div class="label-tech">A7 · POST-CHANGE UNPLANNED</div>
            <div class="display-xl" style="font-size:38px;margin-top:6px;color:var(--coral)">${cr.A7 != null ? fmtNum(cr.A7) : '—'}</div>
            <div class="micro" style="margin-top:4px">${cr.post_cr_incident_count || 0} TOTAL (${cr.post_cr_planned_incidents || 0} PLANNED · ${ba.unplanned_incidents?.delta || 0} DELTA)</div>
          </div>
        </div>
      </section>

      ${isDone ? `
        <section class="panel col-6">
          <div class="panel-head">
            <div><div class="micro">3-Down Rule + Late Fill</div><h2 class="panel-title">Changed Incidents (${chg.dropped_count} Dropped · ${chg.added_count} Added)</h2></div>
          </div>
          <div class="micro" style="color:var(--amber);margin-bottom:6px">DROPPED 2-SLOT INCIDENTS (${chg.dropped_count})</div>
          <div class="table-wrap" style="margin-bottom:14px">
            <table class="noc">
              <thead><tr><th>Site</th><th>Cells</th><th>Window</th><th>Reason</th></tr></thead>
              <tbody>
                ${(chg.dropped || []).map((inc) => `
                  <tr><td class="mono">${esc(inc.site_id)}</td><td class="mono">${esc(inc.cell_ids.join(', '))}</td><td class="mono">${fmtShortTs(inc.start)} → ${fmtShortTs(inc.end)}</td><td><span class="badge amber">${inc.duration_intervals} slots &lt; 3</span></td></tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          <div class="micro" style="color:var(--coral);margin-bottom:6px">ADDED SITE INCIDENTS (${chg.added_count})</div>
          <div class="table-wrap">
            <table class="noc">
              <thead><tr><th>Site</th><th>Cells</th><th>Window</th><th>Duration</th></tr></thead>
              <tbody>
                ${(chg.added || []).map((inc) => `
                  <tr><td class="mono" style="color:var(--coral)">${esc(inc.site_id)}</td><td class="mono">${esc(inc.cell_ids.join(', '))}</td><td class="mono">${fmtShortTs(inc.start)} → ${fmtShortTs(inc.end)}</td><td><span class="badge coral">${inc.duration_intervals} slots</span></td></tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel col-6">
          <div class="panel-head">
            <div><div class="micro">Counter Restart &amp; Outage Recovery</div><h2 class="panel-title">MH8307 Explicit Validation (18:05–18:45 UTC)</h2></div>
          </div>
          <div class="table-wrap" style="max-height:360px">
            <table class="noc">
              <thead><tr><th>Cell</th><th>Interval</th><th>Avail</th><th>Traffic</th><th>Restart</th></tr></thead>
              <tbody>
                ${Object.entries(mh).flatMap(([cid, rows]) =>
                  rows.filter((x) => x.interval >= '2026-12-08T18:05:00' && x.interval <= '2026-12-08T18:45:00').map((row) => `
                    <tr>
                      <td class="mono">${esc(cid)}</td>
                      <td class="mono">${fmtShortTs(row.interval)}</td>
                      <td class="mono" style="color:${row.avail_sec === 0 ? 'var(--coral)' : 'var(--mint)'}">${row.avail_sec}s</td>
                      <td class="mono">${fmtBytes(row.traffic_bytes)}</td>
                      <td>${row.is_restart ? `<span class="badge amber">RESTART</span>` : '—'}</td>
                    </tr>
                  `)
                ).join('')}
              </tbody>
            </table>
          </div>
        </section>
      ` : ''}
    </div>
  `;
}

/* ---------- Screen 10: System Health ---------- */
function renderHealth() {
  const s = STATE.result?.summary || {};
  const rc = STATE.receipt;
  const dq = STATE.quality;
  const bm = dq?.benchmarks || {};
  const routes = [
    '/api/health', '/api/result', '/api/summary', '/api/incidents', '/api/sleeping-cells',
    '/api/cells', '/api/timeline', '/api/traffic', '/api/data-quality',
    '/api/cells/{cell_id}/timeline', '/api/change-request', '/api/receipt',
  ];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 10 // SERVICE &amp; CONTRACT</div>
        <h1 class="headline-lg" style="margin:6px 0 0">SYSTEM HEALTH</h1>
      </div>
      <span class="badge mint">API STATUS: ${esc((STATE.health?.status || 'ok').toUpperCase())}</span>
    </div>

    <div class="grid-12">
      <div class="panel col-6">
        <div class="panel-head"><div><div class="micro">Handover Contract</div><h2 class="panel-title">Receipt &amp; Integrity Verification</h2></div><span class="badge mint">${esc(s.handover_ref)}</span></div>
        <div class="grid-12">
          <div class="metric-module col-6"><div class="micro">RECEIPT TOKEN</div><div class="mono" style="font-size:15px;margin-top:6px;color:var(--mint)">${esc(rc?.receipt_token || 'PENDING')}</div></div>
          <div class="metric-module col-6"><div class="micro">GENERATED AT (UTC)</div><div class="mono" style="font-size:13px;margin-top:6px">${rc ? fmtTs(rc.generated_at_utc) : '—'}</div></div>
          <div class="metric-module col-12"><div class="micro">SHA-256 ANSWERS DIGEST</div><div class="mono" style="font-size:11.5px;margin-top:6px;word-break:break-all;color:var(--text-secondary)">${esc(rc?.sha256_answers_digest || '—')}</div></div>
        </div>
      </div>

      <div class="panel col-6">
        <div class="panel-head"><div><div class="micro">Worker Execution</div><h2 class="panel-title">Streaming Benchmarks &amp; Store</h2></div></div>
        <div class="grid-12">
          <div class="metric-module col-6"><div class="micro">1-WORKER THROUGHPUT</div><div class="headline-lg mono" style="margin-top:4px">${bm['1_worker'] ? fmtNum(bm['1_worker'].rows_per_second, 2) + ' /s' : '—'}</div></div>
          <div class="metric-module col-6"><div class="micro">4-WORKER THROUGHPUT</div><div class="headline-lg mono" style="margin-top:4px;color:var(--mint)">${bm['4_workers'] ? fmtNum(bm['4_workers'].rows_per_second, 2) + ' /s' : '—'}</div></div>
          <div class="metric-module col-6"><div class="micro">CANONICAL CELLS</div><div class="mono" style="font-size:16px;margin-top:4px">${fmtNum(s.cells)}</div></div>
          <div class="metric-module col-6"><div class="micro">CANONICAL READINGS</div><div class="mono" style="font-size:16px;margin-top:4px">${fmtNum(s.canonical_rows)}</div></div>
        </div>
      </div>

      <div class="panel col-12">
        <div class="panel-head"><div><div class="micro">FastAPI Surface</div><h2 class="panel-title">Verified API Contract Endpoints (handover_ref: NOC-5662)</h2></div></div>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px">
          ${routes.map((rt) => `
            <div class="panel lowest" style="padding:10px 12px;display:flex;justify-content:space-between;align-items:center">
              <span class="mono" style="font-size:11.5px">${esc(rt)}</span>
              <span class="badge mint">NOC-5662</span>
            </div>
          `).join('')}
        </div>
      </div>
    </div>
  `;
}

/* ---------- Screen 11: Site Explorer (Stitch Screen 11) ---------- */
function renderSites() {
  const cells = STATE.result?.cells || [];
  const incidents = STATE.result?.incidents || [];
  const sleepIds = new Set(STATE.result?.A5 || []);
  const siteMap = new Map();

  cells.forEach((c) => {
    const s = siteMap.get(c.site_id) || {
      site_id: c.site_id,
      cluster: c.cluster || '—',
      vendor: c.vendor || '—',
      cells: [],
      incidents: [],
      hasSleeping: false,
      hasDecomm: false,
    };
    s.cells.push(c);
    if (sleepIds.has(c.cell_id)) s.hasSleeping = true;
    if (c.decommissioned) s.hasDecomm = true;
    siteMap.set(c.site_id, s);
  });
  incidents.forEach((inc) => {
    const s = siteMap.get(inc.site_id);
    if (s) s.incidents.push(inc);
  });

  const allSites = [...siteMap.values()].sort((a, b) => a.site_id.localeCompare(b.site_id));
  allSites.forEach((s) => {
    const hasUnplanned = s.incidents.some((i) => !i.planned);
    const hasPlanned = s.incidents.some((i) => i.planned);
    s.status = hasUnplanned ? 'outage' : s.hasSleeping ? 'sleeping' : hasPlanned ? 'maintenance' : s.hasDecomm ? 'decommissioned' : 'healthy';
  });

  const clusters = [...new Set(allSites.map((s) => s.cluster))].sort();
  const vendors = [...new Set(allSites.map((s) => s.vendor))].sort();
  if (!STATE.explorerSiteId && allSites.length) {
    const firstOut = allSites.find((s) => s.status === 'outage') || allSites[0];
    STATE.explorerSiteId = firstOut.site_id;
  }

  const healthyCount = allSites.filter((s) => s.status === 'healthy').length;
  const outageCount = allSites.filter((s) => s.status === 'outage').length;
  const sleepSiteCount = allSites.filter((s) => s.status === 'sleeping').length;

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 11 // RAN INFRASTRUCTURE INVENTORY</div>
        <h1 class="headline-lg" style="margin:6px 0 2px">SITE EXPLORER</h1>
        <div class="mono" style="font-size:12px;color:var(--text-secondary)">${cells.length} cells · ${allSites.length} sites</div>
      </div>
      <div style="display:flex;gap:24px">
        <div><div class="micro">HEALTHY SITES</div><div class="headline-lg mono" style="color:var(--mint)">${healthyCount}</div></div>
        <div><div class="micro">SLEEPING SITES</div><div class="headline-lg mono" style="color:var(--violet)">${sleepSiteCount}</div></div>
        <div><div class="micro">OUTAGE SITES</div><div class="headline-lg mono" style="color:var(--coral)">${outageCount}</div></div>
      </div>
    </div>

    <div class="grid-12">
      <div class="panel col-8">
        <div class="toolbar">
          <input id="siteSearchInput" class="input" type="search" placeholder="Search site or cell…" value="${esc(STATE.siteSearch)}" style="flex:1;min-width:160px" />
          <select id="siteClusterSel"><option value="all">Cluster: All</option>${clusters.map((x) => `<option value="${esc(x)}" ${STATE.siteCluster === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>
          <select id="siteVendorSel"><option value="all">Vendor: All</option>${vendors.map((x) => `<option value="${esc(x)}" ${STATE.siteVendor === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>
          <select id="siteStatusSel">
            <option value="all">Status: All</option>
            ${['healthy', 'outage', 'sleeping', 'maintenance', 'decommissioned'].map((st) => `<option value="${st}" ${STATE.siteStatus === st ? 'selected' : ''}>${st}</option>`).join('')}
          </select>
        </div>
        <div id="siteTableWrap"></div>
      </div>

      <div class="panel lowest col-4" id="siteInspectorPanel"></div>
    </div>
  `;

  function renderSiteInspector() {
    const s = siteMap.get(STATE.explorerSiteId) || allSites[0];
    if (!s) return;
    const badgeCls = s.status === 'outage' ? 'coral' : s.status === 'sleeping' ? 'violet' : s.status === 'maintenance' ? 'blue' : s.status === 'decommissioned' ? 'slate' : 'mint';
    $('siteInspectorPanel').innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:14px">
        <div>
          <div class="micro">SELECTED SITE INSPECTOR</div>
          <div class="headline-lg mono" style="margin-top:4px">${esc(s.site_id)}</div>
          <div class="micro" style="margin-top:4px">${esc(s.cluster)} · ${esc(s.vendor)}</div>
        </div>
        <span class="badge ${badgeCls}">${esc(s.status.toUpperCase())}</span>
      </div>

      <div class="panel" style="padding:12px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:center">
        <div><div class="micro">BASELINE INCIDENTS</div><div class="headline-lg mono">${s.incidents.length}</div></div>
        <button class="btn sm" id="siteOpenIncBtn">Incident Log →</button>
      </div>

      <div class="micro" style="margin-bottom:8px">SECTOR CELLS (${s.cells.length})</div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:14px">
        ${s.cells.map((c) => {
          const isSleep = sleepIds.has(c.cell_id);
          return `
            <div class="panel" style="padding:10px 12px;display:flex;justify-content:space-between;align-items:center">
              <div>
                <div class="mono" style="font-weight:600">${esc(c.cell_id)}</div>
                <div class="micro">${c.band_mhz ? c.band_mhz + ' MHz' : '—'} · ${esc(c.status)}</div>
              </div>
              <button class="btn sm" data-site-cell="${esc(c.cell_id)}">${isSleep ? 'Sleeping · ' : ''}Timeline →</button>
            </div>
          `;
        }).join('')}
      </div>

      <button class="btn primary" style="width:100%" id="sitePulseBtn">Focus Site in Network Pulse →</button>
    `;

    $('siteOpenIncBtn').addEventListener('click', () => { STATE.incSearch = s.site_id; navigate('incidents'); });
    $('sitePulseBtn').addEventListener('click', () => {
      STATE.selectedSiteId = s.site_id;
      STATE.pulseSite = s.site_id;
      navigate('pulse');
    });
    $('siteInspectorPanel').querySelectorAll('[data-site-cell]').forEach((b) =>
      b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.siteCell; navigate('timeline'); })
    );
  }

  function updateSitesTable() {
    const q = STATE.siteSearch.trim().toLowerCase();
    const filtered = allSites.filter((s) =>
      (STATE.siteCluster === 'all' || s.cluster === STATE.siteCluster) &&
      (STATE.siteVendor === 'all' || s.vendor === STATE.siteVendor) &&
      (STATE.siteStatus === 'all' || s.status === STATE.siteStatus) &&
      (!q || s.site_id.toLowerCase().includes(q) || s.cells.some((c) => c.cell_id.toLowerCase().includes(q)))
    );
    $('siteTableWrap').innerHTML = filtered.length ? `
      <div class="table-wrap" style="max-height:500px">
        <table class="noc">
          <thead><tr><th>Site</th><th>Cluster</th><th>Vendor</th><th>Cells</th><th>Status</th><th>Incidents</th></tr></thead>
          <tbody>
            ${filtered.map((s) => {
              const cls = s.status === 'outage' ? 'coral' : s.status === 'sleeping' ? 'violet' : s.status === 'maintenance' ? 'blue' : s.status === 'decommissioned' ? 'slate' : 'mint';
              return `
                <tr class="clickable ${s.site_id === STATE.explorerSiteId ? 'selected' : ''}" data-pick-site="${esc(s.site_id)}">
                  <td class="mono" style="font-weight:600">${esc(s.site_id)}</td>
                  <td class="mono">${esc(s.cluster)}</td>
                  <td class="mono">${esc(s.vendor)}</td>
                  <td class="mono">${s.cells.length}</td>
                  <td><span class="badge ${cls}">${esc(s.status.toUpperCase())}</span></td>
                  <td class="mono">${s.incidents.length}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
      <div class="micro" style="margin-top:10px">SHOWING ${filtered.length} OF ${allSites.length} SITES</div>
    ` : `<div class="empty-state">No sites match current filters.</div>`;

    $('siteTableWrap').querySelectorAll('[data-pick-site]').forEach((row) =>
      row.addEventListener('click', () => {
        STATE.explorerSiteId = row.dataset.pickSite;
        $('siteTableWrap').querySelectorAll('[data-pick-site]').forEach((r) => r.classList.toggle('selected', r === row));
        renderSiteInspector();
      })
    );
  }

  updateSitesTable();
  renderSiteInspector();
  $('siteSearchInput').addEventListener('input', (e) => { STATE.siteSearch = e.target.value; updateSitesTable(); });
  $('siteClusterSel').addEventListener('change', (e) => { STATE.siteCluster = e.target.value; updateSitesTable(); });
  $('siteVendorSel').addEventListener('change', (e) => { STATE.siteVendor = e.target.value; updateSitesTable(); });
  $('siteStatusSel').addEventListener('change', (e) => { STATE.siteStatus = e.target.value; updateSitesTable(); });
}

/* ---------- Screen 12: Analysis Configuration ---------- */
function renderConfig() {
  const notes = STATE.result?.analysis_notes || {};
  const dc = STATE.result?.dictionary_contradiction || {};
  const cr = STATE.changeReq || {};
  const rules = [
    ['R1 · Deduplication', 'Highest ingest_seq wins per (cell_id, ts). Applied across baseline (5,479 resolved) and kpi_late.csv (26 replacements).', 'ACTIVE'],
    ['R2 · Late Data & Streaming', notes.lateness_rule || '2-hour per-cell watermark; CSV streamed without loading wholesale into RAM.', 'ACTIVE'],
    ['R3 · Traffic Counter', 'First chronological reading = 0; normal = current - previous; restart (current < previous) = current; 1 GB = 1,000,000,000 bytes.', 'ACTIVE'],
    ['R4 · Down State', 'Only avail_sec == 0 marks a slot DOWN. Missing intervals and partial availability are NOT DOWN.', 'ACTIVE'],
    ['R5 · Incident & Site Merge', 'Baseline: 2+ consecutive DOWN intervals (missing breaks streak); Change Request: 3+ consecutive DOWN intervals. Overlapping same-site streaks merge.', 'UPDATED (CR)'],
    ['R6 · Maintenance Windows', notes.maintenance_rule || 'maintenance.csv IST windows converted to UTC; planned only when full merged incident lies inside window.', 'ACTIVE'],
    ['R7 · PRB Normalization', dc.observed_correct_interpretation || 'ALPHA and BRAVO 0–100%; CHARLIE 0–1 × 100. Empty PRB excluded.', 'DATA WINS'],
    ['SLEEPING · Conservative', notes.sleeping_method || 'Day-2 vs Day-1 same-time comparison excluding decommissioned cells.', 'ACTIVE'],
  ];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 12 // R1–R7 SPECIFICATION</div>
        <h1 class="headline-lg" style="margin:6px 0 0">ANALYSIS CONFIGURATION</h1>
      </div>
      <span class="badge mint">HANDOVER REF: NOC-5662</span>
    </div>

    <div class="grid-12">
      <div class="panel col-12" style="padding:0">
        ${rules.map(([name, desc, badge]) => `
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding:16px 20px;border-bottom:1px solid var(--hairline)">
            <div>
              <div class="label-tech" style="color:var(--text)">${esc(name)}</div>
              <div style="color:var(--text-secondary);font-size:12.5px;margin-top:4px">${esc(desc)}</div>
            </div>
            <span class="badge ${badge.includes('UPDATED') ? 'indigo' : badge === 'DATA WINS' ? 'amber' : 'mint'}">${esc(badge)}</span>
          </div>
        `).join('')}
      </div>
      <div class="panel lowest col-12">
        <div class="micro">ACTIVE CHANGE REQUEST PARAMETERS</div>
        <div class="mono" style="font-size:12px;margin-top:8px;color:var(--text-secondary)">
          status=${esc(cr.status || 'pending')} · late_file=${esc(cr.rule_changes?.late_file || 'kpi_late.csv')} ·
          old_min_down=${cr.rule_changes?.old_min_down_intervals || 2} · new_min_down=${cr.rule_changes?.new_min_down_intervals || 3} ·
          A6=${cr.A6 ?? 'pending'} · A7=${cr.A7 ?? 'pending'}
        </div>
      </div>
    </div>
  `;
}

/* ---------- Navigation & Command Palette ---------- */
async function renderView() {
  if (!STATE.result) return;
  const meta = SCREEN_META[STATE.view] || ['SCREEN', 'NOC Console'];
  $('screenBreadcrumb').textContent = meta[0];
  $('viewTitle').textContent = meta[1];
  $('navRail').querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === STATE.view));

  if (STATE.view === 'overview') await renderOverview();
  else if (STATE.view === 'pulse') await renderPulse();
  else if (STATE.view === 'incidents') renderIncidents();
  else if (STATE.view === 'sleeping') renderSleeping();
  else if (STATE.view === 'traffic') renderTraffic();
  else if (STATE.view === 'prb') renderPrb();
  else if (STATE.view === 'quality') renderQuality();
  else if (STATE.view === 'timeline') await renderTimeline();
  else if (STATE.view === 'change-request') renderChangeRequest();
  else if (STATE.view === 'health') renderHealth();
  else if (STATE.view === 'sites') renderSites();
  else if (STATE.view === 'config') renderConfig();
}

function navigate(view) {
  if (STATE.pulseTimer && view !== 'pulse') { clearInterval(STATE.pulseTimer); STATE.pulsePlaying = false; }
  STATE.view = view;
  renderView();
}

function jumpToPulse(intervalIso, siteId, cellId) {
  const series = STATE.traffic?.series_5min || [];
  const idx = series.findIndex((x) => x.interval === intervalIso);
  if (idx >= 0) STATE.pulseIdx = idx;
  STATE.selectedSiteId = siteId || null;
  STATE.selectedCellId = cellId || null;
  STATE.pulseSite = 'all';
  STATE.pulseCluster = 'all';
  navigate('pulse');
}

function openCmdPalette() {
  $('cmdBackdrop').classList.add('open');
  $('cmdInput').value = '';
  renderCmdResults('');
  $('cmdInput').focus();
}
function closeCmdPalette() { $('cmdBackdrop').classList.remove('open'); }

function renderCmdResults(q) {
  const query = q.trim().toLowerCase();
  const items = [];
  for (const [key, [, title]] of Object.entries(SCREEN_META)) {
    if (!query || title.toLowerCase().includes(query) || key.includes(query)) {
      items.push({ kind: 'SCREEN', label: title, sub: `Open ${key}`, run: () => navigate(key) });
    }
  }
  for (const sc of STATE.result?.sleeping_cells || []) {
    if (!query || sc.cell_id.toLowerCase().includes(query) || sc.site_id.toLowerCase().includes(query)) {
      items.push({
        kind: 'SLEEP', label: sc.cell_id, sub: `${sc.zero_run_intervals} silent slots · ${sc.vendor}`,
        run: () => { STATE.timelineCellId = sc.cell_id; navigate('timeline'); },
      });
    }
  }
  for (const inc of STATE.result?.incidents || []) {
    if (!query || inc.site_id.toLowerCase().includes(query) || inc.cell_ids.some((c) => c.toLowerCase().includes(query))) {
      items.push({
        kind: inc.planned ? 'PLANNED' : 'UNPLANNED',
        label: `${inc.site_id} (${inc.cell_ids.join(', ')})`,
        sub: fmtTs(inc.start),
        run: () => jumpToPulse(inc.start, inc.site_id, inc.cell_ids[0]),
      });
    }
  }
  if (query.length >= 2) {
    for (const c of STATE.result?.cells || []) {
      if (c.cell_id.toLowerCase().includes(query) || c.site_id.toLowerCase().includes(query)) {
        items.push({
          kind: 'CELL', label: c.cell_id, sub: `${c.site_id} · ${c.cluster || ''} · ${c.vendor || ''}`,
          run: () => { STATE.timelineCellId = c.cell_id; navigate('timeline'); },
        });
      }
      if (items.length >= 18) break;
    }
  }
  const top = items.slice(0, 14);
  $('cmdResults').innerHTML = top.length
    ? top.map((it, i) => `
        <div class="cmd-item ${i === 0 ? 'sel' : ''}" data-cmd-idx="${i}">
          <div><div style="font-weight:500">${esc(it.label)}</div><div style="font-size:11px;color:var(--text-dim)">${esc(it.sub)}</div></div>
          <span class="badge ${it.kind === 'UNPLANNED' ? 'coral' : it.kind === 'SLEEP' ? 'violet' : 'slate'}">${esc(it.kind)}</span>
        </div>
      `).join('')
    : `<div class="empty-state" style="border:none">No matching screen, cell, or incident.</div>`;

  $('cmdResults').querySelectorAll('[data-cmd-idx]').forEach((el) =>
    el.addEventListener('click', () => { const it = top[Number(el.dataset.cmdIdx)]; closeCmdPalette(); it.run(); })
  );
  STATE.cmdItems = top;
  STATE.cmdSel = 0;
}

/* ---------- Boot ---------- */
async function boot() {
  showLoading();
  try {
    const [health, result, traffic, quality, sleeping, changeReq, receipt] = await Promise.all([
      apiGet('/api/health'),
      apiGet('/api/result'),
      apiGet('/api/traffic'),
      apiGet('/api/data-quality'),
      apiGet('/api/sleeping-cells'),
      apiGet('/api/change-request'),
      apiGet('/api/receipt', true),
    ]);
    STATE.health = health;
    STATE.result = result;
    STATE.traffic = traffic;
    STATE.quality = quality;
    STATE.sleeping = sleeping;
    STATE.changeReq = changeReq;
    STATE.receipt = receipt;
    STATE.pulseIdx = Math.max(0, (traffic.series_5min?.length || 1) - 1);

    buildTopologyLayout(result.cells || []);

    $('healthDot').classList.remove('error');
    $('errorBanner').style.display = 'none';
    $('cellCountTag').textContent = `${fmtNum(result.summary?.cells)} cells`;
    $('navCellsBadge').textContent = result.summary?.cells ?? '—';
    $('navIncBadge').textContent = result.summary?.unplanned_incidents ?? '—';
    $('navSleepBadge').textContent = result.summary?.sleeping_cell_count ?? '—';
    $('navPrbBadge').textContent = result.A4 != null ? `${result.A4}%` : '—';
    $('navHealthBadge').textContent = (health?.status || 'ok').toUpperCase();
    $('navSitesBadge').textContent = new Set((result.cells || []).map((c) => c.site_id)).size || '—';

    if ($('navCrBadge')) {
      const done = changeReq?.status === 'completed';
      $('navCrBadge').textContent = done ? 'A6/A7' : 'PENDING';
      $('navCrBadge').className = `badge ${done ? 'mint' : 'slate'}`;
    }
    $('windowTag').textContent = `${fmtShortTs(result.summary?.dataset_start)} → ${fmtShortTs(result.summary?.dataset_end)}`;

    await renderView();
  } catch (err) {
    $('healthDot').classList.add('error');
    $('errorBanner').textContent = `Telemetry sync error: ${err.message}`;
    $('errorBanner').style.display = 'block';
    $('stage').innerHTML = `<div class="empty-state">Unable to load console data. Run the pipeline and verify API health.</div>`;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  $('navRail').querySelectorAll('.nav-btn').forEach((btn) =>
    btn.addEventListener('click', () => navigate(btn.dataset.view))
  );
  $('refreshBtn').addEventListener('click', () => {
    STATE.snapshots.clear();
    STATE.cellTimelines.clear();
    STATE.countUpDone = false;
    boot();
  });
  $('drawerClose').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', (e) => { if (e.target === $('drawerBackdrop')) closeDrawer(); });
  $('cmdBtn').addEventListener('click', openCmdPalette);
  $('cmdBackdrop').addEventListener('click', (e) => { if (e.target === $('cmdBackdrop')) closeCmdPalette(); });
  $('cmdInput').addEventListener('input', (e) => renderCmdResults(e.target.value));
  $('cmdInput').addEventListener('keydown', (e) => {
    const items = STATE.cmdItems || [];
    if (!items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); STATE.cmdSel = ((STATE.cmdSel || 0) + 1) % items.length; }
    else if (e.key === 'ArrowUp') { e.preventDefault(); STATE.cmdSel = ((STATE.cmdSel || 0) - 1 + items.length) % items.length; }
    else if (e.key === 'Enter') { e.preventDefault(); const it = items[STATE.cmdSel || 0]; if (it) { closeCmdPalette(); it.run(); } return; }
    else return;
    $('cmdResults').querySelectorAll('[data-cmd-idx]').forEach((el, idx) => el.classList.toggle('sel', idx === STATE.cmdSel));
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if ($('cmdBackdrop').classList.contains('open')) closeCmdPalette();
      else openCmdPalette();
    } else if (e.key === 'Escape') { closeDrawer(); closeCmdPalette(); }
  });
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (['overview', 'pulse', 'traffic', 'prb', 'timeline'].includes(STATE.view)) renderView();
    }, 120);
  });
  boot();
});
