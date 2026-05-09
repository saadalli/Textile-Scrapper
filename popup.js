// popup.js
let port = null;
let results = [];

const startBtn = document.getElementById('startBtn');
const clearBtn = document.getElementById('clearBtn');
const exportBtn = document.getElementById('exportBtn');
const countryInput = document.getElementById('countryInput');
const keywordsInput = document.getElementById('keywordsInput');
const statusDot = document.getElementById('statusDot');
const progressWrap = document.getElementById('progressWrap');
const progressLabel = document.getElementById('progressLabel');
const progressCount = document.getElementById('progressCount');
const progressFill = document.getElementById('progressFill');
const progressName = document.getElementById('progressName');
const logWrap = document.getElementById('logWrap');
const statTotal = document.getElementById('statTotal');
const statProcessed = document.getElementById('statProcessed');
const statVerified = document.getElementById('statVerified');
const exportCount = document.getElementById('exportCount');

// Quick pills toggle
document.querySelectorAll('.pill').forEach(pill => {
  pill.addEventListener('click', () => {
    const kw = pill.dataset.kw;
    const isActive = pill.classList.toggle('active');
    const current = keywordsInput.value.split(',').map(k => k.trim()).filter(Boolean);
    if (isActive && !current.includes(kw)) {
      current.push(kw);
    } else if (!isActive) {
      const idx = current.indexOf(kw);
      if (idx > -1) current.splice(idx, 1);
    }
    keywordsInput.value = current.join(', ');
  });
});

function connectPort() {
  port = chrome.runtime.connect({ name: "scraper" });

  port.onMessage.addListener((msg) => {
    switch (msg.type) {
      case 'status':
        setStatus(msg.message, 'info');
        updateProgressLabel(msg.message);
        break;

      case 'progress':
        statTotal.textContent = msg.total;
        statProcessed.textContent = msg.current;
        progressCount.textContent = `${msg.current} / ${msg.total}`;
        progressFill.style.width = `${(msg.current / msg.total) * 100}%`;
        progressName.textContent = `→ ${msg.name}`;
        progressWrap.classList.add('visible');
        break;

      case 'verified':
        statVerified.textContent = msg.count;
        exportCount.textContent = msg.count;
        addLog(`✓ VERIFIED: ${msg.name}`, 'ok');
        break;

      case 'skip':
        addLog(`⊘ SKIP (${msg.reason}): ${msg.name}`, 'skip');
        break;

      case 'error':
        addLog(`✗ ERROR: ${msg.message}`, 'err');
        statusDot.className = 'status-dot error';
        break;

      case 'done':
        results = msg.data || [];
        setDone(msg.count);
        break;
    }
  });

  port.onDisconnect.addListener(() => {
    port = null;
  });
}

function updateProgressLabel(txt) {
  progressLabel.textContent = txt;
}

function addLog(msg, cls = '') {
  logWrap.classList.add('visible');
  const entry = document.createElement('div');
  entry.className = 'log-entry' + (cls ? ' ' + cls : '');
  entry.textContent = msg;
  logWrap.appendChild(entry);
  logWrap.scrollTop = logWrap.scrollHeight;
}

function setStatus(msg, cls = '') {
  progressLabel.textContent = msg;
}

function setDone(count) {
  startBtn.disabled = false;
  startBtn.textContent = '▶ START SCRAPING';
  statusDot.className = 'status-dot done';
  addLog(`━━ DONE: ${count} verified leads ━━`, 'ok');
  progressFill.style.width = '100%';
  if (count > 0) {
    exportBtn.classList.add('visible');
    exportCount.textContent = count;
  }
}

startBtn.addEventListener('click', async () => {
  const country = countryInput.value.trim();
  const keywords = keywordsInput.value.split(',').map(k => k.trim()).filter(Boolean);

  if (!country) {
    addLog('✗ Enter a target country first!', 'err');
    return;
  }
  if (keywords.length === 0) {
    addLog('✗ Add at least one industry keyword!', 'err');
    return;
  }

  // Check active tab is Maps
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.includes('google.com/maps')) {
    addLog('✗ Please open Google Maps first and search for companies!', 'err');
    return;
  }

  // Reset UI
  results = [];
  statTotal.textContent = '0';
  statProcessed.textContent = '0';
  statVerified.textContent = '0';
  exportCount.textContent = '0';
  logWrap.innerHTML = '';
  logWrap.classList.remove('visible');
  progressFill.style.width = '0%';
  exportBtn.classList.remove('visible');

  startBtn.disabled = true;
  startBtn.textContent = '⟳ RUNNING...';
  statusDot.className = 'status-dot active';
  progressWrap.classList.add('visible');

  if (!port) connectPort();

  port.postMessage({
    action: 'start',
    country,
    keywords
  });
});

clearBtn.addEventListener('click', () => {
  results = [];
  statTotal.textContent = '0';
  statProcessed.textContent = '0';
  statVerified.textContent = '0';
  exportCount.textContent = '0';
  logWrap.innerHTML = '';
  logWrap.classList.remove('visible');
  progressWrap.classList.remove('visible');
  progressFill.style.width = '0%';
  exportBtn.classList.remove('visible');
  statusDot.className = 'status-dot';
  startBtn.disabled = false;
  startBtn.textContent = '▶ START SCRAPING';
  if (port) { port.postMessage({ action: 'clear' }); }
  addLog('Cleared. Ready for new scrape.', 'info');
});

exportBtn.addEventListener('click', () => {
  if (results.length === 0) {
    // Request from background
    if (port) {
      port.postMessage({ action: 'get_results' });
      port.onMessage.addListener(function handler(msg) {
        if (msg.type === 'results') {
          results = msg.data;
          port.onMessage.removeListener(handler);
          downloadCSV(results);
        }
      });
    }
  } else {
    downloadCSV(results);
  }
});

function downloadCSV(data) {
  if (!data || data.length === 0) {
    addLog('No data to export!', 'err');
    return;
  }

  const headers = [
    'Company Name',
    'Country',
    'Website',
    'Contact Person',
    'Source URL',
    'Industry / Product',
    'Phone',
    'Email',
    'Address'
  ];

  const escapeCSV = (val) => {
    if (val === null || val === undefined) return '';
    const str = String(val).replace(/"/g, '""');
    return `"${str}"`;
  };

  const rows = [
    headers.map(escapeCSV).join(','),
    ...data.map(row => [
      escapeCSV(row.companyName),
      escapeCSV(row.country),
      escapeCSV(row.website),
      escapeCSV(row.contactPerson),
      escapeCSV(row.sourceUrl),
      escapeCSV(row.industryProduct),
      escapeCSV(row.phone),
      escapeCSV(row.email),
      escapeCSV(row.address)
    ].join(','))
  ];

  const csvContent = rows.join('\n');
  const blob = new Blob(['\uFEFF' + csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const timestamp = new Date().toISOString().slice(0, 10);
  const a = document.createElement('a');
  a.href = url;
  a.download = `textile_leads_${countryInput.value.trim().replace(/\s+/g, '_')}_${timestamp}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  addLog(`✓ Exported ${data.length} leads to CSV!`, 'ok');
}
