import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  ChevronDown, ChevronRight, ChevronLeft, Plus, Trash2, RefreshCw, MoreVertical,
  Check, X, AlertTriangle, Package, Undo2, MapPin, User, Clock, Warehouse,
} from 'lucide-react';

/* ============================================================
   HANDKIND WAREHOUSE STAGING — MULTI-JOB
   One app for every bay. Jobs live in a shared registry
   (whse:registry). Adding a job by number pulls its details
   and materials live from JobTread and seeds shared storage.
   Per-job storage keys are unchanged from the single-job
   version (whse:{jobId}:list/meta/log), so Job 87's existing
   crew state carries straight over.
   ============================================================ */

const C = {
  ink: '#0D1F2D', sky: '#1A8FCA', skyDark: '#0E6A9A', skyMid: '#7AB8D6',
  skyPale: '#EBF6FD', gold: '#C8A96E', goldBg: '#FDF6E9', charcoal: '#2D2D2D',
  bodyC: '#3A3A3A', muted: '#7A8899', hairline: '#DDE3EA', offwhite: '#F7F9FB',
  alertR: '#C0392B', alertBg: '#FDF0EE', green: '#2E7D52', greenBg: '#EBF5EF',
  amber: '#B07D2B', amberBg: '#FBF3E4',
};

const ORG_ID = '22PKG3VbJRda';
const MATERIALS_TYPE_ID = '22PLwhbtLKb5';
const REGISTRY_KEY = 'whse:registry';
const listKey = (jobId) => `whse:${jobId}:list`;
const metaKey = (jobId) => `whse:${jobId}:meta`;
const logKey = (jobId) => `whse:${jobId}:log`;

/* ---------- storage helpers ---------- */
async function tryGet(key) {
  try {
    const res = await window.storage.get(key, true);
    return { ok: true, value: res ? res.value : null };
  } catch (e) {
    return { ok: false, error: e };
  }
}
async function trySet(key, value) {
  try {
    await window.storage.set(key, JSON.stringify(value), true);
    return true;
  } catch { return false; }
}
async function appendLog(jobId, action, detail) {
  try {
    const res = await tryGet(logKey(jobId));
    const log = res.ok && res.value ? JSON.parse(res.value) : [];
    log.push({ ts: new Date().toISOString(), action, detail: detail || '' });
    while (log.length > 200) log.shift();
    await window.storage.set(logKey(jobId), JSON.stringify(log), true);
  } catch { /* best-effort */ }
}

/* ---------- Anthropic API + JobTread MCP ----------
   All live data comes through Claude with the JobTread MCP
   attached. max_tokens is fixed at 1000 on this path, so
   materials are fetched in CHUNKS the app assembles. */
async function askClaude(prompt) {
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 1000,
      messages: [{ role: 'user', content: prompt }],
      mcp_servers: [{ type: 'url', url: 'https://api.jobtread.com/mcp', name: 'jobtread' }],
    }),
  });
  const data = await resp.json();
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n');
  return text.replace(/```json|```/g, '').trim();
}

function parseJsonStrict(raw) {
  try {
    const v = JSON.parse(raw);
    return v;
  } catch { return null; }
}

/* Fetch job header details by job NUMBER. Returns {jobId, jobNumber,
   jobName, address, siteLead, budgetAsOf} or {error}. */
async function fetchJobDetails(jobNumber) {
  const prompt =
`Using the JobTread MCP for organization "${ORG_ID}": find the job with number "${jobNumber}" ` +
`(query organization.jobs where number = "${jobNumber}"). Then query that job for: id, name, number, ` +
`lineItemsUpdatedAt, location.formattedAddress, location.account.name, and aces.nodes membership users (id + name). ` +
`Determine siteLead: exclude membership id "22PKG3VbJRdb" (Adam McQuaig) and any user whose name matches ` +
`location.account.name; pick the first remaining crew member's name; if none, use "Jason Gagnon". ` +
`Strip a trailing ", Canada" from the address. ` +
`Respond with ONLY raw JSON (no fences, no prose): ` +
`{"jobId":"...","jobNumber":"...","jobName":"...","address":"...","siteLead":"...","budgetAsOf":"..."} ` +
`or {"error":"not found"} if no job matches.`;
  const raw = await askClaude(prompt);
  return parseJsonStrict(raw);
}

/* Fetch one chunk of materials. Chunk protocol: the model returns at
   most `chunkSize` compact items starting at `offset` in a stable
   sort (by cost item id ascending), plus a "more" flag. */
async function fetchMaterialsChunk(jobId, offset, chunkSize) {
  const prompt =
`Using the JobTread MCP: query job id "${jobId}" costItems with filter: document.id is null AND ` +
`costType.id is "${MATERIALS_TYPE_ID}". Paginate the API as needed to build the FULL list, then sort it by cost item id ascending. ` +
`Skip any item whose quantity is null AND description is empty. ` +
`From that sorted list return ONLY items at positions ${offset} through ${offset + chunkSize - 1} (0-indexed). ` +
`Each item as a compact object: {"id":costItemId,"p":phase (costGroup.parentCostGroup.name if present else costGroup.name, max 40 chars),` +
`"n":name,"d":description truncated to 100 chars or "","q":quantity or null,"u":unit name or null,` +
`"c":true only if a custom field named "Customer Supplied" is true, "s":value of custom field "Ordered Status" or null}. ` +
`Respond with ONLY raw JSON, no fences, no prose: {"items":[...],"more":true|false} where "more" is true if items exist beyond position ${offset + chunkSize - 1}.`;
  const raw = await askClaude(prompt);
  return parseJsonStrict(raw);
}

function normalizeItem(x, now) {
  return {
    id: `jt-${x.id}`, source: 'jobtread', jtCostItemId: x.id,
    phase: x.p || 'Materials', name: x.n || 'Unnamed item',
    description: x.d || '', qty: x.q ?? null, unit: x.u || null,
    supplier: '', customerSupplied: !!x.c, orderedStatus: x.s || null,
    staged: false, qtyReceived: null, receivedDate: null,
    deleted: false, deletedAt: null, removedFromBudget: false,
    updatedAt: now, createdAt: now,
  };
}

/* Full materials pull, chunked. onProgress(count) for UI. */
async function fetchAllMaterials(jobId, onProgress) {
  const CHUNK = 12;
  let offset = 0, all = [], more = true, guard = 0;
  while (more && guard < 15) {
    const res = await fetchMaterialsChunk(jobId, offset, CHUNK);
    if (!res || !Array.isArray(res.items)) {
      throw new Error('chunk-parse');
    }
    all = all.concat(res.items);
    more = !!res.more && res.items.length > 0;
    offset += CHUNK;
    guard++;
    if (onProgress) onProgress(all.length);
  }
  // Dedup by id (chunk boundaries can occasionally overlap)
  const seen = new Set();
  return all.filter(x => x && x.id && !seen.has(x.id) && seen.add(x.id));
}

/* ---------- misc helpers ---------- */
const PHASE_KEYWORDS = [
  'demo', 'framing', 'roofing', 'window', 'plumbing', 'electrical',
  'insulation', 'drywall', 'til', 'floor', 'cabinet', 'countertop', 'trim', 'paint',
];
function phaseRank(phase) {
  const p = (phase || '').toLowerCase();
  for (let i = 0; i < PHASE_KEYWORDS.length; i++) if (p.includes(PHASE_KEYWORDS[i])) return i;
  return 999;
}
function sortPhases(phases) {
  return [...phases].sort((a, b) => {
    const ra = phaseRank(a), rb = phaseRank(b);
    return ra !== rb ? ra - rb : a.localeCompare(b);
  });
}
const UNIT_ABBR = { Each: 'ea', 'Lump Sum': 'LS', 'Square Feet': 'sq ft', 'Linear Feet': 'LF' };
const unitLabel = (u) => (u ? (UNIT_ABBR[u] || u) : '');
function statusStyle(s) {
  switch ((s || '').toLowerCase()) {
    case 'received': case 'completed': return { fg: C.green, bg: C.greenBg };
    case 'ordered': case 'ready for pickup': return { fg: C.skyDark, bg: C.skyPale };
    case 'issue / backorder': return { fg: C.alertR, bg: C.alertBg };
    default: return { fg: C.muted, bg: C.offwhite };
  }
}
function fmtDate(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleDateString('en-CA', { month: 'short', day: 'numeric', year: 'numeric' }); }
  catch { return iso; }
}
const uid = () => 'custom-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

/* ============================================================
   ROOT — routes between menu and job views
   ============================================================ */
export default function WarehouseStagingApp() {
  const [view, setView] = useState({ screen: 'menu' }); // {screen:'menu'} | {screen:'job', job:{...registry entry}}
  const [registry, setRegistry] = useState(null); // null = loading
  const [storageDown, setStorageDown] = useState(false);
  const [toast, setToast] = useState(null);

  useEffect(() => {
    (async () => {
      const res = await tryGet(REGISTRY_KEY);
      if (res.ok && res.value) {
        const parsed = parseJsonStrict(res.value);
        setRegistry(Array.isArray(parsed) ? parsed : []);
      } else if (res.ok) {
        // Key genuinely absent — new install. Bootstrap empty registry.
        const wrote = await trySet(REGISTRY_KEY, []);
        setRegistry([]);
        if (!wrote) setStorageDown(true);
      } else {
        // get threw — could be "missing key" or storage outage. Try creating;
        // if that also fails, we're read-only.
        const wrote = await trySet(REGISTRY_KEY, []);
        if (wrote) setRegistry([]);
        else { setRegistry([]); setStorageDown(true); }
      }
    })();
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  const saveRegistry = useCallback(async (next) => {
    const ok = await trySet(REGISTRY_KEY, next);
    if (ok) setRegistry(next);
    else setToast({ text: "Couldn't save — check connection." });
    return ok;
  }, []);

  if (registry === null) {
    return (
      <div style={{ background: C.offwhite, minHeight: '100vh' }} className="flex items-center justify-center">
        <div className="animate-pulse text-center">
          <Warehouse size={32} style={{ color: C.sky }} className="mx-auto mb-3" />
          <div style={{ color: C.muted }} className="text-sm">Loading warehouse…</div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ background: C.offwhite, minHeight: '100vh', fontFamily: 'Poppins, system-ui, sans-serif', color: C.bodyC }}>
      {storageDown && (
        <div style={{ background: C.amberBg, color: C.amber }} className="px-4 py-2 text-xs flex items-center gap-2">
          <AlertTriangle size={14} /> Storage unreachable — changes may not save.
        </div>
      )}
      {view.screen === 'menu' ? (
        <MainMenu
          registry={registry}
          saveRegistry={saveRegistry}
          openJob={(job) => setView({ screen: 'job', job })}
          setToast={setToast}
        />
      ) : (
        <JobBoard
          job={view.job}
          goBack={() => setView({ screen: 'menu' })}
          setToast={setToast}
        />
      )}
      {toast && (
        <div className="fixed bottom-6 left-4 right-4 z-50 rounded-lg shadow-lg px-4 py-3 flex items-center justify-between text-sm text-white" style={{ background: C.ink }}>
          <span>{toast.text}</span>
          {toast.action && (
            <button onClick={toast.action.fn} className="flex items-center gap-1 font-semibold ml-3 flex-shrink-0" style={{ color: C.gold }}>
              {toast.action.icon}{toast.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/* ============================================================
   MAIN MENU — active staging jobs + add-by-number
   ============================================================ */
function MainMenu({ registry, saveRegistry, openJob, setToast }) {
  const [addOpen, setAddOpen] = useState(false);
  const [jobNumber, setJobNumber] = useState('');
  const [adding, setAdding] = useState(false);
  const [addStatus, setAddStatus] = useState('');
  const [progressMap, setProgressMap] = useState({}); // jobId -> {staged, total}
  const [confirmRemove, setConfirmRemove] = useState(null);

  // Load per-job staged counts for the cards
  useEffect(() => {
    (async () => {
      const map = {};
      for (const j of registry) {
        const res = await tryGet(listKey(j.jobId));
        if (res.ok && res.value) {
          const list = parseJsonStrict(res.value) || [];
          const stageable = list.filter(it => !it.deleted && !it.removedFromBudget && !it.customerSupplied);
          map[j.jobId] = { staged: stageable.filter(it => it.staged).length, total: stageable.length };
        }
      }
      setProgressMap(map);
    })();
  }, [registry]);

  const addJob = async () => {
    const num = jobNumber.trim();
    if (!num) return;
    if (registry.some(j => j.jobNumber === num)) {
      setToast({ text: `Job ${num} is already in staging.` });
      return;
    }
    setAdding(true);
    setAddStatus('Looking up job…');
    try {
      const details = await fetchJobDetails(num);
      if (!details || details.error || !details.jobId) {
        setToast({ text: `Couldn't find Job ${num} in JobTread.` });
        setAdding(false); setAddStatus('');
        return;
      }

      // If storage already has a list for this job (e.g. seeded by an
      // earlier version of the app), reuse it — don't re-seed over crew state.
      const existing = await tryGet(listKey(details.jobId));
      let itemCount;
      if (existing.ok && existing.value) {
        const list = parseJsonStrict(existing.value) || [];
        itemCount = list.filter(it => !it.deleted).length;
        setAddStatus('Found existing staging data — linking it.');
      } else {
        setAddStatus('Pulling materials from JobTread…');
        const rawItems = await fetchAllMaterials(details.jobId, (n) => setAddStatus(`Pulling materials… ${n} so far`));
        const now = new Date().toISOString();
        const list = rawItems.map(x => normalizeItem(x, now));
        itemCount = list.length;
        const wroteList = await trySet(listKey(details.jobId), list);
        const wroteMeta = await trySet(metaKey(details.jobId), {
          jobNumber: details.jobNumber || num,
          jobName: details.jobName || `Job ${num}`,
          address: details.address || '',
          siteLead: details.siteLead || 'Jason Gagnon',
          budgetAsOf: details.budgetAsOf || null,
          seededAt: now, lastSyncAt: null,
        });
        if (!wroteList || !wroteMeta) {
          setToast({ text: "Couldn't save the new job — storage error." });
          setAdding(false); setAddStatus('');
          return;
        }
        appendLog(details.jobId, 'seed', `${itemCount} items`);
      }

      const entry = {
        jobId: details.jobId,
        jobNumber: details.jobNumber || num,
        jobName: details.jobName || `Job ${num}`,
        address: details.address || '',
        siteLead: details.siteLead || 'Jason Gagnon',
        addedAt: new Date().toISOString(),
      };
      await saveRegistry([...registry, entry]);
      setToast({ text: `Job ${entry.jobNumber} added — ${itemCount} items.` });
      setJobNumber(''); setAddOpen(false);
    } catch (e) {
      setToast({ text: 'Seeding failed partway — nothing was added. Try again.' });
    }
    setAdding(false); setAddStatus('');
  };

  const removeJob = async (job) => {
    // Registry-only removal. Per-job storage is intentionally kept so the
    // job can be re-added later with all crew state intact.
    await saveRegistry(registry.filter(j => j.jobId !== job.jobId));
    setConfirmRemove(null);
    setToast({ text: `Job ${job.jobNumber} removed from staging (data kept).` });
  };

  return (
    <div>
      <div style={{ background: C.ink }} className="text-white px-4 pt-6 pb-5">
        <div className="flex items-center gap-2 mb-1">
          <Warehouse size={20} style={{ color: C.sky }} />
          <span style={{ color: C.skyMid }} className="text-xs font-semibold tracking-wide uppercase">HandKind Warehouse</span>
        </div>
        <div className="text-xl font-bold">Staging Board</div>
        <div style={{ color: C.skyMid }} className="text-xs mt-1">{registry.length} job{registry.length === 1 ? '' : 's'} in staging</div>
      </div>

      <div className="p-4 space-y-3 pb-32">
        {registry.length === 0 && (
          <div className="text-center py-16" style={{ color: C.muted }}>
            <Package size={28} className="mx-auto mb-2 opacity-50" />
            <div className="text-sm">No jobs in staging yet.</div>
            <div className="text-xs mt-1">Add one by job number below.</div>
          </div>
        )}
        {registry.map(job => {
          const prog = progressMap[job.jobId];
          const pct = prog && prog.total ? Math.round((prog.staged / prog.total) * 100) : 0;
          return (
            <div key={job.jobId} className="rounded-xl shadow-sm overflow-hidden" style={{ background: 'white', border: `1px solid ${C.hairline}` }}>
              <button onClick={() => openJob(job)} className="w-full text-left p-4 active:bg-black/5">
                <div className="flex items-start justify-between">
                  <div className="min-w-0">
                    <div style={{ color: C.skyDark }} className="text-xs font-bold uppercase tracking-wide">Job #{job.jobNumber}</div>
                    <div style={{ color: C.ink }} className="font-semibold truncate">{job.jobName}</div>
                    <div className="flex items-center gap-1 text-xs mt-0.5" style={{ color: C.muted }}>
                      <MapPin size={11} /><span className="truncate">{job.address}</span>
                    </div>
                  </div>
                  <ChevronRight size={18} style={{ color: C.muted }} className="flex-shrink-0 mt-1" />
                </div>
                <div className="mt-3">
                  <div className="flex items-center justify-between text-xs mb-1" style={{ color: C.muted }}>
                    <span>Staged</span>
                    <span>{prog ? `${prog.staged}/${prog.total}` : '—'}</span>
                  </div>
                  <div className="h-1.5 rounded-full overflow-hidden" style={{ background: C.hairline }}>
                    <div className="h-full rounded-full" style={{ width: `${pct}%`, background: pct === 100 ? C.green : C.sky }} />
                  </div>
                </div>
              </button>
              <div className="px-4 pb-3 flex justify-end">
                {confirmRemove === job.jobId ? (
                  <div className="flex items-center gap-2">
                    <span className="text-xs" style={{ color: C.muted }}>Remove from staging?</span>
                    <button onClick={() => removeJob(job)} className="text-xs font-semibold px-2.5 py-1 rounded-full" style={{ color: 'white', background: C.alertR }}>Remove</button>
                    <button onClick={() => setConfirmRemove(null)} className="text-xs font-semibold px-2.5 py-1 rounded-full" style={{ color: C.muted, background: C.offwhite }}>Cancel</button>
                  </div>
                ) : (
                  <button onClick={() => setConfirmRemove(job.jobId)} className="text-xs" style={{ color: C.muted }}>Remove from staging</button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* ADD JOB — sticky bottom */}
      <div className="fixed bottom-0 left-0 right-0 z-20" style={{ background: 'white', borderTop: `1px solid ${C.hairline}` }}>
        {!addOpen ? (
          <button onClick={() => setAddOpen(true)} className="w-full py-4 flex items-center justify-center gap-2 font-semibold text-sm active:bg-black/5" style={{ color: C.sky }}>
            <Plus size={18} /> Add job to staging
          </button>
        ) : (
          <div className="p-3 space-y-2">
            <div className="flex gap-2">
              <input value={jobNumber} onChange={e => setJobNumber(e.target.value)} autoFocus
                placeholder="Job number (e.g. 152)" inputMode="numeric" disabled={adding}
                className="flex-1 px-3 py-2.5 rounded-lg text-sm border" style={{ borderColor: C.hairline }} />
              <button onClick={addJob} disabled={adding || !jobNumber.trim()}
                className="px-5 py-2.5 rounded-lg text-sm font-semibold text-white flex items-center gap-2"
                style={{ background: adding ? C.skyMid : C.sky }}>
                {adding && <RefreshCw size={14} className="animate-spin" />}
                {adding ? 'Adding…' : 'Add'}
              </button>
              {!adding && (
                <button onClick={() => { setAddOpen(false); setJobNumber(''); }} className="px-3 py-2.5 rounded-lg text-sm" style={{ color: C.muted }}>
                  <X size={16} />
                </button>
              )}
            </div>
            {adding && addStatus && (
              <div className="text-xs px-1" style={{ color: C.muted }}>{addStatus} — pulling live from JobTread, can take a minute on big budgets.</div>
            )}
          </div>
        )}
      </div>

      <div className="text-center text-xs pb-24 pt-2" style={{ color: C.muted }}>
        Shared board — visible to everyone with this link.<br />Built by hand. Defined by kind.
      </div>
    </div>
  );
}

/* ============================================================
   JOB BOARD — the staging list for one job
   ============================================================ */
function JobBoard({ job, goBack, setToast }) {
  const [status, setStatus] = useState('loading');
  const [list, setList] = useState([]);
  const [meta, setMeta] = useState(null);
  const [collapsedPhases, setCollapsedPhases] = useState({});
  const [expandedRows, setExpandedRows] = useState({});
  const [menuOpen, setMenuOpen] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [logEntries, setLogEntries] = useState([]);
  const [syncing, setSyncing] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState({ name: '', qty: '', unit: '', phase: '' });
  const undoRef = useRef(null);

  useEffect(() => {
    (async () => {
      const listRes = await tryGet(listKey(job.jobId));
      const metaRes = await tryGet(metaKey(job.jobId));
      if (listRes.ok && listRes.value) {
        setList(parseJsonStrict(listRes.value) || []);
        setMeta(metaRes.ok && metaRes.value ? (parseJsonStrict(metaRes.value) || {}) : {});
        setStatus('ready');
      } else {
        setList([]);
        setMeta({});
        setStatus('readonly-error');
      }
    })();
  }, [job.jobId]);

  const persist = useCallback(async (updaterFn) => {
    try {
      const res = await tryGet(listKey(job.jobId));
      const current = res.ok && res.value ? (parseJsonStrict(res.value) || list) : list;
      const next = updaterFn(current);
      await window.storage.set(listKey(job.jobId), JSON.stringify(next), true);
      setList(next);
      return next;
    } catch {
      setToast({ text: "Couldn't save — check connection and try again." });
      return null;
    }
  }, [job.jobId, list, setToast]);

  const toggleStaged = (id) => persist(cur => cur.map(it => it.id === id ? { ...it, staged: !it.staged, updatedAt: new Date().toISOString() } : it));
  const updateField = (id, field, value) => persist(cur => cur.map(it => it.id === id ? { ...it, [field]: value, updatedAt: new Date().toISOString() } : it));
  const setQtyReceived = (id, value) => persist(cur => cur.map(it => {
    if (it.id !== id) return it;
    const patch = { qtyReceived: value, updatedAt: new Date().toISOString() };
    if (value && !it.receivedDate) patch.receivedDate = new Date().toISOString();
    return { ...it, ...patch };
  }));

  const deleteItem = async (it) => {
    await persist(cur => cur.map(x => x.id === it.id ? { ...x, deleted: true, deletedAt: new Date().toISOString() } : x));
    appendLog(job.jobId, 'delete', it.name);
    undoRef.current = it;
    setToast({
      text: `Deleted "${it.name}"`,
      action: {
        label: 'Undo', icon: <Undo2 size={14} />, fn: async () => {
          const u = undoRef.current;
          if (!u) return;
          await persist(cur => cur.map(x => x.id === u.id ? { ...x, deleted: false, deletedAt: null } : x));
          appendLog(job.jobId, 'undo-delete', u.name);
          undoRef.current = null;
          setToast(null);
        }
      }
    });
  };

  const restoreItem = async (it) => {
    await persist(cur => cur.map(x => x.id === it.id ? { ...x, deleted: false, deletedAt: null, removedFromBudget: false } : x));
    appendLog(job.jobId, 'restore', it.name);
  };

  const addCustomItem = async () => {
    const name = addForm.name.trim();
    if (!name) return;
    const qty = addForm.qty.trim() === '' ? null : Number(addForm.qty);
    const now = new Date().toISOString();
    const newItem = {
      id: uid(), source: 'custom', jtCostItemId: null,
      phase: addForm.phase.trim() || 'Other', name, description: '',
      qty: Number.isNaN(qty) ? null : qty, unit: addForm.unit.trim() || null,
      supplier: '', customerSupplied: false, orderedStatus: null,
      staged: false, qtyReceived: null, receivedDate: null,
      deleted: false, deletedAt: null, removedFromBudget: false,
      updatedAt: now, createdAt: now,
    };
    await persist(cur => [...cur, newItem]);
    appendLog(job.jobId, 'add', name);
    setAddForm({ name: '', qty: '', unit: '', phase: '' });
    setAddOpen(false);
  };

  const syncFromJobTread = async () => {
    setSyncing(true); setMenuOpen(false);
    try {
      const incoming = await fetchAllMaterials(job.jobId, null);
      let added = 0, updated = 0, flagged = 0;
      const now = new Date().toISOString();
      await persist(cur => {
        const byJtId = {};
        cur.forEach(it => { if (it.jtCostItemId) byJtId[it.jtCostItemId] = it; });
        const seen = new Set();
        const next = cur.map(it => {
          if (it.source !== 'jobtread') return it;
          const match = incoming.find(x => x.id === it.jtCostItemId);
          if (!match) {
            if (!it.deleted && !it.removedFromBudget) flagged++;
            return it.deleted ? it : { ...it, removedFromBudget: true };
          }
          seen.add(match.id);
          if (it.deleted) return it; // tombstones stay dead
          updated++;
          return {
            ...it, phase: match.p || it.phase, name: match.n || it.name,
            description: match.d || it.description,
            qty: match.q ?? it.qty, unit: match.u || it.unit,
            customerSupplied: !!match.c, orderedStatus: match.s ?? it.orderedStatus,
            removedFromBudget: false, updatedAt: now,
          };
        });
        incoming.forEach(x => {
          if (!seen.has(x.id) && !byJtId[x.id]) { added++; next.push(normalizeItem(x, now)); }
        });
        return next;
      });
      const nextMeta = { ...(meta || {}), lastSyncAt: now };
      await trySet(metaKey(job.jobId), nextMeta);
      setMeta(nextMeta);
      appendLog(job.jobId, 'sync', `+${added} new, ${updated} updated, ${flagged} flagged`);
      setToast({ text: `Synced — ${added} new, ${updated} updated${flagged ? `, ${flagged} flagged` : ''}.` });
    } catch {
      setToast({ text: 'Sync failed — list left unchanged. Try again.' });
    }
    setSyncing(false);
  };

  const openLog = async () => {
    setMenuOpen(false);
    const res = await tryGet(logKey(job.jobId));
    setLogEntries(res.ok && res.value ? (parseJsonStrict(res.value) || []).slice().reverse() : []);
    setShowLog(true);
  };

  const visible = list.filter(it => !it.deleted && !it.removedFromBudget);
  const removed = list.filter(it => it.deleted);
  const flaggedItems = list.filter(it => !it.deleted && it.removedFromBudget);
  const stageable = visible.filter(it => !it.customerSupplied);
  const stagedCount = stageable.filter(it => it.staged).length;
  const phases = sortPhases([...new Set(visible.map(it => it.phase))]);
  const existingPhaseOptions = [...new Set(list.map(it => it.phase))].sort();
  const [showRemoved, setShowRemoved] = useState(false);

  const m = meta || {};

  if (status === 'loading') {
    return (
      <div className="flex items-center justify-center py-24">
        <div className="animate-pulse text-center">
          <Package size={28} style={{ color: C.sky }} className="mx-auto mb-2" />
          <div style={{ color: C.muted }} className="text-sm">Loading Job #{job.jobNumber}…</div>
        </div>
      </div>
    );
  }

  return (
    <div>
      {/* HEADER */}
      <div style={{ background: C.ink }} className="text-white px-3 pt-4 pb-4 sticky top-0 z-20 shadow-md">
        <div className="flex items-start gap-2">
          <button onClick={goBack} className="p-1.5 -ml-1 rounded-full active:bg-white/10 flex-shrink-0" aria-label="Back">
            <ChevronLeft size={22} />
          </button>
          <div className="min-w-0 flex-1">
            <div style={{ color: C.skyMid }} className="text-xs font-semibold tracking-wide uppercase">Job #{m.jobNumber || job.jobNumber} · Staging</div>
            <div className="text-base font-bold leading-tight truncate">{m.jobName || job.jobName}</div>
            <div className="flex items-center gap-3 text-xs mt-1 flex-wrap" style={{ color: C.skyMid }}>
              <span className="flex items-center gap-1"><MapPin size={11} />{m.address || job.address}</span>
              <span className="flex items-center gap-1"><User size={11} />{m.siteLead || job.siteLead}</span>
            </div>
          </div>
          <div className="relative flex-shrink-0">
            <button onClick={() => setMenuOpen(v => !v)} className="p-2 rounded-full active:bg-white/10" aria-label="Menu">
              <MoreVertical size={20} />
            </button>
            {menuOpen && (
              <div className="absolute right-0 mt-1 w-56 rounded-lg shadow-xl overflow-hidden z-30" style={{ background: 'white' }}>
                <button onClick={syncFromJobTread} disabled={syncing}
                  className="w-full text-left px-4 py-3 text-sm flex items-center gap-2 active:bg-gray-100" style={{ color: C.ink }}>
                  <RefreshCw size={15} className={syncing ? 'animate-spin' : ''} style={{ color: C.sky }} />
                  {syncing ? 'Syncing…' : 'Sync from JobTread'}
                </button>
                <button onClick={() => { setShowRemoved(v => !v); setMenuOpen(false); }}
                  className="w-full text-left px-4 py-3 text-sm flex items-center gap-2 active:bg-gray-100 border-t" style={{ color: C.ink, borderColor: C.hairline }}>
                  <Trash2 size={15} style={{ color: C.muted }} />
                  {showRemoved ? 'Hide removed items' : `Show removed items (${removed.length})`}
                </button>
                <button onClick={openLog}
                  className="w-full text-left px-4 py-3 text-sm flex items-center gap-2 active:bg-gray-100 border-t" style={{ color: C.ink, borderColor: C.hairline }}>
                  <Clock size={15} style={{ color: C.muted }} /> View activity log
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center justify-between text-xs mt-2 pl-8" style={{ color: C.skyMid }}>
          <span>{m.budgetAsOf ? `Budget as of ${fmtDate(m.budgetAsOf)}` : ''}</span>
          <span>{m.lastSyncAt ? `Synced ${fmtDate(m.lastSyncAt)}` : 'Not yet synced'}</span>
        </div>
      </div>

      {status === 'readonly-error' && (
        <div style={{ background: C.amberBg, color: C.amber }} className="px-4 py-2 text-xs flex items-center gap-2">
          <AlertTriangle size={14} /> Couldn't load this job's saved list. Go back and retry, or re-add the job.
        </div>
      )}

      {/* PROGRESS */}
      <div className="px-4 py-3" style={{ borderBottom: `1px solid ${C.hairline}` }}>
        <div className="flex items-center justify-between text-sm mb-1.5">
          <span style={{ color: C.charcoal }} className="font-semibold">Staged progress</span>
          <span style={{ color: C.muted }}>{stagedCount} / {stageable.length}</span>
        </div>
        <div className="h-2 rounded-full overflow-hidden" style={{ background: C.hairline }}>
          <div className="h-full rounded-full transition-all" style={{ width: `${stageable.length ? (stagedCount / stageable.length) * 100 : 0}%`, background: C.sky }} />
        </div>
      </div>

      {/* PHASES */}
      <div className="pb-28">
        {phases.map(phase => {
          const items = visible.filter(it => it.phase === phase);
          const pStaged = items.filter(it => !it.customerSupplied && it.staged).length;
          const pTotal = items.filter(it => !it.customerSupplied).length;
          const collapsed = collapsedPhases[phase];
          return (
            <div key={phase} style={{ borderBottom: `1px solid ${C.hairline}` }}>
              <button onClick={() => setCollapsedPhases(s => ({ ...s, [phase]: !s[phase] }))}
                className="w-full flex items-center justify-between px-4 py-3 active:bg-black/5">
                <div className="flex items-center gap-1.5">
                  {collapsed ? <ChevronRight size={16} style={{ color: C.sky }} /> : <ChevronDown size={16} style={{ color: C.sky }} />}
                  <span style={{ color: C.ink }} className="font-semibold text-sm">{phase}</span>
                </div>
                <span style={{ color: C.muted }} className="text-xs">{pStaged}/{pTotal} staged</span>
              </button>
              {!collapsed && items.map(it => (
                <ItemRow key={it.id} it={it}
                  expanded={!!expandedRows[it.id]}
                  onToggleExpand={() => setExpandedRows(s => ({ ...s, [it.id]: !s[it.id] }))}
                  onToggleStaged={() => toggleStaged(it.id)}
                  onUpdateField={(f, v) => updateField(it.id, f, v)}
                  onSetQtyReceived={(v) => setQtyReceived(it.id, v)}
                  onDelete={() => deleteItem(it)} />
              ))}
            </div>
          );
        })}

        {flaggedItems.length > 0 && (
          <div style={{ borderBottom: `1px solid ${C.hairline}` }}>
            <div className="px-4 py-3 flex items-center gap-1.5">
              <AlertTriangle size={14} style={{ color: C.amber }} />
              <span style={{ color: C.amber }} className="font-semibold text-sm">Removed from budget ({flaggedItems.length})</span>
            </div>
            {flaggedItems.map(it => (
              <div key={it.id} className="px-4 py-3 flex items-center justify-between" style={{ borderTop: `1px solid ${C.hairline}` }}>
                <div>
                  <div style={{ color: C.ink }} className="text-sm font-medium">{it.name}</div>
                  <div style={{ color: C.muted }} className="text-xs">No longer in the JobTread budget</div>
                </div>
                <button onClick={() => restoreItem(it)} className="text-xs font-semibold px-3 py-1.5 rounded-full flex-shrink-0" style={{ color: C.sky, background: C.skyPale }}>Keep anyway</button>
              </div>
            ))}
          </div>
        )}

        {showRemoved && removed.length > 0 && (
          <div style={{ borderBottom: `1px solid ${C.hairline}` }}>
            <div className="px-4 py-3">
              <span style={{ color: C.muted }} className="font-semibold text-sm">Removed items</span>
            </div>
            {removed.map(it => (
              <div key={it.id} className="px-4 py-3 flex items-center justify-between" style={{ borderTop: `1px solid ${C.hairline}` }}>
                <div>
                  <div style={{ color: C.muted }} className="text-sm line-through">{it.name}</div>
                  <div style={{ color: C.muted }} className="text-xs">Deleted {fmtDate(it.deletedAt)}</div>
                </div>
                <button onClick={() => restoreItem(it)} className="text-xs font-semibold px-3 py-1.5 rounded-full flex-shrink-0" style={{ color: C.sky, background: C.skyPale }}>Restore</button>
              </div>
            ))}
          </div>
        )}

        {visible.length === 0 && flaggedItems.length === 0 && (
          <div className="text-center py-16 px-6" style={{ color: C.muted }}>
            <Package size={28} className="mx-auto mb-2 opacity-50" />
            No materials on this list yet. Add items below or sync from JobTread.
          </div>
        )}
      </div>

      {/* ADD ITEM — sticky bottom */}
      <div className="fixed bottom-0 left-0 right-0 z-20" style={{ background: 'white', borderTop: `1px solid ${C.hairline}` }}>
        {!addOpen ? (
          <button onClick={() => setAddOpen(true)} className="w-full py-3.5 flex items-center justify-center gap-2 font-semibold text-sm active:bg-black/5" style={{ color: C.sky }}>
            <Plus size={18} /> Add item
          </button>
        ) : (
          <div className="p-3 space-y-2">
            <input value={addForm.name} onChange={e => setAddForm(f => ({ ...f, name: e.target.value }))}
              placeholder="Item name" autoFocus
              className="w-full px-3 py-2.5 rounded-lg text-sm border" style={{ borderColor: C.hairline }} />
            <div className="flex gap-2">
              <input value={addForm.qty} onChange={e => setAddForm(f => ({ ...f, qty: e.target.value }))}
                placeholder="Qty" inputMode="decimal" className="w-20 px-3 py-2.5 rounded-lg text-sm border" style={{ borderColor: C.hairline }} />
              <input value={addForm.unit} onChange={e => setAddForm(f => ({ ...f, unit: e.target.value }))}
                placeholder="Unit" className="w-24 px-3 py-2.5 rounded-lg text-sm border" style={{ borderColor: C.hairline }} />
              <input value={addForm.phase} onChange={e => setAddForm(f => ({ ...f, phase: e.target.value }))}
                placeholder="Phase (optional)" list="phase-options" className="flex-1 px-3 py-2.5 rounded-lg text-sm border" style={{ borderColor: C.hairline }} />
              <datalist id="phase-options">
                {existingPhaseOptions.map(p => <option key={p} value={p} />)}
              </datalist>
            </div>
            <div className="flex gap-2 pt-1">
              <button onClick={() => { setAddOpen(false); setAddForm({ name: '', qty: '', unit: '', phase: '' }); }}
                className="flex-1 py-2.5 rounded-lg text-sm font-semibold" style={{ background: C.offwhite, color: C.muted }}>Cancel</button>
              <button onClick={addCustomItem} className="flex-1 py-2.5 rounded-lg text-sm font-semibold text-white" style={{ background: C.sky }}>Add</button>
            </div>
          </div>
        )}
      </div>

      {/* LOG MODAL */}
      {showLog && (
        <div className="fixed inset-0 z-40 flex items-end" style={{ background: 'rgba(13,31,45,0.5)' }} onClick={() => setShowLog(false)}>
          <div className="w-full rounded-t-2xl p-4 max-h-[70vh] overflow-y-auto" style={{ background: 'white' }} onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <div style={{ color: C.ink }} className="font-bold">Activity — Job #{m.jobNumber || job.jobNumber}</div>
              <button onClick={() => setShowLog(false)}><X size={20} style={{ color: C.muted }} /></button>
            </div>
            {logEntries.length === 0 ? (
              <div style={{ color: C.muted }} className="text-sm py-6 text-center">No activity recorded yet.</div>
            ) : logEntries.map((e, i) => (
              <div key={i} className="py-2 text-sm" style={{ borderBottom: `1px solid ${C.hairline}` }}>
                <div style={{ color: C.ink }}><span className="font-semibold capitalize">{e.action}</span> {e.detail}</div>
                <div style={{ color: C.muted }} className="text-xs">{fmtDate(e.ts)}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="text-center text-xs py-3" style={{ color: C.muted }}>
        Shared list — visible to everyone with this link.
      </div>
    </div>
  );
}

/* ============================================================
   ITEM ROW
   ============================================================ */
function ItemRow({ it, expanded, onToggleExpand, onToggleStaged, onUpdateField, onSetQtyReceived, onDelete }) {
  const [editingQty, setEditingQty] = useState(false);
  const [qtyDraft, setQtyDraft] = useState(it.qty ?? '');
  const status = statusStyle(it.orderedStatus);

  const commitQty = () => {
    const n = qtyDraft === '' ? null : Number(qtyDraft);
    onUpdateField('qty', Number.isNaN(n) ? it.qty : n);
    setEditingQty(false);
  };

  return (
    <div style={{ borderTop: `1px solid ${C.hairline}`, borderLeft: it.customerSupplied ? `3px solid ${C.gold}` : '3px solid transparent' }}
      className="px-4 py-3">
      <div className="flex items-start gap-3">
        <button onClick={onToggleStaged} className="mt-0.5 flex-shrink-0" aria-label="Toggle staged" disabled={it.customerSupplied}>
          <div className="w-6 h-6 rounded-md flex items-center justify-center border-2"
            style={{
              borderColor: it.customerSupplied ? C.hairline : (it.staged ? C.sky : C.hairline),
              background: it.staged ? C.sky : 'white',
            }}>
            {it.staged && <Check size={15} color="white" strokeWidth={3} />}
          </div>
        </button>
        <div className="flex-1 min-w-0" onClick={onToggleExpand}>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span style={{ color: C.ink }} className="text-sm font-semibold">{it.name}</span>
            {it.customerSupplied && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded" style={{ background: C.goldBg, color: C.gold }}>CLIENT SUPPLIED</span>}
            {it.source === 'custom' && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded" style={{ background: C.skyPale, color: C.skyDark }}>ONE-OFF</span>}
          </div>
          {it.description && <div style={{ color: C.muted }} className="text-xs mt-0.5 line-clamp-2">{it.description}</div>}
          <div className="flex items-center gap-2 mt-1 flex-wrap">
            {editingQty ? (
              <input autoFocus value={qtyDraft} inputMode="decimal"
                onChange={e => setQtyDraft(e.target.value)} onBlur={commitQty}
                onClick={e => e.stopPropagation()}
                className="w-16 px-1.5 py-0.5 text-xs rounded border" style={{ borderColor: C.sky }} />
            ) : (
              <span onClick={(e) => { e.stopPropagation(); setQtyDraft(it.qty ?? ''); setEditingQty(true); }}
                style={{ color: C.bodyC }} className="text-xs font-medium underline decoration-dotted">
                {it.qty ?? '—'} {unitLabel(it.unit)}
              </span>
            )}
            {it.orderedStatus && (
              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded" style={{ background: status.bg, color: status.fg }}>{it.orderedStatus}</span>
            )}
            {it.supplier && <span style={{ color: C.muted }} className="text-xs">· {it.supplier}</span>}
          </div>
        </div>
      </div>
      {expanded && (
        <div className="mt-3 ml-9 space-y-2" onClick={e => e.stopPropagation()}>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs">
              <span style={{ color: C.muted }}>Qty rec'd</span>
              <input value={it.qtyReceived ?? ''} inputMode="decimal"
                onChange={e => onSetQtyReceived(e.target.value === '' ? null : e.target.value)}
                className="w-full mt-0.5 px-2 py-1.5 rounded border text-sm" style={{ borderColor: C.hairline }} />
            </label>
            <label className="text-xs">
              <span style={{ color: C.muted }}>Received date</span>
              <input type="date" value={it.receivedDate ? it.receivedDate.slice(0, 10) : ''}
                onChange={e => onUpdateField('receivedDate', e.target.value ? new Date(e.target.value).toISOString() : null)}
                className="w-full mt-0.5 px-2 py-1.5 rounded border text-sm" style={{ borderColor: C.hairline }} />
            </label>
          </div>
          <label className="text-xs block">
            <span style={{ color: C.muted }}>Supplier</span>
            <input value={it.supplier || ''} onChange={e => onUpdateField('supplier', e.target.value)}
              placeholder="Fill in if known"
              className="w-full mt-0.5 px-2 py-1.5 rounded border text-sm" style={{ borderColor: C.hairline }} />
          </label>
          <button onClick={onDelete} className="flex items-center gap-1.5 text-xs font-semibold pt-1" style={{ color: C.alertR }}>
            <Trash2 size={13} /> Delete item
          </button>
        </div>
      )}
    </div>
  );
}
