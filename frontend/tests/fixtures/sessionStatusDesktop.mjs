/** Install the notification and synchronous storage surfaces used by the session status page. */
export function installSessionStatusDesktop() {
  window.__notifications = [];
  window.anywhereDesktop = {
    notify: payload => window.__notifications.push(payload),
    storageRead: key => ({ status: "read", value: localStorage.getItem(key) }),
    storageGet: key => localStorage.getItem(key),
    storageSet: (key, value) => {
      localStorage.setItem(key, value);
      return { status: "persisted" };
    },
    storageRemove: key => {
      localStorage.removeItem(key);
      return { status: "persisted" };
    },
  };
}
