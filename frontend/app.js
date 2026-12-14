'use strict';

const STATE = {
  view: 'overview',
  result: null,
  traffic: null,
  quality: null,
  sleeping: null,
  changeReq: null,
  snapshots: new Map(), // interval -> Map(cell_id -> row)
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
  incSearch: '',
  trafficMode: '5min',
  showPrbOverlay: true,
  timelineCellId: null,
  cellTimelines: new Map(),
  topoNodes: [],
  countUpDone: false,
};

const VIEW_TITLES = {
  overview: 'Overview',
  pulse: 'Network Pulse · 480-Cell Topology',
  incidents: 'Incident Investigation',
  sleeping: 'Sleeping-Cell Intelligence',
  traffic: 'Traffic Analytics',
  timeline: 'Cell Timeline · 576 Intervals',
  quality: 'Data Quality Control Plane',
  'change-request': 'Change Request Staging (A6 / A7)',
};

const COLORS = {
  bg: '#06080e',
  indigo: '#6366f1',
  indigoBright: '#818cf8',
  mint: '#34d399',
  coral: '#fb7185',
  violet: '#a78bfa',
  blue: '#38bdf8',
  amber: '#fbbf24',
  slate: '#64748b',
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

async function apiGet(path) {
  const res = await fetch(path);
  const data = await res.json();
  if (data && data.handover_ref) {
    $('refTag').textContent = data.handover_ref;
    $('apiRefBadge').textContent = `handover_ref: ${data.handover_ref}`;
  }
  if (!res.ok) {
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
          sx,
          sy,
          cx,
          cy,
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
    return {
      cluster: cl,
      x: cols === 1 ? W / 2 : padX + gx * cellW,
      y: rows === 1 ? H / 2 : padY + gy * cellH,
    };
  });
}

async function ensureSnapshot(intervalIso) {
  if (!intervalIso) return new Map();
  if (STATE.snapshots.has(intervalIso)) return STATE.snapshots.get(intervalIso);
  const res = await apiGet(`/api/timeline?interval=${encodeURIComponent(intervalIso)}`);
  const map = new Map();
  for (const row of res.timeline || []) {
    map.set(row.cell_id, row);
  }
  STATE.snapshots.set(intervalIso, map);
  return map;
}

function classifyNodeState(node, row, sleepingSet, activeSleepInterval) {
  if (node.decommissioned) {
    if (!row) return 'decommissioned';
  }
  if (sleepingSet.has(node.cell_id) && (!activeSleepInterval || activeSleepInterval === 'match')) {
    const sc = STATE.sleeping?.sleeping_cells?.find((x) => x.cell_id === node.cell_id);
    if (sc && row && row.interval >= sc.interval && row.interval <= (sc.end_interval || sc.interval)) {
      return 'sleeping';
    }
  }
  if (!row) return 'missing';
  if (Number(row.avail_sec) === 0) return 'down';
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

  // Subtle neural cluster links
  ctx.lineWidth = 1;
  for (const sa of STATE.siteAnchors || []) {
    if (opts.cluster && opts.cluster !== 'all' && sa.cluster !== opts.cluster) continue;
    ctx.strokeStyle = opts.selectedSite === sa.site_id ? 'rgba(129, 140, 248, 0.55)' : 'rgba(99, 102, 241, 0.14)';
    ctx.beginPath();
    ctx.moveTo(sa.cx * sx, sa.cy * sy);
    ctx.lineTo(sa.x * sx, sa.y * sy);
    ctx.stroke();
  }

  // Cluster labels
  if (!opts.mini) {
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    for (const cc of STATE.clusterCenters || []) {
      if (opts.cluster && opts.cluster !== 'all' && cc.cluster !== opts.cluster) continue;
      ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.fillText(cc.cluster, cc.x * sx, cc.y * sy + 4);
    }
  }

  const counts = { available: 0, down: 0, idle: 0, missing: 0, sleeping: 0, decommissioned: 0 };
  const search = (opts.search || '').trim().toLowerCase();

  for (const node of STATE.topoNodes || []) {
    const row = snapMap ? snapMap.get(node.cell_id) : null;
    const st = classifyNodeState(node, row, sleepingSet, 'match');
    counts[st] = (counts[st] || 0) + 1;

    const clusterMatch = !opts.cluster || opts.cluster === 'all' || node.cluster === opts.cluster;
    const siteMatch = !opts.site || opts.site === 'all' || node.site_id === opts.site;
    const filterMatch = !opts.filter || opts.filter === 'all' || st === opts.filter;
    const searchMatch = !search || node.cell_id.toLowerCase().includes(search) || node.site_id.toLowerCase().includes(search);
    const active = clusterMatch && siteMatch && filterMatch && searchMatch;

    const x = node.x * sx;
    const y = node.y * sy;
    const isSelected = opts.selectedCell === node.cell_id || opts.selectedSite === node.site_id;
    const r = (opts.mini ? 2.6 : 3.4) + (isSelected ? 2.0 : 0);

    ctx.save();
    ctx.globalAlpha = active ? 1 : 0.12;

    if (st === 'missing') {
      // Visually distinct hollow slate ring
      ctx.strokeStyle = COLORS.slate;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
    } else if (st === 'decommissioned') {
      ctx.setLineDash([2, 2]);
      ctx.strokeStyle = 'rgba(167, 139, 250, 0.55)';
      ctx.lineWidth = 1.1;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      const color =
        st === 'down' ? COLORS.coral :
        st === 'sleeping' ? COLORS.violet :
        st === 'idle' ? COLORS.amber :
        COLORS.mint;

      if ((st === 'down' || st === 'sleeping' || isSelected) && active) {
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
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(x, y, r + 3.2, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }
  return counts;
}

/* ---------- View 1: Overview ---------- */
async function renderOverview() {
  const r = STATE.result;
  const s = r.summary;
  const tr = STATE.traffic;
  const dq = STATE.quality;
  const latestSlot = tr?.series_5min?.[tr.series_5min.length - 1];
  const latestSnap = latestSlot ? await ensureSnapshot(latestSlot.interval) : new Map();

  const expected = dq?.expected_total_slots || s.canonical_rows;
  const availPct = expected ? (((s.canonical_rows - s.down_intervals) / expected) * 100) : 0;
  const downPct = expected ? ((s.down_intervals / expected) * 100) : 0;
  const missPct = expected ? (((dq?.active_missing_slots || 0) / expected) * 100) : 0;

  $('stage').innerHTML = `
    <div class="grid-12">
      <section class="panel col-8">
        <div class="micro">Campus RAN Telemetry · Shift Assessment</div>
        <h1 class="hero-headline serif">480-cell streaming handover across 48 hours of 5-minute KPI telemetry.</h1>
        <div style="color:var(--text-muted);font-size:12.5px">
          Window <span class="mono">${fmtTs(s.dataset_start)}</span> → <span class="mono">${fmtTs(s.dataset_end)}</span> ·
          ${fmtNum(s.input_rows)} raw rows deduplicated via 2h per-cell watermark.
        </div>

        <div class="kpi-strip">
          <div class="kpi-cell">
            <div class="micro">A1 · Clean Readings</div>
            <div class="kpi-val" id="kpiA1">0</div>
            <div class="kpi-sub">${fmtNum(s.duplicate_rows)} duplicates resolved</div>
          </div>
          <div class="kpi-cell">
            <div class="micro">A2 · Traffic (GB)</div>
            <div class="kpi-val" id="kpiA2">0</div>
            <div class="kpi-sub">${fmtNum(s.counter_restarts)} counter restarts</div>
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
            <span class="micro">Network Slot Health Distribution (${fmtNum(expected)} total 5-min cell slots)</span>
            <span class="mono" style="font-size:11px;color:var(--mint)">${availPct.toFixed(2)}% available</span>
          </div>
          <div class="health-bar">
            <div class="health-seg" style="width:${availPct.toFixed(2)}%;background:var(--mint)" title="Available"></div>
            <div class="health-seg" style="width:${Math.max(0.4, downPct).toFixed(2)}%;background:var(--coral)" title="Down (avail_sec=0)"></div>
            <div class="health-seg" style="width:${Math.max(0.4, missPct).toFixed(2)}%;background:var(--slate)" title="Active Missing"></div>
          </div>
          <div style="display:flex;gap:18px;font-size:11px;color:var(--text-muted)">
            <span><span class="swatch" style="background:var(--mint)"></span> Available (${fmtNum(s.canonical_rows - s.down_intervals)})</span>
            <span><span class="swatch" style="background:var(--coral)"></span> Down (${fmtNum(s.down_intervals)})</span>
            <span><span class="swatch missing-hatch"></span> Active Missing (${fmtNum(dq?.active_missing_slots)})</span>
          </div>
        </div>
      </section>

      <section class="panel col-4" style="display:flex;flex-direction:column;justify-content:space-between">
        <div>
          <div class="panel-head">
            <div>
              <div class="micro">Network Pulse Snapshot</div>
              <h2 class="panel-title">All 480 Cells</h2>
            </div>
            <button class="btn sm" data-jump="pulse">Open Pulse →</button>
          </div>
          <div class="canvas-wrap"><canvas id="miniTopo" class="mini-topo"></canvas></div>
          <div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:8px">
            Snapshot: ${latestSlot ? fmtTs(latestSlot.interval) : '—'}
          </div>
        </div>

        <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--hairline)">
          <div class="micro">R7 PRB Vendor Verification</div>
          <div style="font-size:12px;color:var(--text-muted);margin-top:6px">
            <span style="color:var(--mint)">ALPHA & BRAVO</span> report 0–100% ·
            <span style="color:var(--amber)">CHARLIE</span> reports 0–1 ratio (×100 normalized).
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px">
            <span class="micro">A6 / A7 Post-Change</span>
            ${STATE.changeReq?.status === 'completed'
              ? `<span class="badge mint mono" style="cursor:pointer" data-jump="change-request">A6 ${fmtNum(STATE.changeReq.A6, 2)} GB · A7 ${STATE.changeReq.A7}</span>`
              : `<span class="badge slate">PENDING CHANGE REQUEST</span>`}
          </div>
        </div>
      </section>

      <section class="panel col-7">
        <div class="panel-head">
          <div>
            <div class="micro">48-Hour Aggregate</div>
            <h2 class="panel-title">Network Traffic Pulse (GB / 5 min)</h2>
          </div>
          <button class="btn sm" data-jump="traffic">Full Analytics →</button>
        </div>
        <div class="canvas-wrap" style="position:relative">
          <canvas id="ovChart" class="chart" style="height:210px"></canvas>
          <div id="ovTooltip" class="tooltip"></div>
        </div>
      </section>

      <section class="panel col-5">
        <div class="panel-head">
          <div>
            <div class="micro">Priority Handover Queue</div>
            <h2 class="panel-title">Sleeping Suspects & Recent Unplanned</h2>
          </div>
          <button class="btn sm" data-jump="sleeping">Investigate →</button>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${(r.sleeping_cells || []).map((sc) => `
            <div class="btn" style="display:flex;justify-content:space-between;align-items:center;padding:9px 12px" data-open-cell="${esc(sc.cell_id)}">
              <div>
                <span class="mono" style="color:var(--violet);font-weight:600">${esc(sc.cell_id)}</span>
                <span style="color:var(--text-muted);margin-left:8px">${esc(sc.vendor)} · ${sc.zero_run_intervals} silent slots</span>
              </div>
              <span class="badge violet">SLEEPING</span>
            </div>
          `).join('')}
          ${(r.incidents || []).filter((x) => !x.planned).slice(0, 3).map((inc) => `
            <div class="btn" style="display:flex;justify-content:space-between;align-items:center;padding:9px 12px" data-jump-inc="${esc(inc.site_id)}|${esc(inc.start)}">
              <div>
                <span class="mono" style="color:var(--coral);font-weight:600">${esc(inc.site_id)}</span>
                <span style="color:var(--text-muted);margin-left:8px">${esc(inc.cell_ids.join(', '))}</span>
              </div>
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
  drawTrafficChart($('ovChart'), $('ovTooltip'), tr?.series_5min || [], { height: 210, compact: true });

  $('stage').querySelectorAll('[data-jump]').forEach((b) =>
    b.addEventListener('click', () => navigate(b.dataset.jump))
  );
  $('stage').querySelectorAll('[data-open-cell]').forEach((b) =>
    b.addEventListener('click', () => {
      STATE.timelineCellId = b.dataset.openCell;
      navigate('timeline');
    })
  );
  $('stage').querySelectorAll('[data-jump-inc]').forEach((b) =>
    b.addEventListener('click', () => {
      const [site, start] = b.dataset.jumpInc.split('|');
      jumpToPulse(start, site, null);
    })
  );
}

/* ---------- View 2: Network Pulse ---------- */
async function renderPulse() {
  const series = STATE.traffic?.series_5min || [];
  if (!series.length) {
    $('stage').innerHTML = `<div class="empty-state">No timeline intervals available from backend.</div>`;
    return;
  }
  if (STATE.pulseIdx >= series.length) STATE.pulseIdx = series.length - 1;

  const clusters = [...new Set((STATE.result?.cells || []).map((c) => c.cluster).filter(Boolean))].sort();
  const sites = [...new Set((STATE.result?.cells || []).filter((c) => STATE.pulseCluster === 'all' || c.cluster === STATE.pulseCluster).map((c) => c.site_id))].sort();
  const firstUnplanned = (STATE.result?.incidents || []).find((x) => !x.planned);
  const firstSleeping = (STATE.result?.sleeping_cells || [])[0];

  $('stage').innerHTML = `
    <div class="panel">
      <div class="toolbar">
        <button id="pulsePlayBtn" class="btn sm ${STATE.pulsePlaying ? 'active' : ''}">${STATE.pulsePlaying ? 'Pause' : 'Play'}</button>
        <input id="pulseSlider" type="range" min="0" max="${series.length - 1}" value="${STATE.pulseIdx}" style="flex:1;min-width:180px" />
        <span id="pulseTsLabel" class="mono" style="font-size:12px;min-width:145px"></span>
        ${firstUnplanned ? `<button class="btn sm" id="jumpUnplanned">First Unplanned</button>` : ''}
        ${firstSleeping ? `<button class="btn sm" id="jumpSleeping">Sleeping Window</button>` : ''}
      </div>

      <div class="toolbar">
        <div style="display:flex;gap:6px;flex-wrap:wrap" id="pulseStatePills">
          ${[
            ['all', 'All'],
            ['available', 'Available'],
            ['down', 'Down'],
            ['idle', 'Idle'],
            ['missing', 'Missing'],
            ['sleeping', 'Sleeping'],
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
        <input id="pulseSearch" class="input" type="search" placeholder="Filter cell / site…" value="${esc(STATE.pulseSearch)}" style="width:165px" />
      </div>

      <div class="canvas-wrap">
        <canvas id="pulseCanvas" class="topo"></canvas>
        <div id="pulseTooltip" class="tooltip"></div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-top:12px">
        <div class="legend" style="margin-top:0">
          <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Available</span>
          <span class="legend-item"><span class="swatch" style="background:var(--coral)"></span>Down (avail=0)</span>
          <span class="legend-item"><span class="swatch" style="background:var(--amber)"></span>Available + 0 traffic</span>
          <span class="legend-item"><span class="swatch" style="background:var(--violet)"></span>Sleeping active window</span>
          <span class="legend-item"><span class="swatch missing-hatch"></span>Missing row</span>
          <span class="legend-item"><span class="swatch" style="border:1px dashed var(--violet)"></span>Decommissioned</span>
        </div>
        <div id="pulseCounters" class="mono" style="font-size:11px;color:var(--text-muted)"></div>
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
    });
    $('pulseCounters').textContent = `avail:${counts.available} · down:${counts.down} · idle:${counts.idle} · missing:${counts.missing} · sleep:${counts.sleeping} · decomm:${counts.decommissioned}`;
  }

  await paint();

  $('pulseSlider').addEventListener('input', async (e) => {
    STATE.pulseIdx = Number(e.target.value);
    await paint();
  });

  $('pulsePlayBtn').addEventListener('click', () => {
    STATE.pulsePlaying = !STATE.pulsePlaying;
    $('pulsePlayBtn').textContent = STATE.pulsePlaying ? 'Pause' : 'Play';
    $('pulsePlayBtn').classList.toggle('active', STATE.pulsePlaying);
    if (STATE.pulsePlaying) {
      STATE.pulseTimer = setInterval(async () => {
        if (STATE.view !== 'pulse') {
          clearInterval(STATE.pulseTimer);
          STATE.pulsePlaying = false;
          return;
        }
        STATE.pulseIdx = (STATE.pulseIdx + 1) % series.length;
        const sl = $('pulseSlider');
        if (sl) sl.value = STATE.pulseIdx;
        await paint();
      }, 320);
    } else {
      clearInterval(STATE.pulseTimer);
    }
  });

  if ($('jumpUnplanned')) {
    $('jumpUnplanned').addEventListener('click', async () => {
      const idx = series.findIndex((x) => x.interval === firstUnplanned.start);
      if (idx >= 0) {
        STATE.pulseIdx = idx;
        STATE.selectedSiteId = firstUnplanned.site_id;
        $('pulseSlider').value = idx;
        await paint();
      }
    });
  }
  if ($('jumpSleeping')) {
    $('jumpSleeping').addEventListener('click', async () => {
      const idx = series.findIndex((x) => x.interval === firstSleeping.interval);
      if (idx >= 0) {
        STATE.pulseIdx = idx;
        STATE.selectedCellId = firstSleeping.cell_id;
        $('pulseSlider').value = idx;
        await paint();
      }
    });
  }

  $('pulseStatePills').querySelectorAll('[data-pf]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      STATE.pulseFilter = btn.dataset.pf;
      $('pulseStatePills').querySelectorAll('[data-pf]').forEach((x) => x.classList.toggle('active', x === btn));
      await paint();
    })
  );

  $('pulseClusterSel').addEventListener('change', async (e) => {
    STATE.pulseCluster = e.target.value;
    STATE.pulseSite = 'all';
    await renderPulse();
  });
  $('pulseSiteSel').addEventListener('change', async (e) => {
    STATE.pulseSite = e.target.value;
    STATE.selectedSiteId = e.target.value === 'all' ? null : e.target.value;
    await paint();
  });
  $('pulseSearch').addEventListener('input', async (e) => {
    STATE.pulseSearch = e.target.value;
    await paint();
  });

  const canvas = $('pulseCanvas');
  const tip = $('pulseTooltip');
  const sleepingSet = new Set((STATE.result?.A5) || []);

  function findNodeAt(ev) {
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const sx = rect.width / 1000;
    const sy = rect.height / 540;
    let best = null;
    let bestDist = 144; // 12px radius
    for (const n of STATE.topoNodes || []) {
      const dx = n.x * sx - mx;
      const dy = n.y * sy - my;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDist) {
        bestDist = d2;
        best = n;
      }
    }
    return { node: best, mx, my, rect };
  }

  canvas.addEventListener('mousemove', (ev) => {
    const { node, mx, my, rect } = findNodeAt(ev);
    if (!node) {
      tip.style.display = 'none';
      return;
    }
    const row = currentSnap.get(node.cell_id);
    const st = classifyNodeState(node, row, sleepingSet, 'match');
    tip.innerHTML = `
      <div class="mono" style="font-weight:600;color:var(--indigo-bright)">${esc(node.cell_id)}</div>
      <div style="color:var(--text-muted);margin-bottom:4px">${esc(node.site_id)} · ${esc(node.cluster || '—')} · ${esc(node.vendor || '—')} ${node.band_mhz ? node.band_mhz + 'MHz' : ''}</div>
      <div class="mono">state: <b>${st.toUpperCase()}</b></div>
      <div class="mono">avail: ${row ? row.avail_sec + ' s' : 'missing'}</div>
      <div class="mono">traffic: ${row ? fmtBytes(row.traffic_bytes) : '—'}</div>
      <div class="mono">PRB: ${row && row.prb_util != null ? row.prb_util.toFixed(2) + '%' : '—'}</div>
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
    const st = classifyNodeState(node, row, sleepingSet, 'match');
    const siteCells = (STATE.result?.cells || []).filter((c) => c.site_id === node.site_id);
    openDrawer(
      `Cell Inspection · ${node.cluster || '—'}`,
      `${node.cell_id}`,
      `
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
          <span class="badge ${st === 'down' ? 'coral' : st === 'sleeping' ? 'violet' : st === 'missing' ? 'slate' : 'mint'}">${st.toUpperCase()}</span>
          <span class="badge blue">${esc(node.vendor || '—')}</span>
          ${node.band_mhz ? `<span class="badge slate">${node.band_mhz} MHz</span>` : ''}
          ${node.decommissioned ? `<span class="badge violet">DECOMMISSIONED</span>` : ''}
        </div>
        <div class="panel" style="padding:14px;margin-bottom:14px">
          <div class="micro">Current Interval (${fmtTs(series[STATE.pulseIdx]?.interval)})</div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px">
            <div><div class="micro">Availability</div><div class="mono" style="font-size:15px">${row ? row.avail_sec + ' s' : 'MISSING'}</div></div>
            <div><div class="micro">Traffic</div><div class="mono" style="font-size:15px">${row ? fmtBytes(row.traffic_bytes) : '—'}</div></div>
            <div><div class="micro">PRB Normalized</div><div class="mono" style="font-size:15px">${row && row.prb_util != null ? row.prb_util.toFixed(2) + '%' : '—'}</div></div>
            <div><div class="micro">Site ID</div><div class="mono" style="font-size:15px">${esc(node.site_id)}</div></div>
          </div>
        </div>
        <div class="micro" style="margin-bottom:8px">Co-sited Cells (${siteCells.length})</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:16px">
          ${siteCells.map((sc) => `<button class="btn sm" data-drawer-cell="${esc(sc.cell_id)}">${esc(sc.cell_id)}</button>`).join('')}
        </div>
        <button class="btn" id="drawerOpenTimeline" style="width:100%">Inspect 576-Interval Cell Timeline →</button>
      `
    );
    $('drawerOpenTimeline').addEventListener('click', () => {
      STATE.timelineCellId = node.cell_id;
      closeDrawer();
      navigate('timeline');
    });
    $('drawerBody').querySelectorAll('[data-drawer-cell]').forEach((b) =>
      b.addEventListener('click', () => {
        STATE.timelineCellId = b.dataset.drawerCell;
        closeDrawer();
        navigate('timeline');
      })
    );
  });
}

/* ---------- View 3: Incidents ---------- */
function renderIncidents() {
  const all = STATE.result?.incidents || [];
  const plannedCount = all.filter((x) => x.planned).length;
  const unplannedCount = all.filter((x) => !x.planned).length;

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="kpi-strip" style="margin-top:0;grid-template-columns:repeat(4,minmax(0,1fr))">
          <div class="kpi-cell"><div class="micro">Merged Site Incidents</div><div class="kpi-val">${fmtNum(all.length)}</div><div class="kpi-sub">R5 overlapping cell streaks collapsed</div></div>
          <div class="kpi-cell"><div class="micro">A3 · Unplanned</div><div class="kpi-val" style="color:var(--coral)">${fmtNum(unplannedCount)}</div><div class="kpi-sub">Outside maintenance windows</div></div>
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
          <input id="incSearchInput" class="input" type="search" placeholder="Search site, cell, or ticket…" value="${esc(STATE.incSearch)}" style="margin-left:auto;width:240px" />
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
          <thead>
            <tr><th>Site</th><th>Classification</th><th>Ticket</th><th>Affected Cells</th><th>Start (UTC)</th><th>End (UTC)</th><th>Duration</th></tr>
          </thead>
          <tbody>
            ${filtered.map((inc, i) => `
              <tr class="clickable" data-inc-idx="${i}">
                <td class="mono" style="font-weight:600">${esc(inc.site_id)}</td>
                <td><span class="badge ${inc.planned ? 'blue' : 'coral'}">${esc(inc.type.toUpperCase())}</span></td>
                <td class="mono" style="color:var(--text-muted)">${esc(inc.ticket || '—')}</td>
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
            <div class="micro" style="margin-bottom:8px">Evidence & Rule R5/R6 Check</div>
            <p style="color:var(--text-muted);font-size:12px;margin:0 0 14px">
              ${inc.planned
                ? `All down intervals across ${esc(inc.cell_ids.join(', '))} fall completely inside maintenance ticket ${esc(inc.ticket)} (IST window converted to UTC).`
                : `2+ consecutive avail_sec == 0 slots detected across ${esc(inc.cell_ids.join(', '))} with no fully enclosing site maintenance window.`}
            </p>
            <div style="display:flex;flex-direction:column;gap:8px">
              <button class="btn" id="incJumpPulse">Inspect Interval in Network Pulse →</button>
              ${inc.cell_ids.map((cid) => `<button class="btn sm" data-inc-tl="${esc(cid)}">Open ${esc(cid)} 576-Slot Timeline</button>`).join('')}
            </div>
          `
        );
        $('incJumpPulse').addEventListener('click', () => {
          closeDrawer();
          jumpToPulse(inc.start, inc.site_id, inc.cell_ids[0]);
        });
        $('drawerBody').querySelectorAll('[data-inc-tl]').forEach((b) =>
          b.addEventListener('click', () => {
            STATE.timelineCellId = b.dataset.incTl;
            closeDrawer();
            navigate('timeline');
          })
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
  $('incSearchInput').addEventListener('input', (e) => {
    STATE.incSearch = e.target.value;
    updateIncTable();
  });
}

/* ---------- View 4: Sleeping Cells ---------- */
function renderSleeping() {
  const data = STATE.sleeping || { sleeping_cells: [], excluded_decommissioned: [], method: '' };
  const list = data.sleeping_cells || [];
  const decomm = data.excluded_decommissioned || [];

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="panel-head">
          <div>
            <div class="micro">Day-1 vs Day-2 Same-Time Behavioral Evidence</div>
            <h2 class="panel-title">Sleeping-Cell Intelligence (${list.length} Suspects · A5)</h2>
          </div>
          <span class="badge violet">${decomm.length} DECOMMISSIONED EXCLUDED</span>
        </div>
        <div style="color:var(--text-muted);font-size:12.5px">${esc(data.method || '')}</div>
      </div>

      ${list.length ? list.map((sc) => {
        const d1Gb = (sc.baseline_total_bytes || 0) / 1e9;
        const rrcBase = sc.baseline_rrc_conn;
        const attBase = sc.baseline_call_attempts;
        return `
          <div class="sleep-card col-6">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px">
              <div>
                <div class="micro" style="color:var(--violet)">Suspect Cell · ${esc(sc.vendor || '—')} ${sc.band_mhz ? sc.band_mhz + ' MHz' : ''}</div>
                <div class="mono" style="font-size:22px;font-weight:600;margin-top:4px">${esc(sc.cell_id)}</div>
                <div style="color:var(--text-muted);font-size:12px">Site ${esc(sc.site_id)} · ${sc.zero_run_intervals} consecutive available slots (${sc.duration_minutes} min)</div>
              </div>
              <span class="badge violet">SLEEPING</span>
            </div>

            <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px;padding-top:12px;border-top:1px solid var(--hairline)">
              <div>
                <div class="micro">Day-2 Silent Window</div>
                <div class="mono" style="font-size:11.5px;margin-top:4px">${fmtTs(sc.interval)} → ${fmtShortTs(sc.end_interval)}</div>
              </div>
              <div>
                <div class="micro">Day-1 Same-Time Coverage</div>
                <div class="mono" style="font-size:11.5px;margin-top:4px">${sc.baseline_present_intervals} of ${sc.zero_run_intervals} intervals active</div>
              </div>
            </div>

            <div class="bar-compare">
              <div style="display:flex;justify-content:space-between;font-size:11px">
                <span style="color:var(--text-muted)">Traffic: Day-1 Baseline vs Day-2 Silent</span>
                <span class="mono">${d1Gb.toFixed(2)} GB → 0.00 GB</span>
              </div>
              <div class="bar-track"><div class="bar-fill" style="width:100%;background:var(--mint)"></div></div>
              <div class="bar-track"><div class="bar-fill" style="width:1%;background:var(--violet)"></div></div>
            </div>

            <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:14px;padding:10px;background:rgba(7,9,15,0.55);border-radius:8px;border:1px solid var(--hairline)">
              <div>
                <div class="micro">RRC Conn (D1→D2)</div>
                <div class="mono" style="font-size:12.5px;margin-top:3px">${rrcBase != null ? fmtNum(rrcBase) : '—'} → <span style="color:var(--violet)">${sc.silent_rrc_conn != null ? sc.silent_rrc_conn : '—'}</span></div>
              </div>
              <div>
                <div class="micro">Call Att (D1→D2)</div>
                <div class="mono" style="font-size:12.5px;margin-top:3px">${attBase != null ? fmtNum(attBase) : '—'} → <span style="color:var(--violet)">${sc.silent_call_attempts != null ? sc.silent_call_attempts : '—'}</span></div>
              </div>
              <div>
                <div class="micro">Mean PRB (D1→D2)</div>
                <div class="mono" style="font-size:12.5px;margin-top:3px">${sc.baseline_avg_prb_pct != null ? sc.baseline_avg_prb_pct + '%' : '—'} → <span style="color:var(--violet)">${sc.silent_avg_prb_pct != null ? sc.silent_avg_prb_pct + '%' : '—'}</span></div>
              </div>
            </div>

            <div style="font-size:11.5px;color:var(--text-muted);margin-top:10px">${esc(sc.evidence)}</div>

            <div style="display:flex;gap:8px;margin-top:12px">
              <button class="btn sm" data-sleep-tl="${esc(sc.cell_id)}">576-Slot Timeline →</button>
              <button class="btn sm" data-sleep-pulse="${esc(sc.cell_id)}|${esc(sc.interval)}">Inspect in Pulse →</button>
            </div>
          </div>
        `;
      }).join('') : `<div class="empty-state col-12">No sleeping-cell suspects detected.</div>`}

      <div class="panel col-12">
        <div class="panel-head">
          <div>
            <div class="micro">Exclusion Audit</div>
            <h2 class="panel-title">Decommissioned Cells Excluded (${decomm.length})</h2>
          </div>
        </div>
        ${decomm.length ? `
          <div class="table-wrap">
            <table class="noc">
              <thead><tr><th>Cell ID</th><th>Site</th><th>Vendor</th><th>Decommissioned At (UTC)</th><th>Status</th></tr></thead>
              <tbody>
                ${decomm.map((d) => `
                  <tr class="clickable" data-sleep-tl="${esc(d.cell_id)}">
                    <td class="mono">${esc(d.cell_id)}</td>
                    <td class="mono">${esc(d.site_id)}</td>
                    <td class="mono">${esc(d.vendor || '—')}</td>
                    <td class="mono">${esc(d.decommissioned_at || '—')}</td>
                    <td><span class="badge slate">EXCLUDED</span></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        ` : `<div class="empty-state">No decommissioned cells listed.</div>`}
      </div>
    </div>
  `;

  $('stage').querySelectorAll('[data-sleep-tl]').forEach((b) =>
    b.addEventListener('click', () => {
      STATE.timelineCellId = b.dataset.sleepTl;
      navigate('timeline');
    })
  );
  $('stage').querySelectorAll('[data-sleep-pulse]').forEach((b) =>
    b.addEventListener('click', () => {
      const [cid, ts] = b.dataset.sleepPulse.split('|');
      jumpToPulse(ts, cid.split('-')[0], cid);
    })
  );
}

/* ---------- View 5: Traffic Analytics ---------- */
function drawTrafficChart(canvas, tipEl, points, opts = {}) {
  if (!canvas || !points.length) return;
  const ctx = canvas.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(300, Math.floor(rect.width));
  const h = opts.height || Math.max(220, Math.floor(rect.height));
  canvas.width = w * dpr;
  canvas.height = h * dpr;

  const pad = { l: 48, r: 18, t: 18, b: 28 };
  const plotW = w - pad.l - pad.r;
  const plotH = h - pad.t - pad.b;
  const maxY = Math.max(1, ...points.map((p) => p.traffic_gb || 0)) * 1.1;

  function renderAt(hoverIdx = -1, progress = 1) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    // Horizontal grid lines
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.1)';
    ctx.lineWidth = 1;
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.fillStyle = 'rgba(148, 163, 184, 0.6)';
    ctx.textAlign = 'right';
    for (let g = 0; g <= 4; g++) {
      const y = pad.t + (plotH * g) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, y);
      ctx.lineTo(w - pad.r, y);
      ctx.stroke();
      const val = maxY * (1 - g / 4);
      ctx.fillText(`${val.toFixed(0)}`, pad.l - 8, y + 3);
    }

    const limit = Math.max(1, Math.floor(points.length * progress));
    const pts = points.slice(0, limit);

    // Area fill
    const grad = ctx.createLinearGradient(0, pad.t, 0, h - pad.b);
    grad.addColorStop(0, 'rgba(99, 102, 241, 0.34)');
    grad.addColorStop(1, 'rgba(99, 102, 241, 0.01)');

    ctx.beginPath();
    pts.forEach((p, i) => {
      const x = pad.l + (i / Math.max(1, points.length - 1)) * plotW;
      const y = pad.t + plotH - ((p.traffic_gb || 0) / maxY) * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = COLORS.indigoBright;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.lineTo(pad.l + ((pts.length - 1) / Math.max(1, points.length - 1)) * plotW, pad.t + plotH);
    ctx.lineTo(pad.l, pad.t + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Optional PRB overlay
    if (opts.showPrb) {
      ctx.beginPath();
      pts.forEach((p, i) => {
        if (p.avg_prb_pct == null) return;
        const x = pad.l + (i / Math.max(1, points.length - 1)) * plotW;
        const y = pad.t + plotH - (Math.min(100, p.avg_prb_pct) / 100) * plotH;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.75)';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }

    // X labels (edge-aligned so ends never clip)
    ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
    const labelSpecs = [
      [0, 'left', pad.l],
      [Math.floor(points.length / 2), 'center', pad.l + plotW / 2],
      [points.length - 1, 'right', w - pad.r],
    ];
    labelSpecs.forEach(([idx, align, x]) => {
      const p = points[idx];
      if (!p) return;
      ctx.textAlign = align;
      ctx.fillText(fmtShortTs(p.interval || p.hour), x, h - 8);
    });

    // Crosshair
    if (hoverIdx >= 0 && hoverIdx < points.length) {
      const p = points[hoverIdx];
      const x = pad.l + (hoverIdx / Math.max(1, points.length - 1)) * plotW;
      const y = pad.t + plotH - ((p.traffic_gb || 0) / maxY) * plotH;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, pad.t);
      ctx.lineTo(x, pad.t + plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Always render full 100% chart immediately so background tabs/snapshots never freeze mid-curve
  renderAt(-1, 1);

  canvas.onmousemove = (ev) => {
    const r = canvas.getBoundingClientRect();
    const mx = ev.clientX - r.left;
    const rel = Math.max(0, Math.min(1, (mx - pad.l) / plotW));
    const idx = Math.round(rel * (points.length - 1));
    renderAt(idx, 1);
    const p = points[idx];
    if (p && tipEl) {
      const unit = opts.unit || 'GB';
      tipEl.innerHTML = `
        <div class="mono" style="color:var(--indigo-bright);font-weight:600">${fmtTs(p.interval || p.hour)}</div>
        <div class="mono">Traffic: <b>${fmtNum(p.traffic_gb, 2)} ${unit}</b></div>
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
    renderAt(-1, 1);
    if (tipEl) tipEl.style.display = 'none';
  };
}

function renderTraffic() {
  const tr = STATE.traffic;
  if (!tr || !tr.series_5min?.length) {
    $('stage').innerHTML = `<div class="empty-state">Traffic analytics unavailable.</div>`;
    return;
  }
  const pts = STATE.trafficMode === '5min' ? tr.series_5min : tr.hourly;
  const maxHod = Math.max(1, ...tr.hour_of_day.flatMap((h) => [h.day1_gb, h.day2_gb]));

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="kpi-strip" style="margin-top:0;grid-template-columns:repeat(4,minmax(0,1fr))">
          <div class="kpi-cell"><div class="micro">A2 · Total Traffic</div><div class="kpi-val">${fmtNum(tr.total_traffic_gb, 2)} GB</div><div class="kpi-sub">${fmtNum(tr.counter_restarts)} counter restarts</div></div>
          <div class="kpi-cell"><div class="micro">Peak Hour (UTC)</div><div class="kpi-val" style="color:var(--mint)">${fmtNum(tr.peak_window?.traffic_gb, 2)} GB</div><div class="kpi-sub">${fmtTs(tr.peak_window?.hour)}</div></div>
          <div class="kpi-cell"><div class="micro">Low Hour (UTC)</div><div class="kpi-val" style="color:var(--blue)">${fmtNum(tr.low_window?.traffic_gb, 2)} GB</div><div class="kpi-sub">${fmtTs(tr.low_window?.hour)}</div></div>
          <div class="kpi-cell"><div class="micro">Peak 5-Min Slot</div><div class="kpi-val">${fmtNum(tr.peak_5min?.traffic_gb, 2)} GB</div><div class="kpi-sub">${fmtTs(tr.peak_5min?.interval)}</div></div>
        </div>
      </div>

      <div class="panel col-12">
        <div class="panel-head">
          <div>
            <div class="micro">48-Hour Trend</div>
            <h2 class="panel-title">Downlink Volume & Mean PRB%</h2>
          </div>
          <div style="display:flex;gap:8px">
            <button class="btn sm ${STATE.trafficMode === '5min' ? 'active' : ''}" data-tm="5min">5-Min (576)</button>
            <button class="btn sm ${STATE.trafficMode === 'hourly' ? 'active' : ''}" data-tm="hourly">Hourly (48)</button>
            <button class="btn sm ${STATE.showPrbOverlay ? 'active' : ''}" id="togglePrbBtn">PRB Overlay</button>
          </div>
        </div>
        <div class="canvas-wrap">
          <canvas id="trChart" class="chart"></canvas>
          <div id="trTooltip" class="tooltip"></div>
        </div>
      </div>

      <div class="panel col-12">
        <div class="panel-head">
          <div>
            <div class="micro">Diurnal Distribution (00:00–23:00 UTC)</div>
            <h2 class="panel-title">Hourly Profile: Day 1 vs Day 2</h2>
          </div>
          <div class="legend" style="margin-top:0">
            <span class="legend-item"><span class="swatch" style="background:var(--indigo-bright)"></span>Day 1 (Dec 07)</span>
            <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Day 2 (Dec 08)</span>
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

  drawTrafficChart($('trChart'), $('trTooltip'), pts, { height: 280, showPrb: STATE.showPrbOverlay });
  $('stage').querySelectorAll('[data-tm]').forEach((b) =>
    b.addEventListener('click', () => {
      STATE.trafficMode = b.dataset.tm;
      renderTraffic();
    })
  );
  $('togglePrbBtn').addEventListener('click', () => {
    STATE.showPrbOverlay = !STATE.showPrbOverlay;
    renderTraffic();
  });
}

/* ---------- View 6: Cell Timeline (576 slots) ---------- */
async function renderTimeline() {
  const cells = STATE.result?.cells || [];
  if (!cells.length) {
    $('stage').innerHTML = `<div class="empty-state">No cells loaded.</div>`;
    return;
  }
  if (!STATE.timelineCellId) {
    STATE.timelineCellId = (STATE.result?.A5 || [])[0] || cells[0].cell_id;
  }
  const quickPills = [
    ...(STATE.result?.A5 || []).map((c) => [c, 'Sleeping']),
    ...((STATE.result?.incidents || []).slice(0, 2).map((x) => [x.cell_ids[0], 'Outage'])),
    ...((STATE.sleeping?.excluded_decommissioned || []).slice(0, 1).map((d) => [d.cell_id, 'Decomm'])),
  ];

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="toolbar">
          <select id="tlCellSelect" style="min-width:220px">
            ${cells.map((c) => `<option value="${esc(c.cell_id)}" ${c.cell_id === STATE.timelineCellId ? 'selected' : ''}>${esc(c.cell_id)} (${esc(c.site_id)} · ${esc(c.vendor || '')})</option>`).join('')}
          </select>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            ${quickPills.map(([cid, tag]) => `<button class="btn sm ${STATE.timelineCellId === cid ? 'active' : ''}" data-tl-pick="${esc(cid)}">${esc(cid)} · ${tag}</button>`).join('')}
          </div>
        </div>
        <div id="tlBody"><div class="skeleton" style="height:260px"></div></div>
      </div>
    </div>
  `;

  $('tlCellSelect').addEventListener('change', (e) => {
    STATE.timelineCellId = e.target.value;
    renderTimeline();
  });
  $('stage').querySelectorAll('[data-tl-pick]').forEach((b) =>
    b.addEventListener('click', () => {
      STATE.timelineCellId = b.dataset.tlPick;
      renderTimeline();
    })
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
        <div class="mono" style="font-size:19px;font-weight:600">${esc(c.cell_id)}</div>
        <div style="color:var(--text-muted);font-size:12px">${esc(c.site_id)} · ${esc(c.cluster || '—')} · ${esc(c.vendor || '—')} ${c.band_mhz ? c.band_mhz + ' MHz' : ''} · status: ${esc(c.status)}</div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <span class="badge mint">Available: ${cnt.available}</span>
        <span class="badge coral">Down: ${cnt.down}</span>
        <span class="badge amber">Idle: ${cnt.idle}</span>
        <span class="badge slate">Missing: ${cnt.missing}</span>
        ${cnt.decommissioned ? `<span class="badge violet">Post-Decomm: ${cnt.decommissioned}</span>` : ''}
      </div>
    </div>

    <div class="micro" style="margin-bottom:8px">576-Interval State Matrix (each block = 5 min · Missing hatched ≠ Solid Coral Down)</div>
    <div class="slot-matrix" id="slotMatrix">
      ${slots.map((sl, idx) => `<div class="slot-box ${sl.state}" data-slot-idx="${idx}" title="${fmtTs(sl.interval)} · ${sl.state}"></div>`).join('')}
    </div>

    <div class="legend">
      <span class="legend-item"><span class="swatch" style="background:var(--mint)"></span>Available (${cnt.available})</span>
      <span class="legend-item"><span class="swatch" style="background:var(--coral)"></span>Down (avail_sec=0) (${cnt.down})</span>
      <span class="legend-item"><span class="swatch" style="background:var(--amber)"></span>Available + 0 traffic (${cnt.idle})</span>
      <span class="legend-item"><span class="swatch missing-hatch"></span>Missing row (${cnt.missing})</span>
      <span class="legend-item"><span class="swatch" style="border:1px dashed var(--violet)"></span>Decommissioned (${cnt.decommissioned})</span>
    </div>

    <div id="slotInspector" class="panel" style="margin-top:14px;padding:12px 14px;background:var(--bg)">
      <div class="micro">Hover or click any slot above to inspect exact KPI counters</div>
    </div>

    <div style="margin-top:16px">
      <div class="micro" style="margin-bottom:8px">Per-Cell 576-Interval Downlink Traffic (MB) &amp; PRB %</div>
      <div class="canvas-wrap">
        <canvas id="cellChart" class="chart" style="height:220px"></canvas>
        <div id="cellChartTip" class="tooltip"></div>
      </div>
    </div>
  `;

  const chartPts = slots.map((sl) => ({
    interval: sl.interval,
    traffic_gb: sl.traffic_bytes != null ? sl.traffic_bytes / 1e6 : 0,
    avg_prb_pct: sl.prb_util,
    state: sl.state,
    raw_bytes: sl.traffic_bytes,
  }));
  drawTrafficChart($('cellChart'), $('cellChartTip'), chartPts, { height: 220, showPrb: true, unit: 'MB' });

  const insp = $('slotInspector');
  function showSlot(idx) {
    const sl = slots[idx];
    if (!sl) return;
    insp.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px">
        <div>
          <span class="mono" style="font-weight:600;color:var(--indigo-bright)">${fmtTs(sl.interval)}</span>
          <span class="badge ${sl.state === 'down' ? 'coral' : sl.state === 'missing' ? 'slate' : sl.state === 'idle' ? 'amber' : 'mint'}" style="margin-left:8px">${sl.state.toUpperCase()}</span>
          ${sl.is_restart ? `<span class="badge amber" style="margin-left:6px">COUNTER RESTART</span>` : ''}
        </div>
        <div class="mono" style="font-size:12px;color:var(--text-muted)">
          avail: ${sl.avail_sec != null ? sl.avail_sec + ' s' : '—'} ·
          traffic: ${fmtBytes(sl.traffic_bytes)} ·
          PRB: ${sl.prb_util != null ? sl.prb_util + '%' : '—'} ·
          RRC: ${sl.rrc_conn != null ? sl.rrc_conn : '—'} ·
          Att: ${sl.call_attempts != null ? sl.call_attempts : '—'}
        </div>
      </div>
    `;
  }
  $('slotMatrix').addEventListener('mouseover', (e) => {
    const box = e.target.closest('[data-slot-idx]');
    if (box) showSlot(Number(box.dataset.slotIdx));
  });
  $('slotMatrix').addEventListener('click', (e) => {
    const box = e.target.closest('[data-slot-idx]');
    if (box) showSlot(Number(box.dataset.slotIdx));
  });
}

/* ---------- View 7: Data Quality ---------- */
function renderQuality() {
  const dq = STATE.quality;
  if (!dq) {
    $('stage').innerHTML = `<div class="empty-state">Data quality telemetry unavailable.</div>`;
    return;
  }
  const vb = dq.dictionary_contradiction?.vendor_breakdown || {};
  const bm = dq.benchmarks || {};

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="kpi-strip" style="margin-top:0;grid-template-columns:repeat(4,minmax(0,1fr))">
          <div class="kpi-cell"><div class="micro">Raw Input Rows</div><div class="kpi-val">${fmtNum(dq.input_rows)}</div><div class="kpi-sub">Streamed without full RAM load</div></div>
          <div class="kpi-cell"><div class="micro">A1 · Clean Readings</div><div class="kpi-val" style="color:var(--mint)">${fmtNum(dq.canonical_rows)}</div><div class="kpi-sub">${fmtNum(dq.duplicate_rows)} duplicates resolved</div></div>
          <div class="kpi-cell"><div class="micro">Late-Dropped (>2h)</div><div class="kpi-val">${fmtNum(dq.late_dropped_rows)}</div><div class="kpi-sub">${esc(dq.lateness_watermark)}</div></div>
          <div class="kpi-cell"><div class="micro">Missing Slots</div><div class="kpi-val" style="color:var(--slate)">${fmtNum(dq.active_missing_slots)}</div><div class="kpi-sub">+${fmtNum(dq.decommissioned_post_cutoff_slots)} post-decomm stoppages</div></div>
        </div>
      </div>

      <div class="panel col-7">
        <div class="panel-head">
          <div>
            <div class="micro">Rule R7 · Data Wins</div>
            <h2 class="panel-title">PRB Vendor Scale Verification</h2>
          </div>
          <span class="badge mint">VALIDATED</span>
        </div>
        <div style="font-size:12px;color:var(--text-muted);margin-bottom:12px">
          <b>Dictionary claim:</b> ALPHA &amp; CHARLIE send %; BRAVO sends 0–1 ratio.<br/>
          <b>Data proof:</b> ALPHA &amp; BRAVO send 0–100%; <b>CHARLIE</b> sends 0–1 ratio (normalized ×100). Empty PRB excluded: <span class="mono">${fmtNum(dq.prb_empty_count)}</span>.
        </div>
        <div class="table-wrap">
          <table class="noc">
            <thead><tr><th>Vendor</th><th>Non-Empty</th><th>Empty</th><th>Raw Range</th><th>Raw Mean</th><th>Scale</th><th>Normalized %</th></tr></thead>
            <tbody>
              ${Object.entries(vb).map(([v, info]) => `
                <tr>
                  <td class="mono" style="font-weight:600">${esc(v)}</td>
                  <td class="mono">${fmtNum(info.non_empty_prb)}</td>
                  <td class="mono">${fmtNum(info.empty_prb)}</td>
                  <td class="mono">${info.min_raw} .. ${info.max_raw}</td>
                  <td class="mono">${info.mean_raw}</td>
                  <td class="mono"><span class="badge ${info.scale_factor === 100 ? 'amber' : 'mint'}">×${info.scale_factor}</span></td>
                  <td class="mono" style="font-weight:600">${info.mean_normalized_percent}%</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="panel col-5">
        <div class="panel-head">
          <div>
            <div class="micro">Validation & Throughput</div>
            <h2 class="panel-title">Rule States & Worker Benchmarks</h2>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:16px">
          ${Object.entries(dq.validation_state || {}).map(([k, st]) => `
            <div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--hairline)">
              <span class="mono" style="font-size:11.5px">${esc(k)}</span>
              <span class="badge mint">${esc(st.toUpperCase())}</span>
            </div>
          `).join('')}
        </div>
        <div class="micro" style="margin-bottom:8px">Measured Worker Benchmarks (278,755 rows)</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
          ${['1_worker', '4_workers'].map((k) => {
            const b = bm[k];
            return `<div class="panel" style="padding:12px;background:var(--bg)">
              <div class="micro">${k.replace('_', ' ')}</div>
              <div class="mono" style="font-size:18px;font-weight:600;margin-top:4px">${b ? fmtNum(b.rows_per_second, 2) + ' /s' : '—'}</div>
              <div class="mono" style="font-size:11px;color:var(--text-dim)">${b ? b.elapsed_seconds + ' s' : 'not run'}</div>
            </div>`;
          }).join('')}
        </div>
      </div>
    </div>
  `;
}

/* ---------- View 8: Change Request ---------- */
function renderChangeRequest() {
  const cr = STATE.changeReq || { status: 'pending', A6: null, A7: null, baseline: {} };
  if (cr.status !== 'completed') {
    const b = cr.baseline || {};
    $('stage').innerHTML = `
      <div class="grid-12">
        <div class="panel col-7">
          <div class="panel-head">
            <div>
              <div class="micro">Change Request Interface</div>
              <h2 class="panel-title">Post-Change Target Staging (A6 / A7)</h2>
            </div>
            <span class="badge slate">${esc((cr.status || 'pending').toUpperCase())}</span>
          </div>
          <p style="color:var(--text-muted);margin-top:0">${esc(cr.message || 'Awaiting change request specification.')}</p>
          <div class="kpi-strip" style="grid-template-columns:1fr 1fr">
            <div class="kpi-cell">
              <div class="micro">A6 · Post-Change Traffic</div>
              <div class="kpi-val" style="color:var(--text-dim)">${cr.A6 != null ? fmtNum(cr.A6, 2) + ' GB' : 'PENDING'}</div>
              <div class="kpi-sub">Baseline A2: ${fmtNum(b.A2_total_traffic_gb, 2)} GB</div>
            </div>
            <div class="kpi-cell">
              <div class="micro">A7 · Post-Change Unplanned</div>
              <div class="kpi-val" style="color:var(--text-dim)">${cr.A7 != null ? fmtNum(cr.A7) : 'PENDING'}</div>
              <div class="kpi-sub">Baseline A3: ${fmtNum(b.A3_unplanned_incidents)} incidents</div>
            </div>
          </div>
        </div>
        <div class="panel col-5">
          <div class="panel-head"><div><div class="micro">Schema Readiness</div><h2 class="panel-title">Preserved Ingestion Fields</h2></div><span class="badge mint">READY</span></div>
          <div style="color:var(--text-muted);font-size:12px">SQLite and REST API preserve <span class="mono">rrc_conn</span>, <span class="mono">drop_calls</span>, <span class="mono">call_attempts</span>, <span class="mono">cluster</span>, <span class="mono">band_mhz</span>.</div>
        </div>
      </div>`;
    return;
  }

  const ba = cr.before_after || {};
  const chg = cr.changed_incidents || { dropped: [], added: [] };
  const mh = cr.mh8307_validation || {};

  $('stage').innerHTML = `
    <div class="grid-12">
      <div class="panel col-12">
        <div class="panel-head">
          <div>
            <div class="micro">Change Request · ${esc(cr.rule_changes?.late_file || 'kpi_late.csv')} + ${cr.rule_changes?.new_min_down_intervals || 3}-Down Rule</div>
            <h2 class="panel-title">Before vs After Assessment Impact (A6 &amp; A7)</h2>
          </div>
          <span class="badge mint">COMPLETED</span>
        </div>

        <div class="kpi-strip" style="margin-top:0;grid-template-columns:repeat(4,minmax(0,1fr))">
          <div class="kpi-cell">
            <div class="micro">A6 · Post-Change Traffic</div>
            <div class="kpi-val" style="color:var(--mint)">${fmtNum(cr.A6, 2)} GB</div>
            <div class="kpi-sub">Before A2: ${fmtNum(ba.traffic_gb?.before, 2)} GB (${ba.traffic_gb?.delta >= 0 ? '+' : ''}${fmtNum(ba.traffic_gb?.delta, 2)} GB)</div>
          </div>
          <div class="kpi-cell">
            <div class="micro">A7 · Post-Change Unplanned</div>
            <div class="kpi-val" style="color:var(--coral)">${fmtNum(cr.A7)}</div>
            <div class="kpi-sub">Before A3: ${fmtNum(ba.unplanned_incidents?.before)} (${ba.unplanned_incidents?.delta >= 0 ? '+' : ''}${ba.unplanned_incidents?.delta}) · ${cr.post_cr_planned_incidents} planned</div>
          </div>
          <div class="kpi-cell">
            <div class="micro">Post-CR Clean Readings</div>
            <div class="kpi-val">${fmtNum(cr.post_cr_canonical_rows)}</div>
            <div class="kpi-sub">Baseline ${fmtNum(ba.clean_readings?.before)} + ${fmtNum(cr.gap_fills_count)} gap fills</div>
          </div>
          <div class="kpi-cell">
            <div class="micro">Late Merge Audit (R1)</div>
            <div class="kpi-val" style="color:var(--indigo-bright)">${fmtNum(cr.late_input_rows)} rows</div>
            <div class="kpi-sub">${cr.distinct_late_cells} cells · ${cr.replacements_count} replacements · ${cr.r1_losers_count} R1 losers</div>
          </div>
        </div>
      </div>

      <div class="panel col-6">
        <div class="panel-head">
          <div>
            <div class="micro">3-Consecutive-Down Rule + Late Merge</div>
            <h2 class="panel-title">Changed Site Incidents (${chg.dropped_count} Dropped · ${chg.added_count} Added)</h2>
          </div>
          <span class="badge blue">${ba.total_incidents?.before} → ${ba.total_incidents?.after} total</span>
        </div>
        <div class="micro" style="margin-bottom:6px;color:var(--amber)">Dropped 2-Slot Unplanned Incidents (${chg.dropped_count})</div>
        <div class="table-wrap" style="margin-bottom:14px">
          <table class="noc">
            <thead><tr><th>Site</th><th>Cells</th><th>Window (UTC)</th><th>Reason</th></tr></thead>
            <tbody>
              ${(chg.dropped || []).map((inc) => `
                <tr>
                  <td class="mono" style="font-weight:600">${esc(inc.site_id)}</td>
                  <td class="mono">${esc(inc.cell_ids.join(', '))}</td>
                  <td class="mono">${fmtTs(inc.start)} → ${fmtShortTs(inc.end)}</td>
                  <td><span class="badge amber">${inc.duration_intervals} slots &lt; 3</span></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        <div class="micro" style="margin-bottom:6px;color:var(--coral)">Added Site Incidents from Late Fill (${chg.added_count})</div>
        <div class="table-wrap">
          <table class="noc">
            <thead><tr><th>Site</th><th>Cells</th><th>Window (UTC)</th><th>Duration</th></tr></thead>
            <tbody>
              ${(chg.added || []).map((inc) => `
                <tr>
                  <td class="mono" style="font-weight:600;color:var(--coral)">${esc(inc.site_id)}</td>
                  <td class="mono">${esc(inc.cell_ids.join(', '))}</td>
                  <td class="mono">${fmtTs(inc.start)} → ${fmtShortTs(inc.end)}</td>
                  <td><span class="badge coral">${inc.duration_intervals} slots (${inc.duration_intervals * 5} min)</span></td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="panel col-6">
        <div class="panel-head">
          <div>
            <div class="micro">Counter Restart &amp; Outage Recovery</div>
            <h2 class="panel-title">MH8307 Explicit Validation (17:50–19:00 UTC)</h2>
          </div>
          <span class="badge coral">UNPLANNED</span>
        </div>
        <div class="table-wrap" style="max-height:360px">
          <table class="noc">
            <thead><tr><th>Cell</th><th>Interval (UTC)</th><th>Avail</th><th>Traffic</th><th>Restart</th></tr></thead>
            <tbody>
              ${Object.entries(mh).flatMap(([cid, rows]) =>
                rows.filter((x) => x.interval >= '2026-12-08T18:05:00' && x.interval <= '2026-12-08T18:55:00').map((r) => `
                  <tr>
                    <td class="mono">${esc(cid)}</td>
                    <td class="mono">${fmtShortTs(r.interval)}</td>
                    <td class="mono" style="color:${r.avail_sec === 0 ? 'var(--coral)' : 'var(--mint)'}">${r.avail_sec}s</td>
                    <td class="mono">${fmtBytes(r.traffic_bytes)}</td>
                    <td>${r.is_restart ? `<span class="badge amber">RESTART</span>` : '—'}</td>
                  </tr>
                `)
              ).join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

/* ---------- Navigation & Command Palette ---------- */
async function renderView() {
  if (!STATE.result) return;
  $('viewTitle').textContent = VIEW_TITLES[STATE.view] || 'NOC Console';
  $('navRail').querySelectorAll('.nav-btn').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === STATE.view)
  );
  if (STATE.view === 'overview') await renderOverview();
  else if (STATE.view === 'pulse') await renderPulse();
  else if (STATE.view === 'incidents') renderIncidents();
  else if (STATE.view === 'sleeping') renderSleeping();
  else if (STATE.view === 'traffic') renderTraffic();
  else if (STATE.view === 'timeline') await renderTimeline();
  else if (STATE.view === 'quality') renderQuality();
  else if (STATE.view === 'change-request') renderChangeRequest();
}

function navigate(view) {
  if (STATE.pulseTimer && view !== 'pulse') {
    clearInterval(STATE.pulseTimer);
    STATE.pulsePlaying = false;
  }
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

function closeCmdPalette() {
  $('cmdBackdrop').classList.remove('open');
}

function renderCmdResults(q) {
  const query = q.trim().toLowerCase();
  const items = [];
  for (const [key, title] of Object.entries(VIEW_TITLES)) {
    if (!query || title.toLowerCase().includes(query) || key.includes(query)) {
      items.push({ kind: 'VIEW', label: title, sub: `Open ${key}`, run: () => navigate(key) });
    }
  }
  for (const sc of STATE.result?.sleeping_cells || []) {
    if (!query || sc.cell_id.toLowerCase().includes(query) || sc.site_id.toLowerCase().includes(query)) {
      items.push({
        kind: 'SLEEP',
        label: sc.cell_id,
        sub: `${sc.zero_run_intervals} silent slots · ${sc.vendor}`,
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
          kind: 'CELL',
          label: c.cell_id,
          sub: `${c.site_id} · ${c.cluster || ''} · ${c.vendor || ''}`,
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
    : `<div class="empty-state" style="border:none">No matching view, cell, or incident.</div>`;

  $('cmdResults').querySelectorAll('[data-cmd-idx]').forEach((el) =>
    el.addEventListener('click', () => {
      const it = top[Number(el.dataset.cmdIdx)];
      closeCmdPalette();
      it.run();
    })
  );
  STATE.cmdItems = top;
  STATE.cmdSel = 0;
}

/* ---------- Boot ---------- */
async function boot() {
  showLoading();
  try {
    const [, result, traffic, quality, sleeping, changeReq] = await Promise.all([
      apiGet('/api/health'),
      apiGet('/api/result'),
      apiGet('/api/traffic'),
      apiGet('/api/data-quality'),
      apiGet('/api/sleeping-cells'),
      apiGet('/api/change-request'),
    ]);
    STATE.result = result;
    STATE.traffic = traffic;
    STATE.quality = quality;
    STATE.sleeping = sleeping;
    STATE.changeReq = changeReq;
    STATE.pulseIdx = Math.max(0, (traffic.series_5min?.length || 1) - 1);

    buildTopologyLayout(result.cells || []);

    $('healthDot').classList.remove('error');
    $('errorBanner').style.display = 'none';
    $('cellCountTag').textContent = `${fmtNum(result.summary?.cells)} cells`;
    $('navCellsBadge').textContent = result.summary?.cells ?? '—';
    $('navIncBadge').textContent = result.summary?.unplanned_incidents ?? '—';
    $('navSleepBadge').textContent = result.summary?.sleeping_cell_count ?? '—';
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
  $('drawerBackdrop').addEventListener('click', (e) => {
    if (e.target === $('drawerBackdrop')) closeDrawer();
  });
  $('cmdBtn').addEventListener('click', openCmdPalette);
  $('cmdBackdrop').addEventListener('click', (e) => {
    if (e.target === $('cmdBackdrop')) closeCmdPalette();
  });
  $('cmdInput').addEventListener('input', (e) => renderCmdResults(e.target.value));
  $('cmdInput').addEventListener('keydown', (e) => {
    const items = STATE.cmdItems || [];
    if (!items.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      STATE.cmdSel = ((STATE.cmdSel || 0) + 1) % items.length;
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      STATE.cmdSel = ((STATE.cmdSel || 0) - 1 + items.length) % items.length;
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const it = items[STATE.cmdSel || 0];
      if (it) { closeCmdPalette(); it.run(); }
      return;
    } else {
      return;
    }
    $('cmdResults').querySelectorAll('[data-cmd-idx]').forEach((el, idx) =>
      el.classList.toggle('sel', idx === STATE.cmdSel)
    );
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if ($('cmdBackdrop').classList.contains('open')) closeCmdPalette();
      else openCmdPalette();
    } else if (e.key === 'Escape') {
      closeDrawer();
      closeCmdPalette();
    }
  });
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (STATE.view === 'overview' || STATE.view === 'pulse' || STATE.view === 'traffic' || STATE.view === 'timeline') {
        renderView();
      }
    }, 120);
  });
  boot();
});
