(function (root) {
  "use strict";
  function createClient(environment = root) {
    let csrfToken = null;
    const native = () => Boolean(environment.__TAURI__?.core?.invoke);
    const http = () => ["http:", "https:"].includes(environment.location?.protocol);
    const invoke = (command, args) => environment.__TAURI__.core.invoke(command, args);

    async function request(path, {method = "GET", body} = {}) {
      if (method === "POST" && !csrfToken) await status();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const headers = {"X-GasReport-Request": "1"};
        if (method === "POST") Object.assign(headers, {"Content-Type": "application/json", "X-GasReport-CSRF": csrfToken});
        const response = await environment.fetch(path, {method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal, cache: "no-store"});
        if (!response.ok) {
          const result = await response.json().catch(() => ({}));
          const error = new Error(result.error || `请求失败（${response.status}）`);
          error.conflict = response.status === 409 && result.conflict === true;
          error.rejected = true;
          throw error;
        }
        return response;
      } finally { clearTimeout(timeout); }
    }

    async function status() {
      if (native()) return invoke("get_app_status");
      if (!http()) return null;
      const result = await (await request("/api/status")).json();
      if (!result.ok || typeof result.csrfToken !== "string") throw new Error("本地服务版本不兼容，请重新启动本地服务");
      csrfToken = result.csrfToken;
      return result;
    }

    async function browserSnapshot(data, expectedRevision) {
      if (!environment.indexedDB) throw new Error("当前环境无法保存数据，请使用桌面应用或本地服务");
      const database = await new Promise((resolve, reject) => {
        const open = environment.indexedDB.open("gasreport-private-data", 1);
        open.onupgradeneeded = () => open.result.createObjectStore("snapshots");
        let blocked = false;
        open.onblocked = () => { blocked = true; reject(new Error("本地数据库被旧页面占用，请关闭其他页面后重试")); };
        open.onsuccess = () => { if (blocked) open.result.close(); else resolve(open.result); };
        open.onerror = () => reject(open.error);
      });
      database.onversionchange = () => database.close();
      try {
        return await new Promise((resolve, reject) => {
          const transaction = database.transaction("snapshots", "readwrite");
          const store = transaction.objectStore("snapshots"), read = store.get("current");
          let result, failure;
          const valid = snapshot => {
            if (!snapshot || snapshot.storageVersion !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || snapshot.data === undefined) return false;
            try {
              if (snapshot.data !== null) root.GasDataContract.validate(snapshot.data, {allowLegacy: true});
              return true;
            } catch (_) { return false; }
          };
          const accept = snapshot => {
            try {
              if (data && snapshot.revision !== expectedRevision) {
                failure = Object.assign(new Error("本地数据已被其他页面更新，请重新加载后再操作"), {conflict: true});
                transaction.abort(); return;
              }
              if (data) {
                if (snapshot.data) store.put(snapshot, "backup");
                const next = {storageVersion: 1, revision: snapshot.revision + 1, data};
                if (new TextEncoder().encode(JSON.stringify(next)).length > 64 * 1024 * 1024) throw new Error("解析数据超过 64 MB，未保存");
                store.put(next, "current");
                result = {ok: true, revision: next.revision};
              } else result = snapshot;
            } catch (error) { failure = error; transaction.abort(); }
          };
          read.onsuccess = () => {
            const snapshot = read.result;
            if (valid(snapshot)) { accept(snapshot); return; }
            const backup = store.get("backup");
            backup.onsuccess = () => {
              const restored = valid(backup.result) ? backup.result : null;
              if (snapshot === undefined && !restored) { accept({storageVersion: 1, revision: 0, data: null}); return; }
              if (data) {
                failure = Object.assign(new Error("本地缓存已变化，请重新加载后恢复或导入"), {conflict: true});
                transaction.abort(); return;
              }
              const revision = Math.max(Date.now(), (restored?.revision || 0) + 1);
              if (snapshot !== undefined) store.put(snapshot, `corrupt-${revision}`);
              const recovered = {storageVersion: 1, revision, data: restored?.data || null,
                warning: restored?.data ? "缓存损坏，已恢复上一份备份，请核对最新日期。" : "缓存损坏，已保留原记录，请重新导入。"};
              store.put(recovered, "current");
              accept(recovered);
            };
          };
          transaction.oncomplete = () => resolve(result);
          transaction.onabort = transaction.onerror = () => reject(failure || transaction.error || new Error("本地数据事务未完成"));
        });
      } finally { database.close(); }
    }

    async function load() {
      let snapshot;
      if (native()) snapshot = await invoke("load_saved_data");
      else if (http()) snapshot = await (await request("/api/data")).json();
      else snapshot = await browserSnapshot();
      if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || snapshot.storageVersion !== 1 || snapshot.data === undefined) throw new Error("本地快照格式不兼容，请重新启动应用");
      if (snapshot.data !== null) root.GasDataContract.validate(snapshot.data, {allowLegacy: true});
      return snapshot;
    }

    async function save(data, expectedRevision) {
      root.GasDataContract.validate(data);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || expectedRevision >= Number.MAX_SAFE_INTEGER) throw new Error("本地数据修订号无效，请重新加载后再保存");
      try {
        let result;
        if (native()) result = await invoke("save_parsed_data", {data, expectedRevision});
        else if (http()) result = await (await request("/api/save-data", {method: "POST", body: {data, expectedRevision}})).json();
        else result = await browserSnapshot(data, expectedRevision);
        if (!result?.ok || !Number.isSafeInteger(result.revision) || result.revision <= expectedRevision) throw new Error("保存结果无法确认，请重新加载核实");
        return result;
      } catch (error) {
        const message = error.message || String(error);
        return {ok: false, conflict: Boolean(error.conflict || message.includes("REVISION_CONFLICT")),
          uncertain: !error.rejected && !error.conflict && !message.includes("REVISION_CONFLICT"), error: message};
      }
    }

    async function setSource(path) {
      return native() ? invoke("set_source_directory", {path}) : (await request("/api/source-directory", {method: "POST", body: {path}})).json();
    }
    return {load, save, status, setSource, request};
  }
  root.GasDataStore = {createClient};
})(typeof window === "undefined" ? globalThis : window);
