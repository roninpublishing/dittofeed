import {
  applyFault,
  applyProbeUnknown,
  applySuccess,
  BREAKER_DEFAULTS,
  breakerError,
  emptyHealth,
  evaluateReadiness,
  evaluateScope,
  HealthRow,
  HealthValues,
  resolveBreaker,
} from "./breaker";

const T0 = new Date("2026-12-03T10:00:00Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const settings = BREAKER_DEFAULTS;
const fault = { faultClass: "refused_truck", code: "401", deferMs: 0 };

function row(values: HealthValues): HealthRow {
  return {
    accountId: "a",
    scopeKind: "account",
    scopeKey: "",
    since: T0,
    lastFaultClass: null,
    lastFaultCode: null,
    lastFaultAt: null,
    lastInspectedAt: null,
    readiness: null,
    updatedAt: T0,
    ...values,
  };
}

function step(values: HealthValues, seconds: number): HealthValues {
  const patch = applyFault(
    values,
    { fault, sendId: null, now: at(seconds) },
    settings,
  );
  return { ...values, ...patch };
}

describe("breaker", () => {
  it("opens on the third truck-class fault inside ten minutes, not before", () => {
    let state = emptyHealth();
    state = step(state, 0);
    state = step(state, 100);
    expect(state.state).toBe("ok");
    state = step(state, 200);
    expect(state.state).toBe("open");
    expect(state.openUntil).toEqual(at(200 + 300));
    expect(state.cooldownSeconds).toBe(300);
  });

  it("forgets faults older than the window", () => {
    let state = emptyHealth();
    state = step(state, 0);
    state = step(state, 300);
    state = step(state, 700);
    expect(state.state).toBe("ok");
    expect(state.faultTimes).toHaveLength(2);
  });

  it("blocks while open, admits exactly one probe after cooldown and holds the slot", () => {
    let state = emptyHealth();
    for (const seconds of [0, 1, 2]) state = step(state, seconds);
    expect(evaluateScope(row(state), "s1", at(100))).toMatchObject({
      ok: false,
      reason: "circuit_open",
    });
    const after = at(2 + 301);
    expect(evaluateScope(row(state), "s1", after)).toEqual({
      ok: true,
      probe: true,
    });
    const claimed: HealthValues = {
      ...state,
      state: "half_open",
      probeSendId: "s1",
      probeStartedAt: after,
    };
    expect(evaluateScope(row(claimed), "s2", at(2 + 400))).toMatchObject({
      ok: false,
      reason: "circuit_open",
    });
    expect(evaluateScope(row(claimed), "s1", at(2 + 400))).toMatchObject({
      ok: true,
      probe: true,
    });
  });

  it("frees an abandoned probe slot after the hold", () => {
    const claimed: HealthValues = {
      ...emptyHealth(),
      state: "half_open",
      probeSendId: "s1",
      probeStartedAt: T0,
    };
    expect(evaluateScope(row(claimed), "s2", at(599))).toMatchObject({
      ok: false,
    });
    expect(evaluateScope(row(claimed), "s2", at(601))).toEqual({
      ok: true,
      probe: true,
    });
  });

  it("closes on one accepted response from the probe and clears history", () => {
    let state = emptyHealth();
    for (const seconds of [0, 1, 2]) state = step(state, seconds);
    state = {
      ...state,
      state: "half_open",
      probeSendId: "s1",
      probeStartedAt: at(400),
    };
    const patch = applySuccess(state, { sendId: "s1", now: at(401) });
    expect(patch).toMatchObject({
      state: "ok",
      cooldownSeconds: 0,
      faultTimes: [],
      probeSendId: null,
    });
    expect(applySuccess(state, { sendId: "other", now: at(401) })).toEqual({
      consecutiveFaults: 0,
    });
  });

  it("doubles the cooldown when the probe is refused, capped at one hour", () => {
    let state = emptyHealth();
    for (const seconds of [0, 1, 2]) state = step(state, seconds);
    const seen: number[] = [state.cooldownSeconds];
    let now = 400;
    for (let i = 0; i < 6; i++) {
      state = {
        ...state,
        state: "half_open",
        probeSendId: "probe",
        probeStartedAt: at(now),
      };
      state = {
        ...state,
        ...applyFault(
          state,
          { fault, sendId: "probe", now: at(now + 1) },
          settings,
        ),
      };
      expect(state.state).toBe("open");
      expect(state.probeSendId).toBeNull();
      seen.push(state.cooldownSeconds);
      now += 4000;
    }
    expect(seen).toEqual([300, 600, 1200, 2400, 3600, 3600, 3600]);
  });

  it("keeps the cooldown when a probe ends with an unknown outcome", () => {
    let state = emptyHealth();
    for (const seconds of [0, 1, 2]) state = step(state, seconds);
    state = {
      ...state,
      state: "half_open",
      probeSendId: "p",
      probeStartedAt: at(400),
    };
    expect(
      applyProbeUnknown(state, { sendId: "p", now: at(402) }, settings),
    ).toMatchObject({ state: "open", cooldownSeconds: 300, probeSendId: null });
    expect(
      applyProbeUnknown(state, { sendId: "x", now: at(402) }, settings),
    ).toBeNull();
  });

  it("honors a deferral until it ends, independent of the circuit", () => {
    const deferred = row({
      ...emptyHealth(),
      deferUntil: at(60),
    });
    expect(evaluateScope(deferred, null, at(30))).toMatchObject({
      ok: false,
      reason: "deferred",
      until: at(60),
    });
    expect(evaluateScope(deferred, null, at(61))).toEqual({
      ok: true,
      probe: false,
    });
  });

  it("never admits a suspended scope", () => {
    expect(
      evaluateScope(row({ ...emptyHealth(), state: "suspended" }), null, at(1)),
    ).toMatchObject({ ok: false, reason: "suspended" });
  });

  it("applies per-policy thresholds from the resolved settings", () => {
    const tight = resolveBreaker([{ faultThreshold: 1, cooldownSeconds: 20 }]);
    const patch = applyFault(
      emptyHealth(),
      { fault, sendId: null, now: T0 },
      tight,
    );
    expect(patch).toMatchObject({ state: "open", cooldownSeconds: 20 });
    expect(resolveBreaker([null, undefined])).toEqual(BREAKER_DEFAULTS);
    expect(
      resolveBreaker([{ maxCooldownSeconds: 10 }, { cooldownSeconds: 40 }])
        .maxCooldownSeconds,
    ).toBe(40);
  });

  it("rejects out-of-range and inconsistent overrides", () => {
    expect(breakerError({ faultThreshold: 0 })).toBe("invalid_breaker_setting");
    expect(breakerError({ cooldownSeconds: 100, maxCooldownSeconds: 50 })).toBe(
      "invalid_breaker_setting",
    );
    expect(breakerError({ faultThreshold: 2, cooldownSeconds: 60 })).toBeNull();
  });

  it("excludes missing and stale readiness, and failed readiness", () => {
    const fresh = row({
      ...emptyHealth(),
    });
    expect(evaluateReadiness(fresh, T0, 300)).toEqual({
      ok: false,
      reason: "readiness_stale",
    });
    const good = {
      ...fresh,
      lastInspectedAt: T0,
      readiness: { ready: true, findings: [] },
    };
    expect(evaluateReadiness(good, at(299), 300)).toEqual({ ok: true });
    expect(evaluateReadiness(good, at(301), 300)).toEqual({
      ok: false,
      reason: "readiness_stale",
    });
    expect(
      evaluateReadiness(
        { ...good, readiness: { ready: false, findings: ["x"] } },
        at(10),
        300,
      ),
    ).toEqual({ ok: false, reason: "readiness_failed" });
  });
});
