import dotenv from 'dotenv';
dotenv.config();

const DEFAULT_KFC_API_URL = 'https://hfakfc-backend.onrender.com';

function getKfcApiBase() {
  const raw = String(process.env.KFC_API_URL || DEFAULT_KFC_API_URL).trim().replace(/\/+$/, '');
  return raw.replace(/\/api$/i, '');
}

function getKfcHeaders(extra = {}) {
  const headers = {
    'Content-Type': 'application/json',
    ...extra
  };
  const secret = String(process.env.KFC_INTEGRATION_SECRET || '').trim();
  if (secret) {
    headers['x-hfa-service-key'] = secret;
  }
  return headers;
}

async function kfcFetch(apiPath, options = {}) {
  const baseUrl = getKfcApiBase();
  const url = `${baseUrl}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        headers: getKfcHeaders(options.headers),
        signal: AbortSignal.timeout(45000)
      });
      if (attempt === 0 && [502, 503, 504].includes(res.status)) {
        await new Promise(r => setTimeout(r, 1200));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt === 0) {
        await new Promise(r => setTimeout(r, 1200));
        continue;
      }
    }
  }
  throw lastErr || new Error('Failed to reach KFC Portal API');
}

// ── Fallback summary builder (used automatically if KFC backend hasn't deployed /product-requests-summary yet) ──
const normKey = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');

function isProductRequestDoc(reqDoc) {
  if (!reqDoc) return false;
  const catTab = String(reqDoc.categoryTab || '').trim().toLowerCase();
  const reqType = String(reqDoc.requestType || '').trim().toLowerCase();
  const prodName = String(reqDoc.productName || '').trim();
  return catTab === 'products' || /product|ingredient/i.test(reqType) || Boolean(prodName);
}

function formatAddr(address, postcode) {
  const a = String(address || '').trim();
  const p = String(postcode || '').trim();
  if (!a && !p) return '';
  if (!a) return p;
  if (!p || a.toLowerCase().includes(p.toLowerCase())) return a;
  return `${a}, ${p}`;
}

function parseNotes(rawNotes) {
  const raw = String(rawNotes || '').trim();
  if (!raw) return { manufacturer: '', siteEcCode: '', files: [], comment: '' };
  let manufacturer = '';
  let siteEcCode = '';
  let files = [];
  const other = [];
  for (const seg of raw.split('|').map(s => s.trim()).filter(Boolean)) {
    if (/^Manufacturer:/i.test(seg)) manufacturer = seg.replace(/^Manufacturer:\s*/i, '').trim();
    else if (/^Site EC Code:/i.test(seg)) siteEcCode = seg.replace(/^Site EC Code:\s*/i, '').trim();
    else if (/^Files:/i.test(seg)) {
      files = seg.replace(/^Files:\s*/i, '').split(',').map(s => s.trim()).filter(Boolean);
    } else {
      other.push(seg);
    }
  }
  return { manufacturer, siteEcCode, files, comment: other.join(' | ') };
}

function buildFallbackSummary({ requests = [], franchisees = [], includeCompleted = false }) {
  const franMap = new Map();
  for (const f of franchisees) {
    const name = String(f?.name || f?.franchisee || '').trim();
    if (!name) continue;
    const key = normKey(name);
    const addr = formatAddr(f.address, f.postcode);
    const phone = String(f.phone || '').replace(/\s+/g, '').length >= 5 ? String(f.phone).trim() : '';
    const cp = String(f.contactPerson || '').trim();
    const cur = franMap.get(key);
    if (!cur) {
      franMap.set(key, { id: String(f._id || f.id || ''), name, companyAddress: addr, contactPerson: cp, email: f.email || '', phone });
    } else {
      if (!cur.companyAddress && addr) cur.companyAddress = addr;
      if ((!cur.contactPerson || normKey(cur.contactPerson) === 'operations lead') && cp && normKey(cp) !== 'operations lead') {
        cur.contactPerson = cp;
      }
      if (!cur.email && f.email) cur.email = f.email;
      if (!cur.phone && phone) cur.phone = phone;
    }
  }

  const groups = new Map();
  let totalCompletedProducts = 0;

  for (const r of requests) {
    if (!isProductRequestDoc(r)) continue;
    const st = String(r.status || 'Submitted').trim();
    const stLow = normKey(st);
    if (!['accepted', 'approved'].includes(stLow)) continue;

    const isCompleted = ['completed', 'approved'].includes(normKey(r.hfaLogsheetStatus));
    if (isCompleted) totalCompletedProducts += 1;
    if (!includeCompleted && isCompleted) continue;

    const rawFran = String(r.franchisee || r.supplier || 'KFC Headquarters').trim();
    const fKey = normKey(rawFran) || 'kfc headquarters';
    const matched = franMap.get(fKey) || null;
    const parsed = parseNotes(r.notes);
    const manufacturer = String(r.manufacturer || parsed.manufacturer || '').trim();
    const siteEcCode = String(r.siteEcCode || parsed.siteEcCode || '').trim();
    const reqAddr = String(r.companyAddress || formatAddr(r.address, r.postcode) || '').trim();

    const item = {
      requestId: String(r._id || r.id || ''),
      productName: String(r.productName || r.storeName || 'Requested Product').trim(),
      productCode: String(r.productCode || r.code || (r.branchCode && r.branchCode !== 'HQ-PROD' ? r.branchCode : '') || '').trim(),
      referenceCode: String(r.code || '').trim(),
      productCategory: String(r.productCategory || 'Ambient').trim(),
      supplier: String(r.supplier || '').trim(),
      manufacturer,
      siteEcCode,
      companyAddress: reqAddr || matched?.companyAddress || '',
      manufacturingAddress: String(r.manufacturingAddress || ([manufacturer, siteEcCode].filter(Boolean).join(' — ')) || '').trim(),
      contactPerson: String(
        r.contactPerson ||
        (matched?.contactPerson && normKey(matched.contactPerson) !== 'operations lead' ? matched.contactPerson : '') ||
        r.requestedByName ||
        matched?.contactPerson ||
        ''
      ).trim(),
      contactEmail: String(r.contactEmail || r.requestedByEmail || matched?.email || '').trim(),
      contactPhone: String(r.contactPhone || matched?.phone || '').trim(),
      notes: parsed.comment,
      rawNotes: String(r.notes || '').trim(),
      files: Array.from(new Set([...(Array.isArray(r.files) ? r.files : []), ...parsed.files])),
      attachments: Array.isArray(r.attachments) ? r.attachments : [],
      status: st,
      isCompleted,
      hfaLogsheetId: String(r.hfaLogsheetId || ''),
      hfaLogsheetRef: String(r.hfaLogsheetRef || ''),
      hfaLogsheetStatus: String(r.hfaLogsheetStatus || ''),
      requestedBy: String(r.requestedByName || r.requestedByUsername || r.source || 'KFC HQ').trim(),
      date: String(r.date || '').trim(),
      createdAt: r.createdAt || null
    };

    if (!groups.has(fKey)) {
      groups.set(fKey, {
        franchiseKey: fKey,
        franchiseId: matched?.id || '',
        franchiseName: matched?.name || rawFran,
        companyAddress: item.companyAddress,
        contactPerson: item.contactPerson,
        contactEmail: item.contactEmail,
        contactPhone: item.contactPhone,
        latestCreatedAt: item.createdAt,
        products: [item]
      });
    } else {
      const grp = groups.get(fKey);
      grp.products.push(item);
      if (!grp.companyAddress && item.companyAddress) grp.companyAddress = item.companyAddress;
      if (!grp.contactPerson && item.contactPerson) grp.contactPerson = item.contactPerson;
      if (!grp.contactEmail && item.contactEmail) grp.contactEmail = item.contactEmail;
      if (!grp.contactPhone && item.contactPhone) grp.contactPhone = item.contactPhone;
      if (item.createdAt && (!grp.latestCreatedAt || new Date(item.createdAt) > new Date(grp.latestCreatedAt))) {
        grp.latestCreatedAt = item.createdAt;
      }
    }
  }

  const franchises = Array.from(groups.values())
    .map(g => ({
      ...g,
      totalProducts: g.products.length,
      pendingCount: g.products.filter(p => !p.isCompleted).length
    }))
    .sort((a, b) => new Date(b.latestCreatedAt || 0) - new Date(a.latestCreatedAt || 0));

  return {
    franchises,
    totalFranchises: franchises.length,
    totalProducts: franchises.reduce((s, f) => s + f.totalProducts, 0),
    totalCompletedProducts
  };
}

/**
 * Fetch only KFC franchises that have requested products (via KFC Portal Backend API).
 */
export async function fetchKfcRequestedFranchises({ includeCompleted = false } = {}) {
  const qs = includeCompleted ? '?includeCompleted=true' : '';
  const summaryRes = await kfcFetch(`/api/requests/product-requests-summary${qs}`, { method: 'GET' });

  if (summaryRes.ok) {
    const json = await summaryRes.json();
    return {
      franchises: Array.isArray(json.franchises) ? json.franchises : [],
      totalFranchises: json.totalFranchises || 0,
      totalProducts: json.totalProducts || 0,
      totalCompletedProducts: json.totalCompletedProducts || 0,
      source: 'kfc-summary-api'
    };
  }

  if (summaryRes.status === 404) {
    const [reqRes, franRes] = await Promise.all([
      kfcFetch('/api/requests', { method: 'GET' }),
      kfcFetch('/api/franchisees', { method: 'GET' }).catch(() => null)
    ]);
    if (!reqRes.ok) {
      throw new Error(`KFC API returned HTTP ${reqRes.status}`);
    }
    const reqJson = await reqRes.json();
    const franJson = franRes && franRes.ok ? await franRes.json() : { data: [] };
    const summary = buildFallbackSummary({
      requests: Array.isArray(reqJson.data) ? reqJson.data : [],
      franchisees: Array.isArray(franJson.data) ? franJson.data : [],
      includeCompleted
    });
    return { ...summary, source: 'kfc-fallback-api' };
  }

  const errBody = await summaryRes.json().catch(() => ({}));
  throw new Error(errBody.error || `KFC API returned HTTP ${summaryRes.status}`);
}

/**
 * Best-effort sync of KFC logsheet creation / approval back to KFC Backend API.
 */
export async function syncKfcRequests({
  requestIds = [],
  logsheetId = '',
  logsheetRef = '',
  logsheetStatus = '',
  approvedProducts = []
}) {
  const cleanIds = (Array.isArray(requestIds) ? requestIds : []).map(String).filter(Boolean);
  if (cleanIds.length === 0) return { synced: false };

  try {
    const res = await kfcFetch('/api/requests/hfa-sync', {
      method: 'PATCH',
      body: JSON.stringify({
        requestIds: cleanIds,
        logsheetId: String(logsheetId || ''),
        logsheetRef: String(logsheetRef || ''),
        logsheetStatus: String(logsheetStatus || ''),
        approvedProducts: Array.isArray(approvedProducts) ? approvedProducts : []
      })
    });
    if (!res.ok) {
      console.warn(`[KFC Integration] Sync returned HTTP ${res.status}`);
      return { synced: false, status: res.status };
    }
    const json = await res.json().catch(() => ({}));
    return { synced: true, ...json.data };
  } catch (err) {
    console.warn('[KFC Integration] Sync failed (non-fatal):', err.message);
    return { synced: false, error: err.message };
  }
}
