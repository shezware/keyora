// Supabase istemcisinin testlerde kullanılan küçük taklidi: çağrıları kaydeder, önceden verilen yanıtları döndürür.
export function fakeStore({ rpc = {}, tables = {}, user = null } = {}) {
  const calls = [];
  const store = {
    calls,
    auth: { getUser: async token => (user && token === user.token ? { data: { user: { id: user.id } }, error: null } : { data: { user: null }, error: { message: 'bad' } }) },
    rpc: async (name, args) => {
      calls.push({ rpc: name, args });
      const handler = rpc[name];
      const result = typeof handler === 'function' ? await handler(args) : handler;
      return result ?? { data: null, error: null };
    },
    from(table) {
      const op = { table, filters: [] };
      calls.push(op);
      const builder = {
        select(columns) { op.select = columns; return builder; },
        insert(row) { op.insert = row; return builder; },
        upsert(row, options) { op.upsert = row; op.options = options; return builder; },
        update(row) { op.update = row; return builder; },
        eq(column, value) { op.filters.push(['eq', column, value]); return builder; },
        is(column, value) { op.filters.push(['is', column, value]); return builder; },
        in(column, value) { op.filters.push(['in', column, value]); return builder; },
        order() { return builder; },
        limit() { return builder; },
        maybeSingle() { op.single = true; return builder; },
        then(resolve, reject) {
          const handler = tables[table];
          const result = typeof handler === 'function' ? handler(op) : handler;
          return Promise.resolve(result ?? { data: op.single ? null : [], error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  return store;
}

export function fakeResponse() {
  const res = { headers: {}, statusCode: 200, setHeader(key, value) { res.headers[key] = value; }, end(value) { res.raw = value; res.body = JSON.parse(value); } };
  return res;
}
