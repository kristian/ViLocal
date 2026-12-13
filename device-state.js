/*
 * ViLocal's own state of each device, such as its NWK address and its learned
 * valve range, retained as one JSON object in <mqttBase>/<device-key>/vilocal_state,
 * so ViLocal can restore it after a restart.
 */

export const STATE_TOPIC = 'vilocal_state';
const LEGACY_VALVE_RANGE_TOPIC = 'valve_position/attributes'; // up to ViLocal 3.10, the valve range alone

const retained = { retain: true, qos: 1 };

export function createDeviceStates(mqttClient, mqttTopic) {
  const states = new Map(); // device key -> state, as last published or restored
  const restorers = new Map(); // state key -> (deviceKey, value) => void

  const publish = deviceKey => {
    const state = states.get(deviceKey);
    return mqttClient.publishAsync(`${mqttTopic}/${deviceKey}/${STATE_TOPIC}`,
      Object.keys(state).length ? JSON.stringify(state) : '', retained);
  };

  async function restore(deviceKey, restored) {
    const current = states.get(deviceKey);
    // a value this run already published wins over the retained one
    states.set(deviceKey, { ...restored, ...current });
    if (current && Object.keys(restored).some(key => !(key in current))) {
      await publish(deviceKey); // the retained state was replaced by this run's first publish
    }
    for (const [key, value] of Object.entries(restored)) {
      restorers.get(key)?.(deviceKey, value);
    }
  }

  async function restoreLegacyValveRange(deviceKey, valveRange) {
    const hadState = states.has(deviceKey);
    await restore(deviceKey, { valve_position: valveRange });
    hadState || await publish(deviceKey); // move it to the state object, then remove the old topic
    await mqttClient.publishAsync(`${mqttTopic}/${deviceKey}/${LEGACY_VALVE_RANGE_TOPIC}`, '', retained);
  }

  mqttClient.on('message', (topic, payload, packet) => {
    if (!packet.retain || !payload.length || !topic.startsWith(`${mqttTopic}/`)) {
      return;
    }
    const [deviceKey, ...rest] = topic.slice(mqttTopic.length + 1).split('/'), subtopic = rest.join('/');
    if (subtopic !== STATE_TOPIC && subtopic !== LEGACY_VALVE_RANGE_TOPIC) {
      return;
    }
    let value;
    try {
      value = JSON.parse(payload.toString());
    } catch (error) {
      console.warn(`Could not restore the state on ${topic}: ${error.message}`);
      return;
    }
    if (value === null || typeof value !== 'object') {
      return;
    }
    (subtopic === STATE_TOPIC ? restore(deviceKey, value) : restoreLegacyValveRange(deviceKey, value))
      .catch(error => console.warn(`Could not restore the state on ${topic}: ${error.message}`));
  });
  mqttClient.on('connect', () => {
    for (const deviceKey of states.keys()) {
      // a restarted broker may have lost its retained messages.
      publish(deviceKey).catch(error => console.warn(`Could not republish the state of ${deviceKey}: ${error.message}`));
    }
  });

  return {
    /**
     * Call the restore function with each value of the given key, as retained from an earlier run.
     *
     * @param {string} key the key in the state object, e.g. "addr"
     * @param {(deviceKey: string, value: any) => void} restore called once per device with a retained value
     */
    onRestore(key, restore) {
      restorers.set(key, restore);
    },
    /**
     * Subscribe to the retained states. Register all restore functions first.
     */
    subscribe: () => mqttClient.subscribeAsync([`${mqttTopic}/+/${STATE_TOPIC}`, `${mqttTopic}/+/${LEGACY_VALVE_RANGE_TOPIC}`], { qos: 1 })
      .catch(error => console.warn(`Could not subscribe to retained device states: ${error.message}`)),
    get: (deviceKey, key) => states.get(deviceKey)?.[key],
    /**
     * Set a value in the device's state and publish the state, or remove the value if it is undefined.
     */
    set(deviceKey, key, value) {
      const state = { ...states.get(deviceKey), [key]: value };
      value === undefined && delete state[key];
      states.set(deviceKey, state);
      return publish(deviceKey);
    }
  };
}
