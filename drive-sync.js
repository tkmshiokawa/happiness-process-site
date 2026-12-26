/* Records live in the signed-in owner's private Drive appDataFolder. Each upload
   is immutable, so a disconnected phone cannot replace a newer desktop file. */
(function () {
  'use strict';

  const scope = 'https://www.googleapis.com/auth/drive.appdata';
  const fileName = 'kofuku-journal-v1.json';
  const queuePrefix = 'kofuku-drive-outbox/v1/';
  const api = 'https://www.googleapis.com/drive/v3/files';
  const clientId = '966595892246-k417psbbgkos9hmidcet3djnvthemogq.apps.googleusercontent.com';
  const habit = '(di|ex|biz|en|go|th|in|so)';
  const date = '[0-9]{4}-[0-9]{2}-[0-9]{2}';
  const floor = new RegExp('^(cfg/|weeklyFloor/' + date + '/)' + habit + '$');
  const check = new RegExp('^day/' + date + '/' + habit + '$');
  const rating = new RegExp('^day/' + date + '/(flow|joy)$');
  const note = new RegExp('^day/' + date + '/(flowNote|joyNote)$');
  const review = new RegExp('^(week/' + date + '|month/[0-9]{4}-[0-9]{2})/q[123]$');

  function allowed(key, value) {
    if (floor.test(key)) return Number.isInteger(value) && value >= 0 && value <= 7;
    if (check.test(key)) return typeof value === 'boolean';
    if (rating.test(key)) return value === null || (Number.isInteger(value) && value >= 0 && value <= 3);
    if (note.test(key)) return typeof value === 'string' && value.length <= 200;
    if (review.test(key)) return typeof value === 'string' && value.length <= (key.startsWith('month/') ? 1500 : 1000);
    return false;
  }

  function newest(map, events) {
    for (const e of events) {
      if (!e || !allowed(e.key, e.value) || !Number.isSafeInteger(e.at) || e.at < 0 || typeof e.id !== 'string') {
        throw new Error('記録の形式を確認できませんでした。');
      }
      const old = map.get(e.key);
      if (!old || e.at > old.at || (e.at === old.at && e.id > old.id)) map.set(e.key, e);
    }
    return map;
  }

  // Cached immutable batches reduce downloads. The Drive file list remains authoritative.
  let dbPromise;
  async function cache() {
    if (!dbPromise) dbPromise = new Promise(resolve => {
      try {
        const req = indexedDB.open('kofuku-drive-cache-v1', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('batches');
        req.onsuccess = () => resolve(req.result);
        req.onerror = req.onblocked = () => resolve(null);
      } catch (_) { resolve(null); }
    });
    return dbPromise;
  }
  async function cached(id, events) {
    const db = await cache();
    if (!db) return;
    return new Promise(resolve => {
      try {
        const store = db.transaction('batches', events ? 'readwrite' : 'readonly').objectStore('batches');
        const req = events ? store.put(events, id) : store.get(id);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve();
      } catch (_) { resolve(); }
    });
  }

  function create(hooks) {
    const service = window.KofukuService?.create();
    let managed = false, floorsIndexed = false;
    let habitNames;
    const fields = new Map();
    const loaded = new Set();
    const memoryQueue = new Map();
    let token = '', expires = 0, clock = 0, ready = false;
    let timer, syncing = false, again = false, needsRead = false;

    function queueEntries() {
      const entries = new Map(memoryQueue);
      let storage;
      try { storage = window.localStorage; } catch (_) { return entries; }
      for (const key of Object.keys(storage)) {
        if (key.startsWith(queuePrefix)) entries.set(key, JSON.parse(storage.getItem(key)));
      }
      return entries;
    }
    function merge(events) {
      newest(fields, events);
      for (const e of events) clock = Math.max(clock, e.at);
    }
    function submit(values, importing) {
      const stamp = crypto.randomUUID();
      const at = importing ? 0 : Math.max(Date.now(), clock + 1);
      const events = [];
      for (const [key, value] of Object.entries(values)) {
        if (!allowed(key, value)) throw new Error('保存できない入力項目です。');
        if (importing && fields.has(key)) continue;
        if (fields.get(key)?.value !== value) events.push({key, value, at, id: stamp});
      }
      if (!events.length) return 0;
      const key = queuePrefix + stamp;
      memoryQueue.set(key, events);
      try {
        localStorage.setItem(key, JSON.stringify(events));
        memoryQueue.delete(key);
        hooks.status('saving', 'Google Driveに保存中');
      } catch (_) {
        hooks.status('error', '端末に仮保存できません。このページを開いたまま同期してください。');
      }
      merge(events);
      schedule(false, 900);
      return events.length;
    }

    function schedule(read, delay) {
      needsRead = needsRead || read;
      clearTimeout(timer);
      timer = setTimeout(sync, delay);
    }
    async function request(url, options = {}) {
      if (managed) {
        const target = new URL(url);
        const id = target.pathname.slice('/drive/v3/files'.length);
        const page = target.searchParams.get('pageToken');
        return service.call('/files' + id + (page ? '?pageToken=' + encodeURIComponent(page) : ''));
      }
      const res = await fetch(url, { ...options, credentials: 'omit', cache: 'no-store',
        headers: { ...options.headers, Authorization: 'Bearer ' + token } });
      if (res.status === 403) throw new Error('このアカウントのアプリ用データへのアクセスを確認してください。');
      if (res.status === 401) { token = ''; throw new Error('Googleへの再接続が必要です。'); }
      if (!res.ok) throw new Error('Google Driveに接続できませんでした（' + res.status + '）。');
      return res.json();
    }
    async function readRemote() {
      let next = '';
      const cold = loaded.size === 0;
      do {
        const params = new URLSearchParams({spaces:'appDataFolder', q:"trashed = false and name = '" + fileName + "'",
          fields:'nextPageToken,files(id)', orderBy:'createdTime desc', pageSize:'1000'});
        if (next) params.set('pageToken', next);
        const page = await request(api + '?' + params);
        if (managed && page.habitNames) habitNames = page.habitNames;
        const fresh = page.files.filter(file => !loaded.has(file.id));
        for (let i = 0; i < fresh.length; i += 8) {
          await Promise.all(fresh.slice(i, i + 8).map(async file => {
            const verifyNewest = cold && !next && file.id === page.files[0].id;
            let events = verifyNewest ? undefined : await cached(file.id);
            if (!events) {
              const body = await request(api + '/' + encodeURIComponent(file.id) + '?alt=media');
              if (body.version !== 1 || !Array.isArray(body.events)) throw new Error('記録を読み込めませんでした。');
              events = body.events;
              merge(events);
              await cached(file.id, events);
            } else merge(events);
            loaded.add(file.id);
          }));
        }
        next = page.nextPageToken;
      } while (next);
    }
    async function writeRemote(events) {
      if (managed) {
        const file = await service.call('/files', {events});
        await cached(file.id, events);
        loaded.add(file.id);
        return;
      }
      const boundary = 'kofuku_' + crypto.randomUUID();
      const metadata = {name: fileName, mimeType: 'application/json', parents: ['appDataFolder']};
      const parts = [JSON.stringify(metadata), JSON.stringify({version: 1, events})];
      const body = parts.map(part => '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + part + '\r\n').join('') + '--' + boundary + '--';
      const file = await request('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
        {method:'POST', headers:{'Content-Type':'multipart/related; boundary=' + boundary}, body});
      await cached(file.id, events);
      loaded.add(file.id);
    }
    async function sync() {
      if (syncing) { again = true; return; }
      if (!token || Date.now() >= expires) {
        hooks.status('offline', 'Googleに接続すると記録を同期できます。');
        return;
      }
      syncing = true;
      try {
        const read = needsRead || !ready;
        needsRead = false;
        if (read) await readRemote();
        if (managed && read && !floorsIndexed) {
          const floors = Array.from(fields.values()).filter(e => /^(cfg|weeklyFloor)\//.test(e.key));
          for (let i=0;i<floors.length;i+=200) await service.call('/floor-index',{events:floors.slice(i,i+200)});
          floorsIndexed = true;
          service.pairing(true);
        }
        const entries = queueEntries();
        const outgoing = new Map();
        for (const events of entries.values()) newest(outgoing, events);
        const batch = Array.from(outgoing.values());
        merge(batch);
        if (!ready || read || batch.length) hooks.view(fields, habitNames);
        ready = true;
        if (batch.length) {
          await writeRemote(batch);
          for (const key of entries.keys()) {
            if (!memoryQueue.has(key)) localStorage.removeItem(key);
            memoryQueue.delete(key);
          }
        }
        if (queueEntries().size) again = true;
        if (managed && (batch.length || read)) await cached('owner-view-v2', Array.from(fields.values()));
        if (!again) hooks.status('saved', 'Google Driveに保存済み');
      } catch (e) {
        needsRead = true;
        if (managed && !service.active()) { token = ''; expires = 0; }
        hooks.status(token ? 'error' : 'offline', e.message + (memoryQueue.size ? ' このページを開いたまま再接続してください。' : ' 未送信の変更はこの端末で保持します。'));
      } finally {
        syncing = false;
        if (again) { again = false; schedule(needsRead, 50); }
      }
    }
    const stateKey = 'kofuku-drive-oauth-state';
    function connect() {
      if (service) {
        service.connect().catch(err => {
          if (err.status === 503 && !managed) { connectLegacy(); return; }
          hooks.status('error', err.message || 'Googleへの接続を開始できませんでした。');
        });
        return;
      }
      connectLegacy();
    }
    function connectLegacy() {
      const state = crypto.randomUUID();
      try { sessionStorage.setItem(stateKey, state); }
      catch (_) { hooks.status('error', 'Googleへの接続には、このブラウザのサイトデータを有効にしてください。'); return; }
      const form = document.createElement('form');
      form.method = 'GET';
      form.action = 'https://accounts.google.com/o/oauth2/v2/auth';
      const params = {client_id: clientId, scope, state, response_type: 'token',
        redirect_uri: 'https://tkmshiokawa.github.io/happiness-process-site/', prompt: 'select_account',
        include_granted_scopes: 'false'};
      for (const [name, value] of Object.entries(params)) {
        const input = document.createElement('input');
        input.type = 'hidden'; input.name = name; input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
      form.remove();
    }
    function finishSignIn() {
      const fragment = new URLSearchParams(location.hash.slice(1));
      if (!service || fragment.has('access_token') || fragment.has('error')) { finishLegacy(); return; }
      service.resume().then(async active => {
        service.pairing();
        if (!active) return;
        managed = true; token = 'managed'; expires = Infinity;
        hooks.connecting();
        const previous = await cached('owner-view-v2');
        if (previous) {
          merge(previous);
          for (const events of queueEntries().values()) merge(events);
          ready = true;
          hooks.view(fields, habitNames);
        }
        service.subscribe(() => schedule(true, 80));
        schedule(true, 0);
      }).catch(err => hooks.status('offline', err.message || 'Googleに接続し直してください。'));
    }
    function finishLegacy() {
      const result = new URLSearchParams(location.hash.slice(1));
      if (!result.has('access_token') && !result.has('error')) return;
      history.replaceState(null, '', location.pathname + location.search);
      let expected;
      try { expected = sessionStorage.getItem(stateKey); sessionStorage.removeItem(stateKey); } catch (_) {}
      const lifetime = Number(result.get('expires_in'));
      if (!expected || result.get('state') !== expected || result.has('error') ||
          !result.get('access_token') || !Number.isFinite(lifetime) || lifetime <= 30 ||
          !(result.get('scope') || '').split(' ').includes(scope)) {
        hooks.status('offline', 'Googleへの接続を完了できませんでした。「Googleで記録を開く」から再接続してください。'); return;
      }
      token = result.get('access_token');
      expires = Date.now() + (lifetime - 30) * 1000;
      hooks.connecting();
      schedule(true, 0);
    }
    function refresh() {
      if (token) schedule(true, 0);
      else connect();
    }
    document.addEventListener('visibilitychange', () => {
      if (token && !document.hidden) schedule(true, 100);
    });
    window.addEventListener('online', () => { if (token) schedule(true, 0); });
    setInterval(() => { if (token && !document.hidden && Date.now() < expires) schedule(true, 100); }, 60000);
    return {submit, connect, refresh, finishSignIn, linked: () => ready, authenticated: () => !!token && Date.now() < expires};
  }
  window.KofukuDrive = {create};
})();
