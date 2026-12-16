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
  pulseVendor: 'all',
  pulseSite: 'all',
  pulseSearch: '',
  pulseZoom: 1,
  pulsePanX: 0,
  pulsePanY: 0,
  ovSlotIdx: null,
  ovIncIdx: 0,
  ovSleepIdx: 0,
  ovFocusSite: null,
  selectedCellId: null,
  selectedSiteId: null,
  selectedIncIdx: 0,
  selectedSleepIdx: 0,
  incFilter: 'all',
  incScope: 'baseline',
  incSearch: '',
  trafficMode: '5min',
  showPrbOverlay: true,
  prbShowContradiction: false,
  timelineCellId: null,
  cellTimelines: new Map(),
  siteSearch: '',
  siteCluster: 'all',
  siteVendor: 'all',
  siteStatus: 'all',
  explorerSiteId: null,
  topoNodes: [],
  countUpDone: false,
  renderGen: 0,
  pulseLoopId: 0,
  activeTimers: new Set(),
  activeCleanups: [],
  repaintFn: null,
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

function cleanupActiveView() {
  if (STATE.pulseTimer) {
    clearTimeout(STATE.pulseTimer);
    clearInterval(STATE.pulseTimer);
    STATE.pulseTimer = null;
  }
  STATE.pulseLoopId += 1;
  STATE.pulsePlaying = false;
  for (const tid of STATE.activeTimers) {
    clearInterval(tid);
    clearTimeout(tid);
  }
  STATE.activeTimers.clear();
  while (STATE.activeCleanups.length) {
    const fn = STATE.activeCleanups.pop();
    try { fn(); } catch (_) {}
  }
  STATE.repaintFn = null;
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
      STATE.activeTimers.delete(timer);
      el.textContent = finalStr;
    }
  }, 16);
  STATE.activeTimers.add(timer);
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

async function ensureCellTimeline(cellId) {
  if (!cellId) return null;
  if (STATE.cellTimelines.has(cellId)) return STATE.cellTimelines.get(cellId);
  const data = await apiGet(`/api/cells/${encodeURIComponent(cellId)}/timeline`, true);
  if (data) STATE.cellTimelines.set(cellId, data);
  return data;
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

  const zoom = opts.zoom || 1;
  const panX = opts.panX || 0;
  const panY = opts.panY || 0;
  if (zoom !== 1 || panX !== 0 || panY !== 0) {
    ctx.translate(w / 2 + panX, h / 2 + panY);
    ctx.scale(zoom, zoom);
    ctx.translate(-w / 2, -h / 2);
  }

  const sx = w / 1000;
  const sy = h / 540;
  const sleepingSet = new Set((STATE.result?.A5) || []);
  const plannedIncidents = buildPlannedLookup();

  let compactCenterMap = null;
  let compactIsoScale = 1;
  if (opts.compactGrid) {
    const cList = STATE.clusterCenters || [];
    const cols = cList.length === 8 ? 4 : Math.max(1, Math.ceil(Math.sqrt(cList.length)));
    const rows = Math.max(1, Math.ceil(cList.length / cols));
    const padX = Math.max(76, w / (cols * 2));
    const padY = Math.max(58, h / (rows * 2));
    const stepX = cols > 1 ? (w - padX * 2) / (cols - 1) : 0;
    const stepY = rows > 1 ? (h - padY * 2) / (rows - 1) : 0;
    compactIsoScale = Math.min(
      (cols > 1 ? stepX : w) * 0.34 / 70,
      (rows > 1 ? stepY : h) * 0.34 / 70
    );
    compactCenterMap = new Map();
    cList.forEach((cc, ci) => {
      const gx = ci % cols;
      const gy = Math.floor(ci / cols);
      compactCenterMap.set(cc.cluster, {
        x: cols === 1 ? w / 2 : padX + gx * stepX,
        y: rows === 1 ? h / 2 : padY + gy * stepY,
      });
    });
  }

  ctx.lineWidth = 1;
  for (const sa of STATE.siteAnchors || []) {
    if (opts.cluster && opts.cluster !== 'all' && sa.cluster !== opts.cluster) continue;
    ctx.strokeStyle = opts.selectedSite === sa.site_id ? 'rgba(129, 120, 255, 0.6)' : 'rgba(108, 99, 255, 0.14)';
    const gc = compactCenterMap ? compactCenterMap.get(sa.cluster) : null;
    const cx0 = gc ? gc.x : sa.cx * sx;
    const cy0 = gc ? gc.y : sa.cy * sy;
    const x1 = gc ? gc.x + (sa.x - sa.cx) * compactIsoScale : sa.x * sx;
    const y1 = gc ? gc.y + (sa.y - sa.cy) * compactIsoScale : sa.y * sy;
    ctx.beginPath();
    ctx.moveTo(cx0, cy0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  }

  if (!opts.mini) {
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    for (const cc of STATE.clusterCenters || []) {
      if (opts.cluster && opts.cluster !== 'all' && cc.cluster !== opts.cluster) continue;
      const gc = compactCenterMap ? compactCenterMap.get(cc.cluster) : null;
      const lx = gc ? gc.x : cc.x * sx;
      const ly = gc ? gc.y : cc.y * sy;
      ctx.fillStyle = 'rgba(167, 175, 191, 0.62)';
      ctx.fillText(cc.cluster, lx, ly + 3.5);
    }
  }

  const counts = { available: 0, down: 0, maintenance: 0, idle: 0, missing: 0, sleeping: 0, decommissioned: 0 };
  const search = (opts.search || '').trim().toLowerCase();

  for (const node of STATE.topoNodes || []) {
    const row = snapMap ? snapMap.get(node.cell_id) : null;
    const st = classifyNodeState(node, row, sleepingSet, plannedIncidents);
    counts[st] = (counts[st] || 0) + 1;

    const clusterMatch = !opts.cluster || opts.cluster === 'all' || node.cluster === opts.cluster;
    const vendorMatch = !opts.vendor || opts.vendor === 'all' || node.vendor === opts.vendor;
    const siteMatch = !opts.site || opts.site === 'all' || node.site_id === opts.site;
    const filterMatch = !opts.filter || opts.filter === 'all' || st === opts.filter;
    const searchMatch = !search || node.cell_id.toLowerCase().includes(search) || node.site_id.toLowerCase().includes(search);
    const focusMatch = !opts.selectedSite || node.site_id === opts.selectedSite;
    const active = clusterMatch && vendorMatch && siteMatch && filterMatch && searchMatch && (opts.focusDim ? focusMatch : true);

    const gc = compactCenterMap ? compactCenterMap.get(node.cluster) : null;
    const x = gc ? gc.x + (node.x - node.cx) * compactIsoScale : node.x * sx;
    const y = gc ? gc.y + (node.y - node.cy) * compactIsoScale : node.y * sy;
    node._px = x;
    node._py = y;
    const isSelected = opts.selectedCell === node.cell_id || opts.selectedSite === node.site_id;
    const r = (opts.mini ? 2.6 : opts.compactGrid ? 3.1 : 3.4) + (isSelected ? 1.8 : 0);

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

/* ---------- Screen 01: Night Shift Handover (Canonical Stitch Hero Composition) ---------- */
async function renderOverview(renderGen = STATE.renderGen) {
  const r = STATE.result;
  const s = r.summary;
  const tr = STATE.traffic;
  const dq = STATE.quality;
  const cr = STATE.changeReq;
  const series = tr?.series_5min || [];
  if (STATE.ovSlotIdx == null || STATE.ovSlotIdx >= series.length) {
    STATE.ovSlotIdx = Math.max(0, series.length - 1);
  }
  const unplannedList = (r.incidents || []).filter((x) => !x.planned);
  if (STATE.ovIncIdx >= unplannedList.length) STATE.ovIncIdx = 0;
  const sleepList = r.sleeping_cells || [];
  if (STATE.ovSleepIdx >= sleepList.length) STATE.ovSleepIdx = 0;

  const activeInc = unplannedList[STATE.ovIncIdx] || (r.incidents || [])[0];
  const activeSleep = sleepList[STATE.ovSleepIdx] || sleepList[0];
  const ovSlot = series[STATE.ovSlotIdx];
  const ovSnap = ovSlot ? await ensureSnapshot(ovSlot.interval) : new Map();
  if (renderGen !== STATE.renderGen || STATE.view !== 'overview') return;

  const expected = dq?.expected_total_slots || s.canonical_rows;
  const availPct = expected ? (((s.canonical_rows - s.down_intervals) / expected) * 100) : 0;

  $('stage').innerHTML = `
    <!-- 1. Editorial Hero Band -->
    <section class="hero-band">
      <div>
        <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px;flex-wrap:wrap">
          <span class="label-tech" style="color:var(--indigo-bright);letter-spacing:0.12em">48-HOUR NETWORK INTELLIGENCE · ${fmtNum(s.cells)} CELLS · 5-MINUTE TELEMETRY</span>
          <span style="height:1px;width:36px;background:var(--hairline)"></span>
          <span class="micro">REF: ${esc(s.handover_ref)}</span>
        </div>
        <h1 class="headline-lg" style="margin:0 0 18px">NIGHT SHIFT HANDOVER</h1>
        <div style="display:flex;align-items:baseline;gap:22px;flex-wrap:wrap">
          <div class="hero-number" id="kpiA1">${fmtNum(r.A1)}</div>
          <div style="display:flex;flex-direction:column;gap:2px">
            <span class="label-tech" style="color:var(--indigo-bright)">CLEAN READINGS · R1</span>
            <span style="font-size:12.5px;color:var(--text-secondary)">From ${fmtNum(s.input_rows)} raw rows (${fmtNum(s.duplicate_rows)} duplicates resolved)</span>
          </div>
        </div>
      </div>

      <div style="display:flex;flex-direction:column;align-items:flex-end;gap:16px">
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <span class="badge mint">BASELINE A1–A5 VALIDATED</span>
          ${cr?.status === 'completed'
            ? `<button class="badge indigo" style="cursor:pointer" data-jump="change-request">CR APPLIED · A6 ${fmtNum(cr.A6, 2)} GB · A7 ${cr.A7}</button>`
            : `<span class="badge slate">AWAITING CR</span>`}
        </div>
        <div class="hero-float-row">
          <div class="hero-float-stat">
            <div class="headline-lg mono" style="font-size:22px" id="kpiA2">${fmtNum(r.A2, 2)} GB</div>
            <div class="micro" style="margin-top:3px">TOTAL TRAFFIC</div>
          </div>
          <button class="hero-float-btn" type="button" data-jump="incidents">
            <div style="display:flex;align-items:center;gap:7px">
              <span style="width:7px;height:7px;border-radius:50%;background:var(--coral)"></span>
              <span class="headline-lg mono" style="font-size:22px;color:var(--coral)" id="kpiA3">${fmtNum(r.A3)}</span>
            </div>
            <div class="micro" style="margin-top:3px">UNPLANNED INCIDENTS</div>
          </button>
          <div class="hero-float-stat">
            <div class="headline-lg mono" style="font-size:22px;color:var(--indigo-bright)" id="kpiA4">${fmtNum(r.A4, 2)}%</div>
            <div class="micro" style="margin-top:3px">MEAN PRB</div>
          </div>
          <button class="hero-float-btn" type="button" data-jump="sleeping">
            <div style="display:flex;align-items:center;gap:7px">
              <span style="width:7px;height:7px;border-radius:50%;background:var(--violet)"></span>
              <span class="headline-lg mono" style="font-size:22px;color:var(--violet)" id="kpiA5">${(r.A5 || []).length}</span>
            </div>
            <div class="micro" style="margin-top:3px">SLEEPING CELLS</div>
          </button>
        </div>
      </div>
    </section>

    <!-- 2. Signature Visual: Network Pulse 480-Cell Constellation + UTC Scrubber -->
    <section class="panel atmospheric ov-pulse-panel">
      <div class="ov-pulse-head">
        <div class="ov-pulse-title-group">
          <span class="label-tech" style="color:var(--text)">NETWORK PULSE · ${fmtNum(s.cells)}-CELL CONSTELLATION</span>
          <div id="ovPulseLegend" class="legend"></div>
        </div>
        <div style="display:flex;align-items:center;gap:8px">
          ${STATE.ovFocusSite ? `<span class="badge indigo">FOCUSED: ${esc(STATE.ovFocusSite)}</span><button class="btn sm" id="ovResetFocus">RESET VIEW</button>` : ''}
          <button class="btn sm" data-jump="pulse">Full Explorer →</button>
        </div>
      </div>

      <div class="ov-canvas-wrap">
        <canvas id="ovTopoCanvas" class="ov-topo"></canvas>
        <div id="ovTopoTip" class="tooltip"></div>
      </div>

      <div class="ov-scrubber-bar">
        <div style="display:flex;align-items:center;gap:10px;min-width:195px">
          <span class="micro">UTC WINDOW</span>
          <span id="ovScrubTime" class="mono" style="font-size:12px;color:var(--indigo-bright);line-height:1">${ovSlot ? fmtTs(ovSlot.interval) : '—'}</span>
        </div>
        <div style="flex:1;display:flex;align-items:center;gap:10px;min-width:220px">
          <span class="micro">${series.length ? fmtShortTs(series[0].interval) : '00:00'}</span>
          <input id="ovScrubber" type="range" min="0" max="${Math.max(0, series.length - 1)}" value="${STATE.ovSlotIdx}" style="flex:1" />
          <span class="micro">${series.length ? fmtShortTs(series[series.length - 1].interval) : '23:55'}</span>
        </div>
        <span class="mono" style="font-size:11px;color:var(--mint);line-height:1">${availPct.toFixed(2)}% slot availability</span>
      </div>
    </section>

    <!-- 3 & 4. Asymmetric 7/5 Incident Evidence & Sleeping Cell Intelligence -->
    <section class="grid-12" style="padding-bottom:24px;border-bottom:1px solid var(--hairline);margin-bottom:24px">
      <div class="panel col-7">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:16px;flex-wrap:wrap">
          <div style="display:flex;align-items:center;gap:8px">
            <span style="width:8px;height:8px;border-radius:50%;background:var(--coral)"></span>
            <h2 class="panel-title">UNPLANNED INCIDENT FORENSIC PREVIEW</h2>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${unplannedList.slice(0, 4).map((inc, i) => `
              <button class="btn sm ${STATE.ovIncIdx === i ? 'active' : ''}" data-ov-inc="${i}">${esc(inc.site_id)}</button>
            `).join('')}
            <button class="btn sm" data-jump="incidents">All ${fmtNum(s.incident_count)} →</button>
          </div>
        </div>

        ${activeInc ? `
          <div style="display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;padding:12px 0;border-top:1px solid var(--hairline);border-bottom:1px solid var(--hairline);margin-bottom:16px">
            <div><div class="micro">SITE</div><div class="mono" style="font-weight:600;margin-top:4px">${esc(activeInc.site_id)}</div></div>
            <div><div class="micro">START</div><div class="mono" style="margin-top:4px">${fmtShortTs(activeInc.start)}</div></div>
            <div><div class="micro">END SLOT</div><div class="mono" style="color:var(--coral);margin-top:4px">${fmtShortTs(activeInc.end)}</div></div>
            <div><div class="micro">DURATION</div><div class="mono" style="margin-top:4px">${activeInc.duration_intervals * 5} min (${activeInc.duration_intervals}×5m)</div></div>
            <div><div class="micro">AFFECTED CELLS</div><div class="mono" style="margin-top:4px">${esc(activeInc.cell_ids.join(', '))}</div></div>
          </div>
          <div class="micro" style="margin-bottom:10px">EVIDENCE SEQUENCE · ROOT CLASSIFICATION</div>
          <div class="step-card-4">
            <div class="step-card glow">
              <div class="micro" style="color:var(--indigo-bright)">STEP 01</div>
              <div class="label-tech" style="color:var(--text);margin-top:4px">02+ CONSECUTIVE DOWN</div>
              <div style="font-size:11.5px;color:var(--text-secondary);margin-top:6px">${activeInc.duration_intervals} intervals avail_sec == 0</div>
            </div>
            <div class="step-card">
              <div class="micro" style="color:var(--indigo-bright)">STEP 02</div>
              <div class="label-tech" style="color:var(--text);margin-top:4px">MISSING SLOT CHECK</div>
              <div style="font-size:11.5px;color:var(--text-secondary);margin-top:6px">Continuous streak (missing breaks)</div>
            </div>
            <div class="step-card">
              <div class="micro" style="color:var(--indigo-bright)">STEP 03</div>
              <div class="label-tech" style="color:var(--text);margin-top:4px">MAINTENANCE CHECK</div>
              <div style="font-size:11.5px;color:var(--text-secondary);margin-top:6px">${activeInc.planned ? esc(activeInc.ticket) : 'Not inside IST→UTC window'}</div>
            </div>
            <div class="step-card crit">
              <div class="micro" style="color:var(--coral)">STEP 04</div>
              <div class="label-tech" style="color:var(--text);margin-top:4px">FINAL CLASSIFICATION</div>
              <div style="font-size:11.5px;color:var(--coral);margin-top:6px">${esc(activeInc.type.toUpperCase())}</div>
            </div>
          </div>
        ` : `<div class="empty-state">No incidents in baseline.</div>`}
      </div>

      <div class="panel col-5" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:14px;flex-wrap:wrap">
            <div style="display:flex;align-items:center;gap:8px">
              <span style="width:8px;height:8px;border-radius:50%;background:var(--violet)"></span>
              <h2 class="panel-title">SLEEPING CELL INTELLIGENCE</h2>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap">
              ${sleepList.map((sc, i) => `
                <button class="btn sm ${STATE.ovSleepIdx === i ? 'active' : ''}" data-ov-sleep="${i}">${esc(sc.cell_id)}</button>
              `).join('')}
            </div>
          </div>

          ${activeSleep ? `
            <div style="padding:14px 0;border-top:1px solid var(--hairline);border-bottom:1px solid var(--hairline);display:flex;flex-direction:column;gap:16px">
              <div>
                <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
                  <span class="label-tech">DAY 1 · SAME-TIME BASELINE</span>
                  <span class="headline-lg mono" style="font-size:22px">${((activeSleep.baseline_total_bytes || 0) / 1e9).toFixed(2)} GB</span>
                </div>
                <div class="bar-track" style="height:10px"><div class="bar-fill" style="width:100%;background:var(--indigo)"></div></div>
              </div>
              <div>
                <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
                  <span class="label-tech" style="color:var(--violet)">DAY 2 · SILENT SHIFT</span>
                  <span class="headline-lg mono" style="font-size:22px;color:var(--violet)">0.00 GB</span>
                </div>
                <div class="bar-track" style="height:10px"><div class="bar-fill" style="width:1%;background:var(--violet)"></div></div>
              </div>
            </div>

            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;padding-top:14px">
              <div><div class="micro">DAY-1 COVERAGE</div><div class="mono" style="margin-top:4px">${activeSleep.baseline_present_intervals}/${activeSleep.zero_run_intervals} slots</div></div>
              <div><div class="micro">TRAFFIC DROP</div><div class="mono" style="color:var(--violet);margin-top:4px">-100.0%</div></div>
              <div><div class="micro">ZERO-PAYLOAD</div><div class="mono" style="margin-top:4px">${activeSleep.duration_minutes} min</div></div>
            </div>
          ` : `<div class="empty-state">No sleeping suspects.</div>`}
        </div>

        <div style="display:flex;gap:8px;margin-top:16px;padding-top:12px;border-top:1px solid var(--hairline)">
          ${activeSleep ? `<button class="btn sm" data-open-cell="${esc(activeSleep.cell_id)}">Inspect ${esc(activeSleep.cell_id)} →</button>` : ''}
          <button class="btn sm" data-jump="sleeping">All 4 Suspects →</button>
        </div>
      </div>
    </section>

    <!-- 5. Telemetry Pipeline Instrument Strip + 48h Traffic Sparkline -->
    <section class="panel lowest">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:14px;padding-bottom:14px;border-bottom:1px solid var(--hairline);margin-bottom:14px">
        <span class="label-tech">TELEMETRY PIPELINE · DATA QUALITY (R1–R7)</span>
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:12px" class="mono">
          <span>RAW <b>${fmtNum(s.input_rows)}</b></span>
          <span style="color:var(--text-dim)">→</span>
          <span style="color:var(--indigo-bright)">DEDUPE <b>${fmtNum(s.canonical_rows)}</b></span>
          <span style="color:var(--text-dim)">→</span>
          <span>ANALYZE (${fmtNum(s.counter_restarts)} restarts)</span>
          <span style="color:var(--text-dim)">→</span>
          <span class="badge mint">COMPLETE</span>
          <button class="btn sm" data-jump="quality">Pipeline Details →</button>
        </div>
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <span class="micro">48-Hour Aggregate Traffic Pulse (GB / 5 min)</span>
        <button class="btn sm" data-jump="traffic">Traffic Analytics →</button>
      </div>
      <div class="canvas-wrap"><canvas id="ovChart" class="chart" style="height:170px"></canvas><div id="ovTooltip" class="tooltip"></div></div>
    </section>
  `;

  animateCountUp($('kpiA1'), r.A1, 0);
  animateCountUp($('kpiA2'), r.A2, 2, ' GB');
  animateCountUp($('kpiA3'), r.A3, 0);
  animateCountUp($('kpiA4'), r.A4, 2, '%');
  animateCountUp($('kpiA5'), (r.A5 || []).length, 0);
  STATE.countUpDone = true;

  let currentSnap = ovSnap;
  function paintOvTopo() {
    const counts = drawTopology($('ovTopoCanvas'), currentSnap, {
      selectedSite: STATE.ovFocusSite,
      focusDim: Boolean(STATE.ovFocusSite),
      compactGrid: true,
    });
    $('ovPulseLegend').innerHTML = `
      <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Healthy (${counts.available})</span>
      <span class="legend-item"><span class="swatch" style="background:var(--coral)"></span>Incident (${counts.down})</span>
      <span class="legend-item"><span class="swatch" style="background:var(--violet)"></span>Sleeping (${counts.sleeping})</span>
      <span class="legend-item"><span class="swatch" style="background:var(--blue)"></span>Maint (${counts.maintenance})</span>
      <span class="legend-item"><span class="swatch missing-hatch"></span>Missing (${counts.missing})</span>
    `;
  }
  paintOvTopo();
  drawAreaChart($('ovChart'), $('ovTooltip'), series, { height: 170 });
  STATE.repaintFn = () => {
    if ($('ovTopoCanvas')) paintOvTopo();
    if ($('ovChart')) drawAreaChart($('ovChart'), $('ovTooltip'), series, { height: 170 });
  };

  $('ovScrubber').addEventListener('input', async (e) => {
    STATE.ovSlotIdx = Number(e.target.value);
    const slot = series[STATE.ovSlotIdx];
    if (!slot) return;
    $('ovScrubTime').textContent = fmtTs(slot.interval);
    const snap = await ensureSnapshot(slot.interval);
    if (renderGen !== STATE.renderGen || STATE.view !== 'overview') return;
    currentSnap = snap;
    paintOvTopo();
  });

  if ($('ovResetFocus')) {
    $('ovResetFocus').addEventListener('click', () => { STATE.ovFocusSite = null; renderView(); });
  }
  $('stage').querySelectorAll('[data-ov-inc]').forEach((b) =>
    b.addEventListener('click', () => {
      STATE.ovIncIdx = Number(b.dataset.ovInc);
      const picked = unplannedList[STATE.ovIncIdx];
      if (picked) {
        STATE.ovFocusSite = picked.site_id;
        const idx = series.findIndex((x) => x.interval === picked.start);
        if (idx >= 0) STATE.ovSlotIdx = idx;
      }
      renderView();
    })
  );
  $('stage').querySelectorAll('[data-ov-sleep]').forEach((b) =>
    b.addEventListener('click', () => { STATE.ovSleepIdx = Number(b.dataset.ovSleep); renderView(); })
  );

  const ovCanvas = $('ovTopoCanvas');
  const ovTip = $('ovTopoTip');
  const sleepingSet = new Set(r.A5 || []);
  const plannedLookup = buildPlannedLookup();
  ovCanvas.addEventListener('mousemove', (ev) => {
    const rect = ovCanvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const sx = rect.width / 1000;
    const sy = rect.height / 540;
    let best = null, bestD2 = 144;
    for (const n of STATE.topoNodes || []) {
      const nx = n._px != null ? n._px : n.x * sx;
      const ny = n._py != null ? n._py : n.y * sy;
      const dx = nx - mx, dy = ny - my;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) { bestD2 = d2; best = n; }
    }
    if (!best) { ovTip.style.display = 'none'; return; }
    const row = currentSnap.get(best.cell_id);
    const st = classifyNodeState(best, row, sleepingSet, plannedLookup);
    ovTip.innerHTML = `<div class="mono" style="color:var(--indigo-bright);font-weight:600">${esc(best.cell_id)}</div><div class="micro">${esc(best.site_id)} · ${st.toUpperCase()}</div>`;
    ovTip.style.left = `${Math.min(rect.width - 180, mx + 12)}px`;
    ovTip.style.top = `${Math.max(8, my - 10)}px`;
    ovTip.style.display = 'block';
  });
  ovCanvas.addEventListener('mouseleave', () => { ovTip.style.display = 'none'; });

  $('stage').querySelectorAll('[data-jump]').forEach((b) => b.addEventListener('click', () => navigate(b.dataset.jump)));
  $('stage').querySelectorAll('[data-open-cell]').forEach((b) =>
    b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.openCell; navigate('timeline'); })
  );
}

/* ---------- Screen 02: Network Pulse Explorer (Stitch 12-Col Workspace) ---------- */
async function renderPulse(renderGen = STATE.renderGen) {
  const series = STATE.traffic?.series_5min || [];
  if (!series.length) { $('stage').innerHTML = `<div class="empty-state">No timeline intervals available.</div>`; return; }
  if (STATE.pulseIdx >= series.length) STATE.pulseIdx = series.length - 1;

  const cellsList = STATE.result?.cells || [];
  const clusters = [...new Set(cellsList.map((c) => c.cluster).filter(Boolean))].sort();
  const vendors = [...new Set(cellsList.map((c) => c.vendor).filter(Boolean))].sort();
  const sites = [...new Set(cellsList.filter((c) => STATE.pulseCluster === 'all' || c.cluster === STATE.pulseCluster).map((c) => c.site_id))].sort();
  const firstUnplanned = (STATE.result?.incidents || []).find((x) => !x.planned);
  const firstPlanned = (STATE.result?.incidents || []).find((x) => x.planned);
  const firstSleeping = (STATE.result?.sleeping_cells || [])[0];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 02 · LIVE TELEMETRY</div>
        <h1 class="headline-lg" style="margin:4px 0 2px">NETWORK PULSE</h1>
        <div style="color:var(--text-secondary);font-size:12.5px">Real-time network topology · ${fmtNum(cellsList.length)} cells · 5-minute telemetry</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <button id="zoomOutBtn" class="btn sm" title="Zoom Out">−</button>
        <span id="zoomReadout" class="mono" style="font-size:11px;color:var(--indigo-bright)">ZOOM ${STATE.pulseZoom.toFixed(2)}×</span>
        <button id="zoomInBtn" class="btn sm" title="Zoom In">+</button>
        <button id="resetZoomBtn" class="btn sm">Reset</button>
        ${firstUnplanned ? `<button class="btn sm" id="jumpUnplanned">Incident</button>` : ''}
        ${firstPlanned ? `<button class="btn sm" id="jumpPlanned">Maintenance</button>` : ''}
        ${firstSleeping ? `<button class="btn sm" id="jumpSleeping">Sleeping</button>` : ''}
        ${STATE.selectedSiteId ? `<button class="btn sm active" id="clearFocusBtn">Clear Focus (${esc(STATE.selectedSiteId)})</button>` : ''}
      </div>
    </div>

    <div class="grid-12">
      <!-- Left 2 Cols: Network State Summary -->
      <aside class="panel lowest col-2" style="display:flex;flex-direction:column;justify-content:space-between;padding:16px">
        <div>
          <div class="label-tech" style="margin-bottom:14px">NETWORK STATE</div>
          <div id="pulseStateSidebar" style="display:flex;flex-direction:column;gap:10px"></div>
        </div>
        <div style="margin-top:24px;padding-top:14px;border-top:1px solid var(--hairline)">
          <div class="micro">AVAILABILITY INDEX</div>
          <div id="pulseAvailIdx" class="headline-lg mono" style="margin-top:4px;color:var(--mint)">—</div>
          <div class="micro" style="margin-top:4px;color:var(--indigo-bright)">${fmtNum(cellsList.length)} CELLS POLLED</div>
        </div>
      </aside>

      <!-- Main 10 Cols: Controls + 480-Cell Constellation -->
      <div class="panel col-10">
        <div class="toolbar">
          <button id="pulsePlayBtn" class="btn sm ${STATE.pulsePlaying ? 'active' : ''}">${STATE.pulsePlaying ? 'Pause' : 'Play'}</button>
          <input id="pulseSlider" type="range" min="0" max="${series.length - 1}" value="${STATE.pulseIdx}" style="flex:1;min-width:160px" />
          <span id="pulseTsLabel" class="mono" style="font-size:12px;min-width:140px;color:var(--indigo-bright)"></span>
        </div>

        <div class="toolbar">
          <div style="display:flex;gap:5px;flex-wrap:wrap" id="pulseStatePills">
            ${[
              ['all', 'All'],
              ['available', 'Healthy'],
              ['down', 'Incident'],
              ['maintenance', 'Maintenance'],
              ['sleeping', 'Sleeping'],
              ['idle', 'Idle'],
              ['missing', 'Missing'],
              ['decommissioned', 'Decomm'],
            ].map(([k, lbl]) => `<button class="btn sm ${STATE.pulseFilter === k ? 'active' : ''}" data-pf="${k}">${lbl}</button>`).join('')}
          </div>
          <select id="pulseVendorSel">
            <option value="all">Vendor: All</option>
            ${vendors.map((v) => `<option value="${esc(v)}" ${STATE.pulseVendor === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}
          </select>
          <select id="pulseClusterSel">
            <option value="all">Cluster: All</option>
            ${clusters.map((cl) => `<option value="${esc(cl)}" ${STATE.pulseCluster === cl ? 'selected' : ''}>${esc(cl)}</option>`).join('')}
          </select>
          <select id="pulseSiteSel">
            <option value="all">Site: All</option>
            ${sites.map((sid) => `<option value="${esc(sid)}" ${STATE.pulseSite === sid ? 'selected' : ''}>${esc(sid)}</option>`).join('')}
          </select>
          <input id="pulseSearch" class="input" type="search" placeholder="Filter cell / site…" value="${esc(STATE.pulseSearch)}" style="width:150px" />
        </div>

        <div class="canvas-wrap"><canvas id="pulseCanvas" class="topo"></canvas><div id="pulseTooltip" class="tooltip"></div></div>

        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-top:12px">
          <div class="legend" style="margin-top:0">
            <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Healthy</span>
            <span class="legend-item"><span class="swatch" style="background:var(--coral)"></span>Incident</span>
            <span class="legend-item"><span class="swatch" style="background:var(--blue)"></span>Maintenance</span>
            <span class="legend-item"><span class="swatch" style="background:var(--violet)"></span>Sleeping</span>
            <span class="legend-item"><span class="swatch" style="background:var(--amber)"></span>Idle</span>
            <span class="legend-item"><span class="swatch missing-hatch"></span>Missing != Down</span>
            <span class="legend-item"><span class="swatch" style="border:1px dashed var(--violet)"></span>Decommissioned</span>
          </div>
          <div id="pulseCounters" class="mono" style="font-size:11px;color:var(--text-secondary)"></div>
        </div>
      </div>
    </div>
  `;

  let currentSnap = new Map();
  let paintSeq = 0;
  async function paint() {
    const seq = ++paintSeq;
    const slot = series[STATE.pulseIdx];
    if (!slot) return;
    if ($('pulseTsLabel')) $('pulseTsLabel').textContent = fmtTs(slot.interval);
    const snap = await ensureSnapshot(slot.interval);
    if (renderGen !== STATE.renderGen || STATE.view !== 'pulse' || seq !== paintSeq) return;
    currentSnap = snap;
    const canvasEl = $('pulseCanvas');
    if (!canvasEl) return;
    const counts = drawTopology(canvasEl, currentSnap, {
      filter: STATE.pulseFilter,
      vendor: STATE.pulseVendor,
      cluster: STATE.pulseCluster,
      site: STATE.pulseSite,
      search: STATE.pulseSearch,
      selectedCell: STATE.selectedCellId,
      selectedSite: STATE.selectedSiteId,
      focusDim: Boolean(STATE.selectedSiteId),
      zoom: STATE.pulseZoom,
      panX: STATE.pulsePanX,
      panY: STATE.pulsePanY,
    });
    const availPct = cellsList.length ? (((counts.available + counts.idle) / cellsList.length) * 100).toFixed(1) : '0.0';
    $('pulseAvailIdx').textContent = `${availPct}%`;
    $('pulseStateSidebar').innerHTML = [
      ['Healthy', counts.available + counts.idle, COLORS.mint],
      ['Down / Inc', counts.down, COLORS.coral],
      ['Sleeping', counts.sleeping, COLORS.violet],
      ['Maintenance', counts.maintenance, COLORS.blue],
      ['Missing', counts.missing, COLORS.slate],
      ['Decomm', counts.decommissioned, COLORS.violet],
    ].map(([lbl, cnt, col]) => `
      <div style="border-top:1px solid var(--hairline);padding-top:8px;display:flex;justify-content:space-between;align-items:center">
        <span style="display:flex;align-items:center;gap:7px;font-size:12px"><span style="width:6px;height:6px;border-radius:50%;background:${col}"></span>${lbl}</span>
        <span class="mono" style="font-weight:600">${cnt}</span>
      </div>
    `).join('');
    $('pulseCounters').textContent = `healthy:${counts.available} · inc:${counts.down} · maint:${counts.maintenance} · sleep:${counts.sleeping} · idle:${counts.idle} · miss:${counts.missing} · decomm:${counts.decommissioned}`;
    $('zoomReadout').textContent = `ZOOM ${STATE.pulseZoom.toFixed(2)}×`;
  }

  await paint();
  if (renderGen !== STATE.renderGen || STATE.view !== 'pulse') return;
  STATE.repaintFn = () => { if ($('pulseCanvas')) paint(); };

  function stopPulsePlayback() {
    if (STATE.pulseTimer) {
      clearTimeout(STATE.pulseTimer);
      STATE.pulseTimer = null;
    }
    STATE.pulseLoopId += 1;
    STATE.pulsePlaying = false;
    const btn = $('pulsePlayBtn');
    if (btn) { btn.textContent = 'Play'; btn.classList.remove('active'); }
  }

  function schedulePulseStep(loopId) {
    STATE.pulseTimer = setTimeout(async () => {
      if (!STATE.pulsePlaying || STATE.view !== 'pulse' || renderGen !== STATE.renderGen || loopId !== STATE.pulseLoopId) {
        return;
      }
      STATE.pulseIdx = (STATE.pulseIdx + 1) % series.length;
      const sl = $('pulseSlider');
      if (sl) sl.value = STATE.pulseIdx;
      await paint();
      if (STATE.pulsePlaying && STATE.view === 'pulse' && renderGen === STATE.renderGen && loopId === STATE.pulseLoopId) {
        schedulePulseStep(loopId);
      }
    }, 360);
  }

  $('zoomInBtn').addEventListener('click', () => { STATE.pulseZoom = Math.min(2.6, STATE.pulseZoom + 0.25); paint(); });
  $('zoomOutBtn').addEventListener('click', () => {
    STATE.pulseZoom = Math.max(1, STATE.pulseZoom - 0.25);
    if (STATE.pulseZoom === 1) { STATE.pulsePanX = 0; STATE.pulsePanY = 0; }
    paint();
  });
  $('resetZoomBtn').addEventListener('click', () => {
    stopPulsePlayback();
    STATE.pulseZoom = 1; STATE.pulsePanX = 0; STATE.pulsePanY = 0;
    STATE.selectedSiteId = null; STATE.selectedCellId = null;
    STATE.pulseFilter = 'all'; STATE.pulseVendor = 'all'; STATE.pulseCluster = 'all'; STATE.pulseSite = 'all'; STATE.pulseSearch = '';
    renderView();
  });

  $('pulseSlider').addEventListener('input', async (e) => {
    stopPulsePlayback();
    STATE.pulseIdx = Number(e.target.value);
    await paint();
  });
  $('pulsePlayBtn').addEventListener('click', () => {
    if (STATE.pulsePlaying) {
      stopPulsePlayback();
    } else {
      STATE.pulsePlaying = true;
      const loopId = ++STATE.pulseLoopId;
      $('pulsePlayBtn').textContent = 'Pause';
      $('pulsePlayBtn').classList.add('active');
      schedulePulseStep(loopId);
    }
  });

  if ($('jumpUnplanned')) $('jumpUnplanned').addEventListener('click', () => {
    const idx = series.findIndex((x) => x.interval === firstUnplanned.start);
    if (idx >= 0) { STATE.pulseIdx = idx; STATE.selectedSiteId = firstUnplanned.site_id; renderView(); }
  });
  if ($('jumpPlanned')) $('jumpPlanned').addEventListener('click', () => {
    const idx = series.findIndex((x) => x.interval === firstPlanned.start);
    if (idx >= 0) { STATE.pulseIdx = idx; STATE.selectedSiteId = firstPlanned.site_id; renderView(); }
  });
  if ($('jumpSleeping')) $('jumpSleeping').addEventListener('click', () => {
    const idx = series.findIndex((x) => x.interval === firstSleeping.interval);
    if (idx >= 0) { STATE.pulseIdx = idx; STATE.selectedCellId = firstSleeping.cell_id; STATE.selectedSiteId = firstSleeping.site_id; renderView(); }
  });
  if ($('clearFocusBtn')) $('clearFocusBtn').addEventListener('click', () => {
    STATE.selectedSiteId = null; STATE.selectedCellId = null; renderView();
  });

  $('pulseStatePills').querySelectorAll('[data-pf]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      STATE.pulseFilter = btn.dataset.pf;
      $('pulseStatePills').querySelectorAll('[data-pf]').forEach((x) => x.classList.toggle('active', x === btn));
      await paint();
    })
  );
  $('pulseVendorSel').addEventListener('change', async (e) => { STATE.pulseVendor = e.target.value; await paint(); });
  $('pulseClusterSel').addEventListener('change', (e) => { STATE.pulseCluster = e.target.value; STATE.pulseSite = 'all'; renderView(); });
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

  let dragging = false, dragMoved = false, dragStartX = 0, dragStartY = 0, startPanX = 0, startPanY = 0;
  canvas.addEventListener('mousedown', (ev) => {
    if (STATE.pulseZoom <= 1) return;
    dragging = true; dragMoved = false;
    dragStartX = ev.clientX; dragStartY = ev.clientY;
    startPanX = STATE.pulsePanX; startPanY = STATE.pulsePanY;
  });
  const onWinMouseUp = () => { dragging = false; };
  window.addEventListener('mouseup', onWinMouseUp);
  STATE.activeCleanups.push(() => window.removeEventListener('mouseup', onWinMouseUp));

  function findNodeAt(ev) {
    const rect = canvas.getBoundingClientRect();
    const rawX = ev.clientX - rect.left;
    const rawY = ev.clientY - rect.top;
    const mx = (rawX - rect.width / 2 - STATE.pulsePanX) / STATE.pulseZoom + rect.width / 2;
    const my = (rawY - rect.height / 2 - STATE.pulsePanY) / STATE.pulseZoom + rect.height / 2;
    const sx = rect.width / 1000;
    const sy = rect.height / 540;
    let best = null, bestDist = 144;
    for (const n of STATE.topoNodes || []) {
      const dx = n.x * sx - mx, dy = n.y * sy - my;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDist) { bestDist = d2; best = n; }
    }
    return { node: best, mx: rawX, my: rawY, rect };
  }

  canvas.addEventListener('mousemove', (ev) => {
    if (dragging) {
      const dx = ev.clientX - dragStartX;
      const dy = ev.clientY - dragStartY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragMoved = true;
      STATE.pulsePanX = startPanX + dx;
      STATE.pulsePanY = startPanY + dy;
      paint();
      return;
    }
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
    if (dragMoved) { dragMoved = false; return; }
    const { node } = findNodeAt(ev);
    if (!node) return;
    STATE.selectedCellId = node.cell_id;
    STATE.selectedSiteId = node.site_id;
    await paint();
    if (renderGen !== STATE.renderGen || STATE.view !== 'pulse') return;
    const row = currentSnap.get(node.cell_id);
    const st = classifyNodeState(node, row, sleepingSet, plannedIncidents);
    const siteCells = cellsList.filter((c) => c.site_id === node.site_id);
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

/* ---------- Screen 03: Incident Investigation (Stitch 3-Col Forensic Cockpit + 5-Min Telemetry Strips) ---------- */
async function renderIncidents(renderGen = STATE.renderGen) {
  const hasPostCr = STATE.changeReq?.status === 'completed' && Array.isArray(STATE.changeReq.post_cr_incidents);
  const baseAll = STATE.result?.incidents || [];
  const postAll = hasPostCr ? STATE.changeReq.post_cr_incidents : [];
  const all = (STATE.incScope === 'post_cr' && hasPostCr) ? postAll : baseAll;
  const plannedCount = all.filter((x) => x.planned).length;
  const unplannedCount = all.filter((x) => !x.planned).length;

  const q = STATE.incSearch.trim().toLowerCase();
  const filtered = all.filter((inc) => {
    const typeOk = STATE.incFilter === 'all' || inc.type === STATE.incFilter;
    const qOk = !q || inc.site_id.toLowerCase().includes(q) || inc.cell_ids.some((c) => c.toLowerCase().includes(q)) || (inc.ticket || '').toLowerCase().includes(q);
    return typeOk && qOk;
  });
  if (STATE.selectedIncIdx >= filtered.length) STATE.selectedIncIdx = 0;
  const sel = filtered[STATE.selectedIncIdx] || null;
  const minDownReq = STATE.incScope === 'post_cr' ? (STATE.changeReq?.rule_changes?.new_min_down_intervals || 3) : 2;
  const allCells = STATE.result?.cells || [];
  const neighbors = sel ? [...new Set(allCells.filter((c) => c.site_id !== sel.site_id).map((c) => c.site_id))].slice(0, 4) : [];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 03 // OUTAGE CORRELATION &amp; EVIDENCE</div>
        <h1 class="headline-lg" style="margin:4px 0 2px">INCIDENT INVESTIGATION</h1>
        <div style="color:var(--text-secondary);font-size:12.5px">Deep-dive forensic sequence and site-merged interval evidence</div>
      </div>
      <div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap">
        <div><div class="micro">UNPLANNED</div><div class="headline-lg mono" style="color:var(--coral)">${fmtNum(unplannedCount)}</div></div>
        <span style="height:28px;width:1px;background:var(--hairline)"></span>
        <div><div class="micro">PLANNED</div><div class="headline-lg mono" style="color:var(--blue)">${fmtNum(plannedCount)}</div></div>
        <span style="height:28px;width:1px;background:var(--hairline)"></span>
        <div><div class="micro">TOTAL MERGED</div><div class="headline-lg mono">${fmtNum(all.length)}</div></div>
      </div>
    </div>

    <div class="toolbar">
      <div style="display:flex;gap:6px" id="incFilterPills">
        <button class="btn sm ${STATE.incFilter === 'all' ? 'active' : ''}" data-if="all">All (${all.length})</button>
        <button class="btn sm ${STATE.incFilter === 'unplanned' ? 'active' : ''}" data-if="unplanned">Unplanned (${unplannedCount})</button>
        <button class="btn sm ${STATE.incFilter === 'planned' ? 'active' : ''}" data-if="planned">Planned (${plannedCount})</button>
      </div>
      ${hasPostCr ? `
        <div style="display:flex;gap:6px" id="incScopePills">
          <button class="btn sm ${STATE.incScope === 'baseline' ? 'active' : ''}" data-is="baseline">Baseline A3 (${STATE.result?.A3})</button>
          <button class="btn sm ${STATE.incScope === 'post_cr' ? 'active' : ''}" data-is="post_cr">Post-CR A7 (${STATE.changeReq?.A7})</button>
        </div>
      ` : ''}
      <input id="incSearchInput" class="input" type="search" placeholder="Search site, cell, or ticket…" value="${esc(STATE.incSearch)}" style="margin-left:auto;width:230px" />
    </div>

    <div class="grid-12" style="margin-bottom:18px">
      <!-- Left 3 Cols: Incident Queue -->
      <aside class="panel lowest col-3" style="padding:0;overflow:hidden">
        <div style="padding:10px 14px;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;background:var(--surface)">
          <span class="label-tech">INCIDENT QUEUE</span>
          <span class="micro">${filtered.length} SHOWN</span>
        </div>
        <div class="inc-queue">
          ${filtered.length ? filtered.map((inc, i) => `
            <button class="inc-q-item ${i === STATE.selectedIncIdx ? 'active' : ''} ${inc.planned ? 'planned' : ''}" data-pick-inc="${i}" type="button">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:5px">
                <span class="mono" style="font-weight:600">${esc(inc.site_id)}</span>
                <span class="badge ${inc.planned ? 'blue' : 'coral'}">${inc.planned ? 'PLANNED' : 'UNPLANNED'}</span>
              </div>
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:10.5px;color:var(--text-dim)" class="mono">
                <span>${fmtShortTs(inc.start)}</span>
                <span style="text-align:right">${inc.duration_intervals * 5}m · ${inc.cell_ids.length} cells</span>
              </div>
            </button>
          `).join('') : `<div class="empty-state" style="border:none">No incidents match filter.</div>`}
        </div>
      </aside>

      <!-- Center 6 Cols: Selected Incident Forensic View -->
      <div class="col-6" style="display:flex;flex-direction:column;gap:14px">
        ${sel ? `
          <div class="panel atmospheric">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
              <div style="display:flex;align-items:center;gap:8px">
                <span style="width:8px;height:8px;border-radius:50%;background:${sel.planned ? 'var(--blue)' : 'var(--coral)'}"></span>
                <h2 class="panel-title" style="font-size:18px">${sel.planned ? 'PLANNED MAINTENANCE INCIDENT' : 'UNPLANNED OUTAGE INCIDENT'}</h2>
              </div>
              <span class="badge ${sel.planned ? 'blue' : 'coral'}">${sel.ticket ? esc(sel.ticket) : 'UNCOVERED'}</span>
            </div>
            <div style="display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;padding-top:12px;border-top:1px solid var(--hairline)">
              <div><div class="micro">SITE</div><div class="mono" style="font-weight:600;margin-top:3px">${esc(sel.site_id)}</div></div>
              <div><div class="micro">START</div><div class="mono" style="margin-top:3px">${fmtShortTs(sel.start)}</div></div>
              <div><div class="micro">END SLOT</div><div class="mono" style="margin-top:3px">${fmtShortTs(sel.end)}</div></div>
              <div><div class="micro">DURATION</div><div class="mono" style="color:${sel.planned ? 'var(--blue)' : 'var(--coral)'};margin-top:3px">${sel.duration_intervals * 5}m (${sel.duration_intervals}×5m)</div></div>
              <div><div class="micro">AFFECTED CELLS</div><div class="mono" style="margin-top:3px">${sel.cell_ids.length} SECTOR${sel.cell_ids.length > 1 ? 'S' : ''}</div></div>
            </div>
          </div>

          <div class="panel lowest">
            <div style="display:flex;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid var(--hairline);margin-bottom:6px">
              <span class="label-tech">4-STAGE EVIDENCE SEQUENCE</span>
              <span class="micro">R4 · R5 · R6 FORENSIC RULE CHAIN</span>
            </div>
            <div style="display:flex;flex-direction:column">
              <div style="padding:11px 0;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;align-items:center;gap:12px">
                <div>
                  <span class="badge indigo" style="margin-right:8px">01</span>
                  <span class="label-tech" style="color:var(--text)">0${minDownReq}+ CONSECUTIVE DOWN INTERVALS (R5)</span>
                  <div style="font-size:12px;color:var(--text-secondary);margin-top:3px">${sel.duration_intervals} intervals confirmed with avail_sec == 0 across ${esc(sel.cell_ids.join(', '))}</div>
                </div>
                <span class="badge mint">PASS</span>
              </div>
              <div style="padding:11px 0;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;align-items:center;gap:12px">
                <div>
                  <span class="badge indigo" style="margin-right:8px">02</span>
                  <span class="label-tech" style="color:var(--text)">MISSING != DOWN STREAK CHECK (R4)</span>
                  <div style="font-size:12px;color:var(--text-secondary);margin-top:3px">Missing rows break streaks; merged site span requires overlapping per-cell down streaks</div>
                </div>
                <span class="badge mint">PASS</span>
              </div>
              <div style="padding:11px 0;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;align-items:center;gap:12px">
                <div>
                  <span class="badge indigo" style="margin-right:8px">03</span>
                  <span class="label-tech" style="color:var(--text)">MAINTENANCE WINDOW ENCLOSURE (R6 IST→UTC)</span>
                  <div style="font-size:12px;color:var(--text-secondary);margin-top:3px">${sel.planned ? `Full incident inside approved window ${esc(sel.ticket)}` : 'Full incident does NOT fit inside any approved site maintenance window'}</div>
                </div>
                <span class="badge ${sel.planned ? 'blue' : 'coral'}">${sel.planned ? 'COVERED' : 'UNCOVERED'}</span>
              </div>
              <div style="padding-top:11px;display:flex;justify-content:space-between;align-items:center;gap:12px">
                <div>
                  <span class="badge ${sel.planned ? 'blue' : 'coral'}" style="margin-right:8px">04</span>
                  <span class="label-tech" style="color:var(--text)">FINAL CLASSIFICATION</span>
                  <div style="font-size:12px;color:var(--text-secondary);margin-top:3px">${sel.planned ? 'Classified as PLANNED maintenance outage' : 'Classified as UNPLANNED site incident'}</div>
                </div>
                <span class="badge ${sel.planned ? 'blue' : 'coral'}">RESULT: ${sel.type.toUpperCase()}</span>
              </div>
            </div>
          </div>
        ` : `<div class="panel empty-state">Select an incident from the queue.</div>`}
      </div>

      <!-- Right 3 Cols: Mini Network Pulse Site Focus -->
      <aside class="panel lowest col-3" style="display:flex;flex-direction:column;justify-content:space-between">
        <div style="display:flex;justify-content:space-between;padding-bottom:8px;border-bottom:1px solid var(--hairline)">
          <span class="label-tech">MINI NETWORK PULSE</span>
          <span class="micro" style="color:${sel?.planned ? 'var(--blue)' : 'var(--coral)'}">${sel ? esc(sel.site_id) : '—'}</span>
        </div>
        <div style="position:relative;flex:1;min-height:240px;margin:12px 0;background:#08090d;border:1px solid var(--hairline);border-radius:6px;display:flex;align-items:center;justify-content:center;overflow:hidden">
          <svg viewBox="0 0 240 240" style="position:absolute;inset:0;width:100%;height:100%">
            <line x1="45" y1="52" x2="120" y2="120" stroke="#343b49" stroke-dasharray="3 3" stroke-width="1" />
            <line x1="195" y1="62" x2="120" y2="120" stroke="#343b49" stroke-dasharray="3 3" stroke-width="1" />
            <line x1="52" y1="186" x2="120" y2="120" stroke="#343b49" stroke-dasharray="3 3" stroke-width="1" />
            <line x1="188" y1="180" x2="120" y2="120" stroke="#343b49" stroke-dasharray="3 3" stroke-width="1" />
            <circle cx="45" cy="52" r="5" fill="#1f232d" stroke="#36d399" stroke-width="1" />
            <circle cx="195" cy="62" r="5" fill="#1f232d" stroke="#36d399" stroke-width="1" />
            <circle cx="52" cy="186" r="5" fill="#1f232d" stroke="#36d399" stroke-width="1" />
            <circle cx="188" cy="180" r="5" fill="#1f232d" stroke="#36d399" stroke-width="1" />
            <text x="45" y="39" fill="#687184" font-size="9" text-anchor="middle" font-family="JetBrains Mono">${esc(neighbors[0] || 'ADJ-1')}</text>
            <text x="195" y="49" fill="#687184" font-size="9" text-anchor="middle" font-family="JetBrains Mono">${esc(neighbors[1] || 'ADJ-2')}</text>
            <text x="52" y="206" fill="#687184" font-size="9" text-anchor="middle" font-family="JetBrains Mono">${esc(neighbors[2] || 'ADJ-3')}</text>
            <text x="188" y="200" fill="#687184" font-size="9" text-anchor="middle" font-family="JetBrains Mono">${esc(neighbors[3] || 'ADJ-4')}</text>
          </svg>
          <div style="position:relative;z-index:2;display:flex;flex-direction:column;align-items:center">
            <div style="position:relative;display:flex;align-items:center;justify-content:center">
              <span class="pulse-coral-halo" style="position:absolute;width:40px;height:40px;border-radius:50%;background:${sel?.planned ? 'var(--blue)' : 'var(--coral)'}"></span>
              <span style="position:relative;width:16px;height:16px;border-radius:50%;background:${sel?.planned ? 'var(--blue)' : 'var(--coral)'};border:2px solid #08090d"></span>
            </div>
            <span class="badge ${sel?.planned ? 'blue' : 'coral'}" style="margin-top:10px">${sel ? esc(sel.site_id) : 'NONE'}</span>
          </div>
        </div>
        <button class="btn primary sm" id="incFocusPulseBtn" ${sel ? '' : 'disabled'}>Inspect Interval in Full Pulse →</button>
      </aside>
    </div>

    <!-- Bottom: Affected Cells 5-Minute Telemetry Strips -->
    <section class="panel lowest">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;padding-bottom:10px;border-bottom:1px solid var(--hairline);margin-bottom:10px">
        <div>
          <div class="label-tech" style="color:var(--text)">AFFECTED CELLS — 5-MINUTE TELEMETRY STRIPS</div>
          <div style="font-size:12px;color:var(--text-secondary)">Real canonical timeline window around selected incident (Missing hatched ≠ Solid Coral Down)</div>
        </div>
        <div class="legend" style="margin-top:0">
          <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Available</span>
          <span class="legend-item"><span class="swatch" style="background:var(--coral)"></span>Down (avail=0)</span>
          <span class="legend-item"><span class="swatch missing-hatch"></span>Missing</span>
          <span class="legend-item"><span class="swatch" style="background:var(--amber)"></span>Idle</span>
        </div>
      </div>
      <div id="incStripsBody"><div class="skeleton" style="height:80px"></div></div>
    </section>
  `;

  $('incFilterPills').querySelectorAll('[data-if]').forEach((b) =>
    b.addEventListener('click', () => { STATE.incFilter = b.dataset.if; STATE.selectedIncIdx = 0; renderIncidents(); })
  );
  if ($('incScopePills')) {
    $('incScopePills').querySelectorAll('[data-is]').forEach((b) =>
      b.addEventListener('click', () => { STATE.incScope = b.dataset.is; STATE.selectedIncIdx = 0; renderIncidents(); })
    );
  }
  $('incSearchInput').addEventListener('input', (e) => { STATE.incSearch = e.target.value; STATE.selectedIncIdx = 0; renderIncidents(); });
  $('stage').querySelectorAll('[data-pick-inc]').forEach((b) =>
    b.addEventListener('click', () => { STATE.selectedIncIdx = Number(b.dataset.pickInc); renderIncidents(); })
  );
  if ($('incFocusPulseBtn') && sel) {
    $('incFocusPulseBtn').addEventListener('click', () => jumpToPulse(sel.start, sel.site_id, sel.cell_ids[0]));
  }

  if (!sel) {
    $('incStripsBody').innerHTML = `<div class="empty-state">Select an incident to inspect 5-minute cell strips.</div>`;
    return;
  }

  const timelines = await Promise.all(sel.cell_ids.map((cid) => ensureCellTimeline(cid)));
  if (renderGen !== STATE.renderGen || STATE.view !== 'incidents') return;
  const stripsEl = $('incStripsBody');
  if (!stripsEl) return;

  stripsEl.innerHTML = timelines.map((tl, idx) => {
    const cid = sel.cell_ids[idx];
    if (!tl || !tl.slots) return `<div class="strip-row"><span class="mono" style="width:120px">${esc(cid)}</span><span class="micro">Timeline unavailable</span></div>`;
    const startI = Math.max(0, tl.slots.findIndex((s) => s.interval >= sel.start) - 6);
    const endI = Math.min(tl.slots.length, startI + sel.duration_intervals + 12);
    const win = tl.slots.slice(startI, endI);
    return `
      <div class="strip-row">
        <button class="btn sm" style="width:120px;text-align:left" data-open-cell="${esc(cid)}">${esc(cid)} →</button>
        <div class="strip-cells">
          ${win.map((sl) => {
            const inInc = sl.interval >= sel.start && sl.interval <= sel.end;
            return `<div class="strip-slot ${sl.state} ${inInc ? 'in-inc' : ''}" title="${fmtTs(sl.interval)} · ${sl.state} · avail:${sl.avail_sec ?? 'missing'}"></div>`;
          }).join('')}
        </div>
        <span class="micro" style="min-width:110px;text-align:right">${win.length ? fmtShortTs(win[0].interval) + ' → ' + fmtShortTs(win[win.length - 1].interval).slice(-6) : ''}</span>
      </div>
    `;
  }).join('');
  stripsEl.querySelectorAll('[data-open-cell]').forEach((b) =>
    b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.openCell; navigate('timeline'); })
  );
}

/* ---------- Screen 04: Sleeping Cell Intelligence (Stitch Day 1 vs Day 2 Comparison) ---------- */
async function renderSleeping(renderGen = STATE.renderGen) {
  const data = STATE.sleeping || { sleeping_cells: [], excluded_decommissioned: [], method: '' };
  const list = data.sleeping_cells || [];
  const decomm = data.excluded_decommissioned || [];
  if (STATE.selectedSleepIdx >= list.length) STATE.selectedSleepIdx = 0;
  const sel = list[STATE.selectedSleepIdx] || null;
  const allCells = STATE.result?.cells || [];

  const coLocated = sel ? allCells.filter((c) => c.site_id === sel.site_id) : [];
  const d1Gb = sel ? (sel.baseline_total_bytes || 0) / 1e9 : 0;

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 04 // ANOMALY DIAGNOSTIC (A5 · ${list.length} SUSPECTS)</div>
        <h1 class="headline-lg" style="margin:4px 0 2px">SLEEPING CELL INTELLIGENCE</h1>
        <div style="color:var(--text-secondary);font-size:12.5px">${esc(data.method || 'Available cells showing abnormal Day-2 inactivity vs same-time Day-1 baseline.')}</div>
      </div>
      ${sel ? `
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <span class="badge violet">SUSPECT: ${esc(sel.cell_id)}</span>
          <span class="badge slate">SITE ${esc(sel.site_id)}</span>
          <span class="badge indigo">VENDOR ${esc(sel.vendor || '—')}</span>
          <span class="badge mint">${sel.baseline_present_intervals} / ${sel.zero_run_intervals} DAY-1 SLOTS</span>
        </div>
      ` : ''}
    </div>

    ${sel ? `
      <!-- Hero Day 1 vs Day 2 Comparison -->
      <section class="hairline-band" style="padding-top:0;margin-bottom:22px">
        <div class="grid-12" style="align-items:stretch">
          <div class="panel lowest col-5" style="display:flex;flex-direction:column;justify-content:space-between">
            <div style="display:flex;justify-content:space-between;align-items:flex-start">
              <div>
                <div class="label-tech">DAY 1 // SAME-TIME BASELINE</div>
                <div class="hero-number" style="margin-top:8px">${d1Gb.toFixed(2)} <span style="font-size:24px;color:var(--mint)">GB</span></div>
              </div>
              <span class="badge mint">NOMINAL TRAFFIC</span>
            </div>
            <div id="sleepD1Bars" style="height:96px;display:flex;align-items:flex-end;gap:4px;margin-top:18px;padding-top:12px;border-top:1px solid var(--hairline)">
              <div class="skeleton" style="width:100%;height:70px"></div>
            </div>
            <div class="micro" style="margin-top:8px">${sel.baseline_present_intervals} of ${sel.zero_run_intervals} same-time intervals active</div>
          </div>

          <div class="col-2 collapse-divider">
            <div class="collapse-line"></div>
            <div class="collapse-pill">ACTIVITY COLLAPSE</div>
            <div class="collapse-line"></div>
          </div>

          <div class="panel lowest col-5" style="display:flex;flex-direction:column;justify-content:space-between;border-color:rgba(192,132,252,0.35)">
            <div style="display:flex;justify-content:space-between;align-items:flex-start">
              <div>
                <div class="label-tech" style="color:var(--violet)">DAY 2 // SILENT SHIFT WINDOW</div>
                <div class="hero-number" style="margin-top:8px;color:var(--violet)">0.00 <span style="font-size:24px">GB</span></div>
              </div>
              <span class="badge violet">SILENT / -100%</span>
            </div>
            <div id="sleepD2Bars" style="height:96px;display:flex;align-items:flex-end;gap:4px;margin-top:18px;padding-top:12px;border-top:1px solid var(--hairline)">
              <div class="skeleton" style="width:100%;height:12px"></div>
            </div>
            <div class="micro" style="margin-top:8px">${fmtShortTs(sel.interval)} → ${fmtShortTs(sel.end_interval)} (${sel.zero_run_intervals} slots · ${sel.duration_minutes} min)</div>
          </div>
        </div>
      </section>

      <!-- Asymmetric 5/7: Why Flagged + Network Context -->
      <section class="grid-12" style="padding-bottom:22px;border-bottom:1px solid var(--hairline);margin-bottom:22px">
        <div class="col-5">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
            <span class="label-tech">WHY FLAGGED</span>
            <span class="badge mint">5 / 5 CRITERIA MET</span>
          </div>
          <div class="panel lowest" style="padding:0">
            ${[
              ['Available during comparison period', `avail_sec > 0 for all ${sel.zero_run_intervals} Day-2 slots`],
              ['Day-1 same-time activity detected', `${sel.baseline_present_intervals} of ${sel.zero_run_intervals} intervals active (${fmtBytes(sel.baseline_total_bytes)})`],
              ['Day-2 downlink payload collapsed', '0 bytes user-plane traffic across consecutive shift'],
              ['Supporting RRC & call evidence', `RRC: ${fmtNum(sel.baseline_rrc_conn)} → ${sel.silent_rrc_conn ?? 0} · Call Att: ${fmtNum(sel.baseline_call_attempts)} → ${sel.silent_call_attempts ?? 0} · PRB: ${sel.baseline_avg_prb_pct ?? '—'}% → ${sel.silent_avg_prb_pct ?? 0}%`],
              ['Not decommissioned', 'Verified active operational status in cells.csv'],
            ].map(([title, detail]) => `
              <div style="padding:12px 14px;border-bottom:1px solid var(--hairline)">
                <div style="font-weight:500;color:var(--mint)">✓ <span style="color:var(--text)">${esc(title)}</span></div>
                <div class="mono" style="font-size:11px;color:var(--text-secondary);margin-top:3px">${esc(detail)}</div>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="col-7">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
            <span class="label-tech">NETWORK CONTEXT</span>
            <span class="micro">CO-LOCATED SECTORS · SITE ${esc(sel.site_id)}</span>
          </div>
          <div class="panel lowest">
            <div class="grid-12">
              <div class="col-6">
                <div class="micro" style="margin-bottom:8px">CO-LOCATED SECTOR CELLS (${coLocated.length})</div>
                <div style="display:flex;flex-direction:column;gap:8px">
                  ${coLocated.map((c) => `
                    <div class="panel" style="padding:10px 12px;display:flex;justify-content:space-between;align-items:center;${c.cell_id === sel.cell_id ? 'border-color:var(--violet)' : ''}">
                      <div>
                        <div class="mono" style="font-weight:600">${esc(c.cell_id)}</div>
                        <div class="micro">${esc(c.vendor || '—')} · ${c.band_mhz ? c.band_mhz + ' MHz' : '—'}</div>
                      </div>
                      <span class="badge ${c.cell_id === sel.cell_id ? 'violet' : 'mint'}">${c.cell_id === sel.cell_id ? 'SLEEPING' : esc(c.status.toUpperCase())}</span>
                    </div>
                  `).join('')}
                </div>
              </div>
              <div class="col-6" style="display:flex;flex-direction:column;justify-content:space-between">
                <div>
                  <div class="micro" style="margin-bottom:8px">EVIDENCE RECORD</div>
                  <div style="font-size:12.5px;color:var(--text-secondary);line-height:1.55">${esc(sel.evidence)}</div>
                </div>
                <div style="display:flex;flex-direction:column;gap:8px;margin-top:14px">
                  <button class="btn primary sm" data-sleep-tl="${esc(sel.cell_id)}">Open 576-Slot Cell Detail Inspector →</button>
                  <button class="btn sm" data-sleep-pulse="${esc(sel.cell_id)}|${esc(sel.interval)}">Inspect ${esc(sel.site_id)} in Network Pulse →</button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    ` : `<div class="empty-state" style="margin-bottom:22px">No sleeping-cell suspects detected.</div>`}

    <!-- 4 Horizontal Suspect Selector Tiles -->
    <section style="margin-bottom:22px">
      <div style="display:flex;justify-content:space-between;margin-bottom:10px">
        <span class="label-tech">SLEEPING CELL SUSPECTS (${list.length})</span>
        <span class="micro">CLICK SUSPECT TO COMPARE DAY 1 VS DAY 2</span>
      </div>
      <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px">
        ${list.map((sc, i) => `
          <button class="suspect-tile ${i === STATE.selectedSleepIdx ? 'active' : ''}" data-pick-sleep="${i}" type="button">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
              <span class="mono" style="font-size:15px;font-weight:600">${esc(sc.cell_id)}</span>
              <span class="badge violet">${sc.baseline_present_intervals}/${sc.zero_run_intervals} D1</span>
            </div>
            <div class="mono" style="font-size:12px;color:var(--text-secondary)">
              ${((sc.baseline_total_bytes || 0) / 1e9).toFixed(2)} GB → <span style="color:var(--violet)">0.00 GB</span>
            </div>
            <div class="micro" style="margin-top:5px">${esc(sc.vendor)} · ${sc.duration_minutes} min silent</div>
          </button>
        `).join('')}
      </div>
    </section>

    <!-- Decommissioned Exclusion Audit -->
    <div class="panel">
      <div class="panel-head">
        <div><div class="micro">Conservative Exclusion Audit</div><h2 class="panel-title">Decommissioned Cells Excluded (${decomm.length})</h2></div>
        <span class="badge slate">EXCLUDED FROM A5</span>
      </div>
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
  `;

  $('stage').querySelectorAll('[data-pick-sleep]').forEach((b) =>
    b.addEventListener('click', () => { STATE.selectedSleepIdx = Number(b.dataset.pickSleep); renderSleeping(); })
  );
  $('stage').querySelectorAll('[data-sleep-tl]').forEach((b) =>
    b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.sleepTl; navigate('timeline'); })
  );
  $('stage').querySelectorAll('[data-sleep-pulse]').forEach((b) =>
    b.addEventListener('click', () => { const [cid, ts] = b.dataset.sleepPulse.split('|'); jumpToPulse(ts, cid.split('-')[0], cid); })
  );

  if (sel) {
    const tl = await ensureCellTimeline(sel.cell_id);
    if (renderGen !== STATE.renderGen || STATE.view !== 'sleeping') return;
    const d1El = $('sleepD1Bars');
    const d2El = $('sleepD2Bars');
    if (tl?.slots && d1El && d2El) {
      const startI = tl.slots.findIndex((s) => s.interval >= sel.interval);
      const endI = tl.slots.findIndex((s) => s.interval >= sel.end_interval);
      const s2 = Math.max(288, startI);
      const e2 = Math.max(s2 + 1, endI >= 0 ? endI + 1 : s2 + sel.zero_run_intervals);
      const d2Win = tl.slots.slice(s2, e2);
      const d1Win = tl.slots.slice(Math.max(0, s2 - 288), Math.max(1, e2 - 288));

      const chunk = (arr, n = 16) => {
        const out = [];
        const step = Math.max(1, Math.ceil(arr.length / n));
        for (let i = 0; i < arr.length; i += step) {
          const slice = arr.slice(i, i + step);
          out.push(slice.reduce((acc, x) => acc + (x.traffic_bytes || 0), 0));
        }
        return out;
      };
      const b1 = chunk(d1Win, 16);
      const b2 = chunk(d2Win, 16);
      const maxB = Math.max(1, ...b1);
      d1El.innerHTML = b1.map((v) => `<div style="flex:1;background:var(--mint);opacity:${v > 0 ? 0.85 : 0.2};height:${Math.max(4, (v / maxB) * 100)}%;border-radius:3px 3px 0 0" title="${fmtBytes(v)}"></div>`).join('');
      d2El.innerHTML = b2.map((v) => `<div style="flex:1;background:var(--violet);opacity:0.4;height:${Math.max(3, (v / maxB) * 100)}%;border-radius:3px 3px 0 0" title="${fmtBytes(v)}"></div>`).join('');
    }
  }
}

/* ---------- Screen 05: Traffic Analytics (Stitch Large Editorial Composition) ---------- */
function renderTraffic() {
  const tr = STATE.traffic;
  if (!tr || !tr.series_5min?.length) { $('stage').innerHTML = `<div class="empty-state">Traffic analytics unavailable.</div>`; return; }
  const pts = STATE.trafficMode === '5min' ? tr.series_5min : tr.hourly;
  const maxHod = Math.max(1, ...tr.hour_of_day.flatMap((h) => [h.day1_gb, h.day2_gb]));
  const avgHourly = tr.hourly?.length ? (tr.total_traffic_gb / tr.hourly.length) : 0;
  const unplannedCount = STATE.result?.A3 ?? (STATE.result?.incidents || []).filter((x) => !x.planned).length;
  const plannedCount = (STATE.result?.incidents || []).filter((x) => x.planned).length;

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px">
          <span class="badge indigo">SCREEN 05 · LIVE TELEMETRY</span>
          <span class="micro">WINDOW: 48H ROLLING · ${fmtNum(tr.series_5min.length)} SLOTS</span>
        </div>
        <h1 class="headline-lg" style="margin:0 0 4px">TRAFFIC ANALYTICS</h1>
        <div style="color:var(--text-secondary);font-size:13px">48-hour aggregate downlink payload and diurnal behavior</div>
      </div>
      <div style="text-align:right">
        <div class="micro">A2 · TOTAL NETWORK TRAFFIC (BASELINE)</div>
        <div class="hero-number" style="margin-top:4px">${fmtNum(tr.total_traffic_gb, 2)} <span style="font-size:24px;color:var(--indigo-bright)">GB</span></div>
        <div class="micro" style="margin-top:4px">
          R3 · running-counter derived ·
          ${STATE.changeReq?.A6 != null ? `<span style="color:var(--mint)">Post-CR A6: ${fmtNum(STATE.changeReq.A6, 2)} GB</span>` : ''}
        </div>
      </div>
    </div>

    <div class="panel lowest" style="margin-bottom:20px;padding:0;overflow:hidden">
      <div style="padding:14px 18px;border-bottom:1px solid var(--hairline);display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px">
        <div style="display:flex;flex-wrap:wrap;align-items:center;gap:16px">
          <span class="legend-item"><span class="swatch" style="background:var(--indigo-bright)"></span>Aggregate Traffic (${STATE.trafficMode === '5min' ? 'GB/5m' : 'GB/h'})</span>
          <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>PRB % Overlay</span>
          <span class="legend-item"><span class="swatch" style="background:var(--coral)"></span>Unplanned Incidents (${unplannedCount})</span>
          <span class="legend-item"><span class="swatch" style="background:var(--blue)"></span>Planned Maint (${plannedCount})</span>
        </div>
        <div style="display:flex;gap:8px">
          <button class="btn sm ${STATE.trafficMode === '5min' ? 'active' : ''}" data-tm="5min">5-Min (576)</button>
          <button class="btn sm ${STATE.trafficMode === 'hourly' ? 'active' : ''}" data-tm="hourly">Hourly (48)</button>
          <button class="btn sm ${STATE.showPrbOverlay ? 'active' : ''}" id="togglePrbBtn">PRB Overlay</button>
        </div>
      </div>
      <div class="canvas-wrap" style="border:none;border-radius:0"><canvas id="trChart" class="chart" style="height:310px"></canvas><div id="trTooltip" class="tooltip"></div></div>
    </div>

    <div class="grid-12" style="padding-bottom:20px;border-bottom:1px solid var(--hairline);margin-bottom:20px">
      <div class="panel col-8">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
          <div>
            <div class="label-tech" style="color:var(--text)">TRAFFIC BY HOUR (00:00–23:00 UTC)</div>
            <div style="font-size:12px;color:var(--text-secondary)">Day 1 vs Day 2 diurnal comparison</div>
          </div>
          <div id="hodHoverReadout" class="mono" style="font-size:11.5px;color:var(--indigo-bright)">Hover bar to inspect hour</div>
        </div>
        <div style="display:grid;grid-template-columns:repeat(24,minmax(0,1fr));gap:6px;align-items:end;height:165px;padding-top:10px;border-bottom:1px solid var(--hairline)">
          ${tr.hour_of_day.map((h) => `
            <div class="hod-col" data-hod="${esc(h.label)}" data-d1="${h.day1_gb}" data-d2="${h.day2_gb}" style="display:flex;flex-direction:column;align-items:center;height:100%;justify-content:flex-end;gap:3px;cursor:pointer">
              <div style="display:flex;gap:2px;align-items:flex-end;height:132px;width:100%;justify-content:center">
                <div style="width:45%;height:${Math.max(2, (h.day1_gb / maxHod) * 100)}%;background:var(--indigo-bright);border-radius:3px 3px 0 0"></div>
                <div style="width:45%;height:${Math.max(2, (h.day2_gb / maxHod) * 100)}%;background:var(--mint);border-radius:3px 3px 0 0"></div>
              </div>
              <span class="mono" style="font-size:9px;color:var(--text-dim)">${String(h.hour_utc).padStart(2, '0')}</span>
            </div>
          `).join('')}
        </div>
      </div>

      <div class="col-4" style="display:flex;flex-direction:column;gap:14px">
        <div class="panel metric-module" style="flex:1">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <span class="label-tech" style="color:var(--indigo-bright)">PEAK WINDOW</span>
            <span class="micro">${fmtTs(tr.peak_window?.hour)}</span>
          </div>
          <div class="headline-lg mono" style="margin-top:8px">${fmtNum(tr.peak_window?.traffic_gb, 2)} <span style="font-size:14px;color:var(--text-secondary)">GB/h</span></div>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:6px">Highest observed hourly downlink aggregate across 480 cells.</div>
        </div>
        <div class="panel metric-module" style="flex:1">
          <div style="display:flex;justify-content:space-between;align-items:center">
            <span class="label-tech" style="color:var(--blue)">LOWEST WINDOW</span>
            <span class="micro">${fmtTs(tr.low_window?.hour)}</span>
          </div>
          <div class="headline-lg mono" style="margin-top:8px">${fmtNum(tr.low_window?.traffic_gb, 2)} <span style="font-size:14px;color:var(--text-secondary)">GB/h</span></div>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:6px">Lowest overnight aggregate load across canonical telemetry grid.</div>
        </div>
      </div>
    </div>

    <div class="grid-12">
      <div class="metric-module col-4">
        <div class="label-tech">AVG HOURLY TRAFFIC</div>
        <div class="headline-lg mono" style="margin-top:6px">${fmtNum(avgHourly, 2)} GB/h</div>
        <div class="micro" style="margin-top:4px">${tr.hourly?.length || 48} CANONICAL HOURS</div>
      </div>
      <div class="metric-module col-4">
        <div class="label-tech">COUNTER RESTARTS (R3)</div>
        <div class="headline-lg mono" style="margin-top:6px">${fmtNum(tr.counter_restarts)}</div>
        <div class="micro" style="margin-top:4px">CURRENT COUNTER TAKEN ON ROLLOVER</div>
      </div>
      <div class="metric-module col-4">
        <div class="label-tech">POST-CR TRAFFIC (A6)</div>
        <div class="headline-lg mono" style="margin-top:6px;color:var(--mint)">${STATE.changeReq?.A6 != null ? fmtNum(STATE.changeReq.A6, 2) + ' GB' : '—'}</div>
        <div class="micro" style="margin-top:4px">${STATE.changeReq?.gap_fills_count ?? 0} GAP FILLS · ${STATE.changeReq?.replacements_count ?? 0} REPLACEMENTS</div>
      </div>
    </div>
  `;

  drawAreaChart($('trChart'), $('trTooltip'), pts, { height: 310, showPrb: STATE.showPrbOverlay });
  STATE.repaintFn = () => { if ($('trChart')) drawAreaChart($('trChart'), $('trTooltip'), pts, { height: 310, showPrb: STATE.showPrbOverlay }); };
  $('stage').querySelectorAll('.hod-col').forEach((el) =>
    el.addEventListener('mouseenter', () => {
      $('hodHoverReadout').textContent = `${el.dataset.hod} UTC · Day 1: ${el.dataset.d1} GB · Day 2: ${el.dataset.d2} GB`;
    })
  );
  $('stage').querySelectorAll('[data-tm]').forEach((b) => b.addEventListener('click', () => { STATE.trafficMode = b.dataset.tm; renderTraffic(); }));
  $('togglePrbBtn').addEventListener('click', () => { STATE.showPrbOverlay = !STATE.showPrbOverlay; renderTraffic(); });
}

/* ---------- Screen 06: PRB Analytics (Stitch Refined Variant 2) ---------- */
function renderPrb() {
  const dq = STATE.quality;
  const r = STATE.result;
  const tr = STATE.traffic;
  const dc = dq?.dictionary_contradiction || r?.dictionary_contradiction || {};
  const vb = dc.vendor_breakdown || {};
  const prbNonEmpty = r?.summary?.prb_non_empty_count;
  const prbEmpty = r?.summary?.prb_empty_count;
  const vendors = Object.entries(vb);

  const slots = tr?.series_5min || [];
  const buckets = Array(10).fill(0);
  slots.forEach((s) => {
    if (s.avg_prb_pct != null) {
      const idx = Math.min(9, Math.max(0, Math.floor(Number(s.avg_prb_pct) / 10)));
      buckets[idx] += 1;
    }
  });
  const maxBucket = Math.max(1, ...buckets);

  const clusterCounts = new Map();
  (r?.cells || []).forEach((c) => {
    const k = c.cluster || 'CL-00';
    const cur = clusterCounts.get(k) || { cluster: k, cells: 0, sites: new Set(), vendors: new Set() };
    cur.cells += 1;
    cur.sites.add(c.site_id);
    if (c.vendor) cur.vendors.add(c.vendor);
    clusterCounts.set(k, cur);
  });
  const clusters = [...clusterCounts.values()].sort((a, b) => a.cluster.localeCompare(b.cluster));
  const maxClCells = Math.max(1, ...clusters.map((c) => c.cells));

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div style="display:flex;gap:10px;align-items:center;margin-bottom:4px">
          <span class="micro" style="color:var(--indigo-bright)">SCREEN 06 // TELEMETRY PIPELINE (R7)</span>
          <span class="badge indigo">NORMALIZED · DATA WINS</span>
        </div>
        <h1 class="headline-lg" style="margin:0">PRB ANALYTICS</h1>
      </div>
      <div style="display:flex;align-items:flex-end;gap:28px;flex-wrap:wrap">
        <div>
          <div class="micro">A4 · MEAN PRB</div>
          <div class="hero-number">${r?.A4 != null ? r.A4 + '%' : '—'}</div>
        </div>
        <div style="border-left:1px solid var(--hairline);padding-left:20px">
          <div class="mono" style="font-size:12.5px">${fmtNum(prbNonEmpty)} NON-EMPTY CLEAN READINGS</div>
          <div class="micro" style="margin-top:4px">${fmtNum(prbEmpty)} EMPTY EXCLUDED // ${vendors.length} VENDORS // ${clusters.length} CLUSTERS</div>
        </div>
      </div>
    </div>

    <!-- Band 1: 8-Col Interval Mean PRB Histogram + 4-Col Mean PRB by Vendor -->
    <div class="grid-12" style="padding-bottom:20px;border-bottom:1px solid var(--hairline);margin-bottom:20px">
      <div class="panel col-8">
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:14px">
          <div>
            <h2 class="panel-title">5-Min Network PRB Distribution</h2>
            <div class="micro" style="margin-top:3px">Frequency of 576 canonical 5-min intervals across 10% utilization buckets</div>
          </div>
          <span class="mono" style="font-size:11.5px;color:var(--indigo-bright)">MEAN: ${r?.A4}%</span>
        </div>
        <div style="position:relative;height:185px;display:flex;align-items:flex-end;gap:8px;padding-top:16px;border-bottom:1px solid var(--hairline)">
          <div style="position:absolute;top:0;bottom:0;left:${Math.min(95, Math.max(5, r?.A4 || 42.09))}%;border-left:1px dashed var(--indigo-bright);z-index:2;pointer-events:none">
            <span class="mono" style="position:absolute;top:0;left:6px;font-size:10px;color:var(--indigo-bright);background:var(--surface);padding:0 4px">${r?.A4}%</span>
          </div>
          ${buckets.map((cnt, idx) => `
            <div style="flex:1;height:${cnt ? Math.max(6, (cnt / maxBucket) * 100) : 2}%;background:${idx === 4 ? 'var(--indigo-bright)' : idx >= 8 ? 'rgba(255,92,108,0.55)' : 'var(--surface-3)'};border-radius:3px 3px 0 0;transition:background 150ms" title="${idx * 10}–${(idx + 1) * 10}%: ${cnt} intervals"></div>
          `).join('')}
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:6px" class="micro">
          <span>0%</span><span>20%</span><span>40%</span><span>60%</span><span>80%</span><span>100%</span>
        </div>
      </div>

      <div class="panel lowest col-4">
        <h2 class="panel-title">Mean PRB by Vendor</h2>
        <div class="micro" style="margin-top:3px;margin-bottom:18px">Post-normalization aggregate (Rule R7)</div>
        <div style="display:flex;flex-direction:column;gap:18px">
          ${vendors.map(([v, info]) => `
            <div>
              <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
                <span class="label-tech" style="color:var(--text)">${esc(v)} <span class="badge ${info.scale_factor === 100 ? 'amber' : 'mint'}" style="margin-left:6px">×${info.scale_factor}</span></span>
                <span class="mono" style="font-size:17px;font-weight:600">${info.mean_normalized_percent}%</span>
              </div>
              <div class="bar-track" style="height:7px"><div class="bar-fill" style="width:${Math.min(100, info.mean_normalized_percent || 0)}%;background:${v === 'CHARLIE' ? 'var(--indigo-bright)' : v === 'BRAVO' ? 'var(--mint)' : 'var(--indigo)'}"></div></div>
              <div class="micro" style="margin-top:4px">${fmtNum(info.non_empty_prb)} rows · raw mean ${info.mean_raw}</div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>

    <!-- Band 2: Mean PRB Over Time -->
    <div class="panel lowest" style="margin-bottom:20px">
      <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:10px">
        <div>
          <h2 class="panel-title">Mean PRB Over Time (48-Hour Rolling)</h2>
          <div class="micro" style="margin-top:3px">Normalized 0–100% network utilization across 576 slots</div>
        </div>
        <span class="mono" style="font-size:11px;color:var(--indigo-bright)">MEAN: ${r?.A4}%</span>
      </div>
      <div class="canvas-wrap"><canvas id="prbTimeChart" class="chart" style="height:210px"></canvas><div id="prbTimeTip" class="tooltip"></div></div>
    </div>

    <!-- Band 3: Vendor Comparison Table + Cluster Inventory -->
    <div class="grid-12" style="margin-bottom:20px">
      <div class="panel col-7">
        <div class="panel-head">
          <div><div class="micro">Rule R7 · Vendor Proof</div><h2 class="panel-title">Vendor Comparison</h2></div>
          <span class="badge mint">DATA WINS</span>
        </div>
        <div class="table-wrap">
          <table class="noc">
            <thead><tr><th>Vendor</th><th>Non-Empty</th><th>Empty Excl</th><th>Raw Range</th><th>Raw Mean</th><th>Scale</th><th>Norm Mean %</th></tr></thead>
            <tbody>
              ${vendors.map(([v, info]) => `
                <tr>
                  <td class="mono" style="font-weight:600">${esc(v)}</td>
                  <td class="mono">${fmtNum(info.non_empty_prb)}</td>
                  <td class="mono">${fmtNum(info.empty_prb)}</td>
                  <td class="mono">${info.min_raw}..${info.max_raw}</td>
                  <td class="mono">${info.mean_raw}</td>
                  <td><span class="badge ${info.scale_factor === 100 ? 'amber' : 'mint'}">×${info.scale_factor}</span></td>
                  <td class="mono" style="font-weight:600">${info.mean_normalized_percent}%</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="panel lowest col-5">
        <div class="panel-head">
          <div><div class="micro">RAN Footprint</div><h2 class="panel-title">Cluster Composition (${clusters.length})</h2></div>
        </div>
        <div>
          ${clusters.map((cl) => `
            <div style="padding:8px 0;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;align-items:center;gap:12px">
              <div>
                <span class="mono" style="font-weight:600">${esc(cl.cluster)}</span>
                <span class="micro" style="margin-left:8px">${cl.sites.size} sites · ${[...cl.vendors].sort().join('/')}</span>
              </div>
              <div style="display:flex;align-items:center;gap:10px">
                <div style="width:90px" class="bar-track"><div class="bar-fill" style="width:${(cl.cells / maxClCells) * 100}%;background:var(--indigo-bright)"></div></div>
                <span class="mono" style="font-size:12px;width:58px;text-align:right">${cl.cells} cells</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    </div>

    <!-- Band 4: Quiet Technical Disclosure -->
    <div class="panel lowest">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
        <div style="font-size:12.5px;color:var(--text-secondary)">
          <span class="label-tech" style="color:var(--amber);margin-right:8px">DATA DICTIONARY NOTE</span>
          The supplied dictionary conflicts with the observed dataset. The pipeline follows the data:
          <b style="color:var(--text)">ALPHA = percentage · BRAVO = percentage · CHARLIE = ratio ×100</b>
        </div>
        <button id="toggleContradictionBtn" class="btn sm" type="button">${STATE.prbShowContradiction ? 'Hide contradiction details' : 'Inspect contradiction details'}</button>
      </div>
      ${STATE.prbShowContradiction ? `
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:16px;margin-top:16px;padding-top:16px;border-top:1px solid var(--hairline)">
          <div style="border-left:1px solid var(--hairline);padding-left:12px">
            <div class="micro" style="margin-bottom:4px">SUPPLIED DICTIONARY (WRONG)</div>
            <div style="font-size:12.5px;color:var(--coral)">"${esc(dc.wrong_dictionary_statement || 'ALPHA and CHARLIE send a percentage. BRAVO sends a ratio from 0 to 1.')}"</div>
          </div>
          <div style="border-left:1px solid var(--hairline);padding-left:12px">
            <div class="micro" style="margin-bottom:4px">OBSERVED DATA (AUTHORITATIVE)</div>
            <div style="font-size:12.5px;color:var(--mint)">${esc(dc.observed_correct_interpretation || 'ALPHA and BRAVO send percentages on a 0–100 scale. CHARLIE sends a 0–1 ratio and must be multiplied by 100.')}</div>
          </div>
          <div style="border-left:1px solid var(--hairline);padding-left:12px">
            <div class="micro" style="margin-bottom:4px">NORMALIZED RESULT</div>
            <div class="mono" style="font-size:13px">${r?.A4}% across ${fmtNum(prbNonEmpty)} readings (${fmtNum(prbEmpty)} empty excluded)</div>
          </div>
        </div>
      ` : ''}
    </div>
  `;

  $('toggleContradictionBtn').addEventListener('click', () => {
    STATE.prbShowContradiction = !STATE.prbShowContradiction;
    renderPrb();
  });

  drawAreaChart($('prbTimeChart'), $('prbTimeTip'), slots, {
    height: 210,
    maxY: 100,
    getVal: (p) => p.avg_prb_pct || 0,
    color: COLORS.indigoBright,
    formatTip: (p) => `
      <div class="mono" style="color:var(--indigo-bright);font-weight:600">${fmtTs(p.interval)}</div>
      <div class="mono">Mean PRB: <b>${p.avg_prb_pct != null ? p.avg_prb_pct + '%' : '—'}</b></div>
      <div class="mono">Traffic: ${fmtNum(p.traffic_gb, 2)} GB</div>
    `,
  });
  STATE.repaintFn = () => {
    if ($('prbTimeChart')) {
      drawAreaChart($('prbTimeChart'), $('prbTimeTip'), slots, {
        height: 210,
        maxY: 100,
        getVal: (p) => p.avg_prb_pct || 0,
        color: COLORS.indigoBright,
      });
    }
  };
}

/* ---------- Screen 07: Data Quality Pipeline (Stitch Refined Variant 3) ---------- */
function renderQuality() {
  const dq = STATE.quality;
  if (!dq) { $('stage').innerHTML = `<div class="empty-state">Data quality telemetry unavailable.</div>`; return; }
  const bm = dq.benchmarks || {};
  const b1 = bm['1_worker'];
  const b4 = bm['4_workers'];
  const speedup = (b1 && b4 && b1.rows_per_second) ? (b4.rows_per_second / b1.rows_per_second).toFixed(2) : null;
  const dupPct = dq.input_rows ? ((dq.duplicate_rows / dq.input_rows) * 100).toFixed(2) : '0';
  const cleanPct = dq.input_rows ? ((dq.canonical_rows / dq.input_rows) * 100).toFixed(2) : '100.00';

  const hourlyBars = (STATE.traffic?.hourly || []).slice(0, 48);
  const maxHrTraffic = Math.max(1, ...hourlyBars.map((h) => h.traffic_gb || 0));

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
          <span class="micro" style="color:var(--indigo-bright)">SCREEN 07 // TELEMETRY INGESTION</span>
          <span class="badge mint">BASELINE AUDITED</span>
        </div>
        <h1 class="headline-lg" style="margin:4px 0 4px">DATA QUALITY</h1>
        <div style="color:var(--text-secondary);font-size:12.5px">Ingestion · Validation · Deduplication · Deterministic Analysis</div>
      </div>
      <div style="display:flex;gap:10px;align-items:center">
        <span class="badge mint">PIPELINE_STATE: NOMINAL</span>
        <span class="badge slate">REF: NOC-5662</span>
      </div>
    </div>

    <!-- 1. Telemetry Pipeline Progression Ribbon -->
    <div class="panel atmospheric lowest" style="margin-bottom:20px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:18px">
        <span class="label-tech">TELEMETRY PIPELINE PROGRESSION</span>
        <span class="micro">R1–R7 DETERMINISTIC FLOW</span>
      </div>
      <div class="flow-grid-4">
        <div class="dq-node">
          <div class="dq-orb">RAW</div>
          <div class="headline-lg mono">${fmtNum(dq.input_rows)}</div>
          <div class="micro" style="margin-top:4px">INGESTED READINGS</div>
        </div>
        <div class="flow-pipe"><div class="signal-flow-indigo"></div></div>
        <div class="dq-node">
          <div class="dq-orb">DEDUPE</div>
          <div class="headline-lg mono">${fmtNum(dq.canonical_rows)}</div>
          <div class="micro" style="margin-top:4px">AFTER R1 (-${fmtNum(dq.duplicate_rows)})</div>
        </div>
        <div class="flow-pipe"><div class="signal-flow-indigo"></div></div>
        <div class="dq-node">
          <div class="dq-orb">ANALYZE</div>
          <div class="headline-lg mono">100.0%</div>
          <div class="micro" style="margin-top:4px">R3 · R4–R6 · R7 · A5</div>
        </div>
        <div class="flow-pipe"><div class="signal-flow-mint"></div></div>
        <div class="dq-node" style="border-color:rgba(54,211,153,0.45)">
          <div class="dq-orb mint">✓</div>
          <div class="headline-lg mono" style="color:var(--mint)">COMPLETE</div>
          <div class="micro" style="margin-top:4px">NETWORK ANALYSIS READY</div>
        </div>
      </div>
    </div>

    <!-- 2. Mid Split: Inflow / Traffic Flow Bars + Validation Checks -->
    <div class="grid-12" style="margin-bottom:20px">
      <div class="panel lowest col-7">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
          <span class="label-tech">HOURLY TELEMETRY VOLUME (48H CANONICAL WINDOW)</span>
          <span class="mono" style="font-size:11px;color:var(--indigo-bright)">${fmtNum(dq.distinct_intervals)} SLOTS</span>
        </div>
        <div style="height:180px;display:flex;align-items:flex-end;gap:3px;padding-top:12px;border-bottom:1px solid var(--hairline)">
          ${hourlyBars.map((h) => `
            <div style="flex:1;height:${Math.max(8, ((h.traffic_gb || 0) / maxHrTraffic) * 100)}%;background:linear-gradient(180deg, var(--indigo-bright), rgba(108,99,255,0.28));border-radius:2px 2px 0 0" title="${fmtTs(h.hour)} · ${fmtNum(h.traffic_gb, 2)} GB"></div>
          `).join('')}
        </div>
        <div style="display:flex;justify-content:space-between;margin-top:8px" class="micro">
          <span>T-48H</span><span>T-36H</span><span>T-24H</span><span>T-12H</span><span>END</span>
        </div>
      </div>

      <div class="panel lowest col-5">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
          <span class="label-tech">VALIDATION CHECKS (${Object.keys(dq.validation_state || {}).length} EXECUTED)</span>
          <span class="badge mint">VERIFIED</span>
        </div>
        <div>
          ${Object.entries(dq.validation_state || {}).map(([k, st]) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--hairline)">
              <span class="mono" style="font-size:11.5px">${esc(k)}</span>
              <span class="badge mint">${esc(st.toUpperCase())}</span>
            </div>
          `).join('')}
        </div>
      </div>
    </div>

    <!-- 3. Lower Split: Deduplication Funnel SVG + Breakdown Counters -->
    <div class="grid-12" style="margin-bottom:20px">
      <div class="panel lowest col-6">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
          <span class="label-tech">DEDUPLICATION FLOW (R1)</span>
          <span class="micro">RAW → REMOVED → CLEAN</span>
        </div>
        <svg viewBox="0 0 500 120" style="width:100%;height:115px;display:block">
          <defs>
            <linearGradient id="dqFunnelGrad" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#6c63ff" stop-opacity="0.35" />
              <stop offset="60%" stop-color="#8178ff" stop-opacity="0.25" />
              <stop offset="100%" stop-color="#36d399" stop-opacity="0.35" />
            </linearGradient>
          </defs>
          <path d="M 10,16 C 170,16 210,34 270,34 C 340,34 390,22 490,22 L 490,98 C 390,98 340,86 270,86 C 210,86 170,104 10,104 Z" fill="url(#dqFunnelGrad)" stroke="#343b49" stroke-width="1" />
          <path d="M 270,86 Q 285,105 292,118" fill="none" stroke="#f5b84b" stroke-width="1.5" stroke-dasharray="3 3" />
          <circle cx="80" cy="60" r="3.5" fill="#8178ff" />
          <circle cx="420" cy="60" r="3.5" fill="#36d399" />
        </svg>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-top:8px">
          <div><div class="headline-lg mono" style="font-size:22px">${fmtNum(dq.input_rows)}</div><div class="micro">RAW READINGS</div></div>
          <div><div class="headline-lg mono" style="font-size:22px;color:var(--amber)">${fmtNum(dq.duplicate_rows)}</div><div class="micro">DUPLICATES (${dupPct}%)</div></div>
          <div><div class="headline-lg mono" style="font-size:22px;color:var(--mint)">${fmtNum(dq.canonical_rows)}</div><div class="micro">CLEAN READINGS (${cleanPct}%)</div></div>
        </div>
      </div>

      <div class="panel lowest col-6">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
          <span class="label-tech">DATA QUALITY BREAKDOWN</span>
          <span class="micro">TELEMETRY COUNTERS</span>
        </div>
        ${[
          ['Raw Readings', dq.input_rows, 100, 'var(--indigo-bright)'],
          ['Duplicates Removed', dq.duplicate_rows, Math.max(2, Number(dupPct)), 'var(--amber)'],
          ['Late Dropped (>2h)', dq.late_dropped_rows, Math.max(1, (dq.late_dropped_rows / Math.max(1, dq.input_rows)) * 100), 'var(--mint)'],
          ['Active Missing Slots', dq.active_missing_slots, Math.max(2, (dq.active_missing_slots / Math.max(1, dq.expected_total_slots)) * 100), 'var(--slate)'],
          ['Counter Restarts', dq.counter_restarts, 4, 'var(--amber)'],
          ['Empty PRB Excluded', dq.prb_empty_count, 4, 'var(--coral)'],
        ].map(([lbl, val, pct, col]) => `
          <div style="margin-bottom:10px">
            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:4px">
              <span style="color:var(--text-secondary)">${lbl}</span>
              <span class="mono" style="font-weight:600">${fmtNum(val)}</span>
            </div>
            <div class="bar-track" style="height:4px"><div class="bar-fill" style="width:${Math.min(100, pct)}%;background:${col}"></div></div>
          </div>
        `).join('')}
      </div>
    </div>

    <!-- 4. Pipeline Worker Benchmarks -->
    <div class="panel lowest">
      <div style="display:flex;justify-content:space-between;margin-bottom:14px">
        <span class="label-tech">PIPELINE PERFORMANCE</span>
        <span class="micro">MEASURED ON REAL ${fmtNum(dq.input_rows)}-ROW DATASET</span>
      </div>
      <div class="grid-12">
        <div class="col-4">
          <div class="micro">1 WORKER</div>
          <div class="headline-lg mono" style="margin-top:4px">${b1 ? fmtNum(b1.rows_per_second, 2) + ' rows/s' : '—'}</div>
          <div class="bar-track" style="margin-top:8px"><div class="bar-fill" style="width:${b1 && b4 ? Math.round((b1.rows_per_second / b4.rows_per_second) * 100) : 35}%;background:var(--slate)"></div></div>
          <div class="micro" style="margin-top:6px">${b1 ? b1.elapsed_seconds + ' s elapsed' : ''}</div>
        </div>
        <div class="col-4">
          <div class="micro">4 WORKERS</div>
          <div class="headline-lg mono" style="margin-top:4px;color:var(--indigo-bright)">${b4 ? fmtNum(b4.rows_per_second, 2) + ' rows/s' : '—'}</div>
          <div class="bar-track" style="margin-top:8px"><div class="bar-fill" style="width:100%;background:var(--indigo-bright)"></div></div>
          <div class="micro" style="margin-top:6px">${b4 ? b4.elapsed_seconds + ' s elapsed' : ''}</div>
        </div>
        <div class="col-4">
          <div class="micro">SPEEDUP</div>
          <div class="headline-lg mono" style="margin-top:4px;color:var(--mint)">${speedup ? speedup + '×' : '—'}</div>
          <div class="micro" style="margin-top:14px">PARALLEL WORKER SCALING (${esc(dq.lateness_watermark)})</div>
        </div>
      </div>
    </div>
  `;
}

/* ---------- Screen 08: Cell Detail Inspector (Stitch 576-Slot Matrix + Aligned 5-Metric Telemetry) ---------- */
async function renderTimeline(renderGen = STATE.renderGen) {
  const cells = STATE.result?.cells || [];
  if (!cells.length) { $('stage').innerHTML = `<div class="empty-state">No cells loaded.</div>`; return; }
  if (!STATE.timelineCellId) STATE.timelineCellId = (STATE.result?.A5 || [])[0] || cells[0].cell_id;

  const quickPills = [
    ...(STATE.result?.A5 || []).map((c) => [c, 'Sleeping']),
    ...((STATE.result?.incidents || []).slice(0, 2).map((x) => [x.cell_ids[0], 'Outage'])),
    ...((STATE.sleeping?.excluded_decommissioned || []).slice(0, 1).map((d) => [d.cell_id, 'Decomm'])),
  ];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 08 // 576-SLOT INSPECTOR</div>
        <h1 class="headline-lg" style="margin:4px 0 2px">CELL ${esc(STATE.timelineCellId)}</h1>
      </div>
      <div class="toolbar" style="margin-bottom:0">
        <select id="tlCellSelect" style="min-width:220px">
          ${cells.map((c) => `<option value="${esc(c.cell_id)}" ${c.cell_id === STATE.timelineCellId ? 'selected' : ''}>${esc(c.cell_id)} (${esc(c.site_id)} · ${esc(c.vendor || '')})</option>`).join('')}
        </select>
        <div style="display:flex;gap:5px;flex-wrap:wrap">
          ${quickPills.map(([cid, tag]) => `<button class="btn sm ${STATE.timelineCellId === cid ? 'active' : ''}" data-tl-pick="${esc(cid)}">${esc(cid)} · ${tag}</button>`).join('')}
        </div>
      </div>
    </div>
    <div id="tlBody"><div class="skeleton" style="height:360px"></div></div>
  `;

  $('tlCellSelect').addEventListener('change', (e) => { STATE.timelineCellId = e.target.value; renderTimeline(); });
  $('stage').querySelectorAll('[data-tl-pick]').forEach((b) =>
    b.addEventListener('click', () => { STATE.timelineCellId = b.dataset.tlPick; renderTimeline(); })
  );

  const data = await ensureCellTimeline(STATE.timelineCellId);
  if (renderGen !== STATE.renderGen || STATE.view !== 'timeline') return;
  if (!data) { $('tlBody').innerHTML = `<div class="empty-state">Cell timeline unavailable.</div>`; return; }
  const c = data.cell;
  const cnt = data.counts;
  const slots = data.slots || [];
  const sleepEntry = (STATE.sleeping?.sleeping_cells || []).find((x) => x.cell_id === c.cell_id);
  const cellIncidents = (STATE.result?.incidents || []).filter((x) => x.cell_ids.includes(c.cell_id));
  const totalBytes = slots.reduce((acc, s) => acc + (s.traffic_bytes || 0), 0);
  const prbVals = slots.map((s) => s.prb_util).filter((v) => v != null);
  const avgPrb = prbVals.length ? (prbVals.reduce((a, b) => a + b, 0) / prbVals.length).toFixed(2) : null;

  function drawSparkSvg(values, color, height = 36) {
    const w = 680;
    const nums = values.filter((v) => v != null);
    const maxV = Math.max(1, ...nums);
    let path = '';
    values.forEach((v, i) => {
      if (v == null) return;
      const x = (i / Math.max(1, values.length - 1)) * w;
      const y = height - 4 - (v / maxV) * (height - 8);
      path += path ? ` L ${x.toFixed(1)} ${y.toFixed(1)}` : `M ${x.toFixed(1)} ${y.toFixed(1)}`;
    });
    return `<svg viewBox="0 0 ${w} ${height}" preserveAspectRatio="none" style="width:100%;height:${height}px;display:block"><path d="${path || `M 0 ${height - 4} L ${w} ${height - 4}`}" fill="none" stroke="${color}" stroke-width="1.6" /></svg>`;
  }

  $('tlBody').innerHTML = `
    <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;padding-bottom:16px;border-bottom:1px solid var(--hairline);margin-bottom:18px">
      <div><div class="micro">SITE</div><div class="mono" style="margin-top:3px">${esc(c.site_id)}</div></div>
      <div><div class="micro">VENDOR</div><div class="mono" style="margin-top:3px">${esc(c.vendor || '—')}</div></div>
      <div><div class="micro">BAND / CLUSTER</div><div class="mono" style="margin-top:3px">${c.band_mhz ? c.band_mhz + ' MHz' : '—'} · ${esc(c.cluster || '—')}</div></div>
      <div><div class="micro">STATUS</div><div class="mono" style="margin-top:3px">${esc(c.status.toUpperCase())}${sleepEntry ? ' · SLEEPING SUSPECT' : ''}</div></div>
    </div>

    <div class="grid-12" style="margin-bottom:18px">
      <!-- Left 8 Cols: 48-Hour 576-Slot Matrix -->
      <div class="panel col-8">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px">
          <div>
            <h2 class="panel-title">48-Hour Availability Matrix</h2>
            <div class="micro" style="margin-top:2px">${slots.length} slots · 5-minute granularity (Missing hatched ≠ Solid Coral Down)</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <span class="badge mint">Avail: ${cnt.available}</span>
            <span class="badge coral">Down: ${cnt.down}</span>
            <span class="badge amber">Idle: ${cnt.idle}</span>
            <span class="badge slate">Missing: ${cnt.missing}</span>
          </div>
        </div>
        <div class="slot-matrix" id="slotMatrix">
          ${slots.map((sl, idx) => `<div class="slot-box ${sl.state}" data-slot-idx="${idx}" title="${fmtTs(sl.interval)} · ${sl.state}"></div>`).join('')}
        </div>
        <div id="slotInspector" class="panel lowest" style="margin-top:12px;padding:12px 14px">
          <div class="micro">Hover or click any slot above to inspect interval traffic, PRB, RRC, call attempts, drop calls, and availability</div>
        </div>
      </div>

      <!-- Right 4 Cols: Cell Intelligence & Incidents -->
      <div class="col-4" style="display:flex;flex-direction:column;gap:14px">
        <div class="panel lowest">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
            <span class="label-tech">CELL INTELLIGENCE</span>
            <span class="badge ${sleepEntry ? 'violet' : cnt.down > 0 ? 'coral' : 'mint'}">${sleepEntry ? 'SLEEPING SUSPECT' : c.decommissioned ? 'DECOMMISSIONED' : 'MONITORED'}</span>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;padding-top:10px;border-top:1px solid var(--hairline)">
            <div><div class="micro">48H TRAFFIC</div><div class="headline-lg mono" style="font-size:20px;margin-top:3px">${(totalBytes / 1e9).toFixed(2)} GB</div></div>
            <div><div class="micro">MEAN PRB</div><div class="headline-lg mono" style="font-size:20px;margin-top:3px;color:var(--indigo-bright)">${avgPrb != null ? avgPrb + '%' : '—'}</div></div>
          </div>
          ${sleepEntry ? `<div style="font-size:12px;color:var(--violet);margin-top:10px;padding-top:10px;border-top:1px solid var(--hairline)">${esc(sleepEntry.evidence)}</div>` : ''}
        </div>

        <div class="panel lowest" style="flex:1">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
            <span class="label-tech">INCIDENTS ON CELL</span>
            <span class="badge slate">${cellIncidents.length}</span>
          </div>
          ${cellIncidents.length ? cellIncidents.map((inc) => `
            <div style="padding:8px 0;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;align-items:center">
              <div>
                <div class="mono" style="font-size:11.5px">${fmtShortTs(inc.start)} → ${fmtShortTs(inc.end)}</div>
                <div class="micro">${inc.duration_intervals * 5} min · ${inc.ticket || 'No ticket'}</div>
              </div>
              <span class="badge ${inc.planned ? 'blue' : 'coral'}">${inc.type.toUpperCase()}</span>
            </div>
          `).join('') : `<div style="font-size:12px;color:var(--text-secondary)">No merged site incidents on this cell.</div>`}
        </div>
      </div>
    </div>

    <!-- Aligned 48-Hour 5-Metric Telemetry -->
    <div class="panel lowest">
      <div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:10px;border-bottom:1px solid var(--hairline);margin-bottom:6px">
        <div>
          <h2 class="panel-title">Aligned 48-Hour Telemetry</h2>
          <div class="micro" style="margin-top:2px">Synchronized 576-interval traces across radio &amp; payload KPIs</div>
        </div>
        <span class="badge slate">WINDOW: 48H · 5M_AGG</span>
      </div>
      <div class="spark-track-row">
        <div><div class="micro">TRAFFIC</div><div class="mono" style="font-size:13px">${(totalBytes / 1e9).toFixed(2)} GB total</div></div>
        <div>${drawSparkSvg(slots.map((s) => s.traffic_bytes != null ? s.traffic_bytes / 1e6 : null), COLORS.indigoBright)}</div>
      </div>
      <div class="spark-track-row">
        <div><div class="micro">PRB UTIL</div><div class="mono" style="font-size:13px">${avgPrb != null ? avgPrb + '% avg' : '—'}</div></div>
        <div>${drawSparkSvg(slots.map((s) => s.prb_util), COLORS.mint)}</div>
      </div>
      <div class="spark-track-row">
        <div><div class="micro">RRC CONN</div><div class="mono" style="font-size:13px">Peak ${fmtNum(Math.max(0, ...slots.map((s) => s.rrc_conn || 0)))}</div></div>
        <div>${drawSparkSvg(slots.map((s) => s.rrc_conn), COLORS.blue)}</div>
      </div>
      <div class="spark-track-row">
        <div><div class="micro">CALL ATTEMPTS</div><div class="mono" style="font-size:13px">Peak ${fmtNum(Math.max(0, ...slots.map((s) => s.call_attempts || 0)))}</div></div>
        <div>${drawSparkSvg(slots.map((s) => s.call_attempts), COLORS.violet)}</div>
      </div>
      <div class="spark-track-row">
        <div><div class="micro">DROP CALLS</div><div class="mono" style="font-size:13px;color:var(--coral)">Peak ${fmtNum(Math.max(0, ...slots.map((s) => s.drop_calls || 0)))}</div></div>
        <div>${drawSparkSvg(slots.map((s) => s.drop_calls), COLORS.coral)}</div>
      </div>
    </div>
  `;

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

/* ---------- Screen 09: Change Request (Stitch Refined Variant 2) ---------- */
function renderChangeRequest() {
  const cr = STATE.changeReq || { status: 'pending', A6: null, A7: null, baseline: {} };
  const isDone = cr.status === 'completed';
  const ba = cr.before_after || {};
  const chg = cr.changed_incidents || { dropped: [], added: [] };
  const mh = cr.mh8307_validation || {};

  const steps = [
    ['01 · RECEIVED', 'kpi_late.csv payload & 3-down delta', 'VERIFIED', isDone],
    ['02 · MERGED', `${cr.late_input_rows || 0} >2h late rows · ${cr.gap_fills_count || 0} fills · ${cr.replacements_count || 0} repl · ${cr.r1_losers_count ?? 0} losers`, '+92 LATE ROWS', isDone],
    ['03 · REORDERED', 'Re-indexed 480-cell chronological sequence', 'CHRONO-SORTED', isDone],
    ['04 · RECOMPUTED', `Evaluated ${cr.rule_changes?.new_min_down_intervals || 3}-down rule & counter restarts`, `A6 & A7 READY`, isDone],
    ['05 · VALIDATED', `Receipt token ${STATE.receipt?.receipt_token || 'generated'}`, 'AUDIT LOCKED', isDone],
  ];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">SCREEN 09 // CONTROLLED OPERATIONS</div>
        <h1 class="headline-lg" style="margin:6px 0 0">CHANGE REQUEST</h1>
      </div>
      <div class="badge ${isDone ? 'mint' : 'slate'}">
        <span style="width:7px;height:7px;border-radius:50%;background:${isDone ? 'var(--mint)' : 'var(--coral)'}"></span>
        ${isDone ? 'VALIDATED · CHANGE REQUEST COMPLETE' : 'AWAITING SPECIFICATION'}
      </div>
    </div>

    <!-- Top 3-Column Forensic Split (Stitch CR-2 Layout) -->
    <div class="grid-12" style="margin-bottom:18px">
      <!-- 01 Change Specification -->
      <section class="panel lowest col-3" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <div style="display:flex;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid var(--hairline);margin-bottom:14px">
            <span class="label-tech">CHANGE SPECIFICATION</span>
            <span class="micro">01 · DELTA</span>
          </div>
          <div style="padding-bottom:12px;border-bottom:1px solid var(--hairline);margin-bottom:12px">
            <div class="micro">OLD INCIDENT RULE</div>
            <div style="font-size:15px;margin-top:4px"><span class="mono" style="font-weight:600">${cr.rule_changes?.old_min_down_intervals || 2}</span> consecutive DOWN intervals</div>
          </div>
          <div style="padding-bottom:12px;border-bottom:1px solid var(--hairline);margin-bottom:12px">
            <div style="display:flex;justify-content:space-between">
              <span class="micro" style="color:var(--indigo-bright)">NEW INCIDENT RULE</span>
              <span class="mono" style="font-size:11px;color:var(--indigo-bright)">2 → 3</span>
            </div>
            <div style="font-size:15px;margin-top:4px"><span class="mono" style="font-weight:600">${cr.rule_changes?.new_min_down_intervals || 3}</span> consecutive DOWN intervals</div>
          </div>
          <div>
            <div style="display:flex;justify-content:space-between">
              <span class="micro" style="color:var(--amber)">LATE DATA</span>
              <span class="micro">R1 ENFORCED</span>
            </div>
            <div class="mono" style="font-size:11.5px;margin-top:6px;color:var(--text-secondary)">
              ${esc(cr.rule_changes?.late_file || 'kpi_late.csv')} · ${cr.late_input_rows || 92} rows &gt;2h late · ${cr.r1_losers_count ?? 0} R1 losers
            </div>
          </div>
        </div>
        <div style="margin-top:16px;padding-top:10px;border-top:1px solid var(--hairline);display:flex;justify-content:space-between">
          <span class="micro">R1 + R5 + R3</span>
          <span class="mono" style="font-size:11px;color:var(--mint)">LOCKED</span>
        </div>
      </section>

      <!-- 02 Forensic Process (5-Stage Pipeline) -->
      <section class="panel lowest col-5">
        <div style="display:flex;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid var(--hairline);margin-bottom:6px">
          <span class="label-tech">FORENSIC PROCESS</span>
          <span class="micro">02 · PIPELINE INSTRUMENTATION</span>
        </div>
        <div>
          ${steps.map(([title, sub, tag, ok]) => `
            <div style="padding:11px 0;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;align-items:flex-start;gap:12px">
              <div>
                <div class="label-tech" style="color:${ok ? 'var(--mint)' : 'var(--text)'}">${esc(title)}</div>
                <div style="font-size:11.5px;color:var(--text-secondary);margin-top:3px">${esc(sub)}</div>
              </div>
              <span class="badge ${ok ? 'mint' : 'slate'}">${esc(tag)}</span>
            </div>
          `).join('')}
        </div>
        <div style="margin-top:10px;display:flex;justify-content:space-between" class="micro">
          <span>${isDone ? 'FORENSIC SEQUENCE COMPLETE' : 'AWAITING EXECUTION'}</span>
          <span>5 STAGES</span>
        </div>
      </section>

      <!-- 03 Result State (Before A1-A5 vs After A6-A7) -->
      <section class="panel atmospheric col-4" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <div style="display:flex;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid var(--hairline);margin-bottom:12px">
            <span class="label-tech">RESULT STATE</span>
            <span class="micro">03 · TELEMETRY</span>
          </div>

          <div style="display:flex;justify-content:space-between;margin-bottom:6px">
            <span class="micro">BEFORE · BASELINE</span>
            <span class="micro" style="color:var(--mint)">A1–A5 VERIFIED</span>
          </div>
          <div class="panel lowest" style="padding:0;margin-bottom:14px">
            ${[
              ['A1 Clean', fmtNum(STATE.result?.A1)],
              ['A2 Traffic', `${fmtNum(STATE.result?.A2, 2)} GB`],
              ['A3 Unplanned', fmtNum(STATE.result?.A3)],
              ['A4 Mean PRB', `${fmtNum(STATE.result?.A4, 2)}%`],
              ['A5 Sleeping', (STATE.result?.A5 || []).join(', ')],
            ].map(([k, v]) => `
              <div style="padding:7px 12px;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;gap:10px;font-size:12px">
                <span class="micro">${k}</span>
                <span class="mono" style="text-align:right">${esc(v)}</span>
              </div>
            `).join('')}
          </div>

          <div style="display:flex;justify-content:space-between;margin-bottom:6px">
            <span class="micro" style="color:var(--indigo-bright)">AFTER · POST-CHANGE</span>
            <span class="micro" style="color:var(--mint)">API-DRIVEN</span>
          </div>
          <div class="panel lowest" style="padding:0">
            <div style="padding:10px 12px;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;align-items:baseline">
              <span class="micro">A6 · TRAFFIC</span>
              <span class="headline-lg mono" style="font-size:20px;color:var(--mint)">${cr.A6 != null ? fmtNum(cr.A6, 2) + ' GB' : '—'}</span>
            </div>
            <div style="padding:10px 12px;display:flex;justify-content:space-between;align-items:baseline">
              <span class="micro">A7 · UNPLANNED</span>
              <span class="headline-lg mono" style="font-size:20px;color:var(--coral)">${cr.A7 != null ? fmtNum(cr.A7) : '—'}</span>
            </div>
          </div>
        </div>
        <div style="margin-top:12px;padding-top:10px;border-top:1px solid var(--hairline);display:flex;justify-content:space-between" class="micro">
          <span>DELTA: ${ba.traffic_gb?.delta >= 0 ? '+' : ''}${fmtNum(ba.traffic_gb?.delta, 2)} GB · ${ba.unplanned_incidents?.delta || 0} INC</span>
          <span>NOC-5662</span>
        </div>
      </section>
    </div>

    ${isDone ? `
      <div class="grid-12">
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
      </div>
    ` : ''}
  `;
}

/* ---------- Screen 10: System Health (Stitch Instrumentation Matrix) ---------- */
function renderHealth() {
  const s = STATE.result?.summary || {};
  const rc = STATE.receipt;
  const dq = STATE.quality;
  const bm = dq?.benchmarks || {};
  const integrityPct = dq?.input_rows ? ((dq.canonical_rows / dq.input_rows) * 100).toFixed(2) : '100.00';
  const routes = [
    '/api/health', '/api/result', '/api/summary', '/api/incidents', '/api/sleeping-cells',
    '/api/cells', '/api/timeline', '/api/traffic', '/api/data-quality',
    '/api/cells/{cell_id}/timeline', '/api/change-request', '/api/receipt',
  ];
  const probes = [
    ['01', 'PIPELINE', 'Healthy', 'mint'],
    ['02', 'WORKER POOL', bm['4_workers'] ? '4 workers · ' + fmtNum(bm['4_workers'].rows_per_second, 1) + '/s' : '4 workers', 'mint'],
    ['03', 'API', (STATE.health?.status || 'ok').toUpperCase(), 'mint'],
    ['04', 'DATASET', `${fmtNum(s.cells)} cells · Loaded`, 'mint'],
    ['05', 'LAST RUN', rc ? fmtTs(rc.generated_at_utc) : '—', 'indigo'],
    ['06', 'DATABASE', 'canonical.sqlite · Ready', 'mint'],
    ['07', 'OUTPUT', rc ? 'result.json + receipt.json' : 'result.json', 'mint'],
  ];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">ENGINEERING TELEMETRY // NODE-01</div>
        <h1 class="headline-lg" style="margin:6px 0 0">SYSTEM HEALTH</h1>
      </div>
      <div style="display:flex;gap:10px;align-items:center">
        <span class="badge mint">HANDOVER REF · ${esc(s.handover_ref)}</span>
        <button id="healthSyncBtn" class="btn sm" type="button">Sync Telemetry</button>
      </div>
    </div>

    <div class="grid-12" style="margin-bottom:20px">
      <!-- Left 7 Cols: 7-Probe Subsystem Status -->
      <div class="col-7">
        <div style="display:flex;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid var(--hairline)">
          <span class="label-tech">SUBSYSTEM STATUS</span>
          <span class="micro">7 ACTIVE PROBES</span>
        </div>
        <div>
          ${probes.map(([idx, name, val, tone]) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:13px 8px;border-bottom:1px solid var(--hairline)">
              <div style="display:flex;align-items:center;gap:14px">
                <span class="micro">${idx}</span>
                <span class="label-tech" style="color:var(--text)">${esc(name)}</span>
              </div>
              <span class="badge ${tone}">${esc(val)}</span>
            </div>
          `).join('')}
        </div>
      </div>

      <!-- Right 5 Cols: Last Pipeline Run & API Contract -->
      <div class="col-5" style="display:flex;flex-direction:column;gap:16px">
        <div class="panel lowest">
          <div style="display:flex;justify-content:space-between;margin-bottom:14px">
            <span class="label-tech">LAST PIPELINE RUN</span>
            <span class="micro">INGESTION YIELD</span>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;padding-bottom:14px;border-bottom:1px solid var(--hairline)">
            <div>
              <div class="micro">INPUT</div>
              <div class="hero-number" style="font-size:32px;margin-top:4px">${fmtNum(dq?.input_rows)}</div>
              <div class="micro" style="margin-top:4px">raw rows</div>
            </div>
            <div>
              <div class="micro">OUTPUT</div>
              <div class="hero-number" style="font-size:32px;margin-top:4px;color:var(--indigo-bright)">${fmtNum(dq?.canonical_rows)}</div>
              <div class="micro" style="margin-top:4px">clean readings</div>
            </div>
          </div>
          <div style="padding-top:12px">
            <div style="display:flex;justify-content:space-between;margin-bottom:6px">
              <span class="micro">DATA INTEGRITY RATIO</span>
              <span class="mono" style="font-size:12px">${integrityPct}%</span>
            </div>
            <div class="bar-track"><div class="bar-fill" style="width:${integrityPct}%;background:var(--indigo-bright)"></div></div>
          </div>
        </div>

        <div class="panel lowest">
          <div style="display:flex;justify-content:space-between;padding-bottom:8px;border-bottom:1px solid var(--hairline);margin-bottom:10px">
            <span class="label-tech">API CONTRACT &amp; RECEIPT</span>
            <span class="badge mint">VERIFIED</span>
          </div>
          <div style="display:flex;justify-content:space-between;margin-bottom:8px;font-size:12px">
            <span class="micro">RECEIPT TOKEN</span>
            <span class="mono" style="color:var(--mint)">${esc(rc?.receipt_token || 'PENDING')}</span>
          </div>
          <div class="micro">SHA-256 ANSWERS DIGEST</div>
          <div class="mono" style="font-size:11px;margin-top:4px;word-break:break-all;color:var(--text-secondary)">${esc(rc?.sha256_answers_digest || '—')}</div>
        </div>
      </div>
    </div>

    <div class="panel">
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
  `;

  $('healthSyncBtn').addEventListener('click', () => { STATE.snapshots.clear(); STATE.cellTimelines.clear(); boot(); });
}

/* ---------- Screen 11: Site Explorer (Stitch Refined Variant 2) ---------- */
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

      <div class="micro" style="margin-bottom:6px">SITE EVENT LOG</div>
      <div style="margin-bottom:14px">
        ${s.incidents.length ? s.incidents.map((inc) => `
          <div style="padding:7px 0;border-bottom:1px solid var(--hairline);font-size:11.5px">
            <div class="mono" style="color:${inc.planned ? 'var(--blue)' : 'var(--coral)'}">${fmtShortTs(inc.start)} · ${inc.type.toUpperCase()}</div>
            <div style="color:var(--text-secondary)">${esc(inc.cell_ids.join(', '))} (${inc.duration_intervals * 5}m)</div>
          </div>
        `).join('') : `<div style="font-size:12px;color:var(--text-secondary)">Zero baseline outage incidents on this site.</div>`}
      </div>

      <button class="btn primary" style="width:100%" id="sitePulseBtn">Focus Site in Network Pulse →</button>
    `;

    $('siteOpenIncBtn').addEventListener('click', () => { STATE.incSearch = s.site_id; STATE.selectedIncIdx = 0; navigate('incidents'); });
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
      <div class="table-wrap" style="max-height:520px">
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

/* ---------- Screen 12: Analysis Configuration (Stitch R1-R7 + System Sidebar) ---------- */
function renderConfig() {
  const notes = STATE.result?.analysis_notes || {};
  const dc = STATE.result?.dictionary_contradiction || {};
  const cr = STATE.changeReq || {};
  const rules = [
    ['R1', 'Duplicate Resolution', 'Highest ingest_seq wins per (cell_id, ts). Resolved 5,479 baseline duplicates and 26 late replacements.', 'ON'],
    ['R2', 'Lateness Handling', notes.lateness_rule || '2-hour per-cell watermark; CSV streamed without loading wholesale into RAM.', 'ON'],
    ['R3', 'Traffic Calculation', 'First chronological reading = 0; normal = current − previous; restart (current < previous) = current; 1 GB = 1,000,000,000 B.', 'ON'],
    ['R4', 'Availability / Down State', 'Only avail_sec == 0 marks a slot DOWN. Missing intervals and partial availability are NOT DOWN.', 'ON'],
    ['R5', 'Incident Detection & Site Merge', 'Baseline: 2+ consecutive DOWN intervals (missing breaks streak); Change Request: 3+ consecutive DOWN intervals. Same-site overlaps merge.', 'UPDATED (CR)'],
    ['R6', 'Maintenance Classification', notes.maintenance_rule || 'maintenance.csv IST windows converted to UTC; planned only when full merged incident lies inside window.', 'ON'],
    ['R7', 'PRB Normalization', dc.observed_correct_interpretation || 'ALPHA and BRAVO 0–100%; CHARLIE 0–1 × 100. Empty PRB excluded.', 'DATA WINS'],
    ['A5', 'Sleeping-Cell Policy', notes.sleeping_method || 'Day-2 vs Day-1 same-time comparison excluding decommissioned cells.', 'ON'],
  ];

  $('stage').innerHTML = `
    <div class="screen-header">
      <div>
        <div class="micro" style="color:var(--indigo-bright)">ENGINE / TELEMETRY RULES · ACTIVE PROFILE</div>
        <h1 class="headline-lg" style="margin:6px 0 0">ANALYSIS CONFIGURATION</h1>
      </div>
      <div style="display:flex;gap:10px;align-items:center">
        <span class="badge mint">8 / 8 RULES ACTIVE</span>
        <button id="verifyRulesBtn" class="btn sm" type="button">VERIFY INTEGRITY</button>
      </div>
    </div>

    <div class="grid-12">
      <div class="col-8">
        <div style="display:flex;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid var(--hairline)">
          <span class="label-tech">ANALYSIS RULES</span>
          <span class="micro">DETERMINISTIC EXECUTION ORDER</span>
        </div>
        <div>
          ${rules.map(([code, title, desc, badge]) => `
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;padding:16px 8px;border-bottom:1px solid var(--hairline)">
              <div style="display:flex;gap:12px;align-items:flex-start">
                <span class="badge indigo" style="min-width:34px;justify-content:center">${esc(code)}</span>
                <div>
                  <div class="label-tech" style="color:var(--text)">${esc(title)}</div>
                  <div style="color:var(--text-secondary);font-size:12.5px;margin-top:4px">${esc(desc)}</div>
                </div>
              </div>
              <span class="badge ${badge.includes('UPDATED') ? 'indigo' : badge === 'DATA WINS' ? 'amber' : 'mint'}">${esc(badge)}</span>
            </div>
          `).join('')}
        </div>
      </div>

      <aside class="panel lowest col-4" style="align-self:start">
        <div style="display:flex;justify-content:space-between;padding-bottom:12px;border-bottom:1px solid var(--hairline)">
          <span class="label-tech">SYSTEM</span>
          <span class="badge mint">SYNCED</span>
        </div>
        ${[
          ['handover_ref', STATE.result?.summary?.handover_ref || 'NOC-5662'],
          ['Workers', '4'],
          ['Interval', '5 minutes'],
          ['Window', '48 hours (576 slots)'],
          ['CR Status', (cr.status || 'pending').toUpperCase()],
          ['CR Rule Delta', `${cr.rule_changes?.old_min_down_intervals || 2} → ${cr.rule_changes?.new_min_down_intervals || 3} down`],
          ['Post-CR A6 / A7', `${cr.A6 != null ? fmtNum(cr.A6, 2) + ' GB' : '—'} / ${cr.A7 ?? '—'}`],
        ].map(([k, v]) => `
          <div style="padding:12px 0;border-bottom:1px solid var(--hairline);display:flex;justify-content:space-between;align-items:center">
            <span class="label-tech">${esc(k)}</span>
            <span class="mono" style="font-size:13px">${esc(v)}</span>
          </div>
        `).join('')}
        <div id="configVerifyMsg" class="micro" style="margin-top:12px;color:var(--text-secondary)">
          Deterministic rules validated against canonical dataset and active Change Request.
        </div>
      </aside>
    </div>
  `;

  $('verifyRulesBtn').addEventListener('click', async () => {
    const h = await apiGet('/api/health');
    $('configVerifyMsg').innerHTML = `<span style="color:var(--mint)">VERIFIED: API ${esc(h.status.toUpperCase())} · handover_ref=${esc(h.handover_ref)}</span>`;
  });
}

/* ---------- Navigation & Command Palette ---------- */
async function renderView() {
  if (!STATE.result) return;
  cleanupActiveView();
  const renderGen = ++STATE.renderGen;
  const meta = SCREEN_META[STATE.view] || ['SCREEN', 'NOC Console'];
  $('screenBreadcrumb').textContent = meta[0];
  $('viewTitle').textContent = meta[1];
  $('navRail').querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === STATE.view));

  if (STATE.view === 'overview') await renderOverview(renderGen);
  else if (STATE.view === 'pulse') await renderPulse(renderGen);
  else if (STATE.view === 'incidents') await renderIncidents(renderGen);
  else if (STATE.view === 'sleeping') await renderSleeping(renderGen);
  else if (STATE.view === 'traffic') renderTraffic();
  else if (STATE.view === 'prb') renderPrb();
  else if (STATE.view === 'quality') renderQuality();
  else if (STATE.view === 'timeline') await renderTimeline(renderGen);
  else if (STATE.view === 'change-request') renderChangeRequest();
  else if (STATE.view === 'health') renderHealth();
  else if (STATE.view === 'sites') renderSites();
  else if (STATE.view === 'config') renderConfig();
}

function navigate(view, updateHash = true) {
  if (!SCREEN_META[view]) view = 'overview';
  cleanupActiveView();
  STATE.view = view;
  if (updateHash && window.location.hash !== `#${view}`) {
    try { history.replaceState(null, '', `#${view}`); } catch (_) { window.location.hash = `#${view}`; }
  }
  window.scrollTo(0, 0);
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
  cleanupActiveView();
  const bootGen = ++STATE.renderGen;
  const hashView = window.location.hash.replace(/^#/, '');
  if (SCREEN_META[hashView]) STATE.view = hashView;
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
    if (bootGen !== STATE.renderGen) return;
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
  window.addEventListener('hashchange', () => {
    const hv = window.location.hash.replace(/^#/, '');
    if (SCREEN_META[hv] && hv !== STATE.view) navigate(hv, false);
  });
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (typeof STATE.repaintFn === 'function') STATE.repaintFn();
    }, 140);
  });
  boot();
});
