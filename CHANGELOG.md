# Changelog

This file documents all *major & minor* releases. For revisions, please consult the [commit history](https://github.com/kristian/ViLocal/commits/main).

## [3.11] - 2026-12-13

ViLocal now retains its own state of each device as one JSON object in `<mqttBase>/<EUI>/vilocal_state`. It holds the device's Zigbee network address, so after a restart ViLocal can send commands and publish attributes right away, instead of waiting for each device to show up in the capture first. It also holds a thermostat's learned valve range: on the first start, ViLocal moves the range from `<mqttBase>/<EUI>/valve_position/attributes` there and removes the old topic.

## [3.10] - 2026-12-05

Rename the floor heating configuration section from `[floor_thermostats]` to `[floor_heating_valves]`. ViLocal no longer reads `[floor_thermostats]`, so rename the section in your configuration when upgrading. The entries stay the same: `endpoint` is the zone number shown in the ViCare app, from 1 to 6.

## [3.9] - 2026-12-03

Remove the router keepalive: `start.sh` no longer accepts `--router-keepalive`, so drop it from your launch command. Vitoconnect never asked for the reports it sent. It checks its routers with routing table requests instead, which a shared adapter cannot answer while it captures, so the ViCare app may show its router as timed out between writes.

When actively sniffing, the ViCare app now shows the router online, because the adapter does what a router does: it sends a Link Status every 15 seconds, acknowledges the messages that ask for it, answers Vitoconnect's routing table requests, and answers Vitoconnect's other requests the way Ember Router's `--answer-coordinator-requests` does. This requires Ember Router 2.7.2 and an adapter paired with `-m UBISYS_TECHNOLOGIES_GMBH`, as the set-up describes. Fix the frame counter for active sniffing (already released in 3.8.3): the token backup stores it in blocks of 4096, so ViLocal sent with counters far below the adapter's own, and routers that had heard the adapter before dropped its messages as replays. ViLocal now continues at the next block, as the adapter does after a restart, and rewrites the backup only once per block.

All write paths now send commands the same way, so a `/set` command and the External Window Open poll behave alike with Ember Router and with active sniffing.

## [3.8] - 2026-12-01

Add an active-sniffing write mode so a single EmberZNet adapter can sniff and transmit at the same time, without switching modes or re-joining the network. Select it with `pass_through_format = "active-sniffing"` and an `[active_sniffing]` section. ViLocal builds and network-secures each IEEE 802.15.4 frame locally from the adapter's NVM3 token backup — using the adapter's own identity and the outgoing frame counters read from that file — and streams the frame to `ember-sniff`, which transmits it with `mfglibInternalSendPacket`. The frame counters are advanced and persisted back into the token backup on every send, so a restart never reuses a counter and the backup stays re-importable into a router. Requires Ember Router 2.6 (its `tokens` command creates the backup) and Ember Sniff 1.6. Frames for sleepy end devices are handed to the parent router the device was last seen polling, and ViLocal reports MAC acknowledgments, relays and replies for its frames from the capture. A frame a parent could not deliver, or that shows no relay or reply within 12 seconds, is resent up to twice with a new frame counter. Optionally, `write_without_response = true` writes with Write Attributes No Response and without APS acknowledgment request, so devices send nothing back to the sniffing adapter (requires ZBTK 3.2.1). `start.sh --router-keepalive MINUTES` now also works for active sniffing: ViLocal sends the router keepalive through the sniffing adapter, so the ViCare app no longer shows the router as timed out. A MAC acknowledgment now confirms frames sent straight to their destination, such as the keepalive to Vitoconnect.

Rename the ZCL sequence file from `.ember-router-seq` to `.ember-zcl-seq` (`ember_zcl_seq_file`), now shared by every write path. `start.sh` renames an existing `.ember-router-seq` on first launch. A configured `ember_router_sequence_file` is still read, with a deprecation warning.

Upgrade ZBTK to 3.2 for packet serialization.

The npm package now contains only the files the `vilocal` command needs.

## [3.7] - 2026-11-25

Add German device and entity labels for Home Assistant MQTT discovery. English remains the default. Set the `LANGUAGE` environment variable to `de` before starting ViLocal to use German labels. Configured names and suggested areas are used as entered.

ViLocal now adapts learned valve position ranges for ViCare radiator thermostats. Once the observed travel exceeds 500 steps, the range can continue growing in either direction up to 600 steps. Readings beyond that limit shift the range by the excess, so Home Assistant can keep estimating valve positions. ViLocal also reuses the previous range when a calibration sweep ends without identifying a new closed position.

Shared-adapter keepalive sends a Basic attribute report and an inactive Identify report to Vitoconnect. Ember Router 2.4.2 can listen for follow-up requests for five seconds after the reports are sent. The shared-adapter examples use a 60-minute keepalive interval.

## [3.6] - 2026-11-25

- Add an External Window Open switch for ViCare radiator thermostats. Home Assistant and MQTT automations can use external contact sensors to set or clear the thermostat's own window-open input. The Window Open sensor continues to show the thermostat's reported state.
- Add Identification Mode and Installation Mode diagnostic binary sensors for ViCare radiator thermostats. Expose Child Lock as a switch with command forwarding enabled and as a read-only binary sensor with forwarding disabled. These entities are disabled by default.
- Disable Firmware Version and Lifetime Motor Steps by default on discovery.
- Make Valve Position and Target Valve Position require both valve data and ViLocal's general MQTT availability when the general availability topic is enabled.
- Use nine-byte ViCare zone IDs in MQTT topics for floor thermostat zones. Link each zone to its floor controller in Home Assistant. The controller shows diagnostics and a read-only Supply Temperature sensor for the manifold supply pipe.

## [3.5] - 2026-11-24

Add support for ViCare floor thermostats. Each configured controller endpoint gets its own Home Assistant device with a requested output level, a separate reported output state, and optional room temperature and humidity from a climate sensor. Enable the existing command forwarding to send actuator requests through ember-router.

## [3.4] - 2026-11-24

- Add Valve Position and Target Valve Position diagnostics for ViCare radiator thermostats. ViLocal learns and retains per-thermostat motor bounds, shows estimates once the observed span exceeds 500 steps, and uses calibration sweeps to find the closed position sooner.
- Add Lifetime Motor Steps from the raw thermostat counter and Firmware Version from the reported software build ID.

Shared-adapter keepalive now sends a Basic Power Source report from the paired Ember router to Vitoconnect. Enable it with the existing `--router-keepalive MINUTES` option when using `--router` or binary `--forward`. Send the first shared-adapter keepalive at startup, before packet capture begins.

## [3.3] - 2026-11-21

Add per-attribute MQTT reads and writes for `--router` in shared and dedicated setups. Publish successful reads and accepted write values to the existing EUI-based state topics. Upgrade ZBTK to 3.0.1 for attribute type lookup and encoding.

## [3.2] - 2026-11-21

Add `start.sh --router` for binary request and response over a local socket with a dedicated or shared adapter.

## [3.1] - 2026-11-21

Add optional shared-adapter router keepalive with `--router-keepalive MINUTES`. The `ember-router` pass-through format now uses binary a packets package format and requires `ember-router` 2.1 or later. Use of a generic `json` format stays available for custom consumers of ViLocals command output, but cannot be used for `ember-router` <2.1 any longer.

## [3.0] - 2026-11-19

> [!NOTE]
> This major release introduces support for controlling thermostats. In case you are already using an EmberZNet based adapter for capturing ZigBee traffic, the same adapter can be used for controlling your thermostats as well, following the set-up instructions in the documentation. Using a dedicated adapter for control is possible and recommended for more reliable operation. Both operation modes are described in the documentation.

Enable support for controlling climate controls for thermostats through ember-router. Bump dependencies and Yarn to latest versions.

## [2.5] - 2026-09-15

Add action to climate control for thermostats. Set minimum and maximum temperature limits, as well as the temperature unit for climate controls.

## [2.4] - 2026-08-30

Add `retain_state` option to configuration, which allows to retain the state of all thermostats / climate sensors in the MQTT broker. By default, neither ViLocal nor your MQTT broker will retain the state of the devices, which means that after a restart of your MQTT broker, re-publishing the state of all device attribute might take up to 24 hours, depending on how often the information is sent / captured by ViLocal.

Add support for `ZBTK_PARSE_FILTER_DST_PAN` environment variable, which allows to filter out all packets that are not destined for the configured PAN ID. This is useful if you have multiple ZigBee networks in range, and want to filter out all packets that are not destined for your configured PAN ID.

## [2.3] - 2026-08-03

Bump `zbtk` to 2.6 to fix publishing of unsafe EUI to address table.

## [2.2] - 2026-07-01

Add reference to Home Assistant app to README.md and bump dependencies with a new minimum Node.js version of 22.

## [2.1] - 2026-02-17

Add heating demand value to thermostat entities. The thermostats will indicate if there is a heating demand. "0" meaning off / no heating demand and "7" meaning maximum heating demand. This is a direct reading from the "PI Heating Demand" value of the thermostat, which is taken from the internal feedback loop. So the value does not necessarily correspond to the actual heating output / valve position of the thermostat, but rather a indication that the thermostat is noticing more heating is necessary to reach the set target temperature. Note, in the ViCare app, this value is used to indicate the little "red bubbles" for the thermostats.

## [2.0] - 2025-11-24

Breaking Change: Upgrade ZigBee Toolkit (ZBTK) to major version 2, implicitly requiring the minimum Node.js version to be 20 now. The major change in upgrading the toolkit version to 2, was that the toolkit no longer captures own data, but requires a piped-in (P)CAP stream. This opens up the framework (and ViLocal implicitly) for more [supported & tested capture devices](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md). However this will require to change your ViLocal installation, to switch over to the new pipe mechanism. The old `device` (and `buffer_size`) options in the configuration are no longer supported.

## [1.2] - 2025-02-19

Add window open detection to thermostats.

## [1.1] - 2025-02-19

In addition to the climate platform, expose thermostat readings as sensors

## [1.0] - 2025-02-19

Initial release
