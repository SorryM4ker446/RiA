/** Desktop chat data follows the workspace even when its HTTP origin changes. */
export function chatStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> & { keys(prefix: string): string[] } {
  const desktop = window.riaDesktop?.chatStorage;
  if (desktop) return desktop;

  const storage = window.localStorage;
  return {
    getItem: key => storage.getItem(key),
    setItem: (key, value) => storage.setItem(key, value),
    removeItem: key => storage.removeItem(key),
    keys(prefix) {
      const keys: string[] = [];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key?.startsWith(prefix)) keys.push(key);
      }
      return keys;
    },
  };
}
