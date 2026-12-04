import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSW } from "virtual:pwa-register";
import { setupUpdates } from "../src/pwa";

vi.mock("virtual:pwa-register", () => ({ registerSW: vi.fn() }));

function mockRegistration() {
  const registration = Object.assign(new EventTarget() as ServiceWorkerRegistration, {
    update: vi.fn<ServiceWorkerRegistration["update"]>(),
    installing: null,
  });
  registration.update.mockResolvedValue(registration);
  return registration;
}

describe("PWA updates", () => {
  let callbacks: NonNullable<Parameters<typeof registerSW>[0]>;
  const activate = vi.fn<ReturnType<typeof registerSW>>();
  const reload = vi.fn();
  const actions = { available: vi.fn(), beforeReload: vi.fn(() => true), error: vi.fn() };
  let documentEvents: EventTarget & { hidden: boolean };
  let windowEvents: EventTarget;
  let network: { onLine: boolean };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    actions.beforeReload.mockReturnValue(true);
    activate.mockResolvedValue(undefined);
    callbacks = {};
    vi.mocked(registerSW).mockImplementation((options) => {
      callbacks = options ?? {};
      return activate;
    });
    documentEvents = Object.assign(new EventTarget(), { hidden: false });
    windowEvents = Object.assign(new EventTarget(), { setInterval, location: { reload } });
    network = { onLine: true };
    vi.stubGlobal("document", documentEvents);
    vi.stubGlobal("window", windowEvents);
    vi.stubGlobal("navigator", network);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("offers a waiting update without reloading and saves before activation and reload", async () => {
    const apply = setupUpdates(actions);
    expect(registerSW).toHaveBeenCalledWith(expect.objectContaining({ immediate: true }));
    callbacks.onNeedRefresh?.();
    expect(actions.available).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    await apply();
    expect(actions.beforeReload).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledExactlyOnceWith(true);
    expect(reload).not.toHaveBeenCalled();
    await apply();
    expect(activate).toHaveBeenCalledOnce();
    callbacks.onNeedReload?.();
    expect(actions.beforeReload).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("postpones activation or reload on save failure and allows a safe retry", async () => {
    const apply = setupUpdates(actions);
    actions.beforeReload.mockReturnValueOnce(false);
    await apply();
    expect(activate).not.toHaveBeenCalled();
    await apply();
    actions.beforeReload.mockReturnValueOnce(false);
    callbacks.onNeedReload?.();
    expect(reload).not.toHaveBeenCalled();
    await apply();
    expect(reload).toHaveBeenCalledOnce();
    expect(activate).toHaveBeenCalledOnce();
  });

  it("does not automatically reload when another tab activates an update", async () => {
    const apply = setupUpdates(actions);
    callbacks.onNeedReload?.();
    expect(actions.available).toHaveBeenCalledOnce();
    expect(actions.beforeReload).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    await apply();
    expect(actions.beforeReload).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
  });

  it("checks on registration, periodically, on resume and reconnect, without overlapping or offline checks", async () => {
    setupUpdates(actions);
    const registration = mockRegistration();
    callbacks.onRegisteredSW?.("/sw.js", registration);
    expect(registration.update).toHaveBeenCalledOnce();
    windowEvents.dispatchEvent(new Event("online"));
    expect(registration.update).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(registration.update).toHaveBeenCalledTimes(2);
    documentEvents.hidden = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(registration.update).toHaveBeenCalledTimes(2);
    documentEvents.hidden = false;
    documentEvents.dispatchEvent(new Event("visibilitychange"));
    expect(registration.update).toHaveBeenCalledTimes(3);
    await Promise.resolve();
    network.onLine = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(registration.update).toHaveBeenCalledTimes(3);
    network.onLine = true;
    windowEvents.dispatchEvent(new Event("online"));
    expect(registration.update).toHaveBeenCalledTimes(4);
  });

  it("reports failed registration, checks and activation and permits retrying activation", async () => {
    const apply = setupUpdates(actions);
    const failure = new Error("Network failure");
    callbacks.onRegisterError?.(failure);
    expect(actions.error).toHaveBeenLastCalledWith("Could not enable offline play and game updates.", failure);
    const registration = mockRegistration();
    registration.update.mockRejectedValue(failure);
    callbacks.onRegisteredSW?.("/sw.js", registration);
    await Promise.resolve();
    expect(actions.error).toHaveBeenLastCalledWith("Could not check for game updates.", failure);
    activate.mockRejectedValueOnce(failure);
    await apply();
    expect(actions.error).toHaveBeenLastCalledWith("Could not update the game. Please try again.", failure);
    await apply();
    expect(activate).toHaveBeenCalledTimes(2);
  });
});
