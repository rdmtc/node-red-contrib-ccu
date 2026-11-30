# node-red-contrib-ccu

[![NPM version](https://img.shields.io/npm/v/node-red-contrib-ccu.svg)](https://www.npmjs.com/package/node-red-contrib-ccu)
[![CI](https://github.com/rdmtc/node-red-contrib-ccu/actions/workflows/ci.yml/badge.svg)](https://github.com/rdmtc/node-red-contrib-ccu/actions/workflows/ci.yml)
[![License][mit-badge]][mit-url]

> Node-RED Nodes for the Homematic CCU

With these Nodes you can connect [Homematic](https://github.com/hobbyquaker/awesome-homematic) and
[Node-RED](https://nodered.org/). Homematic is a series of smart home automation hardware from the manufacturer
[eQ-3](http://www.eq-3.de/), popular especially in Germany.

**⚠️ node-red-contrib-ccu >= 4.0 needs Node-RED >= 4.0 and Node.js >= 20** (primary target: Node-RED 5 on Node 24).
On older Node-RED versions use the latest 3.x release of node-red-contrib-ccu.

For the communication with the CCU both RPC and ReGaHSS remote script are used. It's possible to connect to multiple
CCUs from one Node-RED instance. RPC setValue calls can be comfortably complemented with ON_TIME and RAMP_TIME values
and special nodes ease the control of displays and mp3 actuators. RPC events can be filtered comprehensively (even
through regular expressions and also by rooms and functions). It's possible to start rega-programs and set
rega-variables and last but not least there are nodes to execute arbitrary rega-scripts and RPC calls.

These nodes are included in [RedMatic](https://github.com/rdmtc/RedMatic) which ships Node-RED as an addon package
for installation on a Homematic CCU3 or RaspberryMatic.

Some example flows can be found in the [RedMatic Wiki](https://github.com/rdmtc/RedMatic/wiki) (German language).

## openccu-lite

[openccu-lite](https://github.com/openccu-lite/openccu-lite) is a Homematic CCU firmware based on OpenCCU **without
ReGaHSS**. The interface processes (`rfd`, `hs485d`, `hmipserver`) are the same, so everything these nodes do over
BINRPC/XMLRPC works unchanged. Device, channel, room and function names come from the system's metadata API instead of
ReGaHSS; the connection node detects this at start (`GET /api/meta/v1/version`), nothing has to be configured, and
`msg.channelName`, `msg.rooms`, `msg.functions` and the room/function filters keep their shape.

Since 4.7.0 the interface processes are reached through the system's **lite-rpc** as well, with
[occulite-client](https://www.npmjs.com/package/occulite-client): the requests over the system's web port, the events
from a stream the connection opens (replayed after a break, re-read after a restart of the system), one subscriber at
the processes for every program on the system, no callback server and no `init` of this node's own; the value cache is
filled from the system's state store at deploy. The connection node's **openccu-lite interfaces** setting chooses
_auto_ (the default: lite-rpc on openccu-lite, the CCU way on a CCU), _openccu-lite_ (lite-rpc only) or _CCU_ (the
direct connection with callbacks, on openccu-lite too); an existing connection is moved to lite-rpc once at its first
start on openccu-lite, the log says so, and a choice made in the node is never changed by a later version. CUxD and
CCU-Jack keep their own connections.

- Node-RED **on the system** (RedMatic from its addon catalogue): lite-rpc with RedMatic's own token, which the system
  mints for it from RedMatic's manifest (RedMatic 9.15.1 or later); the names come with the system's read-only token.
  Nothing to configure. An older RedMatic has no such token and connects the CCU way, the log says so.
- Node-RED **elsewhere**: enter the system's address and press **Pair with the system** in the connection node. The
  dialog shows a six-digit code; an administrator compares it on the system's Status page and approves the request.
  The token and the fingerprint of the system's certificate are filled in, TLS is switched on where the system
  offers https, and after the deploy the connection accepts exactly that certificate - no "ignore invalid
  certificates" needed for the system's own self-signed one. Pairing asks for devices at the _administer_ level (the
  rpc node may call any method) and for reading the names. Alternatively an API token made on the system goes into
  the **openccu-lite token** field by hand - for lite-rpc it needs the `rpc:*` scope of what the flow does
  (`rpc:read` for events and reads, `rpc:operate` for `setValue`, `rpc:configure` for paramsets and links,
  `rpc:admin` for the rest). A token without `rpc:read` (one made for the names alone) keeps the direct connection
  with callbacks under _auto_, and the log says what lite-rpc would need.
- **System variables and programs come from the Logic addon** (4.14.0). Logic offers them as devices of an interface
  of its own, `Logic`, which lite-rpc carries like the radio interfaces; the connection follows every interface the
  system lists, an addon's without a checkbox. The `ccu-sysvar` and `ccu-program` nodes find a variable or a program
  by its name, as on a CCU, so a flow written for a CCU keeps working once the variables and programs were imported
  into Logic: a variable is read, written (a list entry or a logic value also by its text) and reported at every
  write (_Emit changed values only_ leaves out a write of the same value); a program is switched by `true`/`false`
  and started by anything else - the first _Then_ without the conditions, as the CCU's _Start_ does. The editor lists
  them, and `ccu-get-value`, `ccu-switch` and `ccu-mqtt` find them too. Messages keep the CCU's shape, with
  `iface: "Logic"`, `key` and `address` (the Logic channel) in place of the ReGa `id`. This needs lite-rpc (RedMatic
  on the system, or a paired connection); without the addon the nodes show _Logic addon not installed_ and a write
  is refused with that reason. `ccu-poll` has nothing to poll there (the values are events). **HM-Script does not
  exist there**: the `ccu-script` node stays in the flows and answers every message with an error.
- **Alarm areas come from the alarm system addon.** It offers each area as a device `area-<key>` (type `ALARM-AREA`)
  of its interface `Alarm`, followed like Logic's without a checkbox, so the value and event nodes reach an area like
  any device. The `ccu-alarm` node is made for it: pick an area (the editor lists only alarm areas), and it emits the
  area's state as Home Assistant names it (`disarmed`, `arming`, `armed_home`, `armed_away`, `pending`, `triggered`)
  with the alarm (kind, sensor), readiness, open sensors, delay and pre-alarm in one message per change; it takes
  `arm_home`, `arm_away`, `disarm`, `silence`, `acknowledge` and `panic` in `msg.payload`. The alarm system decides
  what a command may do: arming, disarming, silencing and acknowledging are refused until the area's switch
  _Scharf/Unscharf über lite-rpc erlauben_ (_Allow arming and disarming over lite-rpc_) is on - the node shows
  _refused: lite-rpc switch off_ and its error names the switch -, arming is refused while sensors are open, and a
  panic alarm always works.

## Topics

Every node that emits messages builds `msg.topic` from the same template, configurable per node, with these defaults:

| Node      | Default topic                                     |
| --------- | ------------------------------------------------- |
| rpc-event | `${CCU}/${Interface}/${channelName}/${datapoint}` |
| value     | `${CCU}/${Interface}/${channel}/${datapoint}`     |
| get value | _(empty: `msg.topic` stays as it came in)_        |
| sysvar    | `hm/status/sysvar/${Name}`                        |
| program   | `hm/status/program/${Name}`                       |
| alarm     | `hm/status/alarm/${Name}`                         |
| rpc       | `${CCU}/${Interface}/${Method}`                   |
| script    | `${CCU}/${Interface}`                             |

Placeholders are the message's properties, matched case-insensitively: `${CCU}`, `${Interface}`, `${device}`,
`${deviceName}`, `${deviceType}`, `${channel}`, `${channelName}`, `${channelType}`, `${channelIndex}`, `${datapoint}`,
`${datapointName}`; `${Name}` for a variable, program or alarm area, `${Method}` for an RPC call. To get one scheme everywhere -
`hm/<interface>/<channel>/<datapoint>`, say - enter `hm/${Interface}/${channel}/${datapoint}` in each node. A default
applies to newly placed nodes only: existing nodes keep the topic they were saved with (the default of the sysvar
and program nodes was `ReGaHSS/${Name}` until 4.16.0), so existing flows and subscriptions keep working. The value node's input accepts a datapoint address in
`msg.topic` either as `iface.channel.datapoint` or in the emitted shape (`ccu3/BidCos-RF/OEQ1868878:1/STATE`,
`hm/BidCos-RF/OEQ1868878:1/STATE`: the last three segments count), so an event's topic can be fed straight back. The
`ccu-mqtt` node has its own templates for its MQTT topics.

## Home Assistant

The `ccu-homeassistant` node publishes
[MQTT discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery) configurations (device-based,
Home Assistant >= 2024.11) for the devices you tick in its config dialog. It is a companion to the `ccu-mqtt` node:
it reuses that node's topic templates and payload format, so state and commands keep flowing through `ccu-mqtt` and
the discovery configs simply point Home Assistant at those topics. Wire both nodes to the same `mqtt out` node and
feed the `hm/set/#` topics from an `mqtt in` node into `ccu-mqtt` — see
[examples/home-assistant.json](examples/home-assistant.json). One Home Assistant device is created per Homematic
device with switch, light, cover, climate, binary_sensor, event, lock and sensor entities; every other datapoint can
optionally be included as a disabled-by-default entity. Unticking a device removes it from Home Assistant on the
next deploy.

Homematic channels can be Home Assistant devices too. The node's option _Channels_ offers three models:

- **one device** (the default): one Home Assistant device per Homematic device, as before;
- **child devices**: each channel becomes a child device of its device. This needs **Home Assistant 2026.11 or
  newer** (an older one refuses the whole device configuration, its log says `not a valid option at 'cdevs'`; the
  node logs a reminder at start). The entities move in place - entity IDs, history and settings stay - and the way
  back works at any time. A child device is in its device's area until you assign another one in Home Assistant,
  which takes no suggested area for an MQTT child device;
- **own devices**: each channel becomes a device of its own, in its channel's room, linked to the Homematic device.
  Switching to or from this model removes the entities and creates them again under the new device: Home Assistant
  usually restores their entity IDs and areas, but settings of the devices themselves do not carry over, and
  automations that target a device by its device ID have to be adjusted.

A channel here is a function: the channel of an HmIP switch, dimmer or blind actuator counts together with its three
virtual channels, a key or an input counts as one. The maintenance channel (reachability, battery, signal) stays on
the device, and a device with a single function (a plug, a contact) is not split. The main entity of a channel takes
its device's name, the others the name of their datapoint.

In the device table an arrow opens a device's channels: per device a setting overrides the node's option, per channel
_publish_ switches it off for Home Assistant (its MQTT topics stay) and a select puts it on the device, into a child
device or into a device of its own. Channels left as they are follow their device, the device follows the node. The
filter also matches rooms and functions, and the bulk action applies to the listed devices or to their matching
channels - e.g. every channel in the room "Kitchen" as a device of its own; what is stored are the single values. A
channel that is no longer published or moves elsewhere is removed from Home Assistant on the next deploy; the node
remembers what it published in `ccu_homeassistant_<node id>.json` in the Node-RED user directory.

A device's availability in Home Assistant follows the `UNREACH` datapoint of its maintenance channel. The node
publishes its current value (retained) right after the discovery configs and every change after that, so a device
is available without ever having been unreachable. Any message on the node's input republishes both; the example
wires Home Assistant's birth message (`homeassistant/status`) to it, so a Home Assistant restart gets them again.

The device is created in the room of its channels: the discovery config carries it as the device's `suggested_area`
(Home Assistant's areas are per device, the CCU's rooms per channel). The rule: the room shared by all channels of the
device that lie in a room, otherwise the room of the lowest-numbered channel that lies in one; a channel in several
rooms counts with its first - on openccu-lite, where rooms can be nested, with the most specific one - and a room of
the device itself comes first. The rooms come from the ReGaHSS on a CCU and from the system's metadata on openccu-lite.
Home Assistant applies the suggestion only when it first creates the device; a room changed later on the CCU stays as
assigned in Home Assistant (change it there, or delete the device in Home Assistant and republish the discovery). The
node's option _Suggest the channel's room as the device's area_ (on by default) switches it off.

## Dynamic configuration

Most nodes can be reconfigured per message: put an object in `msg.config` and its
properties override that node's own configuration **for that one message**. The stored
configuration is never modified, so the next message starts from the dialog settings
again — sending a different room, channel or brightness each time works as you would
expect.

```javascript
// one signal node, a different colour and duration per message
msg.config = {dimmerColor: 4, durationValue: 10};

// one set-value node, a different room per message
msg.config = {rooms: 'Kitchen'};
return msg;
```

Which keys a node accepts is listed in its help panel in the editor. Anything not on
that list is ignored, so an unrelated property in `msg.config` cannot reach node
internals. `msg.ccu` is not used for this because it already carries the CCU host name.

The `value`, `get value` and `set value` nodes additionally read plain top-level
properties (`msg.channel`, `msg.datapoint`, `msg.rooms`, …) to fill in fields left empty
in the dialog. That is the older mechanism and is unchanged; `msg.config` wins over it.

Inside a **subflow**, Node-RED substitutes `${PARAMETER}` placeholders in a node's text
fields before the node is created, so a subflow parameter can be typed straight into the
Channel or Datapoint field and each instance reads its own device.

## Configuration Examples

The communication with the Homematic CCU needs independent connections in two directions. Node-red-contrib-ccu connects to the CCU's interface listeners (e.g. 2001/TCP for BidCos-RF) while the CCU connects to node-red-contrib-ccu's BINRPC/XMLRPC listeners (2048/tcp and 2049/tcp in examples below).

### NAT'd network

If Node-RED/node-red-contrib-ccu runs inside a Container or a VM with NAT'd network it's necessary to forward/expose the ports for connections _from_ the CCU _to_ node-red-contrib-ccu's callback listeners (example below for a Docker container: use options `-p 2048:2048 -p 2049:2049`in the docker run command).

![schema-docker](docs/schema-docker.png)

![ccu-config-docker](docs/ccu-config-docker.png)

The config option `Init address`will be used to tell the CCU on which Address node-red-contrib-ccu is reachable. As 172.17.0.20 is not reachable for the CCU the Hosts IP Address and port forwarding/exposal has to be used. As `Listen address` setting also `0.0.0.0` (which tells node-red-contrib-ccu to bind it's listeners to all available interfaces) would be possible.

### piVCCU

This example shows a configuration for piVCCU and Node-RED running in containers with bridged networking.

![schema-pivccu](docs/schema-pivccu.png)

![ccu-config-pivccu](docs/ccu-config-pivccu.png)

### debmatic

In this example both Node-RED and debmatic are installed on the same (possibly virtual) host.

![schema-debmatic](docs/schema-debmatic.png)

![ccu-config-debmatic](docs/ccu-config-debmatic.png)

### Multiple CCUs

With the same logic as shown above, multiple CCUs can be managed within one Node-RED instance.
This will require two individual configuration nodes, in which the respective connection setting are provided.

![schema-multiCCU](docs/schema-multiCCU.png)

- `Listen address` typically is the same for both Configurations as it is determined by the host that is running Node-RED
- `BINRPC listening port` and `XMLRPC listening port` need to be different across the two configurations. One configuration can use the defaults (2048/tcp and 2049/tcp), the other needs to use two new ports. node-red-contrib-ccu will make a proposal, but this can be modified, e.g. if the proposed ports are already used.
- The examples for [NAT'd network](#NAT'd-network), [piVCCU](#piVCCU) and [debmatic](#debmatic) will apply likewise for multiple CCUs. This means, for running Node-RED within a docker, all BINRPC and XMLRPC ports must be forwarded, e.g. `-p 2048:2048 -p 2049:2049 -p 2061:2061 -p 2062:2062`

## License

MIT (c) Sebastian Raff and node-red-contrib-ccu contributors

[mit-badge]: https://img.shields.io/badge/License-MIT-blue.svg?style=flat
[mit-url]: LICENSE
