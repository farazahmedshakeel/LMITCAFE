/* Keeps the owner's studio work in the account as well as in this browser.

   The sheet, the heritage studio, the saved templates and the pictures all live
   in browser storage first, so the studio keeps working with no connection.
   This file copies the same pages to the owner's account after every change and
   reads them back on a browser that has nothing stored, so a cleared browser or
   a new device still finds the work. Reading and writing needs the owner's
   session; anything else leaves the studio exactly as it was. */

(() => {
  const API = "/api/admin/studio";

  /* Browser key → the name the account files it under. */
  const SLOTS = {
    sheet: { key: "lmit-sheet-v1", kind: "sheet", name: "Menu sheet" },
    heritage: { key: "lmit-heritage-v1", kind: "heritage", name: "Heritage design" },
    saved: { key: "lmit-sheet-designs-v1", kind: "saved", name: "Saved templates" },
    templates: { key: "lmit-sheet-heritage-v1", kind: "templates", name: "Heritage designs" },
  };
  const slotOf = (key) => {
    const hit = Object.keys(SLOTS).find((slot) => SLOTS[slot].key === key);
    return hit || null;
  };

  let csrf = "";
  let reachable = null; // null = unknown, true = the account answers, false = lookups are off
  let fileList = [];
  let restored = [];
  let lastError = "";
  const sent = new Map(); // slot → the copy already in the account
  const timers = new Map();

  function readLocal(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  function writeLocal(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  async function request(method, url, body, retried = false) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET") headers["X-CSRF-Token"] = csrf;
    const res = await fetch(url, {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 403 && method !== "GET" && !retried) {
      const me = await fetch("/api/admin/me", { credentials: "same-origin" });
      if (me.ok) {
        const data = await me.json().catch(() => ({}));
        if (data.csrf) csrf = data.csrf;
        return request(method, url, body, true);
      }
    }
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      const error = new Error(data.message || `The account answered ${res.status}.`);
      error.status = res.status;
      throw error;
    }
    return data;
  }

  /* A page that only exists in the account comes back here. Anything this
     browser already holds wins, so a design being edited is never replaced by
     an older copy from the account. */
  function empty(value) {
    if (value == null) return true;
    const text = String(value).trim();
    if (!text || text === "null" || text === "[]" || text === "{}") return true;
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed) && !parsed.length) return true;
      if (parsed && typeof parsed === "object" && !Object.keys(parsed).length) return true;
    } catch {
      /* plain text, not JSON: the value counts as real */
    }
    return false;
  }

  let lastTry = 0;

  async function init() {
    lastTry = Date.now();
    reachable = false;
    let docs = [];
    let files = [];
    try {
      const me = await fetch("/api/admin/me", { credentials: "same-origin" });
      if (!me.ok) return { ok: false, docs: [], files: [] };
      const who = await me.json().catch(() => ({}));
      csrf = who.csrf || "";
      const data = await request("GET", API);
      reachable = true;
      docs = Array.isArray(data.docs) ? data.docs : [];
      files = Array.isArray(data.files) ? data.files : [];
      fileList = files;
    } catch (e) {
      lastError = e.message || "";
      return { ok: false, docs: [], files: [] };
    }

    docs.forEach((doc) => {
      const slot = doc.slot;
      const known = SLOTS[slot];
      if (!known || typeof doc.body !== "string") return;
      sent.set(slot, doc.body);
      if (!empty(readLocal(known.key))) return;
      if (writeLocal(known.key, doc.body)) restored.push(known.name);
    });
    return { ok: true, docs, files, restored };
  }

  const ready = init();

  /* A page saved while the connection was down is written as soon as the
     account answers again; the attempt is rate limited so a studio left open
     offline does not keep knocking. */
  async function ensure() {
    if (reachable) return true;
    if (Date.now() - lastTry < 15000) return false;
    return Boolean((await init()).ok);
  }

  /* Copy one page to the account. Repeated calls in the same second collapse
     into one write, and nothing is sent when the account already holds it. */
  function keep(key, value, options = {}) {
    const slot = slotOf(key);
    if (!slot || typeof value !== "string" || !value) return;
    if (sent.get(slot) === value) return;
    const wait = options.now ? 0 : 1500;
    clearTimeout(timers.get(slot));
    timers.set(
      slot,
      setTimeout(async () => {
        timers.delete(slot);
        try {
          await ready;
          if (!(await ensure())) return;
          await request("PUT", `${API}/docs/${slot}`, {
            kind: SLOTS[slot].kind,
            name: SLOTS[slot].name,
            body: value,
          });
          sent.set(slot, value);
          lastError = "";
        } catch (e) {
          lastError = e.message || "";
        }
      }, wait)
    );
  }

  /* Leaving the page: write whatever is still waiting, in one go. */
  function flush() {
    const pending = [...timers.keys()];
    timers.forEach((timer) => clearTimeout(timer));
    timers.clear();
    if (!reachable) return;
    pending.forEach((slot) => {
      const value = readLocal(SLOTS[slot].key);
      if (!value || sent.get(slot) === value || value.length > 500_000) return;
      try {
        fetch(`${API}/docs/${slot}`, {
          method: "PUT",
          keepalive: true,
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify({ kind: SLOTS[slot].kind, name: SLOTS[slot].name, body: value }),
        }).catch(() => {});
        sent.set(slot, value);
      } catch {
        /* the next visit writes it */
      }
    });
  }

  /* Pictures: the data URL goes to the account under the same id the browser
     uses, so a design that points at a picture still finds it after a restore. */
  async function keepPicture(upload) {
    if (!upload || !upload.id || typeof upload.src !== "string" || !upload.src) return;
    if (!/^[a-z0-9_-]{1,80}$/i.test(String(upload.id))) return;
    if (upload.src.length > 1_400_000) return; // too large for one record; the browser copy still works
    try {
      await ready;
      if (!(await ensure())) return;
      await request("PUT", `${API}/files/${encodeURIComponent(upload.id)}`, {
        name: String(upload.name || "Picture").slice(0, 120),
        body: upload.src,
      });
      lastError = "";
      return true;
    } catch (e) {
      lastError = e.message || "";
      return false;
    }
  }

  async function dropPicture(id) {
    if (!id) return;
    try {
      await ready;
      if (!reachable) return;
      await request("DELETE", `${API}/files/${encodeURIComponent(id)}`);
    } catch (e) {
      lastError = e.message || "";
    }
  }

  async function picture(id) {
    await ready;
    if (!reachable || !id) return null;
    try {
      const data = await request("GET", `${API}/files/${encodeURIComponent(id)}`);
      return data.file && typeof data.file.body === "string" ? data.file : null;
    } catch (e) {
      lastError = e.message || "";
      return null;
    }
  }

  window.LMITCloud = {
    SLOT_KEYS: Object.fromEntries(Object.entries(SLOTS).map(([slot, v]) => [slot, v.key])),
    ready,
    keep,
    flush,
    keepPicture,
    dropPicture,
    picture,
    pictures: () => fileList.slice(),
    restored: () => restored.slice(),
    state: () => ({ reachable, restored: restored.slice(), error: lastError }),
  };
})();
