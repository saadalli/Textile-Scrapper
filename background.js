// background.js — Textile Lead Scraper Service Worker

let scrapedData = [];
let progressPort = null;
let isRunning = false;

// ──────────────────────────────────────────────────────────────────────────────
// Port connection from popup
// ──────────────────────────────────────────────────────────────────────────────
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'scraper') return;
  progressPort = port;

  port.onDisconnect.addListener(() => { progressPort = null; });

  port.onMessage.addListener(async (msg) => {
    if (msg.action === 'start' && !isRunning) {
      await runScraper(msg.country, msg.keywords || []);
    }
    if (msg.action === 'get_results') {
      port.postMessage({ type: 'results', data: scrapedData });
    }
    if (msg.action === 'clear') {
      scrapedData = [];
      isRunning = false;
    }
  });
});

function sendProgress(data) {
  if (progressPort) {
    try { progressPort.postMessage(data); } catch (_) {}
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────────────
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function openAndWaitTab(url) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Tab open timeout')), 30000);

    chrome.tabs.create({ url, active: false }, (tab) => {
      const listener = (tabId, info) => {
        if (tabId === tab.id && info.status === 'complete') {
          chrome.tabs.onUpdated.removeListener(listener);
          clearTimeout(timeout);
          resolve(tab);
        }
      };
      chrome.tabs.onUpdated.addListener(listener);
    });
  });
}

async function safeCloseTab(tabId) {
  try { await chrome.tabs.remove(tabId); } catch (_) {}
}

async function safeExecute(tabId, func) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func,
      world: 'MAIN'
    });
    return results?.[0]?.result ?? null;
  } catch (e) {
    return null;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// STEP 1 — Scroll Google Maps sidebar + collect all place links
// ──────────────────────────────────────────────────────────────────────────────
async function collectPlaceLinks(mapsTabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId: mapsTabId },
    world: 'MAIN',
    func: async () => {
      // ── Find the scrollable feed ──
      const FEED_SELECTORS = [
        'div[role="feed"]',
        '.m6QErb[aria-label]',
        '.m6QErb.WsfKOc',
        '.m6QErb'
      ];

      let feed = null;
      for (const sel of FEED_SELECTORS) {
        const el = document.querySelector(sel);
        if (el) { feed = el; break; }
      }

      if (!feed) return { error: 'No results feed found. Are you on a Google Maps search results page?', links: [] };

      // ── Visual: green outline while scrolling ──
      const origOutline = feed.style.outline;
      feed.style.outline = '3px solid #00e5a0';
      feed.style.outlineOffset = '-3px';

      // ── Scroll to bottom ──
      let lastScrollHeight = 0;
      let stuckCount = 0;
      let iterations = 0;
      const MAX_ITER = 60;

      while (stuckCount < 5 && iterations < MAX_ITER) {
        const currentHeight = feed.scrollHeight;
        feed.scrollTo({ top: feed.scrollHeight, behavior: 'smooth' });
        await new Promise((r) => setTimeout(r, 1800));

        // Check for "end of list" markers
        const endMarkers = document.querySelectorAll(
          '.HlvSq, [class*="end"], .PbZDve .qjESne, .lXJj5c'
        );
        let hitEnd = false;
        endMarkers.forEach((el) => {
          const txt = el.textContent?.toLowerCase() || '';
          if (txt.includes("end") || txt.includes("no more") || txt.includes("that's all")) {
            hitEnd = true;
          }
        });
        if (hitEnd) break;

        if (feed.scrollHeight === lastScrollHeight) {
          stuckCount++;
        } else {
          stuckCount = 0;
        }
        lastScrollHeight = feed.scrollHeight;
        iterations++;
      }

      // ── Remove visual indicator ──
      feed.style.outline = origOutline;

      // ── Collect all place links ──
      const seen = new Set();
      const links = [];

      // Strategy 1: Direct place links
      document.querySelectorAll('a[href*="/maps/place/"]').forEach((anchor) => {
        if (seen.has(anchor.href)) return;
        seen.add(anchor.href);

        // Walk up to find the card container
        const card =
          anchor.closest('[jsaction]') ||
          anchor.closest('.Nv2PK') ||
          anchor.closest('[role="article"]') ||
          anchor.closest('li') ||
          anchor.parentElement;

        // Extract name
        let name = '';
        const nameCandidates = [
          '.qBF1Pd', '.fontHeadlineSmall', '.NrDZNb span',
          '[jstcache] .fontBodyMedium', '.hfpxzc[aria-label]'
        ];
        for (const ns of nameCandidates) {
          const el = card?.querySelector(ns);
          const txt = el?.textContent?.trim() || el?.getAttribute?.('aria-label')?.trim();
          if (txt && txt.length > 1 && txt.length < 120) {
            name = txt;
            break;
          }
        }
        if (!name) {
          name =
            anchor.getAttribute('aria-label')?.trim() ||
            anchor.textContent?.trim() ||
            '';
        }

        // Extract category hint
        let category = '';
        const catCandidates = ['.W4Efsd span', '.Ahnjwc', '.fontBodyMedium'];
        for (const cs of catCandidates) {
          const el = card?.querySelector(cs);
          if (el?.textContent?.trim()) {
            category = el.textContent.trim().split('·')[0]?.trim() || '';
            break;
          }
        }

        if (name) {
          links.push({ url: anchor.href, name: name.replace(/\s+/g, ' '), category });
        }
      });

      return { links, error: null };
    }
  });

  return results?.[0]?.result ?? { links: [], error: 'Script failed' };
}

// ──────────────────────────────────────────────────────────────────────────────
// STEP 2 — Extract place details from Maps place page
// ──────────────────────────────────────────────────────────────────────────────
function fnExtractPlaceDetails() {
  // Name
  const nameSelectors = ['h1.DUwDvf', 'h1', '.DUwDvf', '.fontHeadlineLarge'];
  let name = '';
  for (const sel of nameSelectors) {
    const el = document.querySelector(sel);
    if (el?.textContent?.trim()) {
      name = el.textContent.trim();
      break;
    }
  }
  if (!name) name = document.title.split(' - ')[0];

  // Website — look for "Visit website" link that is NOT a google domain
  let website = '';
  const allAnchors = document.querySelectorAll('a[href^="http"]');
  const GOOGLE_HOSTS = [
    'google.com', 'goo.gl', 'maps.google', 'support.google',
    'policies.google', 'accounts.google', 'play.google'
  ];
  const isGoogle = (url) => GOOGLE_HOSTS.some((h) => url.includes(h));

  for (const a of allAnchors) {
    if (isGoogle(a.href)) continue;
    const itemId = a.getAttribute('data-item-id') || '';
    const ariaLabel = (a.getAttribute('aria-label') || '').toLowerCase();
    const parent = a.closest('[data-item-id]');
    const parentId = parent?.getAttribute('data-item-id') || '';

    if (
      itemId === 'authority' ||
      parentId === 'authority' ||
      ariaLabel.includes('website') ||
      ariaLabel.includes('visit')
    ) {
      website = a.href.split('?')[0]; // strip tracking params
      break;
    }
  }

  // Phone
  let phone = '';
  const phoneSelectors = [
    'button[data-item-id*="phone"]',
    '[data-item-id*="phone"]',
    '[aria-label*="Phone"]',
    '[aria-label*="phone"]'
  ];
  for (const sel of phoneSelectors) {
    const el = document.querySelector(sel);
    if (el) {
      phone = (el.getAttribute('aria-label') || el.textContent || '').trim();
      phone = phone.replace(/^Phone:\s*/i, '').replace(/^Call:\s*/i, '').trim();
      if (phone) break;
    }
  }

  // Address
  let address = '';
  const addrSelectors = [
    'button[data-item-id="address"]',
    '[data-item-id="address"]',
    '[aria-label*="Address"]'
  ];
  for (const sel of addrSelectors) {
    const el = document.querySelector(sel);
    if (el?.textContent?.trim()) {
      address = el.textContent.trim().replace(/^Address:\s*/i, '');
      break;
    }
  }

  // Category
  let category = '';
  const catSelectors = ['button.DkEaL', 'span.DkEaL', '.YhemCb', '.fontBodyMedium button'];
  for (const sel of catSelectors) {
    const el = document.querySelector(sel);
    if (el?.textContent?.trim()) {
      category = el.textContent.trim();
      break;
    }
  }

  return { name, website, phone, address, category };
}

// ──────────────────────────────────────────────────────────────────────────────
// STEP 3 — Extract verification data from company website
// ──────────────────────────────────────────────────────────────────────────────
function fnExtractSiteData() {
  const bodyText = (document.body?.innerText || '').replace(/\s+/g, ' ');
  const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content') || '';
  const ogDesc = document.querySelector('meta[property="og:description"]')?.getAttribute('content') || '';
  const pageTitle = document.title || '';

  // Take first 8000 chars for analysis
  const sampleText = (pageTitle + ' ' + metaDesc + ' ' + ogDesc + ' ' + bodyText).substring(0, 8000);

  // Emails
  const emailRegex = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,7}/g;
  const emailMatches = sampleText.match(emailRegex) || [];
  const emails = [...new Set(emailMatches)].filter((e) => {
    const lower = e.toLowerCase();
    return (
      !lower.includes('example') &&
      !lower.includes('domain') &&
      !lower.includes('sentry') &&
      !lower.includes('wixpress') &&
      !lower.includes('@2x') &&
      !/\.(png|jpg|gif|svg|css|js)$/i.test(e)
    );
  });

  // Phones from page
  const phoneRegex = /(?:\+?[\d\s\-\.\(\)]{8,18})/g;
  const rawPhones = sampleText.match(phoneRegex) || [];
  const phones = [...new Set(rawPhones)]
    .map((p) => p.trim())
    .filter((p) => {
      const digits = p.replace(/\D/g, '');
      return digits.length >= 8 && digits.length <= 15;
    });

  // Contact person — name patterns
  let contactPerson = '';
  const personPatterns = [
    /(?:CEO|Founder|President|Owner|Director|Manager|Contact|Proprietor)[:\s,]+([A-Z][a-z]+ [A-Z][a-z]+)/,
    /([A-Z][a-z]+ [A-Z][a-z]+)\s*[,\-|]\s*(?:CEO|Founder|President|Owner|Director|Manager)/,
    /(?:Mr|Ms|Mrs|Dr)\.?\s+([A-Z][a-z]+ [A-Z][a-z]+)/,
    /Contact\s+(?:Person|Us)[:\s]+([A-Z][a-z]+ [A-Z][a-z]+)/i
  ];
  for (const pat of personPatterns) {
    const m = sampleText.match(pat);
    if (m?.[1]) {
      contactPerson = m[1];
      break;
    }
  }

  const hostname = location.hostname;
  const fullDomain = location.href;

  return {
    sampleText,
    emails,
    phones,
    contactPerson,
    hostname,
    fullDomain,
    pageTitle
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// Verification logic (runs in background)
// ──────────────────────────────────────────────────────────────────────────────
const COUNTRY_TLD_MAP = {
  australia: '.au', brazil: '.br', mexico: '.mx', argentina: '.ar',
  colombia: '.co', chile: '.cl', peru: '.pe', pakistan: '.pk',
  india: '.in', china: '.cn', turkey: '.tr', portugal: '.pt',
  spain: '.es', france: '.fr', germany: '.de', italy: '.it',
  netherlands: '.nl', 'united kingdom': '.co.uk', uk: '.co.uk',
  canada: '.ca', newzealand: '.nz', 'new zealand': '.nz', japan: '.jp',
  indonesia: '.id', bangladesh: '.bd', vietnam: '.vn', thailand: '.th'
};

function verifyCountry(siteData, placeDetails, targetCountry) {
  if (!targetCountry) return true;
  const target = targetCountry.toLowerCase().trim();

  // TLD check
  const tld = COUNTRY_TLD_MAP[target];
  if (tld && siteData?.hostname) {
    if (siteData.hostname.endsWith(tld)) return true;
  }

  // Text search across all collected text
  const combinedText = [
    siteData?.sampleText || '',
    placeDetails?.address || '',
    placeDetails?.name || '',
    siteData?.pageTitle || ''
  ].join(' ').toLowerCase();

  // Also check demonyms for common countries
  const demonyms = {
    brazil: ['brazil', 'brasil', 'brazilian', 'sao paulo', 'são paulo', 'rio de janeiro', 'brasilia'],
    mexico: ['mexico', 'méxico', 'mexican', 'cdmx', 'guadalajara', 'monterrey'],
    australia: ['australia', 'australian', 'sydney', 'melbourne', 'brisbane', 'perth'],
    argentina: ['argentina', 'argentinian', 'buenos aires'],
    colombia: ['colombia', 'colombian', 'bogota', 'bogotá', 'medellin'],
    pakistan: ['pakistan', 'pakistani', 'karachi', 'lahore', 'faisalabad'],
    india: ['india', 'indian', 'mumbai', 'delhi', 'surat', 'tirupur']
  };

  const variants = demonyms[target] || [target];
  return variants.some((v) => combinedText.includes(v));
}

function verifyIndustry(siteData, placeDetails, place, keywords) {
  const combinedText = [
    siteData?.sampleText || '',
    placeDetails?.name || '',
    placeDetails?.category || '',
    place?.name || '',
    place?.category || ''
  ].join(' ').toLowerCase();

  return keywords.some((kw) => combinedText.includes(kw.toLowerCase()));
}

function detectIndustryLabel(siteData, placeDetails, place, keywords) {
  const combinedText = [
    siteData?.sampleText || '',
    placeDetails?.category || '',
    place?.category || ''
  ].join(' ').toLowerCase();

  const matched = keywords.filter((kw) => combinedText.includes(kw.toLowerCase()));
  if (matched.length === 0) return 'Home Textile';

  const formatted = matched
    .slice(0, 4)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(', ');
  return `Home Textile — ${formatted}`;
}

// ──────────────────────────────────────────────────────────────────────────────
// Main scraper orchestrator
// ──────────────────────────────────────────────────────────────────────────────
async function runScraper(targetCountry, keywords) {
  isRunning = true;
  scrapedData = [];

  // ── Find active Maps tab ──
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const mapsTab = tabs[0];
  if (!mapsTab || !mapsTab.url?.includes('google.com/maps')) {
    sendProgress({ type: 'error', message: 'Active tab is not Google Maps. Please open Maps and search first.' });
    isRunning = false;
    return;
  }

  sendProgress({ type: 'status', message: '⟳ Scrolling sidebar — loading all results...' });

  // ── Step 1: Collect place links ──
  let collectionResult;
  try {
    collectionResult = await collectPlaceLinks(mapsTab.id);
  } catch (e) {
    sendProgress({ type: 'error', message: 'Failed to collect links: ' + e.message });
    isRunning = false;
    return;
  }

  if (collectionResult.error) {
    sendProgress({ type: 'error', message: collectionResult.error });
    isRunning = false;
    return;
  }

  const placeLinks = collectionResult.links || [];

  if (placeLinks.length === 0) {
    sendProgress({ type: 'error', message: 'No place links found. Make sure you are on a Google Maps search results page.' });
    isRunning = false;
    return;
  }

  sendProgress({
    type: 'status',
    message: `Found ${placeLinks.length} listings. Starting verification...`
  });

  // ── Step 2: Process each place ──
  for (let i = 0; i < placeLinks.length; i++) {
    if (!isRunning) break; // allow cancel via clear

    const place = placeLinks[i];

    sendProgress({
      type: 'progress',
      current: i + 1,
      total: placeLinks.length,
      name: place.name,
      verified: scrapedData.length
    });

    // 2a. Open Maps place detail page
    let placeDetails = null;
    let placeTab = null;

    try {
      placeTab = await openAndWaitTab(place.url);
      await sleep(2800);
      placeDetails = await safeExecute(placeTab.id, fnExtractPlaceDetails);
    } catch (_) {}
    finally {
      if (placeTab) await safeCloseTab(placeTab.id);
    }

    const name = placeDetails?.name || place.name;

    // 2b. Skip if no website (REQUIRED field)
    if (!placeDetails?.website) {
      sendProgress({ type: 'skip', reason: 'no website', name });
      continue;
    }

    // 2c. Visit company website
    let siteData = null;
    let siteTab = null;

    try {
      siteTab = await openAndWaitTab(placeDetails.website);
      await sleep(3800);
      siteData = await safeExecute(siteTab.id, fnExtractSiteData);
    } catch (_) {}
    finally {
      if (siteTab) await safeCloseTab(siteTab.id);
    }

    // 2d. Verify country
    const countryOk = verifyCountry(siteData, placeDetails, targetCountry);
    if (!countryOk) {
      sendProgress({ type: 'skip', reason: `not in ${targetCountry}`, name });
      continue;
    }

    // 2e. Verify industry (strict)
    const industryOk = verifyIndustry(siteData, placeDetails, place, keywords);
    if (!industryOk) {
      sendProgress({ type: 'skip', reason: 'not home textile', name });
      continue;
    }

    // 2f. Build result row
    const industryLabel = detectIndustryLabel(siteData, placeDetails, place, keywords);

    const row = {
      companyName: name,
      country: targetCountry,
      website: placeDetails.website,
      contactPerson: siteData?.contactPerson || '',
      sourceUrl: place.url,
      industryProduct: industryLabel,
      phone: placeDetails.phone || siteData?.phones?.[0] || '',
      email: siteData?.emails?.[0] || '',
      address: placeDetails.address || ''
    };

    scrapedData.push(row);

    sendProgress({
      type: 'verified',
      count: scrapedData.length,
      name: name
    });
  }

  // ── Done ──
  sendProgress({
    type: 'done',
    count: scrapedData.length,
    data: scrapedData
  });

  isRunning = false;
}
