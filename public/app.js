// Techsmart Ring Cameras — dashboard JS
// Pulls from /api/cameras and /api/cameras/:id/history. Renders cards grouped
// by location, with filtering, sort, and per-camera history charts.

(() => {
  // ---------- thresholds ----------
  const LOW_BATTERY = 25;       // %
  const WEAK_SIGNAL_DBM = -75;  // anything <= this is "weak"
  const STRONG_SIGNAL_DBM = -60;
  const STALE_THRESHOLD_MS = 60 * 60 * 1000; // > 1h since last snapshot = stale

  // ---------- state ----------
  let state = {
    raw: null,                  // last /api/cameras response
    selectedCameraId: null,     // currently open in modal
    selectedDays: 1,            // history range
  };
  let batteryChart = null;
  let signalChart = null;

  // ---------- DOM refs ----------
  const $ = (sel) => document.querySelector(sel);

  const els = {
    brandSub: $('#brandSub'),
    sumCameras: $('#sumCameras'),
    sumLocations: $('#sumLocations'),
    sumLowBattery: $('#sumLowBattery'),
    sumWeakSignal: $('#sumWeakSignal'),
    sumOffline: $('#sumOffline'),
    sumLastUpdate: $('#sumLastUpdate'),

    searchInput: $('#searchInput'),
    locationFilter: $('#locationFilter'),
    statusFilter: $('#statusFilter'),
    sortSelect: $('#sortSelect'),

    grid: $('#grid'),
    empty: $('#emptyState'),
    emptyTitle: $('#emptyTitle'),
    emptyBody: $('#emptyBody'),

    refreshNowBtn: $('#refreshNowBtn'),
    reloadBtn: $('#reloadBtn'),

    modal: $('#modal'),
    modalTitle: $('#modalTitle'),
    modalSub: $('#modalSub'),
    modalClose: $('#modalClose'),
    modalMeta: $('#modalMeta'),

    batteryCanvas: $('#batteryChart'),
    signalCanvas: $('#signalChart'),
    chartsArea: $('#chartsArea'),
    chartEmpty: $('#chartEmpty'),
    rangeTabs: document.querySelectorAll('.tab'),

    settingsBtn: $('#settingsBtn'),
    settingsModal: $('#settingsModal'),
    settingsClose: $('#settingsClose'),
    settingsSave: $('#settingsSave'),
    settingsStatus: $('#settingsStatus'),
    pollIntervalSelect: $('#pollIntervalSelect'),
  };

  // ---------- helpers ----------
  function fmtRelative(ts) {
    if (!ts) return 'never';
    const diff = Date.now() - ts;
    const s = Math.floor(diff / 1000);
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    return `${d}d ago`;
  }
  function fmtAbsolute(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    return d.toLocaleString();
  }
  function batteryClass(level) {
    if (level == null) return 'unknown';
    if (level < LOW_BATTERY) return 'err';
    if (level < 50) return 'warn';
    return 'good';
  }
  function signalClass(dbm) {
    if (dbm == null) return 'unknown';
    if (dbm <= WEAK_SIGNAL_DBM) return 'err';
    if (dbm <= STRONG_SIGNAL_DBM) return 'warn';
    return 'good';
  }
  function signalBars(dbm) {
    // -50 or higher = 4 bars, -60 = 3, -70 = 2, -80 = 1, weaker = 0
    if (dbm == null) return 0;
    if (dbm >= -55) return 4;
    if (dbm >= -65) return 3;
    if (dbm >= -75) return 2;
    if (dbm >= -85) return 1;
    return 0;
  }
  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }
  function determineStatus(cam) {
    const l = cam.latest;
    if (!l) return { kind: 'unknown', label: 'No data' };
    if (l.is_offline) return { kind: 'err', label: 'Offline' };
    if (Date.now() - l.ts > STALE_THRESHOLD_MS) return { kind: 'warn', label: 'Stale' };
    if (l.battery_level != null && l.battery_level < LOW_BATTERY) {
      return { kind: 'err', label: 'Low battery' };
    }
    if (l.signal_strength_dbm != null && l.signal_strength_dbm <= WEAK_SIGNAL_DBM) {
      return { kind: 'warn', label: 'Weak signal' };
    }
    // We have a fresh, non-offline snapshot — but if it carries no actual
    // health readings at all, we don't actually know the camera is healthy.
    // (A wired camera will normally still report a signal strength.)
    if (l.battery_level == null && l.signal_strength_dbm == null) {
      return { kind: 'unknown', label: 'No reading' };
    }
    return { kind: 'healthy', label: 'Healthy' };
  }

  // A camera is "wired" (no battery) when it has a fresh online snapshot but
  // never reports battery_level. We can't tell from a single null reading
  // (could be a transient miss), so callers should only show "Wired" when
  // is_offline is false and we have other signal data.
  function isLikelyWired(cam) {
    const l = cam.latest;
    if (!l || l.is_offline) return false;
    if (l.battery_level != null || l.battery_level_2 != null) return false;
    // Has signal but no battery → wired.
    return l.signal_strength_dbm != null || l.battery_status === 'plugged';
  }

  // ---------- fetching ----------
  async function fetchCameras() {
    const r = await fetch('/api/cameras');
    if (!r.ok) throw new Error(`fetch /api/cameras → ${r.status}`);
    return r.json();
  }
  async function fetchHistory(cameraId, days) {
    const r = await fetch(`/api/cameras/${encodeURIComponent(cameraId)}/history?days=${days}`);
    if (!r.ok) throw new Error(`fetch history → ${r.status}`);
    return r.json();
  }
  async function fetchHealth() {
    const r = await fetch('/api/health');
    if (!r.ok) throw new Error(`fetch /api/health → ${r.status}`);
    return r.json();
  }
  async function triggerPoll() {
    const r = await fetch('/api/poll', { method: 'POST' });
    return r.json();
  }
  async function fetchSettings() {
    const r = await fetch('/api/settings');
    if (!r.ok) throw new Error(`fetch /api/settings → ${r.status}`);
    return r.json();
  }
  async function saveSettings(payload) {
    const r = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return r.json();
  }

  // ---------- rendering ----------
  function renderSummary(data) {
    const allCameras = data.locations.flatMap((l) => l.cameras);
    const numCameras = allCameras.length;
    const numLocations = data.locations.filter((l) => l.cameras.length > 0).length;
    let lowBattery = 0, weakSignal = 0, offline = 0;
    let latestTs = 0;
    for (const c of allCameras) {
      const l = c.latest;
      if (!l) continue;
      if (l.ts > latestTs) latestTs = l.ts;
      if (l.is_offline) { offline++; continue; }
      if (l.battery_level != null && l.battery_level < LOW_BATTERY) lowBattery++;
      if (l.signal_strength_dbm != null && l.signal_strength_dbm <= WEAK_SIGNAL_DBM) weakSignal++;
    }
    els.sumCameras.textContent = numCameras;
    els.sumLocations.textContent = numLocations;
    els.sumLowBattery.textContent = lowBattery;
    els.sumWeakSignal.textContent = weakSignal;
    els.sumOffline.textContent = offline;
    els.sumLastUpdate.textContent = latestTs ? fmtRelative(latestTs) : '—';
    els.sumLastUpdate.title = fmtAbsolute(latestTs);
    els.brandSub.textContent =
      numCameras > 0
        ? `${numCameras} cameras · ${numLocations} locations`
        : 'Awaiting first poll';
  }

  function renderLocationFilter(data) {
    const current = els.locationFilter.value;
    const opts = ['<option value="">All locations</option>']
      .concat(
        data.locations.map(
          (l) => `<option value="${escapeHtml(l.location_id || '__none__')}">${escapeHtml(l.location_name)} (${l.cameras.length})</option>`
        )
      );
    els.locationFilter.innerHTML = opts.join('');
    if (current) els.locationFilter.value = current;
  }

  function cameraCard(cam) {
    const status = determineStatus(cam);
    const l = cam.latest || {};
    const bat = l.battery_level;
    const bat2 = l.battery_level_2;
    const dbm = l.signal_strength_dbm;
    const bclass = batteryClass(bat);
    const sclass = signalClass(dbm);
    const bars = signalBars(dbm);

    const batteryDisplay = bat == null
      ? `<div class="metric-value" style="color:var(--text-dim)">—</div>
         <div class="metric-sub">${isLikelyWired(cam) ? 'Wired' : 'No reading'}</div>`
      : `<div class="metric-value">${bat}%${bat2 != null ? ` <span style="font-size:12px;color:var(--text-dim)">/ ${bat2}%</span>` : ''}</div>
         <div class="bar"><div class="bar-fill ${bclass}" style="width:${Math.max(2, bat)}%"></div></div>`;

    const signalDisplay = dbm == null
      ? `<div class="metric-value" style="color:var(--text-dim)">—</div>
         <div class="metric-sub">${escapeHtml(l.signal_category || 'No reading')}</div>`
      : `<div class="metric-value">
           <span class="signal-bars">
             <i class="${bars >= 1 ? 'on ' + sclass : ''}"></i>
             <i class="${bars >= 2 ? 'on ' + sclass : ''}"></i>
             <i class="${bars >= 3 ? 'on ' + sclass : ''}"></i>
             <i class="${bars >= 4 ? 'on ' + sclass : ''}"></i>
           </span>${dbm} dBm
         </div>
         <div class="metric-sub">${escapeHtml(l.signal_category || '')}${l.wifi_network ? ' · ' + escapeHtml(l.wifi_network) : ''}</div>`;

    const lastSeen = l.ts ? fmtRelative(l.ts) : 'never';
    return `
      <div class="camera" data-camera-id="${escapeHtml(cam.id)}">
        <div class="camera-head">
          <div>
            <div class="camera-name">${escapeHtml(cam.name)}</div>
            <div class="camera-kind">${escapeHtml(cam.kind || 'Ring device')}</div>
          </div>
          <div class="camera-status ${status.kind}">${escapeHtml(status.label)}</div>
        </div>
        <div class="metrics">
          <div class="metric">
            <div class="metric-label">Battery</div>
            ${batteryDisplay}
          </div>
          <div class="metric">
            <div class="metric-label">Signal</div>
            ${signalDisplay}
          </div>
        </div>
        <div class="camera-foot">
          <span title="${escapeHtml(fmtAbsolute(l.ts))}">Last seen ${escapeHtml(lastSeen)}</span>
          <span>View history →</span>
        </div>
      </div>
    `;
  }

  function applyFiltersAndSort(data) {
    const q = els.searchInput.value.trim().toLowerCase();
    const locFilter = els.locationFilter.value;
    const statusFilter = els.statusFilter.value;
    const sortBy = els.sortSelect.value;

    // Flatten with location context
    let all = [];
    for (const loc of data.locations) {
      for (const cam of loc.cameras) {
        all.push({
          ...cam,
          location_id: loc.location_id || '__none__',
          location_name: loc.location_name,
        });
      }
    }

    // Filter
    all = all.filter((c) => {
      if (q && !(c.name.toLowerCase().includes(q) || c.location_name.toLowerCase().includes(q))) return false;
      if (locFilter && c.location_id !== locFilter) return false;
      if (statusFilter) {
        const s = determineStatus(c);
        if (statusFilter === 'offline' && s.label !== 'Offline') return false;
        if (statusFilter === 'low_battery' && s.label !== 'Low battery') return false;
        if (statusFilter === 'weak_signal' && s.label !== 'Weak signal') return false;
        if (statusFilter === 'healthy' && s.kind !== 'healthy') return false;
      }
      return true;
    });

    // Sort
    const cmpStr = (a, b) => (a || '').localeCompare(b || '');
    const cmpNum = (a, b, asc = true) => {
      // Nulls last
      if (a == null && b == null) return 0;
      if (a == null) return 1;
      if (b == null) return -1;
      return asc ? a - b : b - a;
    };
    if (sortBy === 'battery_asc') {
      all.sort((a, b) => cmpNum(a.latest?.battery_level, b.latest?.battery_level));
    } else if (sortBy === 'signal_asc') {
      all.sort((a, b) => cmpNum(a.latest?.signal_strength_dbm, b.latest?.signal_strength_dbm));
    } else if (sortBy === 'name') {
      all.sort((a, b) => cmpStr(a.name, b.name));
    } else {
      // location_name then camera name
      all.sort((a, b) => cmpStr(a.location_name, b.location_name) || cmpStr(a.name, b.name));
    }
    return all;
  }

  function renderGrid(data) {
    const cams = applyFiltersAndSort(data);
    if (cams.length === 0) {
      els.grid.innerHTML = '';
      els.empty.hidden = false;
      if (!data.locations.length) {
        els.emptyTitle.textContent = 'No data yet';
        els.emptyBody.innerHTML =
          'Run <code>npm run auth</code> if you haven\'t, then start the server. The first poll runs automatically — you\'ll see your cameras here in a minute or two.';
      } else {
        els.emptyTitle.textContent = 'No cameras match your filters';
        els.emptyBody.textContent = 'Try clearing the search or status filter.';
      }
      return;
    }
    els.empty.hidden = true;

    // Group filtered/sorted result back by location for display.
    const groups = new Map();
    for (const cam of cams) {
      const key = cam.location_id || '__none__';
      if (!groups.has(key)) {
        groups.set(key, { name: cam.location_name, items: [] });
      }
      groups.get(key).items.push(cam);
    }

    const html = Array.from(groups.values())
      .map(
        (g) => `
          <section class="location">
            <header class="location-head">
              <div class="location-name">${escapeHtml(g.name)}</div>
              <div class="location-count">${g.items.length} ${g.items.length === 1 ? 'camera' : 'cameras'}</div>
            </header>
            <div class="cameras">${g.items.map(cameraCard).join('')}</div>
          </section>
        `
      )
      .join('');
    els.grid.innerHTML = html;

    // Wire up clicks
    els.grid.querySelectorAll('.camera').forEach((node) => {
      node.addEventListener('click', () => openCamera(node.dataset.cameraId));
    });
  }

  function render() {
    if (!state.raw) return;
    renderSummary(state.raw);
    renderLocationFilter(state.raw);
    renderGrid(state.raw);
  }

  // ---------- modal / charts ----------
  async function openCamera(cameraId) {
    state.selectedCameraId = cameraId;
    els.modal.hidden = false;
    document.body.style.overflow = 'hidden';

    // Get latest info from cached state for the header.
    const cam = state.raw.locations
      .flatMap((l) => l.cameras.map((c) => ({ ...c, _loc: l.location_name })))
      .find((c) => c.id === cameraId);
    if (cam) {
      els.modalTitle.textContent = cam.name;
      els.modalSub.textContent = `${cam._loc} · ${cam.kind || 'Ring device'}`;
      const l = cam.latest || {};
      els.modalMeta.innerHTML = `
        <div><div class="kv-label">Battery</div><div class="kv-value">${l.battery_level != null ? l.battery_level + '%' : '—'}${l.battery_level_2 != null ? ' / ' + l.battery_level_2 + '%' : ''}</div></div>
        <div><div class="kv-label">Signal</div><div class="kv-value">${l.signal_strength_dbm != null ? l.signal_strength_dbm + ' dBm' : '—'}</div></div>
        <div><div class="kv-label">Wi-Fi</div><div class="kv-value">${escapeHtml(l.wifi_network || '—')}</div></div>
        <div><div class="kv-label">Firmware</div><div class="kv-value">${escapeHtml(l.firmware || '—')}</div></div>
        <div><div class="kv-label">Last seen</div><div class="kv-value" title="${escapeHtml(fmtAbsolute(l.ts))}">${escapeHtml(l.ts ? fmtRelative(l.ts) : '—')}</div></div>
        <div><div class="kv-label">Camera ID</div><div class="kv-value" style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px">${escapeHtml(cam.id)}</div></div>
      `;
    }
    await loadHistory();
  }

  async function loadHistory() {
    if (!state.selectedCameraId) return;
    let resp;
    try {
      resp = await fetchHistory(state.selectedCameraId, state.selectedDays);
    } catch (err) {
      console.error(err);
      return;
    }
    drawCharts(resp.points || []);
  }

  function drawCharts(points) {
    // Always tear down old charts first; safe to call with no charts present.
    if (batteryChart) { batteryChart.destroy(); batteryChart = null; }
    if (signalChart)  { signalChart.destroy();  signalChart  = null; }

    // Empty state: no history yet for this camera.
    if (!points || points.length === 0) {
      els.chartsArea.hidden = true;
      els.chartEmpty.hidden = false;
      return;
    }
    els.chartsArea.hidden = false;
    els.chartEmpty.hidden = true;

    // Chart.js 4 with chartjs-adapter-date-fns: pass {x: ms-timestamp, y: value}
    // and use a time scale. The adapter handles all date formatting.
    const batteryData = points.map((p) => ({ x: p.ts, y: p.battery_level }));
    const signalData  = points.map((p) => ({ x: p.ts, y: p.signal_strength_dbm }));

    function makeConfig({ data, color, yMin, yMax }) {
      return {
        type: 'line',
        data: {
          datasets: [{
            data,
            borderColor: color,
            backgroundColor: color + '22',
            borderWidth: 2,
            tension: 0.25,
            // Don't bridge across genuine gaps (offline polls write nulls); breaks
            // in the line are more honest than fake interpolation.
            spanGaps: false,
            pointRadius: 0,
            pointHoverRadius: 4,
            fill: true,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          parsing: false, // data is already {x, y} — skip Chart.js's reshaping
          scales: {
            x: {
              type: 'time',
              ticks: {
                color: '#8a90a2',
                maxRotation: 0,
                autoSkipPadding: 24,
                maxTicksLimit: 8,
              },
              grid: { color: '#eef0f5' },
            },
            y: {
              suggestedMin: yMin,
              suggestedMax: yMax,
              ticks: { color: '#8a90a2' },
              grid: { color: '#eef0f5' },
            },
          },
          plugins: {
            legend: { display: false },
            tooltip: { mode: 'index', intersect: false },
          },
        },
      };
    }

    batteryChart = new Chart(
      els.batteryCanvas,
      makeConfig({ data: batteryData, color: '#1aaa5f', yMin: 0,   yMax: 100 })
    );
    signalChart = new Chart(
      els.signalCanvas,
      makeConfig({ data: signalData,  color: '#1e88e5', yMin: -90, yMax: -30 })
    );
  }

  function closeModal() {
    els.modal.hidden = true;
    document.body.style.overflow = '';
    state.selectedCameraId = null;
    if (batteryChart) { batteryChart.destroy(); batteryChart = null; }
    if (signalChart)  { signalChart.destroy();  signalChart  = null; }
  }

  // ---------- settings modal ----------
  async function openSettings() {
    els.settingsStatus.textContent = '';
    els.settingsStatus.className = 'form-status';
    els.settingsModal.hidden = false;
    document.body.style.overflow = 'hidden';
    try {
      const cfg = await fetchSettings();
      els.pollIntervalSelect.innerHTML = cfg.options
        .map((o) => `<option value="${escapeHtml(o.key)}"${o.key === cfg.poll_interval ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
        .join('');
    } catch (err) {
      console.error(err);
      els.settingsStatus.textContent = 'Could not load current settings.';
      els.settingsStatus.classList.add('error');
    }
  }
  function closeSettings() {
    els.settingsModal.hidden = true;
    document.body.style.overflow = '';
  }
  async function handleSaveSettings() {
    const next = els.pollIntervalSelect.value;
    els.settingsSave.disabled = true;
    els.settingsStatus.textContent = 'Saving…';
    els.settingsStatus.className = 'form-status';
    try {
      const res = await saveSettings({ poll_interval: next });
      if (!res.ok) throw new Error(res.error || 'Save failed');
      els.settingsStatus.textContent = `Saved. Polling ${res.poll_interval_label.toLowerCase()}.`;
      els.settingsStatus.classList.add('success');
      // Auto-close after a short beat so the success message is visible.
      setTimeout(closeSettings, 900);
    } catch (err) {
      console.error(err);
      els.settingsStatus.textContent = `Error: ${err.message}`;
      els.settingsStatus.classList.add('error');
    } finally {
      els.settingsSave.disabled = false;
    }
  }

  // ---------- events ----------
  // Capture the button's original markup once, so we can restore it exactly
  // after a poll — preserving the <span> wrapper that the mobile CSS rule
  // (.topbar-actions .btn span { display: none }) targets.
  const refreshBtnOriginalHtml = els.refreshNowBtn.innerHTML;
  els.refreshNowBtn.addEventListener('click', async () => {
    els.refreshNowBtn.disabled = true;
    els.refreshNowBtn.textContent = 'Polling…';
    try {
      const res = await triggerPoll();
      if (!res.ok) console.warn('poll failed', res);
    } catch (e) {
      console.error(e);
    }
    await refresh();
    els.refreshNowBtn.disabled = false;
    els.refreshNowBtn.innerHTML = refreshBtnOriginalHtml;
  });
  els.reloadBtn.addEventListener('click', () => refresh());
  els.searchInput.addEventListener('input', () => render());
  els.locationFilter.addEventListener('change', () => render());
  els.statusFilter.addEventListener('change', () => render());
  els.sortSelect.addEventListener('change', () => render());

  els.modalClose.addEventListener('click', closeModal);
  els.modal.addEventListener('click', (e) => { if (e.target === els.modal) closeModal(); });

  els.settingsBtn.addEventListener('click', openSettings);
  els.settingsClose.addEventListener('click', closeSettings);
  els.settingsModal.addEventListener('click', (e) => { if (e.target === els.settingsModal) closeSettings(); });
  els.settingsSave.addEventListener('click', handleSaveSettings);

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!els.settingsModal.hidden) closeSettings();
    else if (!els.modal.hidden) closeModal();
  });

  els.rangeTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      els.rangeTabs.forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      state.selectedDays = parseInt(tab.dataset.days, 10);
      loadHistory();
    });
  });

  // ---------- boot ----------
  async function refresh() {
    try {
      const data = await fetchCameras();
      state.raw = data;
      render();
    } catch (err) {
      console.error(err);
      els.brandSub.textContent = 'Error loading data — check server logs';
    }
  }

  refresh();
  setInterval(refresh, 60 * 1000); // refresh from local DB every minute
})();
