import { registerSW } from "virtual:pwa-register";

const UPDATE_CHECK_INTERVAL = 5 * 60_000;

interface UpdateActions {
  available(): void;
  beforeReload(): boolean;
  error(message: string, error: unknown): void;
}

export function setupUpdates(actions: UpdateActions): () => Promise<void> {
  let registration: ServiceWorkerRegistration | undefined;
  let checking = false;
  let applying = false;
  let readyToReload = false;

  async function check(): Promise<void> {
    if (!registration || checking || document.hidden || !navigator.onLine || registration.installing) return;
    checking = true;
    try {
      await registration.update();
    } catch (error) {
      actions.error("Could not check for game updates.", error);
    } finally {
      checking = false;
    }
  }

  function reload(): void {
    if (actions.beforeReload()) window.location.reload();
    else applying = false;
  }

  const update = registerSW({
    immediate: true,
    onNeedRefresh: () => actions.available(),
    onNeedReload: () => {
      readyToReload = true;
      if (applying) reload();
      else actions.available();
    },
    onRegisteredSW: (_url, registered) => {
      if (!registered) return;
      registration = registered;
      window.setInterval(() => { void check(); }, UPDATE_CHECK_INTERVAL);
      document.addEventListener("visibilitychange", () => { void check(); });
      window.addEventListener("online", () => { void check(); });
      void check();
    },
    onRegisterError: (error: unknown) => actions.error("Could not enable offline play and game updates.", error),
  });

  return async () => {
    if (applying || !actions.beforeReload()) return;
    applying = true;
    if (readyToReload) {
      window.location.reload();
      return;
    }
    try {
      await update(true);
    } catch (error) {
      applying = false;
      actions.error("Could not update the game. Please try again.", error);
    }
  };
}
