import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import { DocxCollaborationSession, collaborationModule } from '@arbidocs/coedit';
import { materializeBytes } from '@arbidocs/coedit/encoding';

const origin = Symbol('server');
const colors = ['#3366cc', '#9d4caa', '#17836c', '#b05b24', '#8d579d', '#426a98'];
function localOutbox() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('gitpolar-office-outbox', 1);
    open.onupgradeneeded = () =>
      open.result.createObjectStore('edits', { keyPath: 'id' }).createIndex('room', 'room');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
}
function transaction(db, mode, request) {
  if (!db) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('edits', mode),
      result = request(tx.objectStore('edits'));
    tx.oncomplete = () => resolve(result?.result);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
function decode(str) {
  return Uint8Array.from(atob(str), (ch) => ch.charCodeAt(0));
}

export async function joinRoom(options) {
  const { repoUrl, branch, path, user, get, changed } = options;
  const address = (route, extra = {}) =>
    repoUrl + '/office/' + route + '?' + new URLSearchParams({ branch, path, ...extra });
  const response = await get(address('room'));
  const read = (key) => response.headers.get('X-Office-' + key);
  const id = read('id'),
    doc = new Y.Doc(),
    awareness = new Awareness(doc);
  const state = {
    writable: read('write') === '1',
    diverged: read('diverged') === '1',
    version: Number(read('version')),
    committed: Number(read('committed')),
    base: read('base'),
    members: [],
    pending: false,
    connected: true,
    error: '',
  };
  const roomKey = JSON.stringify([id, String(user.id)]);
  const store = await localOutbox().catch(() => null);
  const queued = (await transaction(store, 'readonly', (s) => s.index('room').getAll(roomKey))) || [];
  // These edits may belong to an earlier connection opened by the same signed-in account.
  const pending = new Map(queued.map((r) => [r.id, r]));
  const deferredDisk = new Set();
  let timer,
    pollTimer,
    writing,
    stopped = false,
    enabled = false,
    counter = 0,
    hasLocalInput = false,
    received = state.version;
  Y.applyUpdate(doc, new Uint8Array(await response.arrayBuffer()), origin);
  for (const edit of queued) Y.applyUpdate(doc, edit.bytes, origin);
  const me = {
    actorId: String(user.id),
    name: user.name || user.username,
    color: colors[Number(user.id) % colors.length],
  };
  const session = new DocxCollaborationSession({
    doc,
    awareness,
    documentId: id,
    identity: me,
    offlineEditing: true,
  });
  session.markReady();
  const source = materializeBytes(doc);
  const notify = () => {
    state.pending = pending.size > 0 || hasLocalInput;
    if (enabled) changed({ ...state });
  };
  session.subscribeStatus((status, code, detail) => {
    if (status === 'error') {
      state.error = '协作暂停 · ' + (detail || code);
      state.writable = false;
      stopped = true;
      notify();
    }
  });
  // Only server-authenticated members supply names. Numeric awareness ids remain local to this tab.
  const otherIds = new Map();
  let nextId = doc.clientID === 1 ? 2 : 1,
    clock = 0;
  function peers(members) {
    const seen = new Set(),
      encoder = encoding.createEncoder();
    const list = members.filter((m) => m.key !== me.actorId + ':' + doc.clientID);
    encoding.writeVarUint(encoder, list.length);
    for (const member of list) {
      if (!otherIds.has(member.key)) {
        if (nextId === doc.clientID) nextId++;
        otherIds.set(member.key, nextId++);
      }
      const client = otherIds.get(member.key);
      seen.add(member.key);
      encoding.writeVarUint(encoder, client);
      encoding.writeVarUint(encoder, ++clock);
      encoding.writeVarString(encoder, JSON.stringify({ user: member.user, selection: member.selection }));
    }
    if (list.length) applyAwarenessUpdate(awareness, encoding.toUint8Array(encoder), origin);
    for (const [key, client] of otherIds)
      if (!seen.has(key)) {
        removeAwarenessStates(awareness, [client], origin);
        otherIds.delete(key);
      }
    state.members = [...new Map([{ user: me }, ...members].map((m) => [m.user.actorId, m.user])).values()];
  }
  function failure(e) {
    state.connected = false;
    if ([401, 403, 409, 413, 422].includes(e.status)) {
      stopped = true;
      state.writable = false;
      state.error = e.message;
    }
    session.markDisconnected();
    notify();
  }
  async function send() {
    clearTimeout(timer);
    if (writing) {
      await writing;
      if (pending.size) return send();
      return;
    }
    if (!pending.size) return;
    if (stopped) throw Error(state.error || '协作已暂停。');
    const batch = [...pending.values()];
    writing = (async () => {
      await Promise.all([...deferredDisk]);
      const bytes = Y.mergeUpdates(batch.map((r) => r.bytes));
      const result = await (
        await get(address('changes', { room: id }), {
          method: 'PUT',
          body: bytes,
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      ).json();
      await transaction(store, 'readwrite', (s) => {
        for (const r of batch) s.delete(r.id);
      }).catch(() => {});
      for (const r of batch) pending.delete(r.id);
      state.version = Math.max(state.version, result.version);
      state.connected = true;
      session.markReconnected();
      notify();
    })();
    try {
      await writing;
    } catch (e) {
      failure(e);
      throw e;
    } finally {
      writing = null;
    }
  }
  function pushSoon() {
    clearTimeout(timer);
    timer = setTimeout(() => send().catch(() => {}), 180);
  }
  doc.on('update', (bytes, from) => {
    if (from === origin || !state.writable) return;
    const r = { room: roomKey, id: doc.clientID + '-' + Date.now() + '-' + ++counter, bytes };
    pending.set(r.id, r);
    hasLocalInput = false;
    const disk = transaction(store, 'readwrite', (s) => s.put(r)).catch(() => {});
    deferredDisk.add(disk);
    disk.finally(() => deferredDisk.delete(disk));
    notify();
    pushSoon();
  });
  async function poll() {
    if (stopped) return;
    const selection = awareness.getLocalState()?.selection;
    try {
      const data = await (
        await get(
          address('changes', {
            room: id,
            since: received,
            peer: doc.clientID,
            ...(selection ? { selection: JSON.stringify(selection) } : {}),
          }),
        )
      ).json();
      if (data.update) {
        session.beforeRemote();
        Y.applyUpdate(doc, decode(data.update), origin);
      }
      received = data.version;
      state.version = Math.max(state.version, received);
      if (data.committed >= state.committed) {
        state.base = data.base;
        state.committed = data.committed;
      }
      if (!data.writable && state.writable) {
        state.writable = false;
        state.error = '写入权限已变更，请下载草稿后重新打开。';
        stopped = true;
      }
      if (!stopped) {
        state.connected = true;
        session.markReconnected();
      }
      peers(data.members);
      notify();
      if (pending.size && state.writable && !stopped) await send();
    } catch (e) {
      failure(e);
    }
    if (!stopped) pollTimer = setTimeout(poll, state.connected ? (document.hidden ? 3200 : 750) : 2000);
  }
  function flushInput() {
    session.beforeRemote();
    session.flushPendingJournals();
    hasLocalInput = false;
    notify();
  }
  return {
    document: source,
    modules: [collaborationModule({ session })],
    state,
    start() {
      if (!session.attached) throw Error('编辑器未连接协作文档，请刷新。');
      enabled = true;
      notify();
      poll();
    },
    input() {
      if (!enabled || !state.writable) return;
      hasLocalInput = true;
      notify();
      queueMicrotask(() => {
        session.flushPendingJournals();
        hasLocalInput = false;
        notify();
      });
    },
    async flush() {
      flushInput();
      await send();
    },
    async commit(message) {
      flushInput();
      await send();
      const result = await (
        await get(address('checkpoint', { room: id, message }), { method: 'POST' })
      ).json();
      state.base = result.oid;
      state.committed = result.version;
      notify();
      return result;
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(pollTimer);
      session.destroy();
      awareness.destroy();
      doc.destroy();
      store?.close();
    },
  };
}
