/*
 * ViCare valve calibration observations
 *
 * ViCare signals calibration with a special target position and can hold
 * it there before the sweep begins. A return to normal before the sweep
 * can signal cancellation and restore the previous range.
 *
 * During the sweep, targets advance in regular increments. The actual
 * position can lag, repeated targets can mark a pause, and passive capture
 * can miss updates. Timing helps distinguish missed steps from normal
 * valve movement. A resumed sweep clears a tentative departure, and a
 * second distinct departure confirms the transition back to normal.
 *
 * The sweep continued briefly after a noticeable temperature change, then
 * dropped to the closed position shown by ViCare. ViCare may be confirming
 * the temperature rise before backing off to close the valve securely.
 * The sensor, trigger, and backoff rule remain unverified.
 *
 * Normal valve movement provides enough actual and target readings to
 * learn the range over time. A calibration sweep helps find the closed
 * position sooner and provides an estimate of the full range.
 */

const VALVE_TRAVEL = 600; // nominal motor steps from fully closed to fully open
const MIN_ESTIMATED_TRAVEL = 500; // show an estimate once observed travel exceeds this many steps

const INSTALLATION_POSITION = 0; // reported in installation mode, e.g. after a battery change
const CLEANING_POSITION = 2000; // reported during the weekly anti-blocking routine
const ignoredPositions = [INSTALLATION_POSITION, CLEANING_POSITION];

const CALIBRATION_TARGET = 1; // target position that signals calibration
const CALIBRATION_STEP = 5; // motor steps between sweep targets
const CALIBRATION_STEP_INTERVAL = 60_000; // approximate milliseconds per sweep step for estimating missed updates
const CALIBRATION_STEP_TOLERANCE = 1; // extra sweep steps allowed beyond the time-based estimate

export const valvePositionTopics = {
  actual: '0x0201/0x4008',
  target: '0x0201/0x4009'
};

const usableRangeTemplate = `low is integer and high is integer and ${MIN_ESTIMATED_TRAVEL} < high - low <= ${VALVE_TRAVEL}`;

// the range is retained as "valve_position" in the device's state object, see device-state.js
export const valvePositionTemplates = {
  attributes: '{{ (value_json.valve_position if value_json is mapping and value_json.valve_position is mapping else {}) | tojson }}',
  availability: `
    {%- set range = value_json.valve_position if value_json is mapping else none -%}
    {%- set low = range.low if range is mapping else none -%}
    {%- set high = range.high if range is mapping else none -%}
    {{- 'true' if ${usableRangeTemplate} else 'false' -}}
  `,
  value: `
    {%- set raw = value | int(none) -%}
    {%- if raw not in [${ignoredPositions.join(', ')}] -%}
      {%- set low = state_attr(entity_id, 'low') -%}
      {%- set high = state_attr(entity_id, 'high') -%}
      {{- ((raw - low) * 100 / ${VALVE_TRAVEL}) | round(0, 'ceil') | int
          if ${usableRangeTemplate} and raw is integer and low <= raw <= high else none -}}
    {%- endif -%}
  `
};

const isMotorPosition = value => Number.isSafeInteger(value) && value >= 0;

function hasUsableRange(state) {
  const span = state?.high - state?.low;
  return span > MIN_ESTIMATED_TRAVEL && span <= VALVE_TRAVEL;
}

function extendRange(range, value) {
  const low = Math.min(range?.low ?? value, value);
  const high = Math.max(range?.high ?? value, value);
  if (high - low <= VALVE_TRAVEL) {
    return { low, high };
  }
  if (hasUsableRange(range)) {
    // Keep a learned estimate by moving the window to the new endpoint.
    return value === low ? { low, high: low + VALVE_TRAVEL } : { low: high - VALVE_TRAVEL, high };
  }
}

const isSweepTarget = value => (value - CALIBRATION_TARGET) % CALIBRATION_STEP === 0;

function followsSweep(reading, value, observedAt) {
  const steps = (value - reading.target) / CALIBRATION_STEP;
  const expectedSteps = Math.round((observedAt - reading.observedAt) / CALIBRATION_STEP_INTERVAL);
  const allowedSteps = Math.max(1, expectedSteps + CALIBRATION_STEP_TOLERANCE);
  return Number.isInteger(steps) && steps > 0 && steps <= allowedSteps;
}

function advanceCalibration(calibration, target, observedAt) {
  const { candidate } = calibration;
  if (target === calibration.target) {
    return candidate ? { ...calibration, candidate: undefined } : calibration;
  }
  if (target === candidate?.target) {
    return calibration;
  }

  const resumedAfterGap = candidate && candidate.target > calibration.target
    && isSweepTarget(candidate.target) && followsSweep(candidate, target, observedAt);
  if (followsSweep(calibration, target, observedAt) || resumedAfterGap) {
    return { target, observedAt, previousRange: calibration.previousRange };
  }

  // wait for a second distinct departure. A normal target before any sweep can cancel it immediately.
  if (!candidate && (calibration.target !== CALIBRATION_TARGET || isSweepTarget(target))) {
    return { ...calibration, candidate: { target, observedAt } };
  }
  return null;
}

export function monitorValvePositions(deviceStates) {
  const positions = new Map();
  let pending = Promise.resolve();

  function enqueue(task) {
    const result = pending.then(task);
    pending = result.catch(() => {}); // keep later updates running if this one fails.
    return result;
  }

  function startCalibration(deviceKey, observedAt, previousRange) {
    positions.set(deviceKey, {
      calibration: { target: CALIBRATION_TARGET, observedAt, previousRange },
      restored: true
    });
  }

  // Home Assistant recalculates the percentages with the new bounds on the thermostat's next valve report.
  async function persistRange(deviceKey, { force = false } = {}) {
    const { low, high } = positions.get(deviceKey);
    const saved = deviceStates.get(deviceKey, 'valve_position');
    if (force || low !== saved?.low || high !== saved?.high) {
      await deviceStates.set(deviceKey, 'valve_position', low === undefined ? undefined : { low, high });
    }
  }

  async function restoreRange(deviceKey, { low, high, calibrating } = {}) {
    const current = positions.get(deviceKey);
    if (current?.restored) {
      return;
    }
    if (calibrating === true) {
      // remove a retained calibration record from an earlier version.
      startCalibration(deviceKey, Date.now());
      await persistRange(deviceKey, { force: true });
      return;
    }
    if (!isMotorPosition(low) || !isMotorPosition(high) || low > high) {
      return;
    }
    // the retained range may arrive after SUBACK and an early live reading.
    const saved = { low, high };
    let bounds = {
      low: Math.min(current?.low ?? low, low),
      high: Math.max(current?.high ?? high, high)
    };
    if (bounds.high - bounds.low > VALVE_TRAVEL) {
      // Use early observations to shift a learned range unless they already establish one.
      bounds = current && hasUsableRange(saved) && !hasUsableRange(current)
        ? extendRange(saved, current.low < low ? current.low : current.high)
        : current;
    }
    positions.set(deviceKey, { ...current, ...bounds, restored: true });
    await persistRange(deviceKey);
  }

  deviceStates.onRestore('valve_position', (deviceKey, range) => {
    enqueue(() => restoreRange(deviceKey, range))
      .catch(error => console.warn(`Could not restore valve range of ${deviceKey}: ${error.message}`));
  });

  function observe(deviceKey, position, value, observedAt) {
    const previous = positions.get(deviceKey);
    const calibration = previous?.calibration;
    if (position === 'target' && value === CALIBRATION_TARGET) {
      if (!calibration || calibration.target !== CALIBRATION_TARGET) {
        startCalibration(deviceKey, observedAt, calibration ? calibration.previousRange : previous);
      }
      return;
    }
    if (position === 'actual' && calibration) {
      return;
    }
    if (calibration) {
      const nextCalibration = advanceCalibration(calibration, value, observedAt);
      if (nextCalibration) {
        if (nextCalibration !== calibration) {
          positions.set(deviceKey, { ...previous, calibration: nextCalibration });
        }
        return;
      }
    }

    // the downward move after the sweep is the closed position.
    const lastProbe = calibration?.target;
    const candidateTarget = calibration?.candidate?.target;
    const closedPosition = lastProbe > CALIBRATION_TARGET && candidateTarget < lastProbe ? candidateTarget : undefined;
    const calibratedRange = closedPosition === undefined ? undefined
      : { low: closedPosition, high: closedPosition + VALVE_TRAVEL };
    // An inconclusive sweep leaves the previous range as the starting point.
    const previousRange = calibration ? calibration.previousRange : previous;
    const bounds = extendRange(calibratedRange ?? previousRange, value);
    const state = {
      ...(bounds ? previousRange : undefined),
      ...(bounds ?? { low: value, high: value }),
      restored: !bounds || previous?.restored
    };
    positions.set(deviceKey, state);
  }

  return {
    update(deviceKey, attrId, value, observedAt = Date.now()) {
      const position = { 0x4008: 'actual', 0x4009: 'target' }[attrId]; // of the Thermostat cluster
      if (!position || !isMotorPosition(value) || ignoredPositions.includes(value)) {
        return;
      }

      return enqueue(async () => {
        observe(deviceKey, position, value, observedAt);
        await persistRange(deviceKey);
      }).catch(error => console.warn(`Could not update valve range for ${deviceKey}: ${error.message}`));
    },
    flush: () => pending
  };
}
