'use strict';
/**
 * Supabase REST 客户端（UMD）：同时支持 Node（后端同步）与浏览器（手机端直连）。
 * 仅依赖全局 fetch（Node 18+ / 现代浏览器均内置）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.SupabaseClient = api;
})(typeof self !== 'undefined' ? self : this, function () {
  function createSb(baseUrl, key) {
    let rest = String(baseUrl || '').trim();
    if (!rest) throw new Error('Supabase URL 缺失');
    rest = rest.replace(/\/rest\/v1\/?$/, '').replace(/\/+$/, '') + '/rest/v1';

    const baseHeaders = () => ({ apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' });

    async function req(method, path, body, extra) {
      const init = { method, headers: Object.assign(baseHeaders(), extra || {}) };
      if (body !== undefined) init.body = JSON.stringify(body);
      const r = await fetch(rest + path, init);
      const text = await r.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      if (!r.ok) {
        const msg = (data && (data.message || data.error || data.msg)) || r.statusText;
        const err = new Error('Supabase ' + r.status + ': ' + msg);
        err.status = r.status; err.detail = data;
        throw err;
      }
      return data;
    }

    return {
      url: rest,
      // 查询：select=* 或任意 PostgREST 过滤串
      select(table, query) {
        return req('GET', '/' + table + (query ? '?' + query : ''));
      },
      // 写入/更新：按主键（uuid）合并。rows 为对象或数组。
      upsert(table, rows) {
        const arr = Array.isArray(rows) ? rows : [rows];
        return req('POST', '/' + table, arr, {
          Prefer: 'resolution=merge-duplicates,return=minimal',
        });
      },
      // 删除：filter 形如 'uuid=eq.<uuid>'
      remove(table, filter) {
        return req('DELETE', '/' + table + '?' + filter);
      },
    };
  }

  return { createSb };
});
