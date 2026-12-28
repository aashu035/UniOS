const store = new Map();

module.exports = {
  __esModule: true,
  default: {
    getItemSync: (k) => (store.has(k) ? store.get(k) : null),
    setItemSync: (k, v) => { store.set(k, String(v)); },
    removeItemSync: (k) => { store.delete(k); },
    getAllKeysSync: () => [...store.keys()],
  },
  __store: store,
};
