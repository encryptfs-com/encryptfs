import { createBlobSink } from './lib/output-sinks.js';
import { createOutputBatch } from './lib/disk-output.js';
import { createEncryptedSession } from './lib/encrypted-storage.js';
import { DownloadReceipts } from './lib/download-receipts.js';
import { compareNames, contentProgress, isDevelopmentHost } from './lib/workspace-view.js';
import { OneDriveImportSource } from './lib/onedrive.js';
import { chooseOneDriveFiles } from './lib/onedrive-picker.js';
import { ONEDRIVE_CONFIG } from './onedrive-config.js';
import { inspect, MAX_BYTES, MAX_ENTRIES, safePath } from './lib/format.js';
import { LocalImportSource, LocalDownloadDestination } from './lib/transfers.js';
import { detectPreview, formatVideoDuration, readVideoDuration } from './lib/previews.js';
import { openVideoPreview, videoType } from './lib/video-preview.js';
import { createPdfPreview } from './lib/pdf-preview.js';
import { observeThumbnails } from './lib/result-thumbnails.js';
import { filterResults } from './lib/file-search.js';
import { GoogleDriveImportSource } from './lib/google-drive.js';
import { GOOGLE_DRIVE_CONFIG } from './drive-config.js';
import { DropboxImportSource } from './lib/dropbox.js';
import { DROPBOX_CONFIG } from './dropbox-config.js';
import { attachDelayedTooltip } from './lib/delayed-tooltip.js';

const $ = id => document.getElementById(id);
const state = { plain: [], encrypted: [], groups: [], plainSelection: new Set(), resultsSelection: new Set(), activeTab: 'encrypt', resultsQuery: '', failures: [], busy: false, cancelled: false, request: null, anchors: {}, previewURL: null };
const imports = new LocalImportSource();
const downloads = new LocalDownloadDestination();
const receipts = new DownloadReceipts({ onChange: () => { renderReceipts(); updateControls(); } });
const drive = new GoogleDriveImportSource(GOOGLE_DRIVE_CONFIG);
const dropbox = new DropboxImportSource(DROPBOX_CONFIG);
const onedrive = new OneDriveImportSource(ONEDRIVE_CONFIG, { select: chooseOneDriveFiles });
let providerController;
let zipDownloadController;
const videoPreviewThreshold = 64 * 1024 * 1024;
const backgroundPreviewLimit = 8 * 1024 * 1024;
const textPreviewLimit = 1024 * 1024;
const fileSize = file => file.blob?.size ?? file.size;
const storageRetryFiles = new Set();
let encryptedSessionPromise; let encryptedSessionGeneration = 0;
async function encryptedDirectory() {
  const generation = encryptedSessionGeneration;
  encryptedSessionPromise ??= createEncryptedSession();
  const pendingSession = encryptedSessionPromise;
  let session;
  try { session = await pendingSession; }
  catch (error) {
    if (encryptedSessionPromise === pendingSession) encryptedSessionPromise = null;
    checkCancelled();
    throw Object.assign(new Error(`Could not prepare temporary browser storage for encrypted output. Browser error: ${error.message}`, { cause: error }), { code: 'OUTPUT_STORAGE' });
  }
  if (generation !== encryptedSessionGeneration) { await session?.clear().catch(() => {}); throw new DOMException('Workspace cleared.', 'AbortError'); }
  checkCancelled(); return session?.directory;
}
const clearTooltip = attachDelayedTooltip($('clear-button'), $('clear-workspace-tooltip'));
attachDelayedTooltip($('import-drive'), $('drive-import-tooltip'), { delay: 150 });
let worker; let sequence = 0; const pending = new Map();
const iconPaths = {
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.1M4 12h.1M4 18h.1"/>',
  grid: '<rect x="4" y="4" width="6" height="6"/><rect x="14" y="4" width="6" height="6"/><rect x="4" y="14" width="6" height="6"/><rect x="14" y="14" width="6" height="6"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 5 5"/>',
  eye: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  extract: '<path d="M4 9h16v12H4zM3 4h18v5H3zM12 11v6m-3-3 3 3 3-3"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
  remove: '<path d="m6 6 12 12M6 18 18 6"/>'
};
function element(tag, className, text) {
  const node = document.createElement(tag); if (className) node.className = className;
  if (text !== undefined) node.textContent = text; return node;
}
function iconButton(kind, label, callback) {
  const button = element('button', 'icon-button'); button.type = 'button'; button.title = label; button.setAttribute('aria-label', label);
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${iconPaths[kind]}</svg>`;
  button.onclick = event => { event.stopPropagation(); callback(); }; return button;
}
function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MiB`;
}
const basename = path => path.split('/').at(-1);
let notificationTimer;
function clearNotification() {
  clearTimeout(notificationTimer); $('messages').replaceChildren();
}
function message(text, error = false) {
  clearNotification();
  const box = element('div', `toast${error ? ' toast-error' : ''}`);
  const dismiss = iconButton('remove', 'Dismiss notification', clearNotification);
  const schedule = () => {
    if (!box.isConnected) return;
    clearTimeout(notificationTimer);
    if (!box.matches(':hover') && !box.contains(document.activeElement)) {
      notificationTimer = setTimeout(clearNotification, error ? 10000 : 6000);
    }
  };
  box.append(element('p', '', text), dismiss);
  box.onmouseenter = () => clearTimeout(notificationTimer);
  box.onmouseleave = schedule;
  box.onfocusin = () => clearTimeout(notificationTimer);
  box.onfocusout = event => { if (!box.contains(event.relatedTarget)) queueMicrotask(schedule); };
  $('messages').append(box); schedule();
}
function recordFailures(label, errors) {
  if (!errors.length) return;
  state.failures.push({ label, errors: [...errors] }); state.failures = state.failures.slice(-5);
  renderFailures();
}
function renderFailures() {
  const target = $('failure-list'); target.replaceChildren();
  $('failure-summary').hidden = !state.failures.length;
  $('failure-title').textContent = `Failed files (${state.failures.reduce((sum, batch) => sum + batch.errors.length, 0)})`;
  for (const batch of state.failures) {
    target.append(element('h3', '', batch.label));
    const list = element('ul'); batch.errors.forEach(text => list.append(element('li', '', text))); target.append(list);
  }
}
function renderReceipts() {
  const list = $('receipts-list'); list.replaceChildren(); $('download-receipts').hidden = !receipts.entries.length;
  for (const receipt of receipts.entries) {
    const row = element('div', 'download-receipt');
    const label = element('div'); label.append(element('strong', '', receipt.name), element('small', '', `${receipt.sourceName ? `From: ${receipt.sourceName} · ` : ''}Download requested · save not confirmed`));
    const retry = element('button', 'secondary-button', 'Retry download'); retry.type = 'button'; retry.disabled = state.busy;
    retry.onclick = () => operation('Retrying download', async () => { await downloads.write(receipt); message('Download requested again. Check your browser downloads.'); });
    row.append(label, retry, iconButton('remove', `Dismiss retry for ${receipt.name}`, () => receipts.remove(receipt.id))); list.append(row);
  }
}
function empty(target, symbol, title, description) {
  const box = element('div', 'empty-state'); box.append(element('span', 'empty-icon', symbol), element('strong', '', title), element('p', '', description)); target.append(box);
}
function rpc(action, payload, onProgress, signal) {
  signal?.throwIfAborted();
  const request = ++sequence;
  const activeWorker = worker;
  if (!signal) state.request = request;
  const cancel = () => activeWorker.postMessage({ action: 'cancel', payload: { request } });
  signal?.addEventListener('abort', cancel, { once: true });
  return new Promise((resolve, reject) => {
    pending.set(request, { resolve, reject, onProgress });
    activeWorker.postMessage({ request, action, payload });
  }).finally(() => {
    signal?.removeEventListener('abort', cancel);
    pending.delete(request);
    if (state.request === request) state.request = null;
  });
}
function progress(label, data) {
  const percent = data.total > 0 && !data.indeterminate ? ` · ${(100 * data.done / data.total).toFixed(1)}%${data.unit === 'bytes' ? ' of bytes' : ''}` : '';
  $('operation-label').textContent = `${label} · ${data.phase}${percent}`;
  if (data.total > 0 && !data.indeterminate) { $('operation-progress').max = data.total; $('operation-progress').value = data.done; }
  else $('operation-progress').removeAttribute('value');
}
async function operation(label, callback) {
  if (state.busy) return;
  state.busy = true; state.cancelled = false; $('operation').hidden = false; clearNotification();
  progress(label, { phase: 'Starting', total: 0 }); render();
  try { await callback(); }
  catch (error) { if (error.code !== 'AbortError' && error.name !== 'AbortError') recordFailures(label, [error.message]); message(error.code === 'AbortError' || error.name === 'AbortError' ? 'Operation cancelled. Completed results are still available.' : error.message, error.code !== 'AbortError' && error.name !== 'AbortError'); }
  finally { state.busy = false; state.cancelled = false; state.request = null; $('operation').hidden = true; render(); }
}
function checkCancelled() { if (state.cancelled) throw new DOMException('Operation cancelled.', 'AbortError'); }
function removePlain(id) {
  if (state.busy) return;
  if (durationProbe?.file.id === id) durationProbe.controller.abort();
  storageRetryFiles.delete(id);
  const removed = state.plain.find(file => file.id === id);
  closePreview(); state.plain = state.plain.filter(file => file.id !== id); state.plainSelection.delete(id); state.resultsSelection.delete(id);
  releaseVaultIfUnused(removed?.sourceId);
  render();
}
function removeEncrypted(id) {
  if (state.busy) return;
  releaseVaultIfUnused(id);
  state.encrypted = state.encrypted.filter(file => file.id !== id);
  render();
}
function releaseVaultIfUnused(id) {
  if (id && !state.plain.some(file => file.sourceId === id && !file.blob)) {
    worker.postMessage({ action: 'release', payload: { id } });
  }
}
const selectionFor = area => area === 'plain' ? state.plainSelection : state.resultsSelection;
const listFor = area => $(`${area === 'plain' ? 'plain' : area === 'results' ? 'results' : 'encrypted'}-list`);
const filesFor = area => state.plain.filter(file => file.location === (area === 'results' ? 'results' : 'encrypt'));
function setActiveTab(tab, focus = false) {
  if (state.activeTab !== tab && state.activeTab === 'decrypt') closePreview();
  state.activeTab = tab;
  for (const name of ['encrypt', 'decrypt']) {
    $(`${name}-tab`).setAttribute('aria-selected', String(name === tab));
    $(`${name}-tab`).tabIndex = name === tab ? 0 : -1;
    $(`${name}-view`).hidden = name !== tab;
  }
  const flow = $('file-flow');
  if (flow.dataset.mode !== tab) {
    const files = flow.querySelector('.flow-files'), bridge = flow.querySelector('.flow-bridge'), vault = flow.querySelector('.flow-vault');
    flow.append(...(tab === 'encrypt' ? [files, bridge, vault] : [vault, bridge, files]));
  }
  flow.dataset.mode = tab;
  $('file-flow').setAttribute('aria-label', tab === 'encrypt' ? 'Encrypt photos, videos, and documents into .efs vaults' : 'Decrypt .efs vaults into photos, videos, and documents');
  $('flow-action').textContent = tab === 'encrypt' ? 'Encrypt with a password' : 'Decrypt with a password';
  const empty = tab === 'encrypt'
    ? !filesFor('plain').length && !state.groups.length
    : !state.encrypted.length && !filesFor('results').length;
  const dropEmpty = tab === 'decrypt' ? !state.encrypted.length : empty;
  $('workspace').dataset.empty = String(empty);
  $('drop-zone').dataset.empty = String(dropEmpty);
  $('drop-title').textContent = tab === 'encrypt'
    ? (empty ? 'Drop files to encrypt' : 'Drop more files')
    : (dropEmpty ? 'Drop .efs files to decrypt' : 'Drop more .efs files');
  $('drop-description').textContent = dropEmpty ? 'Browse files' : '';
  if (focus) $(`${tab}-tab`).focus();
}
function selectableRow({ key, name, size, badge, decrypted = false, area, preview, extract, download, remove, type, duration, disabled = false }) {
  const selection = selectionFor(area);
  const row = element('div', `file-row${selection.has(key) ? ' selected' : ''}`);
  row.dataset.key = key; row.setAttribute('role', 'group'); row.dataset.selected = String(selection.has(key)); row.setAttribute('aria-label', `${name}, ${badge}, ${formatSize(size)}`); row.setAttribute('aria-disabled', String(disabled)); row.tabIndex = disabled ? -1 : 0;
  const checkbox = element('input'); checkbox.type = 'checkbox'; checkbox.checked = selection.has(key); checkbox.disabled = state.busy || disabled; checkbox.tabIndex = 0; checkbox.setAttribute('aria-label', `Select ${name}`);
  const nameCell = element('div', 'file-name-cell');
  const fileName = element('span', 'file-name', name); fileName.title = name;
  const fileIcon = element('span', 'file-icon', type?.startsWith('image/') ? '▧' : type?.startsWith('video/') ? '▷' : '▤');
  fileIcon.setAttribute('aria-hidden', 'true');
  const graphic = area === 'results' ? element('span', 'file-thumbnail') : fileIcon;
  if (graphic !== fileIcon) graphic.append(fileIcon);
  nameCell.append(checkbox, graphic, fileName);
  if (area === 'results') {
    const length = element('span', 'file-duration', duration || '');
    length.hidden = !duration;
    length.title = 'Video duration';
    nameCell.append(length);
  }
  const status = element('div', 'file-status'); status.title = type || badge;
  status.append(element('span', `badge ${decrypted ? 'decrypted' : area === 'encrypted' ? 'ready' : ''}`, badge));
  row.append(nameCell, status, element('span', 'file-size', formatSize(size)));
  if (area !== 'results') {
    const actions = element('div', 'row-actions');
    if (preview) actions.append(iconButton('eye', `Preview ${name}`, preview));
    if (extract) actions.append(iconButton('extract', `Extract ZIP ${name}`, extract));
    if (download) actions.append(iconButton('download', `Download ${name}`, download));
    if (remove) actions.append(iconButton('remove', `Remove ${name}`, remove));
    row.append(actions);
  }
  row.onclick = event => { if (!state.busy && !disabled) selectRow(area, key, event, row); };
  if (preview) row.ondblclick = event => { if (!state.busy && !event.target.closest('button,input')) preview(); };
  row.onkeydown = event => {
    if (event.target !== row || state.busy || disabled) return;
    if (event.key === ' ' || event.key === 'Enter') { event.preventDefault(); selectRow(area, key, event, row); }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') { event.preventDefault(); selectAll(area, true); }
    if (['ArrowDown', 'ArrowUp'].includes(event.key) ||
        (row.closest('.icon-layout') && ['ArrowRight', 'ArrowLeft'].includes(event.key))) {
      const step = ['ArrowDown', 'ArrowRight'].includes(event.key) ? 1 : -1;
      event.preventDefault(); const list = visibleRows(area); const next = list[list.indexOf(row) + step];
      if (next) { next.focus(); selectRow(area, next.dataset.key, event, next); }
    }
  };
  return row;
}
function visibleRows(area) { return [...listFor(area).querySelectorAll('[data-key]')].filter(row => row.getClientRects().length && row.getAttribute('aria-disabled') !== 'true'); }
function selectRow(area, key, event, row) {
  const selection = selectionFor(area);
  const rows = visibleRows(area); const keys = rows.map(item => item.dataset.key); const anchor = state.anchors[area];
  if (event.shiftKey && keys.includes(anchor)) {
    if (!event.ctrlKey && !event.metaKey) selection.clear();
    const a = keys.indexOf(anchor); const b = keys.indexOf(key);
    for (const item of keys.slice(Math.min(a, b), Math.max(a, b) + 1)) selection.add(item);
  } else if (event.ctrlKey || event.metaKey || event.target.type === 'checkbox' || event.key === ' ') {
    if (selection.has(key)) selection.delete(key); else selection.add(key); state.anchors[area] = key;
  } else { selection.clear(); selection.add(key); state.anchors[area] = key; }
  // Update in place so shift selection and keyboard focus survive.
  for (const item of rows) {
    const selected = selection.has(item.dataset.key); item.classList.toggle('selected', selected); item.dataset.selected = String(selected); item.querySelector('input').checked = selected;
  }
  if (event.target.type !== 'checkbox') row?.focus({ preventScroll: true }); updateControls();
  if (area === 'results' && selection.has(key)) {
    const file = state.plain.find(item => item.id === key); if (file) previewFile(file);
  }
}
function allKeys(area) {
  return (area === 'results' ? filterResults(filesFor(area), state.resultsQuery) : filesFor(area)).map(file => file.id);
}
function selectAll(area, selected) {
  const selection = selectionFor(area);
  selection.clear(); if (selected) for (const key of allKeys(area)) selection.add(key);
  render();
}
function tree(parent, items, rowFactory) {
  const root = new Map();
  for (const item of items) {
    const parts = item.path.split('/'); let branch = root;
    for (const part of parts.slice(0, -1)) { if (!branch.has(part)) branch.set(part, new Map()); branch = branch.get(part); }
    branch.set(parts.at(-1), item);
  }
  function walk(target, branch) {
    for (const [name, value] of branch) {
      if (value instanceof Map) {
        const details = element('details'); details.open = true; details.append(element('summary', '', `▱ ${name}`));
        const children = element('div', 'tree'); walk(children, value); details.append(children); target.append(details);
      } else target.append(rowFactory(value));
    }
  }
  walk(parent, root);
}
let stopResultThumbnails;
function refreshResultThumbnails() {
  stopResultThumbnails?.();
  const list = $('results-list');
  stopResultThumbnails = list.classList.contains('icon-layout') ? observeThumbnails(list, filesFor('results'), {
    openStream: (file, signal) => openVideoPreview(worker, { id: file.sourceId, index: file.sourceIndex, type: file.streamType }, signal),
    loadBlob: (file, signal) => fileSize(file) <= backgroundPreviewLimit ? resultBlob(file, { signal }) : undefined
  }) : undefined;
}
function setResultView(mode) {
  const icons = mode === 'grid';
  $('results-list').classList.toggle('icon-layout', icons);
  $('result-list-view').setAttribute('aria-pressed', String(!icons));
  $('result-icon-view').setAttribute('aria-pressed', String(icons));
  $('result-list-headings').hidden = icons;
  refreshResultThumbnails();
}
function initResultToolbar() {
  const list = iconButton('list', 'List view', () => setResultView('list'));
  const grid = iconButton('grid', 'Icon view', () => setResultView('grid'));
  list.id = 'result-list-view';
  grid.id = 'result-icon-view';
  $('result-view-controls').append(list, grid);
  const search = iconButton('search', 'Search decrypted files', () => setResultSearchOpen($('results-search-panel').hidden));
  search.id = 'result-search-button';
  search.classList.add('result-search-button');
  search.setAttribute('aria-controls', 'results-search-panel');
  search.setAttribute('aria-expanded', 'false');
  $('result-view-toolbar').append(search);
  setResultView('list');
}
function setResultSearchOpen(open, restoreFocus = true) {
  const panel = $('results-search-panel');
  const input = $('results-search');
  const button = $('result-search-button');
  panel.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  if (open) {
    input.focus({ preventScroll: true });
  } else if (restoreFocus) {
    if (input.value) {
      input.value = '';
      input.dispatchEvent(new Event('input'));
    }
    button.focus({ preventScroll: true });
  }
}
const isZip = file => !file.streamType && (/\.zip$/iu.test(file.path) || file.type === 'application/zip');
function renderPlain(area = 'plain') {
  const results = area === 'results';
  const allFiles = filesFor(area);
  const files = (results ? filterResults(allFiles, state.resultsQuery) : allFiles).sort(compareNames);
  const list = listFor(area);
  if (results) {
    stopResultThumbnails?.();
    stopResultThumbnails = undefined;
  }
  list.replaceChildren();
  if (!files.length) {
    if (results && state.resultsQuery.trim() && allFiles.length) { empty(list, '⌕', 'No matching files', 'Try a different filename or folder name.'); return; }
    empty(list, results ? '▤' : '＋', results ? 'Decrypted files will appear here' : 'Add files to encrypt',
      results ? 'Enter a password to open matching vaults.' : 'Drop files or use Add files.');
    return;
  }
  const row = file => {
    const name = basename(file.path);
    const zip = isZip(file);
    return selectableRow({ key: file.id, name, size: fileSize(file),
      badge: file.streamType ? 'On-demand video' : file.origin === 'decrypted' ? 'Decrypted' : zip ? 'ZIP archive' : 'Imported',
      decrypted: file.origin === 'decrypted', area, type: file.type, duration: file.duration,
      preview: zip ? undefined : () => previewFile(file), extract: zip ? () => extractArchive(file, area) : undefined,
      download: () => file.blob ? downloads.write({ blob: file.blob, name }) : downloadResults([file]),
      remove: results ? undefined : () => removePlain(file.id) });
  };
  const groups = new Map();
  const loose = results ? element('div', 'loose-results') : list;
  for (const file of files) {
    if (!file.group) loose.append(row(file));
    else { if (!groups.has(file.group)) groups.set(file.group, []); groups.get(file.group).push(file); }
  }
  if (results && loose.childElementCount) list.append(loose);
  for (const members of groups.values()) {
    const details = element('details', 'file-group'); details.open = true;
    const representative = members[0];
    const decrypted = representative.origin === 'decrypted';
    const summary = element('summary', '', `▱ ${representative.rootName}`);
    summary.append(element('span', decrypted ? 'badge decrypted' : 'badge', decrypted ? 'Decrypted' : 'Imported'));
    const children = element('div', 'tree'); tree(children, members, row); details.append(summary, children);
    list.append(details);
  }
  if (results) refreshResultThumbnails();
}
function renderEncrypted() {
  const list = $('encrypted-list'); list.replaceChildren();
  for (const file of [...state.encrypted].sort(compareNames)) {
    const row = element('div', 'file-row locked-row');
    const nameCell = element('div', 'file-name-cell');
    const name = element('span', 'file-name', file.name); name.title = file.name;
    nameCell.append(element('span', 'file-icon', '◇'), name);
    const status = element('div', 'file-status');
    status.append(element('span', `badge${file.error ? ' error' : ''}`, file.error ? 'Decryption incomplete' : file.matchNote || 'Locked'));
    const actions = element('div', 'row-actions');
    actions.append(iconButton('remove', `Remove ${file.name}`, () => removeEncrypted(file.id)));
    row.append(nameCell, status, element('span', 'file-size', formatSize(file.file.size)), actions);
    list.append(row);
    if (file.error) list.append(element('p', 'row-error', file.error));
  }
}
async function exportFiles(group, files) {
  await operation('Exporting encrypted files', async () => {
    let count = 0;
    for (const file of files) {
      checkCancelled(); await downloads.write(file); receipts.add(file);
      group.files = group.files.filter(item => item !== file); count++;
      if (!group.files.length) state.groups = state.groups.filter(item => item !== group);
    }
    message(`Download requested for ${count} ${count === 1 ? 'file' : 'files'}. Check your browser downloads. Retry copies are available below for 2 minutes.`);
  });
}
function renderExports() {
  const list = $('export-list'); list.replaceChildren(); $('export-section').hidden = !state.groups.length;
  $('export-instructions').hidden = !state.groups.some(group => !group.savedTo);
  for (const group of [...state.groups].reverse()) {
    const box = element('section', 'export-group');
    const heading = element('div', 'export-group-header');
    const status = group.savedTo ? `saved in ${group.savedTo}` : 'ready to save';
    heading.append(element('strong', '', `Encryption ${group.number} · ${group.files.length} ${group.files.length === 1 ? 'file' : 'files'} ${status}`));
    heading.append(iconButton('remove', `Remove export group ${group.number}`, () => {
      if (state.busy) return;
      if (!group.savedTo && !confirm('Remove these encrypted outputs from the workspace? Export them first if you want to keep them.')) return;
      state.groups = state.groups.filter(item => item !== group); render();
    })); box.append(heading);
    for (const file of group.files) {
      const entry = element('div', 'export-entry');
      const success = element('span', 'encryption-success', '✓'); success.setAttribute('role', 'img'); success.setAttribute('aria-label', 'Encryption complete'); entry.append(success);
      const info = element('div');
      const source = element('span', 'output-source', `From: ${file.sourceName}`);
      const size = element('small', '', `${formatSize(file.size)} · Encrypted .efs`);
      if (group.savedTo) {
        info.append(source, element('strong', '', file.name), size);
        entry.append(info); box.append(entry);
        continue;
      }
      const input = element('input'); input.value = file.name; input.setAttribute('aria-label', `Filename for encrypted copy of ${file.sourceName}`); input.disabled = state.busy;
      input.onchange = () => {
        let name = input.value;
        if (!name.toLowerCase().endsWith('.efs')) name += '.efs';
        if (!safePath(name) || name.includes('/')) { input.value = file.name; message('Choose a filename without path separators or reserved characters.', true); return; }
        file.name = name; input.value = name;
      };
      info.append(source, input, size);
      const button = element('button', 'primary-button export-file-button', 'Save .efs file'); button.type = 'button'; button.disabled = state.busy;
      button.setAttribute('aria-label', `Save encrypted file from ${file.sourceName}`); button.onclick = () => exportFiles(group, [file]);
      entry.append(info, button); box.append(entry);
    }
    if (!group.savedTo) box.append(element('p', 'export-caption', 'Check your browser downloads after saving. Keep your password. There is no password recovery.'));
    list.append(box);
  }
}
function updateControls() {
  const busy = state.busy;
  const decryptedFiles = filesFor('results');
  const decryptedVaultCount = new Set(decryptedFiles.map(file => file.sourceId)).size;
  $('plain-count').textContent = filesFor('plain').length;
  $('results-count').textContent = decryptedVaultCount;
  $('encrypted-count').textContent = state.encrypted.length;
  $('export-count').textContent = state.groups.reduce((sum, g) => sum + g.files.length, 0);
  const outputCount = Number($('export-count').textContent);
  const outputLink = $('encrypted-output-link');
  outputLink.hidden = !outputCount;
  outputLink.textContent = `Go to encrypted files (${outputCount}) ↓`;
  $('plain-size').textContent = formatSize(filesFor('plain').reduce((sum, f) => sum + fileSize(f), 0));
  $('plain-pane').hidden = !filesFor('plain').length;
  $('encrypted-pane').hidden = !state.encrypted.length;
  const resultTotal = decryptedFiles.length;
  $('results-pane').hidden = !resultTotal;
  if (!resultTotal) setResultSearchOpen(false, false);
  $('results-search-summary').textContent = state.resultsQuery.trim() ? `${filterResults(filesFor('results'), state.resultsQuery).length} of ${resultTotal} files` : '';
  $('clear-results-search').hidden = !state.resultsQuery;
  for (const area of ['plain', 'results']) {
    const input = $(`${area}-select-all`);
    const selection = selectionFor(area);
    const keys = allKeys(area); input.checked = keys.length > 0 && keys.every(key => selection.has(key));
    input.indeterminate = selection.size > 0 && !input.checked; input.disabled = busy || !keys.length;
  }
  $('encrypt-button').disabled = busy || !state.plainSelection.size;
  $('folder-name-label').hidden = !state.plainSelection.size;
  $('encrypt-storage-retry').hidden = typeof window.showDirectoryPicker !== 'function' ||
    !filesFor('plain').some(file => state.plainSelection.has(file.id) && storageRetryFiles.has(file.id));
  $('encrypt-to-folder').disabled = busy;
  $('unlock-button').disabled = busy || !state.encrypted.length;
  $('unlock-form').hidden = !state.encrypted.length;
  const selectedResults = filesFor('results').filter(file => state.resultsSelection.has(file.id));
  $('change-password').disabled = busy || !selectedResults.length;
  $('download-selected').disabled = busy || !selectedResults.length;
  $('download-preview-file').disabled = busy;
  $('extract-preview-zip').disabled = busy;
  $('results-selection-summary').textContent = selectedResults.length ? `${selectedResults.length} selected` : 'Select files to download or create a new vault.';
  $('download-selected').textContent = selectedResults.length > 1
    ? `Download ZIP (${selectedResults.length})`
    : selectedResults.length ? 'Download selected (1)' : 'Download selected';
  $('change-password').textContent = `Create vault${selectedResults.length ? ` (${selectedResults.length})` : ''}`;
  for (const id of ['encrypt-password', 'confirm-password', 'unlock-password', 'folder-name', 'clear-button', 'add-files', 'import-drive', 'disconnect-drive', 'import-dropbox', 'import-onedrive']) $(id).disabled = busy;
  for (const [id, source] of [['import-drive', drive], ['import-dropbox', dropbox], ['import-onedrive', onedrive]]) {
    $(id).hidden = !source.configured && !isDevelopmentHost(location.hostname);
    $(id).classList.toggle('provider-unconfigured', !source.configured);
  }
  for (const [id, source, name] of [['import-dropbox', dropbox, 'Dropbox'], ['import-onedrive', onedrive, 'OneDrive']]) {
    const label = !source.configured ? `${name} — not configured (development)` : source.ready ? `Import from ${name}` : `Connect to ${name}`; $(id).title = label; $(id).setAttribute('aria-label', label);
  }
  const driveLabel = drive.configured ? 'Import files from Google Drive' : 'Google Drive — not configured (development)';
  $('drive-tooltip-control').hidden = $('import-drive').hidden;
  $('import-drive').setAttribute('aria-label', driveLabel);
  $('drive-import-tooltip').textContent = driveLabel;
  $('disconnect-drive').hidden = !drive.connected;
  $('drop-zone').setAttribute('aria-disabled', String(busy));
  $('drop-zone').disabled = busy;
  const inputTotal = filesFor('plain').length;
  const decryptTotal = state.encrypted.length + resultTotal;
  $('encrypt-tab-count').textContent = inputTotal;
  $('encrypt-tab-count').hidden = inputTotal === 0;
  $('decrypt-tab-count').textContent = decryptTotal;
  $('decrypt-tab-count').hidden = decryptTotal === 0;
  $('decrypt-tab-count').title = `${state.encrypted.length} encrypted containers · ${resultTotal} decrypted files`;
  $('encrypt-tab-count').title = `${inputTotal} input files · ${$('export-count').textContent} encrypted outputs`;
  for (const button of document.querySelectorAll('#receipts-list button')) button.disabled = busy;
  setActiveTab(state.activeTab);
  for (const button of document.querySelectorAll('.row-actions button')) button.disabled = busy;
  for (const button of document.querySelectorAll('.result-view-controls button')) button.disabled = busy;
  $('result-search-button').disabled = busy;
}
function render() {
  renderPlain(); renderPlain('results'); renderEncrypted(); renderExports(); renderReceipts(); renderFailures(); updateControls();
  void readResultDurations();
}

const durationProbed = new WeakSet();
let durationProbe;
function showResultDuration(file, duration) {
  file.duration = duration;
  const length = $('results-list').querySelector(`[data-key="${CSS.escape(file.id)}"] .file-duration`);
  if (length) { length.textContent = duration; length.hidden = false; }
}
async function readResultDurations() {
  if (durationProbe) return;
  while (!state.busy) {
    const file = filesFor('results').find(item => !item.duration && !durationProbed.has(item) &&
      (videoType(item) || (fileSize(item) <= backgroundPreviewLimit && item.type?.startsWith('video/'))));
    if (!file) return;
    durationProbed.add(file);
    const controller = new AbortController();
    durationProbe = { file, controller };
    try {
      const { signal } = controller;
      let duration;
      if (!file.blob && fileSize(file) > backgroundPreviewLimit) {
        const url = await openVideoPreview(worker, { id: file.sourceId, index: file.sourceIndex, type: videoType(file) }, signal);
        duration = await readVideoDuration(url, videoType(file), signal);
      } else {
        const blob = await resultBlob(file, { signal });
        const renderer = await detectPreview(blob);
        if (renderer.kind === 'video') duration = await readVideoDuration(blob, renderer.type, signal);
      }
      if (duration && !signal.aborted && file.location === 'results') showResultDuration(file, duration);
    } catch { /* Unreadable metadata does not prevent other files from loading. */ }
    finally { controller.abort(); durationProbe = undefined; }
  }
}

async function intake(fileList) {
  if (state.busy) return;
  await operation('Importing files', async () => addFiles(await imports.read(fileList)));
}
async function extractArchive(archive, area) {
  const name = basename(archive.path);
  await operation('Extracting ZIP', async () => {
    const maxFiles = MAX_ENTRIES - state.plain.length - state.encrypted.length;
    const blob = await resultBlob(archive);
    checkCancelled();
    const files = await rpc('extract-zip', { blob, maxFiles }, data => progress('Extracting ZIP', data));
    checkCancelled();
    const group = `zip:${crypto.randomUUID()}`;
    const stem = name.replace(/\.zip$/iu, '');
    const rootName = safePath(stem) ? stem : name;
    const selection = selectionFor(area);
    selection.delete(archive.id);
    for (const file of files) {
      const id = crypto.randomUUID();
      state.plain.push({ ...file, id, rootName, group, location: archive.location, origin: archive.origin, sourceId: archive.sourceId });
      selection.add(id);
    }
    message(`Extracted ${files.length} ${files.length === 1 ? 'file' : 'files'} from ${name}.`);
  });
}
async function addFiles(files, { announce = true, navigate = true } = {}) {
    const importId = crypto.randomUUID(); const destinations = new Set(); let count = 0, toEncrypt = 0, toDecrypt = 0; const failures = [];
    if (files.length + state.plain.length + state.encrypted.length > MAX_ENTRIES) throw new Error('This workspace supports up to 10,000 file entries.');
    for (const file of files) {
      checkCancelled();
      try {
        if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error('This file size is not supported by the browser.');
        const header = await inspect(file);
        const id = crypto.randomUUID();
        if (header) { state.encrypted.push({ id, name: file.name, file, manifest: null, error: null }); destinations.add('decrypt'); toDecrypt++; }
        else {
          if (/\.efs$/iu.test(file.name)) throw new Error('This file has no valid .efs header. Get a complete copy of the encrypted file.');
          const relative = file.webkitRelativePath || file.name;
          if (!safePath(relative)) throw new Error('This filename has unsupported or unsafe path characters. Rename it before importing.');
          const parts = relative.split('/');
          state.plain.push({ id, path: parts.length > 1 ? parts.slice(1).join('/') : file.name, blob: file, type: file.type,
            lastModified: file.lastModified, origin: 'imported', location: 'encrypt', group: parts.length > 1 ? `import:${importId}:${parts[0]}` : null, rootName: parts[0] });
          state.plainSelection.add(id); destinations.add('encrypt'); toEncrypt++;
        }
        count++;
      } catch (error) { failures.push(`${file.name}: ${error.message}`); }
      progress('Importing files', { phase: `${count + failures.length} of ${files.length}`, done: count + failures.length, total: files.length });
    }
    if (navigate && destinations.size === 1) setActiveTab([...destinations][0]);
    if (announce) recordFailures('Import', failures);
    if (announce) message(`${count} ${count === 1 ? 'file added' : 'files added'} · ${toEncrypt} to encrypt · ${toDecrypt} to decrypt.${failures.length ? ` ${failures.length} could not be added. ${failures.slice(0, 3).join(' ')}` : ''}`, failures.length > 0);
    return { count, toEncrypt, toDecrypt, failures, destinations };
}

async function importProvider(source, name, iconName, prepareButton) {
  if (state.busy) return;
  if (!source.configured) { message(`${name} is not configured for this installation yet.`, true); return; }
  providerController = new AbortController();
  const signal = providerController.signal;
  if (!source.ready && !prepareButton) {
    await operation(`Preparing ${name}`, async () => {
      await source.prepare({ signal });
      message(`${name} is ready. Click the ${iconName} icon again to choose files.`);
    });
    providerController = null; return;
  }
  const ready = source.ready;
  // A warm picker can open from the original click without waiting for scripts.
  const selection = ready ? source.pick({ signal, sizeLimit: MAX_BYTES }) : null;
  await operation(`Importing from ${name}`, async () => {
    if (!ready) {
      prepareButton.setAttribute('aria-busy', 'true');
      progress(`Importing from ${name}`, { phase: 'Loading Google Drive', total: 0 });
      try { await source.prepare({ signal }); }
      finally { prepareButton.removeAttribute('aria-busy'); }
      checkCancelled();
      progress(`Importing from ${name}`, { phase: 'Choose files in Google Drive', total: 0 });
    }
    const files = await (selection ?? source.pick({ signal, sizeLimit: MAX_BYTES })); checkCancelled();
    if (!files.length) { message(`No ${name} files selected.`); return; }
    const failures = []; const destinations = new Set(); const initialTab = state.activeTab; let count = 0, toEncrypt = 0, toDecrypt = 0;
    for await (const result of source.read(files, { signal, remainingBytes: () => MAX_BYTES,
      maxFiles: Math.max(0, MAX_ENTRIES - state.plain.length - state.encrypted.length),
      onProgress: p => progress(name, p) })) {
      checkCancelled();
      if (result.error) { failures.push(`${result.name}: ${result.error}`); continue; }
      const added = await addFiles([result.file], { announce: false, navigate: false });
      count += added.count; toEncrypt += added.toEncrypt; toDecrypt += added.toDecrypt; failures.push(...added.failures); added.destinations.forEach(tab => destinations.add(tab)); render();
    }
    setActiveTab(destinations.size === 1 ? [...destinations][0] : initialTab);
    recordFailures(`Import from ${name}`, failures);
    message(`${count} ${count === 1 ? 'file imported' : 'files imported'} from ${name} · ${toEncrypt} to encrypt · ${toDecrypt} to decrypt.${failures.length ? ` ${failures.length} failed. ${failures.slice(0, 3).join(' ')}` : ''}`, failures.length > 0);
  });
  providerController = null;
}

const importDrive = () => importProvider(drive, 'Google Drive', 'Drive', $('import-drive'));
const importDropbox = () => importProvider(dropbox, 'Dropbox', 'Dropbox');

function vaultEntries(files) {
  const paths = uniqueOutputPaths(files);
  return files.map((file, index) => ({
    path: paths[index], blob: file.blob, size: fileSize(file), sourceId: file.sourceId, sourceIndex: file.sourceIndex,
    type: file.type, lastModified: file.lastModified
  }));
}

function uniqueOutputPaths(files, pathKey = path => path) {
  const names = files.map(file => files.length > 1 && file.group ? `${file.rootName}/${file.path}` : basename(file.path));
  const roots = new Set(names.map(name => pathKey(name.split('/')[0])));
  const paths = new Set();
  const directories = new Set();
  let extraFolder = 'Additional files';
  for (let number = 2; roots.has(pathKey(extraFolder)); number++) extraFolder = `Additional files ${number}`;
  return names.map((name, index) => {
    const key = pathKey(name);
    const parts = key.split('/');
    const parents = parts.slice(0, -1).map((_, depth) => parts.slice(0, depth + 1).join('/'));
    if (!safePath(name) || paths.has(key) || directories.has(key) || parents.some(parent => paths.has(parent))) {
      return `${extraFolder}/${index + 1}/${basename(name)}`;
    }
    paths.add(key);
    for (const parent of parents) directories.add(parent);
    return name;
  });
}

async function encryptSelected(event) {
  event.preventDefault();
  const saveToFolder = event.submitter?.id === 'encrypt-to-folder';
  const selected = filesFor('plain').filter(file => state.plainSelection.has(file.id) && (!saveToFolder || storageRetryFiles.has(file.id)));
  if (state.busy || !selected.length) return;
  const password = $('encrypt-password').value;
  if (password !== $('confirm-password').value) { $('confirm-password').setCustomValidity('Passwords do not match.'); $('confirm-password').reportValidity(); return; }
  const folderName = $('folder-name').value.trim().replace(/\.efs$/iu, '') || 'encrypted_vault';
  const vaultName = `${folderName}.efs`;
  if (!safePath(folderName) || !safePath(vaultName) || folderName.includes('/')) { message('Choose a valid vault filename.', true); return; }
  const totalBytes = selected.reduce((sum, file) => sum + fileSize(file), 0);
  let produced = false;
  await operation('Encrypting', async () => {
    const parent = saveToFolder ? await window.showDirectoryPicker({ mode: 'readwrite', id: 'encryptfs-encrypted' }) : null;
    checkCancelled();
    $('encrypt-password').value = ''; $('confirm-password').value = '';
    const output = parent ? await createOutputBatch(parent) : null; checkCancelled();
    const sourceName = selected.length === 1 ? selected[0].path : `${folderName} (${selected.length} files)`;
    try {
      const entries = vaultEntries(selected);
      const id = crypto.randomUUID();
      const outputName = output ? vaultName : `${id}.efs`;
      const directory = output ? output.directory : await encryptedDirectory();
      checkCancelled();
      const result = await rpc('encrypt', { entries, password, directory, outputName, savedToDisk: Boolean(output), kind: 'folder', name: folderName },
        p => progress('Encrypting vault', contentProgress(0, totalBytes, p)));
      const savedTo = output && `${parent.name}/${output.name}`;
      const file = { id, name: vaultName, sourceName, size: result.size, blob: output ? null : result };
      state.groups.push({ id: crypto.randomUUID(), number: ++encryptionNumber, files: [file], savedTo });
      const ids = new Set(selected.map(file => file.id));
      closePreview(); state.plain = state.plain.filter(file => !ids.has(file.id));
      for (const id of ids) { state.plainSelection.delete(id); storageRetryFiles.delete(id); }
      for (const file of selected) releaseVaultIfUnused(file.sourceId);
      produced = true;
      message(savedTo ? `Saved the encrypted vault in ${savedTo}.` : 'Encrypted vault is ready to save.');
    } catch (error) {
      if (error.code === 'AbortError' || error.name === 'AbortError') throw error;
      if (!saveToFolder) {
        for (const file of selected) {
          if (error.code === 'OUTPUT_STORAGE' || error.code === 'OUTPUT') storageRetryFiles.add(file.id);
          else storageRetryFiles.delete(file.id);
        }
      }
      const detail = `${sourceName}: ${error.message}`;
      recordFailures('Encryption', [detail]);
      message(`Encryption failed. ${detail}`, true);
    }
  });
  if (produced) revealResults('export-section');
}
function revealResults(id) {
  requestAnimationFrame(() => {
    const panel = $(id);
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    panel.scrollIntoView({ behavior: reducedMotion ? 'instant' : 'smooth', block: 'start' });
    if (reducedMotion) return;
    // Animate once on completion, rather than on every list render or selection.
    const rows = panel.querySelectorAll('.export-entry, .file-row');
    [...rows].slice(0, 12).forEach((row, index) => row.animate?.([
      { opacity: .45, transform: 'translateY(4px)' },
      { opacity: 1, transform: 'translateY(0)' }
    ], { duration: 240, delay: Math.min(index * 16, 96), easing: 'ease-out' }));
  });
}
let encryptionNumber = 0;
async function decryptVaults(event) {
  event.preventDefault();
  const password = $('unlock-password').value;
  if (state.busy || !password || !state.encrypted.length) return;
  $('unlock-password').value = '';
  let firstResult;
  await operation('Opening vaults', async () => {
    const vaults = [...state.encrypted];
    const errors = [];
    let noMatch = 0;
    let opened = 0;
    for (const [vaultIndex, file] of vaults.entries()) {
      checkCancelled();
      file.error = null; file.matchNote = null;
      const label = `Vault ${vaultIndex + 1} of ${vaults.length}`;
      try {
        const manifest = await rpc('unlock', { id: file.id, file: file.file, password }, p => progress(label, p));
        checkCancelled();
        if (state.plain.length + manifest.entries.length > MAX_ENTRIES) throw new Error('The workspace supports up to 10,000 file entries. Remove some files and retry.');
        for (const [index, entry] of manifest.entries.entries()) {
          const streamType = entry.size >= videoPreviewThreshold ? videoType(entry) : undefined;
          const result = { ...entry, id: crypto.randomUUID(), streamType, origin: 'decrypted', location: 'results',
            group: file.id, rootName: manifest.name, sourceId: file.id, sourceIndex: index };
          if (!firstResult) {
            firstResult = result;
            state.resultsQuery = ''; $('results-search').value = '';
            state.resultsSelection.clear();
          }
          state.plain.push(result);
          opened++;
        }
        state.encrypted = state.encrypted.filter(item => item !== file);
      } catch (error) {
        if (error.code === 'AbortError' || error.name === 'AbortError') throw error;
        if (error.code === 'NO_MATCH') { noMatch++; file.matchNote = 'No password match'; }
        else { file.error = error.message; errors.push(`${file.name}: ${error.message}`); }
      } finally {
        releaseVaultIfUnused(file.id);
        recordFailures('Decryption', errors.splice(0));
        render();
      }
    }
    const summary = [
      opened ? `${opened} ${opened === 1 ? 'file ready' : 'files ready'} to view or download.` : '',
      noMatch ? `${noMatch} ${noMatch === 1 ? 'vault remained' : 'vaults remained'} locked. The password did not match, or their file list is damaged.` : '',
      vaults.some(file => file.error) ? 'Some vaults could not be opened. See Failed files for details.' : ''
    ];
    message(summary.filter(Boolean).join(' '), vaults.some(file => file.error));
  });
  if (firstResult && state.plain.includes(firstResult)) {
    previewFile(firstResult);
    revealResults('results-pane');
  }
}
function resultBlob(file, { signal, maxBytes } = {}) {
  signal?.throwIfAborted();
  if (file.blob) return maxBytes === undefined ? file.blob : file.blob.slice(0, maxBytes);
  return rpc('decrypt', { id: file.sourceId, index: file.sourceIndex, maxBytes },
    signal ? undefined : p => progress(`Decrypting ${basename(file.path)}`, contentProgress(0, fileSize(file), p)), signal);
}
async function downloadResultsZip(files) {
  const controller = new AbortController();
  zipDownloadController = controller;
  const { signal } = controller;
  const sink = createBlobSink('application/zip');
  try {
    await import('./vendor/zipjs/zip-native.min.js');
    signal.throwIfAborted();
    const { BlobReader, ZipWriter } = globalThis.zip;
    const writer = new ZipWriter(new WritableStream({
      write(chunk) {
        signal.throwIfAborted();
        return sink.write(chunk);
      }
    }), { level: 0, useWebWorkers: false });
    const names = uniqueOutputPaths(files, name => name.normalize('NFC').toLowerCase());
    const total = files.reduce((bytes, file) => bytes + fileSize(file), 0);
    let done = 0;
    for (const [index, file] of files.entries()) {
      signal.throwIfAborted();
      const blob = await resultBlob(file);
      signal.throwIfAborted();
      const phase = `Adding file ${index + 1} of ${files.length}`;
      progress('Creating ZIP', { phase, done, total, unit: 'bytes' });
      await writer.add(names[index], new BlobReader(blob), {
        signal,
        lastModDate: file.lastModified ? new Date(file.lastModified) : undefined,
        onprogress: loaded => progress('Creating ZIP', { phase, done: done + loaded, total, unit: 'bytes' })
      });
      done += blob.size;
    }
    progress('Creating ZIP', { phase: 'Finishing archive', total: 0 });
    await writer.close();
    const blob = await sink.close();
    signal.throwIfAborted();
    await downloads.write({ blob, name: 'decrypted_files.zip' });
  } finally {
    await sink.abort();
    if (zipDownloadController === controller) zipDownloadController = undefined;
  }
}
function downloadResults(files) {
  const multiple = files.length > 1;
  return operation(multiple ? 'Creating ZIP' : 'Downloading file', async () => {
    if (multiple) {
      await downloadResultsZip(files);
    } else {
      const [file] = files;
      checkCancelled();
      const blob = await resultBlob(file);
      checkCancelled();
      await downloads.write({ blob, name: basename(file.path) });
    }
    message(`Download requested for ${multiple ? 'the ZIP archive' : '1 file'}. Check your browser downloads.`);
  });
}
let disposePreview; let previewFileId;
let previewController;
let previewTask = Promise.resolve();
function closePreview() {
  previewController?.abort(); previewController = undefined;
  previewFileId = null; disposePreview?.(); disposePreview = null; $('preview-dialog').close(); $('preview-content').replaceChildren();
  $('inline-preview-content').replaceChildren(element('p', '', 'Select a decrypted file to preview it.'));
  $('inline-preview-title').textContent = 'Preview'; $('inline-preview-caption').textContent = ''; $('close-inline-preview').hidden = true;
  $('preview-file-actions').hidden = true;
  $('download-preview-file').onclick = null;
  $('extract-preview-zip').hidden = true;
  $('extract-preview-zip').onclick = null;
  if (state.previewURL) URL.revokeObjectURL(state.previewURL); state.previewURL = null;
}
async function previewStreamedVideo(file, previewSignal) {
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  previewSignal.addEventListener('abort', abort, { once: true });
  const content = $('inline-preview-content');
  const caption = $('inline-preview-caption');
  const video = element('video');
  disposePreview = () => {
    previewSignal.removeEventListener('abort', abort);
    controller.abort();
    video.removeAttribute('src');
    video.load();
  };
  $('inline-preview-title').textContent = basename(file.path);
  $('close-inline-preview').hidden = false;
  caption.textContent = 'Starting on-demand preview…';
  function showError(message) {
    if (signal.aborted) return;
    caption.textContent = '';
    content.replaceChildren(element('p', 'preview-error', message));
    disposePreview();
    disposePreview = undefined;
  }
  try {
    const url = await openVideoPreview(worker, { id: file.sourceId, index: file.sourceIndex, type: file.streamType }, signal,
      error => showError(`On-demand preview failed. ${error}`));
    if (signal.aborted) return;
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.onerror = () => showError(video.error?.message
      ? `On-demand playback failed. ${video.error.message}`
      : 'The browser could not play this video.');
    const updateMetadata = () => {
      if (signal.aborted) return;
      const duration = formatVideoDuration(video.duration);
      if (duration) showResultDuration(file, duration);
      caption.textContent = ['On-demand preview', formatSize(file.size), duration].filter(Boolean).join(' · ');
    };
    video.onloadedmetadata = video.ondurationchange = updateMetadata;
    content.replaceChildren(video);
    video.src = url;
  } catch (error) { showError(error.message); }
}
function previewFile(file) {
  closePreview();
  const previous = previewTask;
  const controller = new AbortController();
  previewController = controller;
  previewFileId = file.id;
  previewTask = renderFilePreview(file, controller.signal, previous);
  return previewTask;
}
async function renderFilePreview(file, signal, previous) {
  const active = () => !signal.aborted;
  const inline = file.location === 'results';
  const title = $(inline ? 'inline-preview-title' : 'preview-title');
  const caption = $(inline ? 'inline-preview-caption' : 'preview-caption');
  const content = $(inline ? 'inline-preview-content' : 'preview-content');
  const failPreview = text => {
    if (!active()) return;
    const box = element('div', 'preview-error');
    box.append(element('p', '', text));
    if (!inline) {
      const button = element('button', 'secondary-button', 'Download'); button.type = 'button';
      button.onclick = () => downloadResults([file]);
      box.append(button);
    }
    content.replaceChildren(box); caption.textContent = '';
  };
  content.replaceChildren(element('p', '', 'Loading preview…')); title.textContent = basename(file.path);
  caption.textContent = 'Detecting file format…';
  if (inline) {
    $('close-inline-preview').hidden = false;
    $('preview-file-actions').hidden = false;
    const button = $('download-preview-file');
    button.setAttribute('aria-label', `Download ${basename(file.path)}`);
    button.onclick = () => downloadResults([file]);
    if (isZip(file)) {
      const extract = $('extract-preview-zip');
      extract.hidden = false;
      extract.onclick = () => extractArchive(file, 'results');
      content.replaceChildren(element('p', '', 'ZIP archive'));
      caption.textContent = formatSize(fileSize(file));
      return;
    }
  } else {
    $('preview-dialog').showModal();
  }
  try {
    await previous;
    if (!active()) return;
    if (inline && file.streamType) {
      void previewStreamedVideo(file, signal);
      return;
    }
    const head = await resultBlob(file, { signal, maxBytes: 8192 });
    if (!active()) return;
    const renderer = await detectPreview(head, fileSize(file));
    if (!active()) return;
    content.replaceChildren();
    if (renderer.kind === 'text') {
      const blob = fileSize(file) <= head.size ? head : await resultBlob(file, { signal, maxBytes: textPreviewLimit });
      const text = await blob.text(); if (!active()) return;
      content.append(element('pre', '', text || '(Empty text file)'));
      caption.textContent = fileSize(file) > textPreviewLimit ? 'Showing the first 1 MiB. Download for the complete file.' : 'Text preview';
      return;
    }
    if (renderer.kind === 'unsupported') {
      failPreview('Preview is not available for this file type.');
      return;
    }
    if (renderer.kind === 'pdf' && fileSize(file) > 32 * 1024 * 1024) {
      failPreview('This PDF is too large for the inline viewer. Download the file and open it in a PDF viewer.');
      return;
    }
    const blob = fileSize(file) <= head.size ? head : await resultBlob(file, { signal });
    if (!active()) return;
    if (renderer.kind === 'pdf') {
      caption.textContent = 'Loading PDF…';
      const preview = createPdfPreview(blob, content, { active, onStatus: text => { if (active()) caption.textContent = text; } });
      disposePreview = preview.destroy;
      await preview.ready;
    } else {
      state.previewURL = URL.createObjectURL(blob.slice(0, blob.size, renderer.type));
      const node = element(renderer.kind === 'image' ? 'img' : 'video');
      disposePreview = () => {
        node.onload = node.onerror = node.onloadedmetadata = node.ondurationchange = null;
        node.removeAttribute('src');
        if (renderer.kind === 'video') node.load();
      };
      node.onerror = () => failPreview('Your browser could not display this file. It may be damaged or use an unsupported format.');
      if (renderer.kind === 'image') { node.alt = basename(file.path); node.onload = () => { if (active()) caption.textContent = `${renderer.type} · ${formatSize(blob.size)}`; }; }
      else {
        node.controls = true; node.playsInline = true; node.preload = 'metadata';
        const updateMetadata = () => {
          if (!active()) return;
          const duration = formatVideoDuration(node.duration);
          caption.textContent = [renderer.type, formatSize(blob.size), duration].filter(Boolean).join(' · ');
          if (!inline || !duration) return;
          showResultDuration(file, duration);
        };
        node.onloadedmetadata = node.ondurationchange = updateMetadata;
      }
      caption.textContent = 'Loading preview…'; node.src = state.previewURL; content.append(node);
    }
  } catch (error) { failPreview(`This file could not be previewed${error.message ? `: ${error.message}` : '.'}`); }
}
function clearWorkspace() {
  stopResultThumbnails?.();
  stopResultThumbnails = undefined;
  setResultView('list');
  setResultSearchOpen(false, false);
  durationProbe?.controller.abort();
  storageRetryFiles.clear();
  encryptedSessionGeneration++;
  const oldSession = encryptedSessionPromise; encryptedSessionPromise = null;
  void oldSession?.then(session => session?.clear()).catch(() => {});
  clearTooltip.hide(); closePreview(); zipDownloadController?.abort(); providerController?.abort(); providerController = null; drive.clear(); dropbox.clear(); onedrive.clear(); worker?.terminate();
  for (const { reject } of pending.values()) reject(new DOMException('Workspace cleared.', 'AbortError'));
  pending.clear(); state.plain = []; state.encrypted = []; state.groups = []; state.plainSelection.clear(); state.resultsSelection.clear(); state.anchors = {}; state.activeTab = 'encrypt'; state.resultsQuery = ''; $('results-search').value = ''; state.failures = []; receipts.clear();
  state.busy = false; state.cancelled = true; $('operation').hidden = true; clearNotification();
  for (const id of ['encrypt-password', 'confirm-password', 'unlock-password']) { $(id).value = ''; $(id).setCustomValidity(''); }
}
function startWorker() {
  worker = new Worker(new URL('./crypto-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    const task = pending.get(data.request); if (!task) return;
    if (data.progress) { task.onProgress?.(data.progress); return; }
    pending.delete(data.request);
    if (data.error) task.reject(Object.assign(new Error(data.error.message), { code: data.error.code })); else task.resolve(data.result);
  };
  worker.onerror = () => {
    for (const task of pending.values()) task.reject(new Error('The encryption worker stopped. Please reload the application.'));
    pending.clear(); $('unsupported').hidden = false; $('workspace').hidden = true;
  };
}

const supported = window.isSecureContext && window.crypto?.subtle && window.crypto.randomUUID && window.Worker && window.Blob &&
  window.TextEncoder && window.TextDecoder && typeof ''.isWellFormed === 'function' && typeof HTMLDialogElement !== 'undefined';
if (!supported) { $('unsupported').hidden = false; $('workspace').hidden = true; }
else {
  try { startWorker(); } catch { $('unsupported').hidden = false; $('workspace').hidden = true; }
  initResultToolbar();
  render();
  void encryptedDirectory().catch(() => {});
  $('confirm-password').oninput = () => $('confirm-password').setCustomValidity('');
  $('encrypt-password').oninput = () => $('confirm-password').setCustomValidity('');
  $('file-input').onchange = event => { intake(event.target.files); event.target.value = ''; };
  $('drop-zone').onclick = () => { if (!state.busy) $('file-input').click(); };
  $('drop-zone').ondragover = event => { event.preventDefault(); if (!state.busy) $('drop-zone').classList.add('dragging'); };
  $('drop-zone').ondragleave = () => $('drop-zone').classList.remove('dragging');
  $('drop-zone').ondrop = event => { event.preventDefault(); $('drop-zone').classList.remove('dragging'); intake(event.dataTransfer.files); };
  document.addEventListener('dragover', event => event.preventDefault()); document.addEventListener('drop', event => event.preventDefault());
  $('add-files').onclick = () => $('file-input').click();
  $('results-search').oninput = event => {
    state.resultsQuery = event.target.value;
    const visible = new Set(allKeys('results'));
    for (const key of state.resultsSelection) if (!visible.has(key)) state.resultsSelection.delete(key);
    if (previewFileId && !visible.has(previewFileId)) closePreview();
    renderPlain('results'); updateControls();
  };
  $('clear-results-search').onclick = () => { $('results-search').value = ''; $('results-search').dispatchEvent(new Event('input')); $('results-search').focus(); };
  $('results-search').onkeydown = event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    setResultSearchOpen(false);
  };
  $('clear-failures').onclick = () => { state.failures = []; renderFailures(); };
  $('download-selected').onclick = () => {
    const selected = filesFor('results').filter(file => state.resultsSelection.has(file.id));
    if (!selected.length || state.busy) return;
    void downloadResults(selected);
  };
  $('results-select-all').onchange = event => selectAll('results', event.target.checked);
  for (const name of ['encrypt', 'decrypt']) {
    $(`${name}-tab`).onclick = () => setActiveTab(name);
    $(`${name}-tab`).onkeydown = event => {
      if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        event.preventDefault(); const next = event.key === 'Home' ? 'encrypt' : event.key === 'End' ? 'decrypt' : name === 'encrypt' ? 'decrypt' : 'encrypt'; setActiveTab(next, true);
      }
    };
  }
  $('import-drive').onclick = importDrive;
  $('import-dropbox').onclick = importDropbox;
  $('import-onedrive').onclick = () => importProvider(onedrive, 'OneDrive', 'OneDrive');
  $('disconnect-drive').onclick = () => { drive.clear(); updateControls(); message('Google Drive disconnected from this tab.'); };
  $('plain-select-all').onchange = event => selectAll('plain', event.target.checked);
  $('encrypt-form').onsubmit = encryptSelected; $('unlock-form').onsubmit = decryptVaults;
  $('change-password').onclick = async () => {
    const moving = filesFor('results').filter(file => state.resultsSelection.has(file.id));
    if (!moving.length || state.busy) return;
    if (durationProbe && moving.includes(durationProbe.file)) durationProbe.controller.abort();
    closePreview(); state.plainSelection.clear();
    for (const file of moving) {
      file.location = 'encrypt'; state.plainSelection.add(file.id); state.resultsSelection.delete(file.id);
    }
    setActiveTab('encrypt'); render();
    message('Choose a new password for these decrypted files. Save the new outputs, then delete old encrypted copies yourself.');
    $('encrypt-password').focus();
  };
  $('cancel-button').onclick = () => { state.cancelled = true; zipDownloadController?.abort(); providerController?.abort(); if (state.request) worker.postMessage({ action: 'cancel', payload: { request: state.request } }); };
  $('clear-button').onclick = () => {
    if (!confirm('Clear all files, unlocked names, and encrypted outputs from this tab? Download anything you want to keep first.')) return;
    clearWorkspace(); startWorker(); render(); message('Workspace cleared. Your source files and saved downloads are untouched.');
  };
  for (const button of document.querySelectorAll('.password-toggle')) button.onclick = () => { const input = $(button.dataset.for); const show = input.type === 'password'; input.type = show ? 'text' : 'password'; button.textContent = show ? 'Hide' : 'Show'; button.setAttribute('aria-label', `${show ? 'Hide' : 'Show'} ${button.dataset.for.startsWith('encrypt') ? 'encryption' : 'decryption'} password`); };
  window.addEventListener('pagehide', () => { clearWorkspace(); $('about-dialog').close(); render(); });
  window.addEventListener('pageshow', event => { if (event.persisted) { clearWorkspace(); startWorker(); render(); } });
}
$('close-preview').onclick = closePreview;
$('close-inline-preview').onclick = closePreview;
$('preview-dialog').addEventListener('cancel', event => { event.preventDefault(); closePreview(); });
$('about-button').onclick = () => $('about-dialog').showModal(); $('close-about').onclick = () => $('about-dialog').close();
