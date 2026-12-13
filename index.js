#!/usr/bin/env node
import { env, stdin, stdout } from 'node:process';
import { createWriteStream } from 'node:fs';
env.ZBTK_FORMAT_EUI_SEPARATOR = '-'; // like Viessmann uses it for their devices

import fs from 'node:fs/promises';
import { Buffer } from 'node:buffer';
async function exists(path) {
  try {
    await fs.access(path);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return false;
    } else {
      throw err;
    }
  }
}
import { parse as parseToml } from 'smol-toml';
import { toFormat as bufferFormat } from 'buffer-to-str';

import { connectAsync as mqttConnect } from 'mqtt';
import { process as processCap, addressTable } from 'zbtk/cap';
import { pk } from 'zbtk/crypto';
import { fromHex, toHex, compareHex } from './utils.js';
import { reverseEndian } from 'zbtk/utils';
import { encodePacket } from 'ember-router';
import { eui as formatEui } from 'zbtk/format';
import { createRouterClient } from 'ember-router/client';
import { subscribeAttributeCommands, attributeCommand, startAttributePolling } from './attribute-commands.js';
import { createActiveSniffer, formatShortAddr } from './active-sniffing.js';
import { formatDeviceKey, parseDeviceKey } from './device-key.js';
import { resolveLanguage, translations } from './localization.js';
import { monitorValvePositions, valvePositionTemplates, valvePositionTopics } from './valve-positions.js';
import { createDeviceStates, STATE_TOPIC } from './device-state.js';
import packageJson from './package.json' with { type: 'json' };
const VIESSMANN_MFG_CODE = 0x1221; // Viessmann Elektronik GmbH, for its manufacturer-specific attributes (the adapter is paired as Ubisys)

// zbtk uses console.log for capture diagnostics. Reserve stdout for pass-through commands.
console.log = console.info = console.debug = console.error;

const TYPE_THERMOSTAT = 'thermostat', TYPE_FLOOR_HEATING_CONTROLLER = 'floor_heating_controller', TYPE_FLOOR_HEATING_VALVE = 'floor_heating_valve', TYPE_CLIMATE_SENSOR = 'climate_sensor';

const configFile = (await exists('local_config.toml')) ? 'local_config.toml' : 'config.toml';
const config = parseToml(await fs.readFile(configFile, 'utf8'));

// ViLocal's own messages follow log_level, like the capture's: "error", "warn" (the default), "info" or "verbose"
// All outputs go to stderr, in order to not interfere with pass-through commands on stdout
const logLevels = { silent: 0, error: 1, warn: 2, info: 3, verbose: 4 };
const logLevel = logLevels[config.log_level] ?? logLevels.warn;
const ignore = () => {};
const logger = {
  warn: logLevel >= logLevels.warn ? console.warn : ignore,
  info: logLevel >= logLevels.info ? console.error : ignore,
  verbose: logLevel >= logLevels.verbose ? console.error : ignore
};
const language = resolveLanguage(env.LANGUAGE), translation = translations[language] ?? null;

const passThrough = config.pass_through_commands ?? true;
const routerRequests = (config.mqtt.router_requests ?? true) === true;

async function iterateDevices(callback) {
  for (const [type, devices] of Object.entries({
    [TYPE_THERMOSTAT]: config.thermostats ?? {},
    [TYPE_FLOOR_HEATING_VALVE]: config.floor_heating_valves ?? {},
    [TYPE_CLIMATE_SENSOR]: config.climate_sensors ?? {}
  })) {
    for (const [id, options] of Object.entries(devices)) {
      await callback(type, id, options);
    }
  }
}

// validate / check configuration for basic consistency
if (!config.named_pipe && stdin.isTTY) { // note that stdin.isTTY is true in case there is NO input and falsy (undefined) if there is data piped to stdin, see https://nodejs.org/api/tty.html#tty_tty
  throw new TypeError(`No "named_pipe" configured in "${ configFile }", nor anything is piped into standard input (stdin). Please provide a (P)CAP compatible stream either via a named pipe or stdin.`);
}
if (!config.network_key && !env.ZBTK_CRYPTO_PKS) {
  console.warn(`Neither a "network_key" is configured in "${ configFile }", nor the "ZBTK_CRYPTO_PKS" environment variable is set. Without a network key, packets will not get decrypted, which will likely cause that no attributes are being reported. Please capture a transport key / configure a network key to enable proper functionality.`)
}
if (!config.mqtt || !config.mqtt.url) {
  throw new TypeError(`No MQTT (URL) configuration provided in "${ configFile }"`);
}
config.mqtt.online ??= true; // if not set, use a online topic

const configDevices = new Map();
await iterateDevices((type, id, options) => {
  if (!options?.serial_no) {
    throw new TypeError(`Missing "serial_no" of ${type.replaceAll('_', ' ')} "${id}" in "${ configFile }"`);
  }

  const eui = fromHex(options.serial_no), endpoint = type === TYPE_FLOOR_HEATING_VALVE ? options.endpoint : undefined;
  if (type === TYPE_FLOOR_HEATING_VALVE && (eui.length !== 8 || !Number.isInteger(endpoint) || endpoint < 1 || endpoint > 240)) {
    throw new TypeError(`Floor heating valve "${id}" requires an eight-byte controller "serial_no" and an integer "endpoint" from 1 to 240`);
  }
  const formattedEui = formatEui(eui), deviceKey = formatDeviceKey(formattedEui, endpoint);
  if (configDevices.has(deviceKey)) {
    throw new TypeError(`Duplicate device "${deviceKey}" for "${id}"`);
  }
  if (type === TYPE_FLOOR_HEATING_VALVE) {
    const controller = configDevices.get(formattedEui);
    if (!controller) {
      configDevices.set(formattedEui, { eui, type: TYPE_FLOOR_HEATING_CONTROLLER });
    } else if (controller.type !== TYPE_FLOOR_HEATING_CONTROLLER) {
      throw new TypeError(`Floor heating controller "${formattedEui}" is also configured as another device. ` +
        'Remove the separate controller entry and configure its valves under [floor_heating_valves]. ViLocal adds the controller automatically.');
    }
  }

  configDevices.set(deviceKey, { eui, type, id, options: { ...options, endpoint } });
});

const mqttTopic = config.mqtt.topic ?? 'ViLocal', mqttAvailabilityTopic =
  `${mqttTopic}/${typeof config.mqtt.online === 'string' ? config.mqtt.online : 'online'}`;

const mqttOptions = {
  username: config.mqtt.username,
  password: config.mqtt.password,
  ...(config.mqtt.options || {}),
  ...(config.mqtt.online ? {
    will: { // last will to set ViLocal offline
      topic: mqttAvailabilityTopic,
      payload: `${false}`,
      retain: true
    }
  } : {})
};

// connect to MQTT broker
const mqttClient = await mqttConnect(config.mqtt.url, mqttOptions);
const deviceStates = createDeviceStates(mqttClient, mqttTopic);
const valvePositions = monitorValvePositions(deviceStates);
// pre-populate zbtk's address table with the NWK addresses of the last run, so attributes and commands work right after a restart
deviceStates.onRestore('addr', (deviceKey, formattedAddr) => {
  const device = parseDeviceKey(deviceKey), addr = typeof formattedAddr === 'string' && fromHex(formattedAddr, /* reverse=*/true);
  if (!device || device.endpoint !== undefined || addr?.length !== 2 || addr.readUInt16LE(0) >= 0xfff8) {
    return;
  }
  const eui = fromHex(device.formattedEui, /* reverse=*/true), key = addr.toString('hex');
  addressTable[key] || findDeviceAddr(eui) || (addressTable[key] = eui); // unless the capture already knows better
});
await deviceStates.subscribe();
const mqttConnected = async () => {
  config.mqtt.online && await mqttClient.publishAsync(
    mqttAvailabilityTopic, `${true}`, { retain: true });
};
await mqttConnected(); // set ViLocal online
mqttClient.on('connect', mqttConnected);

const knownDevices = new Map(); // device key -> { eui, type, externalWindowOpen, unpublished }, unpublished: true if not published to discovery
const discoveryTopic = deviceKey => `${config.mqtt?.device_discovery_prefix ?? 'homeassistant'}/device/vilocal_${deviceKey}/config`;
/**
 * Publish a device to Home Assistant's MQTT discovery service.
 *
 * @param {Buffer} eui the EUI-64 of the device derived from the options.serial_no
 * @param {string} type "thermostat", "floor_heating_valve", "floor_heating_controller" or "climate_sensor"
 * @param {string} [id] the ID of the device
 * @param {object} [options] config. options for the device
 * @param {string} [options.name] the name of the device
 * @param {string} [options.suggested_area] the suggested area of the device
 * @param {number} [options.endpoint] the Zigbee endpoint
 * @param {string} [options.climate_sensor_serial_no] the EUI-64 of a thermostat's associated climate sensor
 */
async function publishDevice(eui, type, id, options) {
  if (!type) {
    throw new TypeError('Type of device must be provided');
  }
  if (!id) {
    id = type; // e.g. "thermostat", or user specified "thermostat_bedroom"
  }
  const { endpoint } = options ?? {};

  const hexEui = eui.toString('hex');
  const formattedEui = formatEui(eui);
  const formattedDeviceKey = formatDeviceKey(formattedEui, endpoint);
  const deviceTopic = `${mqttTopic}/${formattedDeviceKey}`;

  let genericName, deviceModel;
  switch (type) {
    case TYPE_THERMOSTAT:
      genericName = 'Thermostat';
      deviceModel = 'ZK03840';
      break;
    case TYPE_FLOOR_HEATING_CONTROLLER:
      genericName = 'Floor Thermostat';
      deviceModel = 'ZK03838';
      break;
    case TYPE_FLOOR_HEATING_VALVE:
      genericName = 'Floor Thermostat Zone';
      break;
    case TYPE_CLIMATE_SENSOR:
      genericName = 'Climate Sensor';
      deviceModel = 'ZK05991';
      break;
    default:
      throw new TypeError(`Unknown device type: ${type}`);
  }

  genericName = translation?.deviceTypes?.[type] ?? genericName;
  const name = options?.name ?? (type === TYPE_FLOOR_HEATING_VALVE ? `${genericName} ${endpoint}` : genericName);

  // add device to the known devices list
  knownDevices.set(formattedDeviceKey, { eui, type });

  function discoveryComponent(suffix, platform, options) {
    if (options === undefined) {
      options = platform;
      platform = suffix;
      suffix = '';
    }

    if (suffix && !suffix.startsWith('_')) {
      suffix = `_${suffix}`;
    }
    const unique_id = `vilocal_${hexEui}${endpoint ? `_${endpoint}` : ''}${suffix}`;

    if (options === null) {
      // a platform-only entry tells Home Assistant to remove the previously discovered entity
      // with this ID, for example when command forwarding is disabled after adding the switch
      return { [unique_id]: { platform } };
    }

    return {
      [unique_id]: {
        platform,

        default_entity_id: `${platform}.vilocal_${type}${id !== type ? `_${id}` : ''}${suffix}`,
        unique_id,

        ...(options ?? {}),

        // apply the translated name if available, otherwise use the provided name from options
        // this will automatically get prefixed with the device name by Home Assistant
        ...translation?.components?.[suffix.slice(1)]
      }
    };
  }
  // build the discovery record
  const discovery = {
    device: {
      name,
      identifiers: formattedDeviceKey,
      serial_number: formattedDeviceKey,
      manufacturer: 'Viessmann',
      model: `ViCare ${genericName}`,
      ...(deviceModel ? { model_id: deviceModel } : {}),
      ...(type === TYPE_FLOOR_HEATING_VALVE ? { via_device: formattedEui } : {}),
      ...(options?.suggested_area ? { suggested_area: options.suggested_area } : {})
    },
    origin: { // see https://www.home-assistant.io/integrations/mqtt/#adding-information-about-the-origin-of-a-discovery-message
      name: 'ViLocal',
      sw_version: packageJson.version,
      support_url: 'https://github.com/kristian/ViLocal/issues'
    },
    ...(config.mqtt.online ? {
      availability: [ // see https://www.home-assistant.io/integrations/mqtt/#using-availability-topics
        {
          topic: mqttAvailabilityTopic,
          payload_available: 'true',
          payload_not_available: 'false',
        }
      ]
    } : {}),
    components: {}
  };

  // depending of the type of device, different components will be announced:
  // - thermostats expose as a climate component
  // - floor heating valves expose the requested output level and relay state
  // - floor heating controllers expose the supply temperature and diagnostics
  // - climate sensors expose as a temperature and humidity sensor
  // physical devices expose the Zigbee link quality. Battery devices also expose the battery level.
  if (type === TYPE_THERMOSTAT) {
    const valveSensor = {
      entity_category: 'diagnostic',
      icon: 'mdi:valve',
      unit_of_measurement: '%',
      suggested_display_precision: 0,
      value_template: valvePositionTemplates.value,
      state_class: 'measurement',
      json_attributes_topic: `${deviceTopic}/${STATE_TOPIC}`,
      json_attributes_template: valvePositionTemplates.attributes,
      availability_mode: 'all',
      availability: [...(discovery.availability ?? []), {
        topic: `${deviceTopic}/${STATE_TOPIC}`,
        value_template: valvePositionTemplates.availability,
        payload_available: 'true',
        payload_not_available: 'false'
      }]
    };

    Object.assign(discovery.components, {
      // each component requires a id for discovery (the name of the attribute in the components object)
      // as well as a object_id that is used for deriving the entity_id in home assistant, a unique_id
      // in order to be able to change the entity_id and a display name, see https://www.home-assistant.io/integrations/mqtt/#naming-of-mqtt-entities
      ...discoveryComponent('climate', {
        name: null, // use the name of the device

        modes: ['heat'], // note: thermostats only support heating mode, "auto" in HA terms mean that the temperature cannot be manually set
        swing_modes: [],
        fan_modes: [],
        temp_step: 0.5,
        min_temp: 8.0, // taken from ViCare app
        max_temp: 30.0, // taken from ViCare app
        temperature_unit: 'C', // ZigBee works in Celsius, XXX: support for Fahrenheit needs a conversion / feature
        optimistic: !!config.optimistic_climate_control,
        // in optimistic mode HA starts with a setpoint of 21 °C until the first one is received, with NaN it shows none instead.
        // NaN needs to be a string, as JSON has none, and the precision must stay 0.1, as HA fails to round NaN to halves or whole degrees
        initial: config.optimistic_climate_control ? 'nan' : undefined,
        precision: 0.1,

        // use an existing retained topic to publish the fixed climate control mode
        mode_state_topic: config.mqtt.online ? mqttAvailabilityTopic : '$SYS/broker/version',
        mode_state_template: 'heat', // ... as state of thermostats is always heating, there is no option to turn it off manually

        action_topic: `${deviceTopic}/0x0201/0x0008`, // Thermostat / PI Heating Demand
        action_template: "{{ 'heating' if (value | int(0)) > 0 else 'idle' }}",

        temperature_state_topic: `${deviceTopic}/0x0201/0x0012`, // Thermostat / Occupied Heating Setpoint
        temperature_state_template: '{{ (value | float ) / 100 | round(2) }}',
        ...(!options?.climate_sensor_serial_no ? { // thermostats can be associated to a climate sensor for example in the same room
          current_temperature_topic: `${deviceTopic}/0x0201/0x0000`, // Thermostat / Local Temperature
          current_temperature_template: '{{ (value | float ) / 100 | round(2) }}',
        } : { // in case of an associated climate sensor, display its temperature / humidity values instead of the ones reported by the thermostat
          current_temperature_topic: `${mqttTopic}/${formatEui(options.climate_sensor_serial_no)}/0x0402/0x0000`,
          current_temperature_template: '{{ (value | float ) / 100 | round(2) }}',
          current_humidity_topic: `${mqttTopic}/${formatEui(options.climate_sensor_serial_no)}/0x0405/0x0000`,
          current_humidity_template: '{{ (value | float ) / 100 | round(2) }}',
        }),

        temperature_command_topic: `${deviceTopic}/0x0201/0x0012/set`, // Thermostat / Occupied Heating Setpoint
      }),
      // also expose the individual values as sensors
      ...discoveryComponent('heating_setpoint', 'sensor', {
        name: 'Heating Setpoint', // will automatically get prefixed with the device name

        icon: 'mdi:thermometer-plus',
        device_class: 'temperature',
        unit_of_measurement: '°C',
        suggested_display_precision: 1,
        state_topic: `${deviceTopic}/0x0201/0x0012`, // Thermostat / Occupied Heating Setpoint
        value_template: '{{ (value | float ) / 100 | round(2) }}',
        state_class: 'measurement'
      }),
      ...discoveryComponent('temperature', 'sensor', {
        name: 'Temperature', // will automatically get prefixed with the device name

        device_class: 'temperature',
        unit_of_measurement: '°C',
        suggested_display_precision: 1,
        state_topic: `${deviceTopic}/0x0201/0x0000`, // Thermostat / Local Temperature
        value_template: '{{ (value | float ) / 100 | round(2) }}',
        state_class: 'measurement'
      }),
      ...discoveryComponent('window_open', 'binary_sensor', {
        name: 'Window Open', // will automatically get prefixed with the device name

        device_class: 'window',
        state_topic: `${deviceTopic}/0x0201/0x4000`, // Thermostat / Manufacturer Specific (OpenWindowDetection)
        value_template: '{{ "ON" if (value | int) == 3 else "OFF" }}'
      }),
      ...discoveryComponent('external_window_open', 'switch',
        passThrough ? {
          name: 'External Window Open',
          icon: 'mdi:window-open-variant',
          state_topic: `${deviceTopic}/0x0201/0x4003`,
          command_topic: `${deviceTopic}/0x0201/0x4003/set`,
          payload_on: 'true',
          payload_off: 'false',
          optimistic: !router
        } : null), // the external window open attribute cannot be set in the app, so it only make sense if pass-through is enabled
      ...discoveryComponent('heating_demand', 'sensor', {
        name: 'Heating Demand', // will automatically get prefixed with the device name

        icon: 'mdi:thermometer-lines',
        state_topic: `${deviceTopic}/0x0201/0x0008`, // Thermostat / PI Heating Demand
        value_template: '{{ value | int }}',
        state_class: 'measurement'
      }),
      ...discoveryComponent('valve_position', 'sensor', {
        name: 'Valve Position',

        ...valveSensor,
        state_topic: `${deviceTopic}/${valvePositionTopics.actual}`
      }),
      ...discoveryComponent('target_valve_position', 'sensor', {
        name: 'Target Valve Position',
        enabled_by_default: false,

        ...valveSensor,
        state_topic: `${deviceTopic}/${valvePositionTopics.target}`
      }),
      ...discoveryComponent('motor_steps', 'sensor', {
        name: 'Lifetime Motor Steps',
        entity_category: 'diagnostic',
        enabled_by_default: false,

        icon: 'mdi:counter',
        unit_of_measurement: 'steps',
        suggested_display_precision: 0,
        state_topic: `${deviceTopic}/0x0B05/0x4010`, // Diagnostics / Motor Step Counter
        state_class: 'total'
      }),
      ...discoveryComponent('identification_mode', 'binary_sensor', {
        name: 'Identification Mode',
        entity_category: 'diagnostic',
        enabled_by_default: false,

        state_topic: `${deviceTopic}/0x0003/0x4000`, // Identify / Identification Button (quick press on the connect button on the thermostat)
        payload_on: 'true',
        payload_off: 'false'
      }),
      ...discoveryComponent('installation_mode', 'binary_sensor', {
        name: 'Installation Mode',
        entity_category: 'diagnostic',
        enabled_by_default: false,

        icon: 'mdi:wrench',
        state_topic: `${deviceTopic}/0x0201/0x4012`, // Thermostat / Installation Mode
        payload_on: 'true',
        payload_off: 'false'
      }),
      ...discoveryComponent('child_lock', passThrough ? 'switch' : 'binary_sensor', {
        name: 'Child Lock',
        enabled_by_default: false,

        icon: 'mdi:lock',
        state_topic: `${deviceTopic}/0x0204/0x0001`, // Thermostat User Interface Configuration / Keypad Lockout
        payload_on: '1',
        payload_off: '0',
        ...(passThrough
          ? { command_topic: `${deviceTopic}/0x0204/0x0001/set`, optimistic: !router }
          : {})
      })
    });
  }

  if (type === TYPE_FLOOR_HEATING_CONTROLLER) {
    Object.assign(discovery.components, discoveryComponent('supply_temperature', 'sensor', {
      name: 'Supply Temperature',
      device_class: 'temperature',
      unit_of_measurement: '°C',
      suggested_display_precision: 1,
      state_topic: `${deviceTopic}/0x0201/0x0000`, // Thermostat / Local Temperature
      value_template: '{{ none if (value | int) == -32768 else (value | int) / 100 }}',
      state_class: 'measurement'
    }));
  } else if (type === TYPE_FLOOR_HEATING_VALVE) {
    Object.assign(discovery.components, {
      ...discoveryComponent('requested_output_level', passThrough ? 'number' : 'sensor', {
        name: 'Requested Output Level',
        icon: 'mdi:valve',
        unit_of_measurement: '%',
        state_topic: `${deviceTopic}/0x0008/0x4010`, // Level Control / Requested Output
        ...(passThrough
          ? { command_topic: `${deviceTopic}/0x0008/0x4010/set`, min: 0, max: 100, step: 1, optimistic: !router }
          : { state_class: 'measurement' })
      }),
      ...discoveryComponent('output_active', 'binary_sensor', {
        name: 'Output Active',
        icon: 'mdi:heat-wave',
        device_class: 'running',
        state_topic: `${deviceTopic}/0x0008/0x4004`, // Level Control / Output State
        payload_on: '1',
        payload_off: '0'
      })
    });
  }

  if (type === TYPE_CLIMATE_SENSOR || (type === TYPE_FLOOR_HEATING_VALVE && options.climate_sensor_serial_no)) {
    const sensorTopic = type === TYPE_CLIMATE_SENSOR ? deviceTopic : `${mqttTopic}/${formatEui(options.climate_sensor_serial_no)}`;
    Object.assign(discovery.components, {
      ...discoveryComponent('temperature', 'sensor', {
        name: 'Temperature', // will automatically get prefixed with the device name

        device_class: 'temperature',
        unit_of_measurement: '°C',
        suggested_display_precision: 1,
        state_topic: `${sensorTopic}/0x0402/0x0000`, // Temperature Measurement / Value
        value_template: '{{ (value | float ) / 100 | round(2) }}',
        state_class: 'measurement'
      }),
      ...discoveryComponent('humidity', 'sensor', {
        name: 'Humidity', // will automatically get prefixed with the device name

        device_class: 'humidity',
        unit_of_measurement: '%',
        suggested_display_precision: 0,
        state_topic: `${sensorTopic}/0x0405/0x0000`, // Relative Humidity / Measurement Value
        value_template: '{{ (value | float ) / 100 | round(2) }}',
        state_class: 'measurement'
      })
    });
  }

  if (type === TYPE_THERMOSTAT || type === TYPE_CLIMATE_SENSOR) {
    Object.assign(discovery.components, {
      ...discoveryComponent('battery_level', 'sensor', {
        name: 'Battery Level', // will automatically get prefixed with the device name
        entity_category: 'diagnostic',

        device_class: 'battery',
        unit_of_measurement: '%',
        suggested_display_precision: 0,
        state_topic: `${deviceTopic}/0x0001/0x0021`, // Power Configuration / Battery Percentage Remaining
        value_template: '{{ (value | float ) / 2 }}',
        state_class: 'measurement'
      })
    });
  }

  if (type !== TYPE_FLOOR_HEATING_VALVE) {
    const diagnosticsTopic = `${mqttTopic}/${formattedEui}`;
    Object.assign(discovery.components, {
      ...discoveryComponent('link_quality', 'sensor', {
        name: 'Link Quality', // will automatically get prefixed with the device name
        entity_category: 'diagnostic',

        icon: 'mdi:signal',
        unit_of_measurement: '%',
        suggested_display_precision: 0,
        state_topic: `${diagnosticsTopic}/0x0B05/0x011C`, // Diagnostics / Last LQI
        value_template: '{{ ((value | float) / 255) * 100 | round(1) }}',
        state_class: 'measurement'
      }),
      ...discoveryComponent('signal_strength', 'sensor', {
        name: 'Signal Strength', // will automatically get prefixed with the device name
        entity_category: 'diagnostic',

        device_class: 'signal_strength',
        unit_of_measurement: 'dBm',
        suggested_display_precision: 0,
        state_topic: `${diagnosticsTopic}/0x0B05/0x011D`, // Diagnostics / Last RSSI
        value_template: '{{ value | int }}',
        state_class: 'measurement'
      }),
      ...discoveryComponent('firmware_version', 'sensor', {
        name: 'Firmware Version',
        entity_category: 'diagnostic',
        enabled_by_default: false,

        icon: 'mdi:chip',
        state_topic: `${diagnosticsTopic}/0x0000/0x4000` // Basic / Software Build ID
      })
    });
  }

  // publish to device discovery topic, see: https://www.home-assistant.io/integrations/mqtt/#discovery-messages
  // config messages are retained, see: https://www.home-assistant.io/integrations/mqtt/#using-retained-config-messages
  await mqttClient.publishAsync(discoveryTopic(formattedDeviceKey),
    JSON.stringify(discovery), { retain: true });
}

let router;
if (env.VILOCAL_ROUTER_SOCKET && (passThrough || routerRequests)) {
  router = createRouterClient(env.VILOCAL_ROUTER_SOCKET, {
    timeout: Number(env.VILOCAL_ROUTER_CLIENT_TIMEOUT_MS ?? 40_000),
    retry: true // retry eligible failures once, reusing the ZCL sequence number
  });
}

const passThroughFormat = router ? 'ember-router' : config.pass_through_format ?? 'json';
for (const { eui, type, id, options } of configDevices.values()) {
  await publishDevice(eui, type, id, options);
}

/**
 * Find the device address corresponding to the given EUI.
 *
 * @param {Buffer|string} eui - The EUI of the device to look up.
 * @param {boolean} reverse - Whether to reverse the byte order of the EUI.
 * @returns {Buffer|undefined} the device address as a buffer if found, otherwise undefined
 */
function findDeviceAddr(eui, reverse) {
  eui = fromHex(eui, reverse); // fromHex checks if eui is a buffer already
  const addr = Object.entries(addressTable).find(([, value]) => Buffer.compare(value, eui) === 0)?.[0];
  return addr ? fromHex(addr, /* reverse=*/true) : undefined;
}

// preserve the ZCL transaction sequence across restarts for all pass-through commands.
const nextZclSeqNo = (() => {
  const zclSeqFile = config.ember_zcl_seq_file ?? config.ember_router_sequence_file ?? '.ember-zcl-seq';
  config.ember_zcl_seq_file === undefined && config.ember_router_sequence_file !== undefined &&
    console.warn('The ember_router_sequence_file setting is deprecated; rename it to ember_zcl_seq_file.');
  let readZclSeq, writeZclSeq = Promise.resolve(), zclSeqNo;

  return async () => {
    await (readZclSeq ??= fs.readFile(zclSeqFile, 'utf8').catch(error => {
      error.code !== 'ENOENT' && console.error(`Could not read ${zclSeqFile}: ${error.message}`);
      return '0';
    }).then(value => {
      zclSeqNo = Number(value.trim().match(/^[+-]?\d+(?:\.\d+)?$/)?.[0] ?? '0') & 0xff;
    }));

    zclSeqNo = (zclSeqNo + 1) & 0xff;
    writeZclSeq = writeZclSeq
      .then(() => fs.writeFile(zclSeqFile, `${zclSeqNo}\n`, { mode: 0o600 }))
      .catch(error => console.warn(`Could not write to ${zclSeqFile}: ${error.message}`));
    return zclSeqNo;
  };
})();

// map a supported /set command to its ZCL write value and optional manufacturer code
function resolveWriteValue(clusterId, attrId, message) {
  if (clusterId === 0x0201 && attrId === 0x0012) { // Thermostat / Occupied Heating Setpoint
    return { value: Math.round(parseFloat(message.payload) * 100) };
  } else if (clusterId === 0x0201 && attrId === 0x4003) { // Thermostat / External Window Open
    const value = { type: 0x10, value: JSON.parse(message.payload) };
    if (typeof value.value !== 'boolean') {
      throw new Error('External Window Open requires a boolean value.');
    }
    return { value, mfgCode: VIESSMANN_MFG_CODE };
  } else if (clusterId === 0x0204 && attrId === 0x0001) { // Thermostat User Interface Configuration / Keypad Lockout
    const value = JSON.parse(message.payload);
    if (value !== 0 && value !== 1) {
      throw new Error('Child Lock requires 0 (off) or 1 (on).');
    }
    return { value };
  } else if (clusterId === 0x0008 && attrId === 0x4010 && message.endpoint !== undefined) { // Viessmann Level Control / Requested Output
    return { value: { type: 0x20, value: JSON.parse(message.payload) }, mfgCode: VIESSMANN_MFG_CODE };
  }
  return undefined;
}

// handle pass-through commands if enabled
let activeSniffer;
if (passThrough) {
  const passThroughOutput = !router && typeof config.pass_through_commands === 'string' ?
    createWriteStream(config.pass_through_commands) : stdout;

  // active sniffing builds and NWK-secures frames locally and streams them (as hex) to ember-sniff
  activeSniffer = passThroughFormat === 'active-sniffing'
    ? await createActiveSniffer({
      tokenFile: config.active_sniffing?.token_file,
      stateFile: config.active_sniffing?.token_state_file,
      networkKey: config.network_key,
      log: logger,
      writeWithoutResponse: config.active_sniffing?.write_without_response ?? false,
      readAfterWrite: config.active_sniffing?.read_after_write ?? true,
      // every frame, including resends, goes to ember-sniff; the command pipe stays a pure data channel: one hex frame per line.
      // routine frames, such as answers to requests, are logged at verbose
      transmit: (frame, { label, attempt, attempts, nwkCounter, macSeqNo, nwkSeqNo, dst16, nextHop, viaParent, lastPollMs, relayFor, route, routine }) => {
        route ??= relayFor
          ? `MAC next hop ${formatShortAddr(nextHop)} (to route on, as ${viaParent ? `the polling parent ${formatShortAddr(relayFor)} of ${formatShortAddr(dst16)}` : formatShortAddr(relayFor)} does not list this adapter in its Link Status)`
          : viaParent
          ? `MAC next hop ${formatShortAddr(nextHop)} (polling parent of ${formatShortAddr(dst16)}, last poll ${(lastPollMs / 1000).toFixed(1)} s ago)`
          : `MAC next hop ${formatShortAddr(nextHop)} (direct: no poll from ${formatShortAddr(dst16)} seen)`;
        passThroughOutput.write(frame.toString('hex') + '\n', error => {
          // diagnostics to stderr, once the frame is handed to the transport (not yet sent, nor confirmed by the device)
          if (error) {
            logger.warn(`Active sniffing: could not write ${label} to the transport: ${error.message}`);
          } else {
            logger[routine ? 'verbose' : 'info'](`Active sniffing: wrote ${label} to the transport (${attempt > 1 ? `attempt ${attempt} of ${attempts}, ` : ''}NWK frame counter ${nwkCounter}, ${frame.length} bytes, MAC seq ${macSeqNo}, NWK seq ${nwkSeqNo}, ${route})`);
          }
        });
      }
    })
    : undefined;

  // Every format that addresses devices on the network sends a ZCL payload through `sendZcl`. Only --router
  // returns the device's reply, which `confirmed` publishes; only active sniffing reads a delivered write back.
  let passThroughWrite, sendZcl;
  switch (passThroughFormat) {
    case 'json':
      passThroughWrite = message => passThroughOutput.write(JSON.stringify({
        ...message,
        eui: message.formattedEui,
        formattedEui: undefined,
        addr: message.addr ? toHex(message.addr) : undefined
      }) + '\n');
      break;
    case 'ember-router':
      sendZcl = async ({ addr, endpoint = 1, clusterId, payload, confirmed }) => {
        const packet = {
          destination: addr.readUInt16BE(0),
          destinationEndpoint: endpoint,
          profileId: 260, // Zigbee Home Automation (HA) profile ID
          clusterId,
          payload
        };
        if (router) {
          await confirmed?.(await router.request(packet));
        } else {
          passThroughOutput.write(encodePacket(packet));
        }
      };
      break;
    case 'active-sniffing': {
      // the transport (FIFO) opens only once ember-sniff holds its read end; it may already be open here
      if (passThroughOutput !== stdout) {
        const logOpen = () => logger.info(`Active sniffing: opened the transport ${config.pass_through_commands}`);
        passThroughOutput.pending ? passThroughOutput.once('open', logOpen) : logOpen();
      }
      passThroughOutput.on('error', error => logger.warn(`Active sniffing: transport ${passThroughOutput === stdout ? 'stdout' : config.pass_through_commands} failed: ${error.message}`));
      activeSniffer.writeWithoutResponse && logger.info('Active sniffing: writing with Write Attributes No Response and no APS ACK request; a captured relay is the only delivery evidence');
      activeSniffer.readAfterWrite && logger.info('Active sniffing: reading each written attribute back once the write is delivered, as Vitoconnect does');
      logger.info('Active sniffing: answering what is sent to this adapter as a router, and sending its Link Status every 15 s once capture runs');
      activeSniffer.capturing.then(() => activeSniffer.startLinkStatus());
      // builds, transmits and follows the frame's delivery, resending it if a parent could not deliver it
      sendZcl = ({ addr, endpoint, clusterId, payload, label, readBack }) =>
        activeSniffer.send({ addr, payload, cluster: clusterId, endpoint, label, readBack });
      break;
    }
    default:
      throw new Error(`Unsupported pass_through_format: ${config.pass_through_format}`);
  }

  // write the attribute of a /set command
  passThroughWrite ??= async message => {
    if (!message.addr) {
      logger.warn(`Command message for device with EUI ${message.formattedEui} cannot be sent because the NWK address is missing in the address table. In case the device exists the address table will update automatically.`);
      return; // messages without an address cannot be addressed on the network
    }

    const clusterId = fromHex(message.cluster).readUInt16BE(0),
      attrId = fromHex(message.attribute).readUInt16BE(0);
    const resolved = resolveWriteValue(clusterId, attrId, message);
    if (!resolved) {
      logger.warn(`Unsupported cluster ${message.cluster} and / or attribute ${message.attribute} to send`);
      return;
    }
    const { value, mfgCode } = resolved;
    const { payload, confirm } = attributeCommand('write', clusterId, attrId, await nextZclSeqNo(), value,
      { mfgCode, noResponse: activeSniffer?.writeWithoutResponse });
    await sendZcl({
      addr: message.addr,
      endpoint: message.endpoint ?? 1,
      clusterId,
      payload,
      label: `${message.cluster}/${message.attribute} for ${message.formattedEui}`,
      confirmed: reply => pubAttr(message.formattedEui, message.cluster, message.attribute, confirm(reply), message.endpoint),
      // read the attribute back once the write is delivered (active sniffing's read_after_write)
      readBack: async () => attributeCommand('read', clusterId, attrId, await nextZclSeqNo(), undefined, { mfgCode }).payload
    });
  };

  // the thermostats never report External Window Open, and Vitoconnect never reads it, so read it once for the
  // Home Assistant switch, e.g. after a restart: each thermostat with a known NWK address, one at a time, in
  // rounds of 3 minutes until it answered. later changes come from ViLocal's own writes. only where ViLocal
  // can send a read: with --router (the reply is published) or active sniffing (the capture publishes it)
  if (router || activeSniffer) {
    const pollSeconds = 180, pollExternalWindowOpen = async device => {
      const formattedEui = formatEui(device.eui);
      try {
        const { payload, confirm } = attributeCommand('read', 0x0201, 0x4003, await nextZclSeqNo(), undefined,
          { mfgCode: VIESSMANN_MFG_CODE });
        await sendZcl({
          addr: findDeviceAddr(device.eui, /* reverse=*/true),
          clusterId: 0x0201,
          payload,
          label: `poll of 0x0201/0x4003 for ${formattedEui}`,
          confirmed: reply => {
            device.externalWindowOpen = confirm(reply);
            return pubAttr(formattedEui, '0x0201', '0x4003', device.externalWindowOpen);
          }
        });
      } catch (error) {
        logger.warn(`Could not poll External Window Open of ${formattedEui}: ${error.message}`);
      }
    };
    const startPolling = () => {
      const stopPolling = startAttributePolling({
        intervalSeconds: pollSeconds,
        devices: () => [...knownDevices.values()].filter(({ eui, type, unpublished, externalWindowOpen }) =>
          type === TYPE_THERMOSTAT && !unpublished && externalWindowOpen === undefined && findDeviceAddr(eui, /* reverse=*/true)),
        read: pollExternalWindowOpen,
        log: logger.warn
      });
      setTimeout(stopPolling, 60 * 60 * 1000).unref(); // as a safety net, stop after an hour, even if a thermostat never answered
    };
    activeSniffer ? activeSniffer.capturing.then(startPolling) : startPolling();
  }

  let resendMessage;
  process.on('SIGUSR2', () => {
    resendMessage && resendMessage();
    resendMessage = null;
  });

  await mqttClient.subscribeAsync(`${mqttTopic}/+/+/+/set`,
    // in MQTT protocol version 5, we can specify to essentially "ignore" retain for set message
    mqttClient.options?.protocolVersion === 5 ? { rap: true, rh: 2 } : {}
  ); // device EUI or device key (e.g. device EUI + endpoint) / cluster / attribute / set
  mqttClient.on('message', async (topic, message, packet) => {
    if (packet?.retain || !topic.startsWith(`${mqttTopic}/`) || !topic.endsWith('/set')) {
      return;
    }

    const [deviceKey, cluster, attr, extraPath] = topic.slice(mqttTopic.length + 1, -4).split('/');
    const device = parseDeviceKey(/^[\da-f]{16}$/i.test(deviceKey) ? formatEui(deviceKey) : deviceKey);
    if (!device || !cluster || !attr || extraPath !== undefined) {
      return;
    }

    const { formattedEui, endpoint } = device;
    const eui = fromHex(formattedEui, /* reverse=*/true), addr = findDeviceAddr(eui);
    (resendMessage = async () => {
      try {
        await passThroughWrite({
          eui, formattedEui, addr, cluster, attribute: attr, payload: message.toString(), topic, endpoint
        });
      } catch (error) {
        console.warn(`Could not forward ${topic}: ${error.message}`);
      }
    })();
  });
}

const formatAttrBuffer = buffer => bufferFormat(buffer, config.buffer_format ?? 'hex');
async function pubAttr(eui, cluster, attr, value, endpoint) {
  const formattedValue = Buffer.isBuffer(value) ? formatAttrBuffer(reverseEndian(value)) : value;
  const deviceKey = formatDeviceKey(formatEui(eui), endpoint), topic = `${mqttTopic}/${deviceKey}/${cluster.toLowerCase()}/${attr.toLowerCase()}`;
  await mqttClient.publishAsync(topic, Buffer.isBuffer(formattedValue) ? formattedValue : String(formattedValue),
    { retain: config.retain_state ?? false });

  // update the valve position if applicable (valvePositions.update will check if the attribute actually corresponds to a valve update or not)
  cluster.toLowerCase() === '0x0201' && await valvePositions.update(deviceKey, Number(attr), value);
}

if (routerRequests && router) {
  await subscribeAttributeCommands({
    mqttClient, mqttTopic, router,
    resolveDest: eui => findDeviceAddr(eui, /* reverse=*/true)?.readUInt16BE(0),
    nextSeqNo: nextZclSeqNo,
    pubAttr
  });
}

// set the pre-configured network key
config.network_key && pk(config.network_key);

// process capture packets
const capEmitter = await processCap(config.named_pipe ?? stdin, {
  // active sniffing learns sleepy devices' parents and traces its own frames from the capture; all packets pass
  filter: activeSniffer && (context => {
    const observation = activeSniffer.observe(context);
    observation && logger.verbose(observation);
    return true;
  }),
  unwrapLayers: config.unwrap_layers ?? [],
  bufferFormat: formatAttrBuffer,
  emit: ['attribute'],
  out: {
    log: [config.log_level ?? 'warn'].flat(),
    mqtt: {
      client: mqttClient,
      topic: (topic, { eui, cluster, packet, write, attr }) => {
        const nwk = (packet.wpan ?? packet).zbee_nwk, aps = nwk?.zbee_aps, endpoint = write ? aps?.dst : aps?.src,
          clusterId = cluster.readUInt16BE(0), attrId = attr.id.readUInt16BE(0);
        const waitForWriteResponse = router && write && nwk?.src?.readUInt16LE(0) !== 0x0000; // keep ViCare coordinator writes
        switch (true) {
          case waitForWriteResponse && clusterId === 0x0008 && attrId === 0x4010: // Level Control / Requested Output
          case waitForWriteResponse && clusterId === 0x0201 && attrId === 0x4003: // Thermostat / External Window Open
          case waitForWriteResponse && clusterId === 0x0204 && attrId === 0x0001: // Thermostat UI Configuration / Keypad Lockout
            return false;
          case !eui || endpoint === undefined:
            break;
          case clusterId === 0x0008: // Level Control
          // keep the floor heating controller's endpoint 1 temperature reports on its bare EUI.
          case clusterId === 0x0201 && attrId === 0x0000 && (write || endpoint !== 1) &&
              knownDevices.get(formatEui(eui))?.type === TYPE_FLOOR_HEATING_CONTROLLER: {
            const deviceKey = formatDeviceKey(formatEui(eui), endpoint);
            return `${mqttTopic}/${deviceKey}/${toHex(cluster)}/${toHex(attr.id).toLowerCase()}`;
          }
        }

        return `${mqttTopic}/${topic.slice(topic.indexOf('/') + 1)}`;
      },
      retain: config.retain_state ?? false
    }
  }
});
capEmitter.on('end', async () => {
  router?.close();
  await valvePositions.flush();
  // close the MQTT client, as soon as the stream ends
  await mqttClient.end();
});
capEmitter.on('attribute', async function(attr, context) {
  const { eui, addr, cluster, packet, write } = context;
  if (!eui || !cluster || !attr.id) {
    return;
  }

  let type;
  switch (cluster.readUInt16BE(0)) {
    case 0x0201: // Thermostat
      type = TYPE_THERMOSTAT;
      // ZBTK publishes the raw attribute after this event. The range update runs on its async queue.
      valvePositions.update(formatEui(eui), attr.id.readUInt16BE(0), attr.value);
      break;
    case 0x0402: case 0x0405: // Temperature Measurement / Relative Humidity
      type = TYPE_CLIMATE_SENSOR;
      break;
    case 0x0008: // Level Control, of a floor heating valve
      type = TYPE_FLOOR_HEATING_VALVE;
      break;
    default:
      return; // ignore any other clusters, such as Diagnostics, etc.
  }

  // a floor heating controller reports its valves' attributes on their endpoints, its own (e.g. the supply temperature) on endpoint 1
  const aps = (packet?.wpan ?? packet)?.zbee_nwk?.zbee_aps, endpoint = write ? aps?.dst : aps?.src;
  endpoint > 1 && (type = TYPE_FLOOR_HEATING_VALVE); // anything we receive on another endpoint is considered a floor heating valve

  const valve = type === TYPE_FLOOR_HEATING_VALVE, formattedEui = formatEui(eui),
    deviceKey = formatDeviceKey(formattedEui, valve ? endpoint : undefined);
  if (!knownDevices.has(deviceKey)) {
    console.warn(`Received attributes from unknown ${type.replaceAll('_', ' ')} with serial number "${deviceKey}". Consider adding it to the "${ configFile }" file to provide a better device discovery record. Device will ${ (config.publish_unknown_devices ?? true) ? 'be published using generic information' : 'not be published, as "publish_unknown_devices" is set to "false"' }.`);
    if (config.publish_unknown_devices ?? true) {
      const device = knownDevices.get(formattedEui);
      if (valve && device?.type !== TYPE_FLOOR_HEATING_CONTROLLER) {
        // until its first valve reports, a controller shows up as a radiator thermostat: remove it, then add the controller
        device && await mqttClient.publish(discoveryTopic(formattedEui), '', { retain: true });
        await publishDevice(eui, TYPE_FLOOR_HEATING_CONTROLLER);
      }

      await publishDevice(eui, type, valve ? `${endpoint}` : undefined, valve ? { endpoint } : undefined);
    } else {
      // add it to the known-device list anyways / without publishing it to
      // device discovery, in order to not repeat log outputs for this device
      knownDevices.set(deviceKey, { eui, type, unpublished: true });
    }
  }

  if (type === TYPE_THERMOSTAT && attr.id.readUInt16BE(0) === 0x4003) { // External Window Open
    knownDevices.get(deviceKey).externalWindowOpen = attr.value; // known now, no need to poll it
  }

  // retain the device's NWK address for the next start, as it sent it itself (a write goes to where the sender believes it is)
  const prevFormattedAddr = deviceStates.get(formattedEui, 'addr');
  if (!write && (!prevFormattedAddr || compareHex(addr, prevFormattedAddr) !== 0)) {
    // drop the previous address, e.g. after the device rejoined, so commands go to the new one
    const prevAddr = prevFormattedAddr && fromHex(prevFormattedAddr, /* reverse=*/true).toString('hex');
    prevAddr && addressTable[prevAddr]?.equals(fromHex(formattedEui, /* reverse=*/true)) && delete addressTable[prevAddr];
    await deviceStates.set(formattedEui, 'addr', toHex(addr))
      .catch(error => logger.warn(`Could not retain the address of ${formattedEui}: ${error.message}`));
  }
});
