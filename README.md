# **ViLocal** /  Local integration of Viessmann ViCare into MQTT + Home Assistant Device Discovery

<img src="thermostat.png" alt="Thermostat" width="49.5%"> <img src="climate_sensor.png" alt="Climate Sensor" width="49.5%">

> [!IMPORTANT]
> Neither this project, nor its author(s) have any affiliation with Viessmann (Group GmbH & Co. KG), ViCare, its products, or subsidiaries in any way, shape, or form. The projects efforts have been solely achieved through reverse engineering and by making use of the public / open source ZigBee specification. Whilst the goal of this project was, to provide local access to ViCare networks without interfering with the inner workings of the ViCare system, no warranty or guarantee can be given or provided. Use this project entirely at your own risk. There is no financial or commercial interest behind this work.

> [!TIP]
> ViLocal is also available as a [**Home Assistant App Version**, feel free to check it out](https://github.com/kristian/ViLocal-ha_app)!

> [!NOTE]
> This project is based on the open-source [ZigBee Toolkit for Node.js](https://www.npmjs.com/package/zbtk).

## Introduction

**Welcome!** This project aims to make smart home components of [Viessmann's ViCare](https://www.viessmann.de/de/produkte/steuerung-und-konnektivitaet/vicare-app/komponenten.html), like thermostat vales (TRVs) and climate (temperature / humidity) sensors available for local use, without requiring any connection to the Viessmann servers / APIs and / or the internet. Viessmann has been [particularly "hesitant"](https://community.viessmann.de/t5/Getting-started-programming-with/Home-Assistant-Integration-von-ViCare-Sensoren-und-ViCare/m-p/521061) providing local access to ViCare components. This resulted in being stuck either not integrating the components into home automation (like Home Assistant), or buying into their paid API plans, starting with the very expensive "Advanced API" subscription, to be able to get access to the components, whilst still being stuck to internet-only access to the components trough their API.

Due to the [zero-install](https://yarnpkg.com/features/caching#zero-installs) approach provided by the Node.js package manager used (Yarn), ViLocal aims to work without any connection to the internet. As a result you will be able to download this repository, copy it to a USB stick, or directly onto your Raspberry PI and are ready to go capturing network traffic from your ViCare network.

### How does ViLocal work?

ViLocal utilizes the [ZigBee Toolkit for Node.js](https://www.npmjs.com/package/zbtk) and a technique widely known as "ZigBee Sniffing" to capture any communication between the ViCare devices and the ViCare bridge / coordinator Vitoconnect. The downside being that specialized hardware (see [Tested Devices](#tested-devices)) is required, in order to be able to sniff into the Viessmann ZigBee network. However, the major upside of this approach is, that it is *completely non-intrusive*, meaning, ViLocal doesn't interfere with any of the internal workings of your ViCare / Viessmann network and that is fully local / requires no connectivity to the internet or Viessmann's APIs. Passive capture is invisible to devices on the network.

Any captured attributes are then sent to your local (or remote, heck...) MQTT Broker and can be consumed by any home automation software, like Home Assistant. ViLocal implements the [MQTT (Device) Discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery) protocol, to expose any found and / or configured thermostats and climate sensors automatically. If configured with the Home Assistant MQTT integration, Home Assistant will automatically pick up all found devices and create sensors / entities for them.

> [!NOTE]
> Whilst only certain attributes are being visualized through the device discovery feature, all parameters read from, written to, or reported by your devices will be published via MQTT. This includes all hidden / vendor-specific attributes of our Viessmann ViCare devices.

ViLocal uses passive capture to monitor thermostats and climate sensors. To change a thermostat setpoint or use an external window sensor, you can opt into [forwarding commands to a Zigbee router](#5-optional-enable-thermostat-writes).

## Set-Up / Installation

This guide describes how to set-up ViLocal using a Raspberry Pi and a Home Assistant OS installation. Due to the open and widely adopted nature of MQTT, a similar set-up on any other hardware, a VM or similar should be possible.

> [!TIP]
> Please also find a [practical guide in German](https://github.com/kristian/ViLocal/wiki/Praxisleitfaden-(Deutsch)) or [English](https://github.com/kristian/ViLocal/wiki/Practical-Guide-(English)), on how to set-up ViLocal from scratch from an end-user's perspective, on the Wiki of this repository.

### 1. Set-up your Hardware for ZigBee Sniffing

The first step is to set-up your ZigBee sniffing hardware. This set-up is done on a clean Raspberry Pi with Raspberry Pi OS Lite (aka Raspbian w/o a desktop environment), however as mentioned beforehand, it should work on similar hardware / VMs as well.

Choose a capture device from the [Tested Devices](#tested-devices) and follow its set-up instructions in the ZigBee Toolkit's [list of tested capture devices](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md). Every capture device can read your ViCare devices. An EmberZNet adapter, marked ✅ in a "Writing" column, also gives you the easiest way to find your network key in step 2 and lets you change thermostat settings in step 5. Adapters connected via Ethernet / PoE can be placed anywhere in your house and need no drivers. Keep the adapter's firmware up to date, for example with the OTA update in its web interface.

Install [Node.js](https://nodejs.org/en/download) 22.12.0 or later, preferably an LTS version. Check the current engine requirement in [`package.json`](package.json). Any installation method from the Node.js website works. To [run ViLocal as a service](#4-run-vilocal-as-a-service), a system-wide installation is easiest, because the service runs as `root` and then finds `node` and the globally installed tools. Version managers such as nvm install Node.js for your user only.

On Debian-based systems, such as Ubuntu or Raspberry Pi OS, you can install Node.js system-wide from the [NodeSource](https://github.com/nodesource/distributions) package repository:

```bash
cd
curl -fsSL https://deb.nodesource.com/setup_24.x -o nodesource_setup.sh
sudo -E bash nodesource_setup.sh
sudo apt-get install -y nodejs
```

> [!NOTE]
> On a Raspberry Pi, use the 64-bit Raspberry Pi OS. Node.js 24 and later has no builds for 32-bit ARM, so older models such as the Raspberry Pi 1 and Zero / Zero W can't run it.

Verify with `node -v`, then install and enable corepack (Node.js 25 and later no longer include it):

```bash
node -v
sudo npm install -g corepack
sudo corepack enable
```

The `npm install -g` commands in this guide use `sudo`, because a system-wide Node.js installation belongs to `root`. Running the installed tools doesn't need `sudo`. If you installed Node.js with a version manager, leave out `sudo`.

> [!TIP]
> To open a USB adapter's serial port (e.g. `/dev/ttyUSB0`) without `sudo`, your user needs to be in the `dialout` group. Add it with `sudo usermod -aG dialout "$USER"`, then log out and back in. Raspberry Pi OS already adds its default user to this group.

Then install the command line tools used in this guide:

```bash
sudo npm install -g zbtk ember-sniff ember-router
```

- [`zbtk`](https://github.com/kristian/zbtk), the ZigBee Toolkit, decodes captured traffic and creates install codes.
- [`ember-sniff`](https://github.com/kristian/ember-sniff) captures with an EmberZNet adapter.
- [`ember-router`](https://github.com/kristian/ember-router) pairs an EmberZNet adapter with your ViCare network as a router and sends thermostat commands.

With another capture device, you don't need `ember-sniff`. Instead, follow the remaining set-up steps for your device in the [list of tested capture devices](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md).

### 2. Find the Channel and Network Key of your ViCare Network

To read your ViCare network, ViLocal needs two things: the channel the network uses, and the so called "Network Key", which encrypts the traffic in the network. There are two ways to find them:

- **Recommended: pair your adapter as a router.** If your capture device is an EmberZNet adapter (see [Tested Devices](#tested-devices)), add it to your ViCare network as a repeater. The network then hands it the key, and Ember Router shows you the channel and the key. You need this pairing anyway if you later want to change thermostat settings ([step 5](#5-optional-enable-thermostat-writes)).
- **Fallback: sniff the key while a device joins.** This works with every capture device and adds nothing to your network. However, it needs a spare ViCare device, or you re-pair one of your thermostats. Use it if your capture device can't act as a router (such as the Ubisys stick), if you want to keep your set-up purely passive, or if pairing the adapter fails.

> [!NOTE]
> The paired adapter shows up as a repeater in the ViCare app. If you only read your devices and don't enable writes in step 5, the app shows this repeater as offline, because an adapter that only captures can't answer the network. If that bothers you, use the fallback.

#### Pair your Adapter as a Router

Ember Router makes an EmberZNet adapter a router of your ViCare network. One adapter is enough: with a single adapter, pair the one you capture with. With two adapters, pair the one that will send the commands. See the "Writing via Ember Router" column in [Tested Devices](#tested-devices) for the adapters tested as a router.

> [!IMPORTANT]
> **Keep your adapter on its coordinator firmware.** EmberZNet adapters ship with Zigbee coordinator firmware (also called NCP firmware), and Ember Router needs exactly this firmware to run the adapter as a router. Do **not** flash a router firmware. If your adapter or its web interface lets you choose between a coordinator and a router mode, **leave it in coordinator mode**. With router firmware or in router mode, pairing and writing do not work.

Stop any process using the adapter, such as `ember-sniff` or ViLocal, before pairing. Pairing needs Ember Router 2.8.1 or later, which you installed in [step 1](#1-set-up-your-hardware-for-zigbee-sniffing). Check its version, then set the adapter's address:

```bash
ember-router --version
ADAPTER=tcp://192.168.1.42:6638
```

Replace `ADAPTER` with your adapter's TCP address or serial port. Run the following steps in the same shell, so the variables are available throughout set-up. The install-code and link-key commands use `zbtk`, which you installed in step 1. If your adapter is already paired with your ViCare network, skip to step 6.

1. Generate a random install code with a valid checksum. Keep the printed code for the ViCare app.

   ```bash
   INSTALL_CODE=$(zbtk ic generate)
   printf '%s\n' "$INSTALL_CODE"
   ```

2. Derive the link key from the full install code, including its checksum.

   ```bash
   LINK_KEY=$(zbtk ic link "$INSTALL_CODE")
   ```

3. For a fresh setup, reset the adapter and copy the EUI64 it prints. `reset --yes` erases saved network membership and NVM3 tokens.

   ```bash
   ember-router reset -p "$ADAPTER" --yes
   ```

4. In the ViCare app, go to **Einstellungen → Komponenten hinzufügen → ViCare Smart Climate Komponente** and select **ViCare Repeater (Unterputz)**. Enter the adapter's EUI64 and the install code from step 1.

5. When the app asks you to press the pairing button, start the join using the derived link key.

   ```bash
   ember-router join -p "$ADAPTER" -l "$LINK_KEY" \
     -m UBISYS_TECHNOLOGIES_GMBH --answer-interview
   ```

   The join command can exit before ViCare finishes adding the repeater. Wait for the app to complete setup before using the adapter again.

6. Show the channel and the network key.

   ```bash
   ember-router tokens -p "$ADAPTER" --show-network-key
   ```

   This only reads the adapter and changes nothing. It prints, for example:

   ```text
   Adapter EUI64: 00124b0001020304
   Network: PAN 0x8cde on channel 19.
   Network key: 7c3e9a41d05b28f6e4a1c9073b5d82fe (key sequence number 0). Keep it private.
   ```

   Note the channel, `19` in this example, and the network key. Keep the key private: anyone who has it can read your ViCare network.

> [!TIP]
> If you came here from [step 5](#5-optional-enable-thermostat-writes) to enable thermostat writes, your adapter is now paired. Continue with the [minimal set-up](#minimal-set-up).

To check that capturing works, capture with the key. With two adapters, use your capture adapter's address instead of `$ADAPTER`:

```bash
export ZBTK_CRYPTO_PKS=7c3e9a41d05b28f6e4a1c9073b5d82fe
ember-sniff -p "$ADAPTER" -c 19 | zbtk cap --log attribute
```

After a while (depending on how busy your ZigBee network is), you should see attributes of your ViCare devices, such as their temperatures. Stop it with Ctrl+C.

<details>
<summary><b>Fallback: Sniff the Network Key while a Device Joins</b></summary>

Find the channel of your network first, then capture the network key while a ViCare device joins.

Follow the [application example of the ZigBee Toolkit](https://github.com/kristian/zbtk?tab=readme-ov-file#application-examples) to find the ZigBee channel your ViCare network uses.

Depending on the [capture device](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md) you use, switching channels might be slightly different. However essentially it always comes down to changing a parameter to switch the channel and trial and error iterating through all possible channels 11-26, until you find the channel ZigBee data is transmitted on:

```bash
ember-sniff -p tcp://192.168.1.42:6638 -c 11 | tcpdump -vvv -r -
# ... repeat until you found the channel sending ZigBee data
ember-sniff -p tcp://192.168.1.42:6638 -c 12 | tcpdump -vvv -r -
# ...
```

Wait for a couple of seconds (depending on how busy your ZigBee network is), if you don't see any traffic, try with the next channel until you see packets. Afterwards you can already try to run the ZigBee Toolkit to see the parsed output of your network:

```bash
> ember-sniff -p tcp://192.168.1.42:6638 -c 19 | zbtk cap

{"protocol_id":"EX","version":2,"type":1,"channel_id":19,"device_id":65534,"lqi_mode":0,"lqi":170,"time":{"$hex":"d84f13c651a43783"},"seqno":3236,"length":12,"wpan":{"fcf":{"$hex":"6388"},"fc":{"reserved":false,"pan_id_compression":true,"ack_request":true,"pending":false,"security":false,"type":3,"src_addr_mode":2,"version":0,"dst_addr_mode":2,"ie_present":false,"seqno_suppression":false},"seq_no":2,"dst_pan":{"$hex":"de8c"},"dst16":{"$hex":"0000"},"src16":{"$hex":"f00d"},"cmd":{"id":{"$hex":"04"}},"ti_cc24xx_metadata":{"$hex":"f8ea"}}} (WPAN_CMD_DATA_REQ)
...
```

Now to keep following the instructions of the ZigBee Toolkit, you need a new ViCare ZigBee device, that you can newly join to the network. E.g. a spare ViCare thermostat or you can disconnect an existing thermostat and re-pair it with your ViCare network.

First step calculate the Link Key based on the Install Code of your device:

```bash
zbtk ic link EE917C25E94123C227B93F4D50A0C34F373D
```

Use the output `4c23a848a76f432113510a301c5fdfd2` as a pre-configured key and start capturing again:

```bash
export ZBTK_CRYPTO_PKS=4c23a848a76f432113510a301c5fdfd2
ember-sniff -p tcp://192.168.1.42:6638 -c 19 | zbtk cap --log attribute
```

Now (re-)join the ViCare device to the network, by pairing it with your network using the ViCare app. After some seconds, you should see a transport key message and the `Packet encrypted` warning messages should disappear:

```bash
Packet encrypted / decryption failed or not attempted
Set or check ZBTK_CRYPTO_(WELL_KNOWN_)PKS environment variable(s) or capture Transport Key
Packet encrypted / decryption failed or not attempted
...
------------------------------------------------------------

Captured Transport Key 52f0fe8052ebb35907daa243c95a2ff4

Key was automatically added to pre-configured key list

------------------------------------------------------------
```

The captured transport key, `52f0fe8052ebb35907daa243c95a2ff4`, is the network key of your ViCare network.

</details>

### 3. Prepare Home Assistant / ViLocal

Now that we know the channel & network key of our ViCare network, we can continue setting up Home Assistant (or any MQTT broker / home automation system, that you would like to use for that manner). In case you don't have a MQTT broker yet, or you want to use the most simple / straight forward set-up, follow the [installation instructions of the MQTT integration for Home Assistant](https://www.home-assistant.io/integrations/mqtt/). During the installation the MQTT installation will prompt you for whether you would like to use an existing broker, or install the Mosquitto add-on. We recommend setting up Mosquitto as your broker, as the whole set-up will be done by the MQTT integration.

After the installation is done, open your Home Assistant Settings, goto Add-Ons, Mosquitto broker and go to the Configuration tab. To the "Logins" textarea, add a user & password, that we are going to use later on to set-up in ViLocal:

```text
- username: mqtt
  password: abcd1234
```

Press save and continue with the next step. Back on your Raspberry Pi, we can now start setting up ViLocal. ViLocal uses what is called [zero-install](https://yarnpkg.com/features/caching#zero-installs) by Yarn. Meaning copying the ViLocal repository onto your Raspberry Pi should be enough to get it installed:

```bash
cd
wget https://github.com/kristian/ViLocal/archive/refs/heads/main.zip
unzip main.zip
cd ViLocal-main
```

Alternatively, in case you have `git` installed locally (and your device is connected to the internet) you can also clone the repository, allowing you to easily upgrade ViLocal using a `git pull` in future:

```bash
git clone https://github.com/kristian/ViLocal.git
cd ViLocal
```

Start by editing the `config.toml` configuration file:

```bash
nano config.toml
```

In case you used a `git clone`, it might be more favorable for you to copy the configuration file to a `local_config.toml`, to avoid any merge conflicts when upgrading ViLocal in future.

Now change the following options:

- `network_key`: To the network key you found in step 2
- `mqtt.url`: To the broker URL / the host of your Home Assistant installation, e.g.: `mqtt://192.168.1.10:1883`
- `mqtt.username` and `mqtt.password`: To the user and password that we created in the last step. User `mqtt`, password `abcd1234`

With these changes, we can go ahead save the file and would be ready to start using ViLocal. However in order to expose your ViCare thermostats to Home Assistant with the names as they appear for instance in your ViCare app and to associate any ViCare climate sensors in the room to their associated thermostats, it is recommended to list out all your ViCare devices in the `config.toml` file as well. If you skip this step, ViLocal will automatically publish found ViCare devices to your MQTT broker with generic names (Thermostat 1, Thermostat 2, etc.) anyways.

In order to set-up thermostats / climate sensors, just add the following section for each device in your ViCare network:

```toml
[thermostats]

[thermostats.bedroom]
serial_no = "AB-CD-EF-01-02-03-04-05"
name = "Bedroom"

[thermostats.bathroom]
serial_no = "FE-DC-BA-01-02-03-04-05"
name = "Bathroom"
```

You will find the serial number / EUI-64 printed on the label of the device, or if you navigate to the thermostat / climate sensor in your ViCare app, you can easily copy the serial number in the device settings. In the ViCare app goto the room the thermostat / climate sensor is in, press the "..." menu in the top right, scroll down to "connected devices" and the serial number should appear at the top of of the device.

In case you would like to use a climate sensor for a thermostat, instead of relying on the internal temperature readings, just set the `climate_sensor_serial_no` as well:

```toml
[thermostats.bathroom]
serial_no = "FE-DC-BA-01-02-03-04-05"
name = "Bathroom"
climate_sensor_serial_no = "FF-EE-DD-CC-BB-AA-00-00"
```

#### Floor Heating

Configure one `[floor_heating_valves.<id>]` entry per valve (in ViCare valves are called "Floor Thermostat Zone" / "Fußbodenthermostat-Zone") of a floor heating controller (in ViCare a controller is called "Floor Thermostat" / "Fußbodenthermostat"), up to six per controller. Repeat the controller's eight-byte `serial_no` for each valve and set `endpoint` to the valve's zone number in ViCare, from 1 to 6. The ViCare app shows a zone's ID as the controller's serial number followed by the zone number, for example `AB-CD-EF-12-34-56-78-91-05` for zone 5.

```toml
[floor_heating_valves.bathroom]
serial_no = "AB-CD-EF-12-34-56-78-91"
endpoint = 5
name = "Bathroom"
suggested_area = "Bathroom"
climate_sensor_serial_no = "FF-EE-DD-CC-BB-AA-00-00"

[floor_heating_valves.kitchen]
serial_no = "AB-CD-EF-12-34-56-78-91"
endpoint = 4
name = "Kitchen"
suggested_area = "Kitchen"
```

In Home Assistant, each configured valve is linked to its floor heating controller and shows Requested Output Level and Output Active. Set `climate_sensor_serial_no` to show room temperature and humidity from an associated ViCare climate sensor.

ViLocal adds the floor heating controller when you configure any of its valves. The controller shows diagnostics and a read-only Supply Temperature sensor for the manifold supply pipe.

With `publish_unknown_devices` (the default), ViLocal also adds valves you did not configure, along with their controller, once a valve reports. Until then, a controller can show up as a radiator thermostat, because it reports its supply temperature like one. ViLocal replaces it with the controller when the first valve reports.

To send requested output levels from Home Assistant, enable command forwarding and use a paired Ember Router. With `pass_through_commands = false`, Home Assistant shows Requested Output Level as a read-only sensor. Vitoconnect can replace the requested level on its next update. ViCare still manages room-temperature targets and schedules. [Enable Thermostat Writes](#5-optional-enable-thermostat-writes)

With a shared adapter, Output Active can lag until the next controller report. For direct MQTT access, see [Floor Heating MQTT Topics](#floor-heating-mqtt-topics).

#### Climate Sensors

To expose a linked climate sensor as its own Home Assistant device, also list it in the `[climate_sensors]` section.

```toml
[climate_sensors]

[climate_sensors.bathroom]
serial_no = "FF-EE-DD-CC-BB-AA-00-00"
name = "Bathroom"
```

Start ViLocal with the same capture command you used before to run the ZigBee Toolkit:

```bash
ember-sniff -p tcp://192.168.1.42:6638 -c 19 | yarn run start
```

In case there are no warning / errors printed to your logs, data should start being published to your MQTT Broker soon and the devices should get announced and appear in your Home Assistant installation automatically.

### 4. Run ViLocal as a Service

The last step of this tutorial is setting up to run ViLocal as a `systemd` service, instead of running it manually. Create a new service definition:

```bash
sudo nano /etc/systemd/system/vilocal.service
```

Here is a suggested `vilocal.service` file:

```ini
[Unit]
Description=ViLocal
After=network.target
Wants=network.target

StartLimitIntervalSec=0

[Service]
Type=exec
User=root
WorkingDirectory=/home/kristian/ViLocal-main
ExecStart=/home/kristian/ViLocal-main/start.sh /usr/bin/ember-sniff -p tcp://192.168.1.42:6638 -c 19

Restart=on-failure
RestartSec=5s

KillMode=control-group

[Install]
WantedBy=multi-user.target
```

Don't forget to adapt / set:

- Uncomment / set the `named_pipe` attribute in your `config.toml` file
- The input pipeline, passed to the `start.sh`, depending on the device you use
- The `WorkingDirectory` path to the ViLocal directory `/home/kristian/ViLocal-main`
- The ZigBee channel for capture `19`

In case you are using the Ubisys Wireshark stick, add the following line to the `[Service]` section:

```ini
ExecStartPre=/sbin/modprobe -r rndis_wlan rndis_host
ExecStartPre=/bin/bash -c '/home/kristian/ubisys-m7b-rndis/ieee802154_options.sh -c 19'
ExecStartPre=/sbin/ip link set dev eth1 up
```

Also here don't forget to adapt the channel and path to your `ubisys-m7b-rndis` driver package.

Test the service with:

```bash
sudo systemctl daemon-reload
sudo systemctl start vilocal.service
sudo systemctl status vilocal.service
```

If you see ViLocal running, enable the service, to run it automatically after startup:

```bash
sudo systemctl enable vilocal.service
```

ViLocal now runs as a service and brings your ViCare thermostats and climate sensors into Home Assistant, fully locally.

### 5. Optional: Enable Thermostat Writes

So far, ViLocal only listens to your ViCare network. To change a thermostat's setpoint or pass on a window sensor's state from Home Assistant, ViLocal has to send commands into the network, and only a member of the network can do that. For this, you add an adapter to your ViCare network as a router, which the ViCare app calls a repeater. ViLocal still reads everything from the captured traffic. The router only sends the commands.

Any capture device can read your network, but only EmberZNet adapters can join it as a router: see the "Writing" columns in [Tested Devices](#tested-devices). If you capture with another device, add an EmberZNet adapter for writing and keep capturing as before.

#### Minimal Set-Up

1. **Pair the adapter as a router.** If you paired your adapter in step 2, it already is one, so skip this. Otherwise follow [Pair your Adapter as a Router](#pair-your-adapter-as-a-router), and keep the adapter on its coordinator firmware. With one adapter, pair the one you capture with. If you have a second EmberZNet adapter, pair that one instead, see [One or Two Adapters](#one-or-two-adapters).

2. **Add the router to the service.** In `vilocal.service` from [step 4](#4-run-vilocal-as-a-service), put the router in front of the capture command. With one adapter for capturing and writing, use its address twice:

   ```ini
   ExecStart=/home/kristian/ViLocal-main/start.sh --shared-adapter \
     --router /usr/bin/ember-router -p tcp://192.168.1.42:6638 \
       -m UBISYS_TECHNOLOGIES_GMBH --answer-coordinator-requests -- \
     /usr/bin/ember-sniff -p tcp://192.168.1.42:6638 -c 19
   ```

   With a second adapter for writing, use its address for the router, leave out `--shared-adapter`, and add `-gg`, so the router reconnects if it loses the adapter:

   ```ini
   ExecStart=/home/kristian/ViLocal-main/start.sh \
     --router /usr/bin/ember-router -p tcp://192.168.1.43:6638 -gg \
       -m UBISYS_TECHNOLOGIES_GMBH --answer-coordinator-requests -- \
     /usr/bin/ember-sniff -p tcp://192.168.1.42:6638 -c 19
   ```

   `-m UBISYS_TECHNOLOGIES_GMBH` is the manufacturer code you paired the adapter with. `--answer-coordinator-requests` lets the router answer Vitoconnect's checks.

3. **With one adapter, turn on optimistic mode.** Capture pauses for about a second while the adapter sends a command, so ViLocal can miss the thermostat's answer. Set the following in `local_config.toml`, if present, or `config.toml`, so Home Assistant shows a new setpoint right away:

   ```toml
   optimistic_climate_control = true
   ```

4. **Restart the service:**

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart vilocal.service
   ```

Once ViLocal has run for a few minutes, change a thermostat's setpoint in Home Assistant. The thermostat's display shows the new setpoint shortly after. All other write options keep their defaults. You only need them for the [Advanced Write Options](#advanced-write-options).

#### One or Two Adapters

With one adapter, capture pauses whenever it sends a command. In between, the ViCare app can show the router as offline, because an adapter that captures can't answer the network. If you have a second EmberZNet adapter, use it for writing: capture never pauses, and the router stays online.

With only one adapter, you can switch to [active sniffing](#single-adapter-via-active-sniffing) later. The adapter then sends commands while it keeps capturing, and the router stays online in the ViCare app. Active sniffing needs some experience with Zigbee, so start with the minimal set-up and switch once writing works.

### Advanced Write Options

The [minimal set-up](#minimal-set-up) is all most users need. This section describes every way ViLocal can send commands, and all of their options.

#### Write Modes

ViLocal supports three ways to get a command onto the ViCare network. All of them keep passive capture as the source of truth for state; they differ in how the command is transmitted.

![The three write modes: two adapters with Ember Router, one adapter shared by ember-sniff and Ember Router, and one adapter with active sniffing, showing how captured traffic and commands flow between Home Assistant, ViLocal with zbtk, ember-sniff, Ember Router and the adapter's NCP, which needs the coordinator firmware. With Ember Router, the NCP encrypts and routes each command and Ember Router runs the router logic in software; with a shared adapter, only one of ember-sniff and Ember Router uses it at a time; with active sniffing, zbtk encrypts each command and ViLocal runs the router logic](write-modes.svg)

- **Two adapters (Ember Router).** One adapter sniffs, a second runs `ember-router` as a joined router. Both run continuously.
  - *Pros:* the most robust and lowest-latency option; capture is never interrupted, so write responses are observed immediately; Ember Router handles routing, retries and delivery confirmation, and reports whether a write succeeded. Not experimental.
  - *Cons:* needs a second EmberZNet adapter. Ember Router runs the adapter's coordinator firmware as a router, which might [cause issues](https://github.com/Nerivec/ember-zli/wiki/Router) in long-term operation.
  - See [Separate Capture and Write Adapters](#separate-capture-and-write-adapters).
- **One adapter, Ember Router shared mode.** A single adapter alternates: `start.sh` stops the sniffer, runs a short `ember-router write`, then resumes the sniffer.
  - *Pros:* needs only one adapter; still benefits from Ember Router's routing, retries and delivery confirmation during the write.
  - *Cons:* capture pauses for each write (around a second or more), so ViLocal can miss the write and the thermostat's response — `optimistic_climate_control` is recommended; the repeated mode switch adds latency and wear; experimental.
  - See [Shared Capture and Write Adapter](#shared-capture-and-write-adapter).
- **One adapter, active sniffing.** A single adapter captures and sends at the same time: ViLocal passes each command to `ember-sniff`, which sends it without interrupting the capture.
  - *Pros:* needs only one adapter and never stops capturing, so the write and its response are observed without a gap and no mode switch is involved.
  - *Cons:* the adapter sends without Ember Router's help, so each command must reach the device itself, or a router, in direct radio range of the adapter. ViLocal resends commands it does not see delivered, but the adapter cannot answer the network while sniffing. Requires a token backup of the adapter and is experimental.
  - See [Single Adapter via Active Sniffing](#single-adapter-via-active-sniffing).

If you have a spare adapter, prefer two adapters. With a single adapter, choose active sniffing when uninterrupted capture matters and your devices are within direct range, or Ember Router shared mode when you need its routing and delivery confirmation.

Every write mode needs an adapter paired as a router, see [Pair your Adapter as a Router](#pair-your-adapter-as-a-router). Pass the manufacturer code used during pairing, `-m UBISYS_TECHNOLOGIES_GMBH`, when resuming the router. `--answer-coordinator-requests` answers Basic attribute reads, Basic Power Source Configure Reporting, and Identify requests while the router session is open.

To check that Ember Router resumes the saved network, run `ember-router -p "$ADAPTER" -m UBISYS_TECHNOLOGIES_GMBH --answer-coordinator-requests --log-level info`. Stop it with Ctrl+C after it reports the resumed network, so the launcher can open its own session.

#### Write Options

With `--router`, ViLocal sends commands to Ember Router over a local socket, as in the [minimal set-up](#minimal-set-up). Without it, ViLocal writes commands to a pipe. For those variants, set the following top-level options in `local_config.toml`, if present, or `config.toml`:

```toml
named_pipe = "/run/vicare_sniff.fifo"
pass_through_commands = true
pass_through_format = "ember-router"
```

- `named_pipe` is the capture FIFO used by `start.sh`. The launcher uses Bash, `mkfifo`, and `setsid`. For either FIFO option, use a single-quoted literal path or a double-quoted path without escapes.
- `pass_through_commands` defaults to `true`. With pipe forwarding, this sends commands on ViLocal's stdout. Set it to a separate FIFO path, such as `"/run/vicare_commands.fifo"`, to route commands through that FIFO. The launcher reads the command FIFO exclusively. It can use an existing FIFO and rejects regular files at either path. Set the option to `false` to disable forwarding Home Assistant commands. With `--router`, set `router_requests = false` under `[mqtt]` to disable on-demand MQTT reads and writes as well.
- `pass_through_format` determines what ViLocal emits. Select `"ember-router"` to send binary packets directly to Ember Router 2.1 or later. Select `"json"` to send newline-delimited JSON to other consumers. Select `"active-sniffing"` to send commands through the same `ember-sniff` adapter that captures — see [Single Adapter via Active Sniffing](#single-adapter-via-active-sniffing).
- `ember_zcl_seq_file` stores the ZCL transaction number across ViLocal restarts, shared by every write path. It defaults to `".ember-zcl-seq"` in the directory where you start ViLocal. You can use a relative or absolute path, such as `"/var/lib/vilocal/ember-zcl-seq"` for a service. The parent directory must exist and be writable. Use a separate file for each ViLocal instance. The former `ember_router_sequence_file` setting is still read, with a warning, when `ember_zcl_seq_file` is not set.

#### Separate Capture and Write Adapters

With two adapters, pipe `start.sh` directly to `ember-router write`. The sniffer and writer can run continuously. If ViLocal uses a command FIFO, `start.sh` relays it to stdout so the same command works:

```bash
./start.sh /usr/bin/ember-sniff -p tcp://192.168.1.42:6638 -c 19 |
  ember-router write -p tcp://192.168.1.43:6638 \
    -m UBISYS_TECHNOLOGIES_GMBH --answer-coordinator-requests
```

Use `--forward` if you want `start.sh` to start and supervise the writer alongside ViLocal and the sniffer. Both forms forward the same commands. Add `--verbose` (or `-v`) before `--forward` to see launcher activity and packet output from the writer on stderr.

```bash
./start.sh --forward ember-router write -p tcp://192.168.1.43:6638 \
  -m UBISYS_TECHNOLOGIES_GMBH --answer-coordinator-requests -- \
  /usr/bin/ember-sniff -p tcp://192.168.1.42:6638 -c 19
```

To use a local socket, pass `--router` followed by the `ember-router` command and adapter options. The router stays connected on the write adapter. `-gg` reconnects it after adapter loss.

```bash
./start.sh --router ember-router -p tcp://192.168.1.43:6638 -gg \
  -m UBISYS_TECHNOLOGIES_GMBH --answer-coordinator-requests -- \
  ember-sniff -p tcp://192.168.1.42:6638 -c 19
```

With `--router`, ViLocal sends setpoint commands and receives replies over the socket while `pass_through_commands` is enabled. You can leave `pass_through_format` at its default. Socket requests retry delivery or connection failures once and use a 15-second Zigbee reply timeout by default. The launcher adjusts ViLocal's request deadline when you set `--read-timeout` or `--write-timeout`.

#### Shared Capture and Write Adapter

A single Ember adapter can do both jobs by switching modes. During normal monitoring, `ember-sniff` has exclusive access to the adapter and feeds captured traffic to ViLocal. When ViLocal emits a write command, `start.sh` stops the sniffer and waits for it to release the adapter. It then runs `ember-router write`, which resumes the saved network, sends the queued command, and exits. The launcher restarts the sniffer even if the write fails.

Use `--shared-adapter` with `--forward` and pass the **same adapter address** to both commands. Shared mode requires `timeout` with `-k` support. Add `--verbose` (or `-v`) before `--forward` to see the capture handoff and any packet replies from the writer on stderr.

```bash
./start.sh --shared-adapter --forward ember-router write -p tcp://192.168.1.42:6638 \
  -m UBISYS_TECHNOLOGIES_GMBH --answer-coordinator-requests -- \
  /usr/bin/ember-sniff -p tcp://192.168.1.42:6638 -c 19
```

Use `ember-router write` as shown above with `--forward` so capture resumes when the writer exits. For a shared socket, use `--router`:

```bash
./start.sh --shared-adapter \
  --router ember-router -p tcp://192.168.1.42:6638 \
  -m UBISYS_TECHNOLOGIES_GMBH --answer-coordinator-requests -- \
  /usr/bin/ember-sniff -p tcp://192.168.1.42:6638 -c 19
```

For socket requests, the launcher runs `ember-router read`, which waits five seconds after network resume by default. You can set `--settle-delay` in milliseconds on the router command to override this delay. Capture resumes after the reply or a timeout. The request deadline also allows for network startup.

The router is only on the network while it sends a command. In between, the adapter captures and cannot answer Vitoconnect, so the ViCare app may show the router as timed out. If this matters to you, use a separate write adapter or [active sniffing](#single-adapter-via-active-sniffing).

ViLocal and its MQTT connection stay up during the switch. Shared mode is experimental. Test repeated switches on your adapter and firmware to confirm capture resumes and the saved network remains usable.

As capture / sniffing pauses during writes on a shared adapter, ViLocal may miss both the write and the thermostat's response. For the shared setup it is recommended to enable the `optimistic_climate_control` configuration, which allows the Home Assistant climate entity to immediately reflect the requested setpoint without waiting for the thermostat's report.

```toml
optimistic_climate_control = true
```

Restart ViLocal to republish the Home Assistant discovery configuration. Captured setpoint reports can correct the display. When using `--router`, a successful Zigbee write acknowledgment also updates the MQTT state topic and the separate heating setpoint sensor. [Home Assistant MQTT climate documentation](https://www.home-assistant.io/integrations/climate.mqtt/#optimistic-mode)

#### Single Adapter via Active Sniffing

> [!NOTE]
> Active sniffing needs some experience with Zigbee. ViLocal takes over the adapter's router identity from a token backup, and you have to hand it back correctly before you use Ember Router on the adapter again. Start with the [minimal set-up](#minimal-set-up) and switch once writing works.

Active sniffing lets **one** adapter capture and send at the same time, without switching modes or re-joining the network. ViLocal passes each command to `ember-sniff`, which sends it while it keeps capturing, so capture and state updates continue throughout.

ViLocal sends as the adapter itself, using the router identity stored in the adapter's **token backup**; it never poses as Vitoconnect or any other device. This needs Ember Router 2.7.2 or later (for the `tokens` command) and `ember-sniff` 1.6 or later.

The adapter must already be a joined router on the ViCare network — pair it exactly as in [Pair your Adapter as a Router](#pair-your-adapter-as-a-router), including `-m UBISYS_TECHNOLOGIES_GMBH`: ViLocal answers Vitoconnect's requests as that adapter. Then, with the adapter idle (not being sniffed or driven), back up its tokens:

```bash
ember-router tokens -p "$ADAPTER" -o router_tokens_backup.nvm3
```

Keep that file private — it contains the network key.

> [!IMPORTANT]
> The token backup holds the adapter's router identity, and with active sniffing ViLocal takes it over: it keeps the file ahead of the counters it sends with. Only one side may use this identity at a time, so **do not start Ember Router on this adapter while ViLocal uses it.** The adapter itself would not know about ViLocal's commands, and the network would ignore its messages. Hand the identity over whenever you switch:
>
> - **To Ember Router:** stop ViLocal and `ember-sniff`, then restore the file ViLocal kept up to date (the backup, or `token_state_file` if you set one) to the adapter with `ember-router tokens -p "$ADAPTER" --restore router_tokens_backup.nvm3`, **before** you start Ember Router. The restore only accepts a backup of this adapter that is not older than the adapter's own state.
> - **Back to active sniffing:** stop Ember Router, create a fresh backup with `ember-router tokens` as above, then start ViLocal again. Take the fresh backup only if Ember Router ran since you restored the file. Otherwise keep the file as it is. If you are unsure, trying is safe: Ember Router 2.7.3 and later refuse to overwrite a file that is ahead of the adapter.
>
> Every message the adapter sends carries a number that must never repeat. ViLocal and the adapter both continue from the file, so as long as you follow these two steps, neither repeats a number. If you skip one, the network ignores the adapter's messages for a while, and the ViCare app can show the router offline for a few minutes.

Configure ViLocal (in `local_config.toml` if present, or `config.toml`):

```toml
named_pipe = "/run/vicare_sniff.fifo"
pass_through_commands = "/run/vicare_commands.fifo"
pass_through_format = "active-sniffing"

[active_sniffing]
# the token backup created above
token_file = "router_tokens_backup.nvm3"
# optional: keep ViLocal's state in a separate file instead (defaults to token_file)
# token_state_file = "router_tokens_backup.nvm3"
# optional: writes the thermostats do not answer (see below)
# write_without_response = false
# optional: read each written value back (see below)
# read_after_write = true
```

- `token_file` is the backup you just created. ViLocal continues the adapter's frame counter from it the way the adapter does after a restart. The backup stores the counter in blocks of 4096, and every start continues at the next block, which ViLocal writes to the file before its first message. ViLocal therefore rewrites the file only once every 4096 messages and never reuses a counter, and the file is always ready to hand back to Ember Router. To leave the backup itself unchanged, set `token_state_file` to a separate file; ViLocal then keeps its state there.
- `write_without_response` is optional and defaults to `false`.
  - **Default:** ViLocal writes the way the ViCare gateway does, and each thermostat confirms the write. The confirmation is addressed to the sniffing adapter, which cannot answer, so the network repeats it a few times after each write.
  - **`true`:** the thermostats do not confirm writes. A write then only shows in the read-back, the thermostat's own report or its display. A thermostat that rejects such a write may still report an error, which ViLocal logs.
- `read_after_write` is optional and defaults to `true`.
  - **Default:** once a write arrives, ViLocal reads the value back, as the ViCare gateway does, and publishes the value the thermostat answers with. The answer is addressed to the sniffing adapter as well, so the network repeats it a few times.
  - **`false`:** ViLocal does not read written values back. Together with `write_without_response = true`, the thermostats then send nothing back to the adapter.
- `pass_through_commands` must be a **FIFO path** (not `true`): `start.sh` starts a single `ember-sniff` that sends the commands from that FIFO and captures into `named_pipe`.

Launch with a single adapter. `start.sh` starts one `ember-sniff` for both capturing and sending, and adds its `--send` option for you:

```bash
./start.sh ember-sniff -p tcp://192.168.1.42:6638 -c 19
```

The adapter stays registered as a router with Vitoconnect, so ViLocal does what the router would do, and the ViCare app keeps showing the router online:
- It sends a Link Status every 15 seconds, as every router does, so the routers nearby keep the adapter as their neighbor. It lists every router it hears. For a router that reports hearing the adapter, it uses the link quality that router reports, because the adapter cannot measure link quality while sniffing. Any other router gets the poorest link quality until it reports hearing the adapter.
- It acknowledges each message that asks for an acknowledgment, such as a thermostat's confirmation of a write.
- It answers Vitoconnect's routing table requests, which Vitoconnect checks its routers with, with an empty table: the adapter routes nothing for other devices.
- It answers Vitoconnect's other requests the way Ember Router's `--answer-coordinator-requests` does.

The radio cannot acknowledge messages while sniffing, so the network still repeats each message to the adapter a few times, and the devices may look for a new route to the adapter now and then.

ViLocal sends each command a single hop. Battery-powered thermostats receive messages through a nearby router, so ViLocal hands a thermostat's command to the router it last saw the thermostat use, and sends to other devices directly. If that router does not list the adapter in its Link Status, so it does not hear the adapter, ViLocal hands the command to Vitoconnect, or another router that hears the adapter, to route it on, as a router does. The device, or one router, must be within direct radio range of the adapter. After startup, ViLocal needs to see some traffic from a device before it can reach it, so allow a few minutes.

ViLocal watches the capture to see whether each command arrives and resends it up to twice if it does not. A newer command for the same setting replaces an older one that is still pending, so an older value never overwrites a newer one. A sent command is a *requested* change until the thermostat reports the new value. Enable `optimistic_climate_control = true` so Home Assistant shows the requested setpoint immediately. Active sniffing is experimental; verify on your adapter and firmware.

To check what happened to a command, look at the stderr output. ViLocal logs it with the prefix `Active sniffing:`, depending on `log_level`: problems such as a command it gives up on at `"warn"` (the default), every command it sends or resends at `"info"`, and what the capture then shows of each command, as well as what it sends as a router and which routers list the adapter in their Link Status, at `"verbose"`. With `-vv`, `ember-sniff` also logs everything it sends.

### Read and Write Zigbee Attributes over MQTT

ViLocal can send on-demand attribute reads and writes to devices on your ViCare Zigbee network. Start ViLocal with `--router` using a shared or dedicated adapter. MQTT requests are enabled by default. To disable them, set `router_requests = false` under `[mqtt]`.

Append `/read` or `/write` to the attribute’s MQTT state topic, `<mqttBase>/<device-key>/<cluster>/<attribute>`. Use the device EUI-64 or EUI-64 + one byte endpoint / zone for a floor heating valve as device key. Publish requests with retain disabled.

- Read a thermostat’s local temperature by publishing an empty payload to `ViLocal/28-DB-A7-FF-FE-23-C0-0E/0x0201/0x0000/read`.
- Set a thermostat’s heating setpoint to 22 °C by publishing `2200` to `ViLocal/28-DB-A7-FF-FE-23-C0-0E/0x0201/0x0012/write`.

Send write values as JSON in the attribute’s Zigbee units. If ViLocal cannot infer the data type, include it with the value. For example, `{"type":"0x29","value":2200}` specifies a signed 16-bit integer.

For a manufacturer-specific attribute, include `manufacturer` as a number or a `0x`-prefixed hex string. A read takes `{"manufacturer":"0x1221"}`. A write takes the code alongside the explicit `type` and `value`, for example `{"type":"0x10","manufacturer":"0x1221","value":true}`.

ViLocal publishes read results and acknowledged write values to the attribute’s state topic. Send a `/read` request to check the value on the device after a write.

ViLocal also retains each device's Zigbee network address in `<mqttBase>/<EUI>/vilocal_state`. After a restart, it can then send commands to a device right away, without waiting for the device to show up in the capture first.

#### Floor Heating MQTT Topics

For valve topics, append the `endpoint` (the ViCare zone number) as two hexadecimal digits to the controller serial. For example, endpoint / zone 5 on `AB-CD-EF-12-34-56-78-91` uses `AB-CD-EF-12-34-56-78-91-05`.

- Subscribe to `ViLocal/<device-key-with-endpoint>/0x0008/0x4010` for Requested Output Level and `ViLocal/<device-key-with-endpoint>/0x0008/0x4004` for Output Active (`0` or `1`).
- Publish an integer from `0` to `100` to `ViLocal/<device-key-with-endpoint>/0x0008/0x4010/set` to request a level. With `--router`, an acknowledged write updates the requested level.
- Subscribe to `ViLocal/<device-key>/0x0201/0x0000` (note, this comes directly from the controller!) for Supply Temperature in hundredths of a degree Celsius.

### External Window Open

With command forwarding to Ember Router enabled, use the "External Window Open" switch in Home Assistant to send a contact sensor's state to a ViCare radiator thermostat (ZK03840). Allow about 1–2 minutes for the thermostat and ViCare to reflect the change.

For direct MQTT control, publish `true` or `false` without retain to `<mqttBase>/<EUI>/0x0201/0x4003/set`. The "Window Open" sensor shows the thermostat's reported state.

The thermostats do not report the External Window Open state, and Vitoconnect never reads it. With `--router` or active sniffing, ViLocal therefore reads it once from each thermostat after it starts, again every 3 minutes until the thermostat answers (for at most an hour), so the switch also shows the right state after a restart. Later changes come from the writes ViLocal sends.

Replace the entity IDs in this example with your contact sensor and thermostat switch.

```yaml
alias: Set bedroom radiator window state
triggers:
  - trigger: state
    entity_id: binary_sensor.bedroom_window
    to: "on"
    id: turn_on
  - trigger: state
    entity_id: binary_sensor.bedroom_window
    to: "off"
    id: turn_off
actions:
  - action: "switch.{{ trigger.id }}"
    target:
      entity_id: switch.vilocal_thermostat_bedroom_external_window_open
```

ViLocal only sets the thermostat's External Window Open attribute and never moves the valve itself. Valve control stays with Vitoconnect, which also handles ViCare's dynamic hydraulic balancing: it notices the open window shortly after and turns the valve down over a few minutes. Compared to the thermostat's built-in window open detection, this reacts about a minute faster and closes the valve further. It does not wait for the room temperature to drop, and it has no 30-minute limit: it stays active until the attribute is set back to `false`.

### Thermostat Modes and Child Lock

- Identification Mode briefly turns on when you tap the thermostat's connection button.
- Installation Mode shows when the thermostat is ready to install.
- Child Lock reflects changes made in the ViCare app. It appears as a switch with command forwarding enabled and as a read-only binary sensor with forwarding disabled.

These entities are disabled by default in Home Assistant, along with Firmware Version and Lifetime Motor Steps.

### Thermostat Groups in Home Assistant

In the ViCare app, a room has one heating control even when it has several radiator thermostats. ViLocal leaves room grouping to Home Assistant templates so you can still control each thermostat individually if needed.

ViLocal provides a blueprint that recreates the ViCare room control in Home Assistant. A blueprint is a reusable setup that you fill in with your own devices. Choose the thermostats in one room, then reuse the same blueprint with a different list for another room. See [how Home Assistant blueprints work](https://www.home-assistant.io/docs/blueprint/).

The room thermostat displays the averages of the available temperature, humidity, and target temperature readings. It also lets you set a new target for every thermostat in the room once you [enable thermostat writes in ViLocal](#5-optional-enable-thermostat-writes).

#### Create the room climate control

The blueprint requires Template Climate, which first shipped in [Home Assistant 2026.10](https://www.home-assistant.io/blog/2026/10/07/release-202610/).

Open **Settings → Automations & scenes → Blueprints → Import Blueprint** and paste this URL.

```text
https://github.com/kristian/ViLocal/blob/main/thermostat_group_blueprint.yaml
```

For a local checkout, or if the importer reports **Unsupported domain**, copy the blueprint file to `blueprints/template/kristian/thermostat_group_blueprint.yaml` under your Home Assistant configuration directory.

> [!NOTE]
> You can import the blueprint in Home Assistant's UI. Creating the room thermostat from it still requires a `use_blueprint` entry in `configuration.yaml`, as shown in [Home Assistant's guide to using template blueprints](https://www.home-assistant.io/integrations/template/#using-blueprints).

Add the example below to `configuration.yaml`. If you already have a `template:` section, append the list entry there. Use the path shown during import if you changed the filename, replace the entity IDs with your own, and use a distinct `unique_id` for each room.

```yaml
template:
  - use_blueprint:
      path: kristian/thermostat_group_blueprint.yaml
      input:
        climate_entities:
          - climate.vilocal_thermostat_bathroom_window
          - climate.vilocal_thermostat_bathroom_towels
    name: Bathroom Heating
    unique_id: vilocal_bathroom_heating
```

When updating an existing setup, rename the blueprint input from `thermostats` to `climate_entities` in `configuration.yaml`.

Restart Home Assistant to load the room thermostat.

#### Create the room switches

From **Helpers → Create helper → Group → Switch group**, create one group with the thermostats' **External Window Open** switches and another with their **Child Lock** switches. Enable each thermostat's Child Lock entity first. Toggling either group controls all its member switches.

Leave **All entities** off so the group shows as on when any member is on. Leave **Hide members** off to keep the individual switches visible. For more about these options, see [Home Assistant's guide to switch groups](https://www.home-assistant.io/integrations/group/#binary-sensor-light-and-switch-groups).

### Thermostat Valve Positions

- Valve Position shows how far the radiator valve is open. Target Valve Position shows the opening the thermostat is aiming for and is disabled by default in Home Assistant.
- Lifetime Motor Steps shows the thermostat's lifetime motor movement counter.

Home Assistant shows valve percentages once ViLocal has enough information to estimate the valve's range, from the thermostat's next valve report on. The valve sensors show Unavailable while ViLocal is still learning, while the thermostat is calibrating, or when ViLocal's general MQTT availability topic reports it offline.

ViLocal learns the valve's range by watching it open and close during everyday heating and retains the bounds in MQTT for restarts, in the thermostat's `<mqttBase>/<EUI>/vilocal_state` topic. Once the observed travel exceeds 500 motor steps, a reading that would stretch the range beyond 600 steps shifts it to include the new reading. For example, a reading of 90 shifts a learned range of 100–700 to 90–690.

When ViCare calibrates the valve, the thermostat moves through a series of positions called a calibration sweep. Watching this sweep helps ViLocal learn the range sooner.

> [!TIP]
> Try moving the valve through its full range to help ViLocal learn the valve's limits faster.
>
> To help ViLocal learn the valve’s range, set the radiator thermostat to its lowest and highest heating setpoints in turn. Give the valve time to settle at each setting, then restore your usual setpoint.
>
>You can also try cycling Installation Mode. With the thermostat mounted, hold the operating button for about 3 seconds until -- appears. Then hold it again for at least 3 seconds until the temperature setpoint returns. If this starts a calibration sweep, ViLocal can use it to learn the valve’s range.
>
> Home Assistant shows the valve percentages once ViLocal has captured enough valve movement.

## Tested Devices

ViLocal reads all state from captured traffic, so every capture device the ZigBee Toolkit supports works for reading. See the ZigBee Toolkit's [list of tested capture devices](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md) for set-up instructions. [Writing](#5-optional-enable-thermostat-writes) additionally needs an EmberZNet adapter. Ember Router runs it as a router on a separate or shared adapter. Active sniffing transmits through `ember-sniff` 1.6 or later.

| Device | Reading | Writing via Ember Router | Writing via active sniffing |
| --- | :---: | :---: | :---: |
| [Ubisys IEEE 802.15.4 Wireshark USB Stick](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md#ubisys-ieee-802154-wireshark-usb-stick) | ✅ | ➖ | ➖ |
| [Generic CC2531 Dongle w/ TI Sniffer Firmware](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md#generic-cc2531-dongle-w-ti-sniffer-firmware) | ✅ | ➖ | ➖ |
| [SMLIGHT SLZB-06M / SLZB-06MU](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md#smlight-slzb-06m--slzb-06mu-ethernet-dongle) | ✅ | ✅ | ✅ |
| [Home Assistant Connect ZBT-1 (SkyConnect)](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md#home-assistant-connect-zbt-1-skyconnect) | ✅ | ✅ | ✅ |
| [SONOFF Dongle Plus MG24](https://github.com/kristian/zbtk/blob/main/docs/tested-capture-devices.md#sonoff-dongle-plus-mg24) | ✅ | ✅ | ✅ |

✅ tested and working · ❌ tested and not working · ❔ not tested yet · ➖ not supported: not an EmberZNet adapter, but it can capture next to a separate Ember Router adapter

Tested a device not listed here, or a write mode marked ❔? Feel free to open a pull request.

## Author & Supporters

ViLocal by [Kristian Kraljić](https://kra.lc/).

Thanks to **don_kanallie** for the original idea and proof of concept that helped bring thermostat write support to ViLocal.

## Bugs

Please file any questions / issues [on Github](https://github.com/kristian/ViLocal/issues).

Any ideas / comments, or just want to chat? Feel free to [start a discussion](https://github.com/kristian/ViLocal/discussions).

## License

This library is licensed under the [Apache 2.0](LICENSE) license.
