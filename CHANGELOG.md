# Changelog

Notable changes to node-red-contrib-ccu. Format follows
[Keep a Changelog](https://keepachangelog.com/); entries describe the
user-visible symptom and the cause, not the commit list (the release notes
append commits automatically).

## 4.18.1 (2026-12-03)

### Fixed

- **Text values from the virtual heating groups.** The CCU's interface of the
  virtual heating groups (`VirtualDevices`) reports many datapoints as untyped
  values, which arrived as text: `"false"` for a battery or reachability
  state - which every flow and every node that tests the value takes as true -
  and `"20.0"` for a temperature. A text value reported for a datapoint whose
  description says BOOL, ACTION, FLOAT, INTEGER or ENUM is now converted to
  that type before it reaches the value cache, the nodes and `msg.payload`.
  Text that is no value of the type, and every datapoint of type STRING, stays
  as it is.
- **openccu-lite: a value the system found without an event stayed
  unknown until the next deploy.** The system's state store reports what it
  reads itself - at its start, after a write to a virtual heating group
  (which sends no event while it has no members), from a device's maintenance
  channel - as a state message, not as a device's event. The connection took
  such a message only into the picture it reads when it connects, never
  afterwards. Now a state message whose value differs from the cached one
  updates the value cache and reaches the nodes the way a cached value does
  at start (`msg.cache` true): nodes that take cached values see it, flows
  that only take events are not triggered by it. A key press is never taken
  this way.
- **Home Assistant: the internal temperature of HmIP actuators is a
  diagnostic entity.** HmIP actuators (HmIP-BROLL, -BSM, -FSM, -PS, -MOD-OC8
  and others) report `ACTUAL_TEMPERATURE` on their maintenance channel 0: the
  temperature inside the device, not the room's. The Home Assistant node
  announced it as an ordinary temperature sensor, so Home Assistant and
  whatever builds on its discovery could take it for a room temperature. It
  now carries `entity_category: diagnostic`, like the other values of
  channel 0. `ACTUAL_TEMPERATURE` of thermostats, wall thermostats and
  temperature sensors is unchanged, and so are all topics, payloads and
  entity IDs.

## 4.18.0 (2026-11-30)

### Added

- **The alarm node for openccu-lite's alarm system.** `ccu-alarm` follows one
  area of the alarm system addon: its state as Home Assistant names it
  (`disarmed`, `arming`, `armed_home`, `armed_away`, `pending`, `triggered`)
  in `msg.payload`, with `msg.alarm` (active, kind, sensor), `ready`,
  `openSensors`, `delay` and `prealarm`, one message per change; and it takes
  `arm_home`, `arm_away`, `disarm`, `silence`, `acknowledge` and `panic` (Home
  Assistant's service names as well). The editor lists only the system's
  alarm areas. A command the area refuses because its switch _Scharf/Unscharf
  über lite-rpc erlauben_ is off shows on the node and in an error that names
  the switch and where to set it; a panic alarm needs no switch.

## 4.17.1 (2026-11-29)

### Fixed

- **A taken callback port crashed Node-RED.** When the BINRPC listening port
  of a ccu-connection node was already in use - by a second connection node
  with the same port, as a flow imported with a copy of the connection node
  brings it, or by another process - Node-RED ended with
  `listen EADDRINUSE` at every start (on RedMatic: only the safe mode was
  left). Since 4.1.0 the error of the BINRPC callback server went unheard.
  Now only that connection fails: its nodes show `port <n> in use`, the log
  names the port and the connection node holding it, and the rest of the
  runtime keeps running. The editor marks a connection node whose listening
  port another connection node uses. Reported by HA_Beginner
  (homematic-forum).

## 4.17.0 (2026-11-28)

### Changed

- **sysvar and program: new default topics** `hm/status/sysvar/${Name}` and
  `hm/status/program/${Name}` (both were `ReGaHSS/${Name}`). They apply to
  newly placed nodes; nodes already in a flow keep the topic they were saved
  with.

### Fixed

- **openccu-lite: a system variable or program made in the Logic addon while
  Node-RED runs was missing** from the sysvar and program nodes' lists, and
  their nodes did not find it, until its value was first written (a computed
  value: until its inputs changed) or Node-RED was restarted. The connection
  took a Logic object only from a value event, and Logic announces a new one
  without. Now its values are read as soon as Logic announces it, so it is
  listed at once - first under its key if the name is not there yet, then
  under its name, and after a rename under the new one.

## 4.16.0 (2026-11-28)

### Added

- **display: the HmIP-WRCD.** The display node has the new type `HmIP-WRCD`
  for the wall-mount remote with e-paper display: five lines of 16
  characters, per line an icon, the alignment, text colour and background,
  and a sound with repetitions and interval - written in one command to the
  device's channel 3. A line set to _Don't touch_ stays as it is, and
  `msg.lineX`, `msg.iconX`, `msg.colorX`, `msg.backgroundX` and `msg.alignX`
  set a line from the message. Umlauts are translated for the display. Not
  yet tried on a device (#144, @BayerSe).
- **signal: channels of the type `OPTICAL_SIGNAL_RECEIVER`** (the LEDs of an
  HmIPW-WRC6) take the same command as the HmIP-BSL: colour, brightness,
  behaviour, duration and ramp.
- **Device data for the HmIP-BSL 2.0.2, HmIP-RGBW, HmIP-DRG-DALI, HmIP-WRCD
  and HmIPW-WRC6.** The shipped `paramsets.json` now describes these devices,
  so their datapoints are in the editor's lists before the system has been
  asked for them. The descriptions come from
  [pydevccu](https://github.com/SukramJ/pydevccu)'s dumps of real devices.

### Fixed

- **signal: the LED of an HmIP-BSL with firmware 2.x stayed dark.** From
  firmware 2 on the device has the datapoint `COLOR_BEHAVIOUR` beside colour
  and brightness, and its default is `OFF`; the signal node did not send it.
  The node now sends it to every channel that has it, and has the new
  setting _Behaviour_ (steady light, blinking, flashing or billowing, each
  slow, medium or fast; `msg.config.colorBehaviour` as a number or a name). A
  flow of before sends the steady light. An HmIP-BSL with firmware 1.x gets
  exactly what it got before. Not yet tried on a device
  (#177, @TinkyWonky; the workaround that showed the way is @andesse's).

## 4.15.0 (2026-11-27)

### Changed

- **A much smaller values cache file.** `ccu_values_<host>.json` in the
  Node-RED user directory kept the whole message of every datapoint (names,
  types, rooms, functions, the description's limits), about 730 bytes each -
  2.5 MB for 3500 datapoints on a large system. It now keeps only the value,
  its timestamps and the previous value; the message around it is built from
  the device, name and description caches at start, the same message as
  before. The file shrinks to about a fifth, and a cached value carries the
  current names, rooms and functions instead of those of its last event, so
  a renamed channel no longer shows its old name in cached values. The file of
  earlier versions is read, the next write is the short one. After going back
  to an earlier version, the cached values of its first start carry no names
  until it has read the values from the system again.

## 4.14.1 (2026-11-25)

### Fixed

- **openccu-lite: a Logic system variable without its texts, list or unit
  after the start.** At connect the values come before the descriptions of
  the variables, so a variable's message and the editor's list had an empty
  `enum`, no `valueEnum` and no `unit` until the variable was written the
  next time. The variable now takes them as soon as its description is
  there. Writing was not affected.

## 4.14.0 (2026-11-25)

### Added

- **openccu-lite: system variables and programs from the Logic addon.** On
  openccu-lite the `ccu-sysvar` and `ccu-program` nodes stayed
  _disconnected_ and answered every message with an error, because the system
  has no ReGaHSS. The Logic addon now offers the variables and programs as
  devices of its interface `Logic` through the system's lite-rpc, and the nodes
  use it: a variable or program is found by its name, as on a CCU, so flows
  written for a CCU keep working after the switch once the variables and
  programs were imported into Logic. Values arrive at every write (with
  _Emit changed values only_, changes only), writes take a list entry or a
  logic value also by its text, a program is switched by `true`/`false` and
  started (the first _Then_, as the CCU's _Start_) by anything else. The
  editor lists the variables and programs; `ccu-get-value`, `ccu-switch` and
  `ccu-mqtt` find them as well. Without the addon the nodes show _Logic addon
  not installed_, and the addon installed while Node-RED runs is taken
  without a deploy.
- **openccu-lite: every interface the system lists.** The connection
  followed only the radio interfaces it knows; an addon's interface (such as
  Logic's) was never seen. It now follows every interface lite-rpc lists, an
  addon's without a checkbox; its devices and datapoints can be used with the
  value, event and rpc nodes like those of any interface.

## 4.13.0 (2026-11-22)

### Added

- **Home Assistant: Homematic channels as Home Assistant devices.** The
  `ccu-homeassistant` node created one Home Assistant device per Homematic
  device, so the channels of a two-channel actuator or an HmIP-DRSI4 that
  serve different rooms were all in one device and one area. A new option
  _Channels_ makes them child devices of the device (Home Assistant 2026.11
  or newer; the entities keep their IDs, history and settings, and the way
  back works the same) or devices of their own, each in its channel's room.
  The default stays one device per Homematic device, with the same discovery
  configs as before. A channel is a function (an HmIP actuator channel with
  its virtual channels counts as one), the maintenance channel stays on the
  device and a device with a single function is not split.
- **Home Assistant: settings per device and per channel.** The device table
  opens into the channels of a device: per channel whether it is published
  to Home Assistant at all and where it goes (on the device, a child device,
  a device of its own), per device how its channels are split. The filter
  also matches rooms and functions, and a bulk action applies a setting to
  the listed devices or their matching channels. A channel that is no longer
  published, or moves to another device, is removed from Home Assistant on
  the next deploy - before, an entity left out of a device's discovery config
  stayed in Home Assistant.

## 4.12.0 (2026-11-21)

### Added

- **Setting "Include internal system variables"** in the connection node.
  The CCU keeps system variables of its own that its WebUI hides - the ones
  it creates for devices, such as `svHmIPRainCounterToday_…` of an HmIP
  weather station, and the watchdog variables. They were never listed: the
  script that reads the variables (homematic-rega) skipped every internal
  variable. homematic-rega 2.1.0 lists them and marks them; with the new
  setting on they appear in the sysvar node's list and its messages like any
  other variable. Off by default, as a CCU with many HmIP devices has several
  per device. The alarm and service messages (`Alarmmeldungen`,
  `Servicemeldungen`) are listed either way, as before, and now carry their
  real timestamp. (#184, @drMaxxi)

## 4.11.1 (2026-11-21)

### Fixed

- **openccu-lite: the interfaces stayed disconnected after the system was
  unreachable for more than about 40 seconds, until Node-RED was restarted
  or the flow deployed again.** During a firmware update, a longer reboot or
  a network outage the connection took three unanswered probes as "this
  system is no longer openccu-lite" and closed lite-rpc; when the system
  answered again, the names came back but the interfaces did not. A system
  that does not answer is now waited for: lite-rpc and the names keep
  reconnecting and pick up where they were once the system is back (the log
  says `the system does not answer … - waiting for it` once). lite-rpc is
  closed only when the system answers as something other than openccu-lite,
  and if it is detected as openccu-lite again later, lite-rpc starts again
  with the same interfaces, without a deploy. (#190, @reini12345)

## 4.11.0 (2026-11-20)

### Changed

- **Far fewer writes to the SD card.** The connection used to rewrite its
  cache files more often than needed: the device table at every start, the
  names file on a CCU at every names re-read (every 15 minutes by default,
  even when nothing had changed), the value cache twice per redeploy or
  restart, and `paramsets.json` (several megabytes) whole after every 30
  fetched descriptions. Now the device table and the names file are written
  only when their content changed, the names file no longer carries system
  variable and program values (they were never read back),
  `paramsets.json` is written once per fetch round and only when it gained a
  new description (the shipped file is read directly instead of being
  copied), and the value cache is written at stop and otherwise at most every
  60 minutes. A redeploy now writes about half as much, and on a CCU the
  connection writes nothing while idle.

### Added

- **Setting "Value cache write (min)"** in the connection node: how often the
  value cache is written while Node-RED runs (default 60, 0 = only at stop).
  A longer interval writes less; after a power cut the cache is at most that
  old, and the values are read fresh from the CCU at the next start anyway.
- **A warning when the connection's values go into a file context store.**
  Node-RED's `localfilesystem` store rewrites the whole global context on
  every change, which writes a lot with many devices; the help text explains
  it.

## 4.10.3 (2026-11-20)

### Fixed

- **ccu-homeassistant: a closed cover could show "open" at position 0 in
  Home Assistant (and one opened from 0 "closed").** The cover's state came
  from the DIRECTION/ACTIVITY_STATE message, which says "stopped" before the
  final LEVEL arrives; Home Assistant then fixed open/closed from the stale
  position and ignored the later one. The state now comes from the LEVEL
  message itself, which carries working, direction and the position
  together. With ccu-mqtt's mqsh-basic or plain payloads the cover gets no
  state topic and Home Assistant derives open/closed from the position. Home
  Assistant picks up the changed discovery on the next deploy
  (hobbyquaker/hm2mqtt.js#35, @sgybas).

## 4.10.2 (2026-11-20)

### Fixed

- **openccu-lite: with the ReGaHSS unticked in the connection node, the
  connection did not notice it was talking to openccu-lite.** The check for
  openccu-lite's metadata API only ran while the ReGaHSS was ticked. Without
  it the interfaces were connected directly with callbacks instead of through
  lite-rpc, and no names were loaded. The check now runs regardless of the
  checkbox; only the ReGaHSS itself (names, rooms and polling on a CCU) stays
  behind it. On openccu-lite the checkbox has no effect: names come from the
  system's metadata API and the interfaces go through lite-rpc either way.
- **ccu-homeassistant: the node could wait the full five minutes ("waiting
  for CCU") for a device description that never comes.** It waited for the
  values description of every channel of the selected devices, including
  channels that have none, descriptions the interface refused, and devices
  missing from the device table. Those now count as settled; only a fetch
  that is still pending holds the node.

## 4.10.1 (2026-11-10)

### Fixed

- **openccu-lite: a connection whose token reads only the names lost its
  events and commands after the update to 4.7 or later, without a word.**
  Since 4.7 a connection to openccu-lite with a token in the connection node
  moves its interfaces to the system's lite-rpc. A token made for the names
  alone (`meta:read`, all the direct connection needed before) may not use
  lite-rpc: the system refused the interface list and the event stream, and
  the log said only `lite-rpc connected: no interface running`. The
  connection now asks the system what the token may do before it moves
  anything. Without `rpc:read` the interfaces stay on the direct connection
  with callbacks, as before the update, and the log says that lite-rpc needs
  `rpc:read` (events and device lists) and `rpc:operate` (commands). Where
  the connection type is set to _openccu-lite_, the log has an error naming
  the missing scopes and the nodes show `token lacks rpc:read, rpc:operate`
  instead of waiting. A token with `rpc:read` but without `rpc:operate`
  connects through lite-rpc and gets a warning that commands are refused.
  (#189, @reini12345)

## 4.10.0 (2026-11-09)

### Changed

- **openccu-lite: the names come from occulite-client's live copy.** The
  connection's own HTTP client for the metadata API (snapshot, change
  stream, re-reads) is gone; names, rooms and functions now come from
  occulite-client, in the ReGa shape as before. Where the connection node
  has its own token (as pairing makes it), one client serves the names and
  the interfaces - one connection to the system instead of two. Where the
  names and the interfaces have different credentials (RedMatic on the
  system: the system's read-only token for the names, RedMatic's own token
  for lite-rpc) or the interfaces go the CCU way, a names-only client follows
  the names and opens no lite-rpc stream of its own.

### Fixed

- **openccu-lite: a system that did not answer the first connect of the
  lite-rpc client is connected later.** The client was given up after a
  failed first connect while the log said it kept trying; now a new client
  is opened after 5 s, growing to a minute. A refused credential, or a system
  that is not openccu-lite, still ends it with a message.

## 4.9.0 (2026-11-09)

### Added

- **Pairing with an openccu-lite system from the connection node.** A
  Node-RED that does not run on the system no longer needs a token copied
  from the system's API tokens page: _Pair with the system_ asks the system
  at the configured address for access, the dialog shows a six-digit code,
  an administrator compares and approves it on the system's Status page, and
  the dialog fills in the token and the fingerprint of the system's
  certificate (and TLS, where the system redirects to https). After the
  deploy the metadata API and lite-rpc accept exactly that certificate, so
  the system's own self-signed certificate works without _Ignore invalid TLS
  Certificates_; another certificate is refused before the token is sent. A
  rejection, an expired request, a CCU or nothing at the address, pairing
  switched off on the system or a request from outside its local networks
  are said in the dialog. Closing the dialog withdraws a pending request.
  Node-RED on the system itself (RedMatic on openccu-lite) is unchanged: it
  configures itself, the dialog shows no pairing there and the runtime
  refuses a pairing request for a local connection.

## 4.8.0 (2026-10-29)

Less memory: the connection's own bookkeeping no longer grows with the
number of datapoints, and the paramset descriptions in memory are those of
the device types the system has. On a large system (a few thousand
datapoints, a few hundred subscriptions from value nodes, RedMatic-HomeKit
and RedMatic-Matter) that is on the order of 100 MB of live heap less, and
a deploy no longer adds to it. It is a reduction, not the whole of a large
Node-RED's memory: flows and the other nodes keep what they keep.

### Changed

- **Datapoint subscriptions are dispatched through an index.** Until now the
  connection remembered, for every datapoint, which subscriptions had matched
  it and which had not - two sets of ids per datapoint name, so the memory
  grew with datapoints × subscriptions (3,500 datapoints × 536 subscriptions
  were about 70 MB of live heap on a CCU3), a subscription with `cache` on
  walked every cached value at deploy time to fill them all, and - because
  the replay and the event path stored the id in two different forms - a
  redeploy left the old entries behind and grew the sets again. Now a
  subscription is indexed by the most exact attribute of its filter (the
  datapoint name, the channel, the device, ...), an event is tested only
  against the subscriptions that can match it, and unsubscribe removes
  exactly one entry. What a subscription receives, and in which order, is
  unchanged (a randomised equivalence test against the old dispatch guards
  it). In the benchmark (`test/bench/subscriptions.js`, 12,000 datapoints,
  1,000 subscriptions) the heap goes from 481 MB to 3 MB, a deploy from
  6.5 s to 40 ms, an event from 28 µs to 8 µs.
- **Paramset descriptions in memory only for the device types present.**
  `paramsets.json` - the shipped 14 MB plus what a system fetched - was held
  in memory whole: some 2,800 type/version keys, 16-20 MB of heap, where a
  system uses the few dozen types it has (40 types are 3 MB). The file on
  disk keeps every description in its format; the memory holds the ones the
  device table needs, loaded at start and, for a device that arrives later,
  from the file before the interface is asked. A fetched description is
  merged into the file. The editor's device data is correspondingly smaller.
- An obsolete `ccu_paramsets_v2.json` (the format of 2019) still lying in a
  userDir is removed at start, once, with a log line.

## 4.7.2 (2026-10-29)

### Fixed

- **On openccu-lite the metadata file was written once per interface at every
  start** (`metadata saved to …/ccu_<host>.json`, four lines within a second
  on a system with four interfaces), although nothing had changed. The
  system's stream hands the connection every interface's whole device list
  when it connects, in the shape of a `newDevices` call, and the connection
  saved whenever that list was not empty - on a CCU `newDevices` only ever
  names devices the connection did not know. The file is now written only
  when a device is new or its data changed, a burst of changes is one write
  (and one log line), and the cache files (metadata, names, values) are
  written atomically - a temporary file and a rename - so a power cut while
  writing leaves the old file, not a truncated one.
- **On openccu-lite the start log's `Interfaces:` line listed ReGaHSS**, right
  after the line saying the system has no ReGaHSS; it leaves it out now (the
  mqtt node's per-interface counters as well). Log and dialog texts say "the
  system" where they said "the box".

### Changed

- The README names RedMatic 9.15.1 as the version whose token makes lite-rpc
  the default on the system (not 9.13).
- The release workflow's flow-library step no longer trusts the library's
  "already at latest version" while its page still shows the previous
  release; it asks again after 2, 5, 10 and 20 minutes and warns only after
  that.

## 4.7.1 (2026-10-28)

### Fixed

- **On openccu-lite every write of a decimal value failed** - a dimmer's or a
  blind's `LEVEL`, a thermostat's set point, an `ON_TIME`, through _value_,
  _set value_, _rpc_ and the other nodes alike. A `FLOAT` datapoint is sent as
  a typed double, which over XML-RPC is homematic-xmlrpc's
  `{explicitDouble: n}`; the lite-rpc connection of 4.7.0 passed that object
  on as it was, so the interface process got a struct where a number belongs
  and refused it (`Failure` from rfd and hs485d,
  `-5 Invalid parameter or value` from hmipserver). The lite-rpc connection
  now sends lite-rpc's own typed double, `{double: n}` (or the plain number
  on a system that does not announce it) - in `setValue`, in a paramset of
  `putParamset` and in a multicall. The direct connection to a CCU is unchanged. Until this version
  the workaround was _CCU_ in the connection node's _openccu-lite interfaces_.
- **Errors of the lite-rpc connection said less than they should:** a fault
  of the interface process was logged as `fault -1 undefined` and reached the
  flow as `OccuLiteError: Failure`, and a token without the needed rights did
  not say which right it lacks. The fault now carries its code and text, and a
  refused call names the missing scope.

## 4.7.0 (2026-10-27)

### Added

- **On openccu-lite the interfaces are reached through the system's lite-rpc**
  (with [occulite-client](https://www.npmjs.com/package/occulite-client))
  instead of XML-RPC/BIN-RPC clients and callback servers of this node's own -
  the requests over the system's web port, the events from a stream the
  connection opens, replayed after a break and re-read after a restart of the
  system; one subscriber at the interface processes serves every program on
  the system, and nothing registers with `init`. The credential is the
  openccu-lite token of the connection node, or on the system itself
  RedMatic's own token, which the system mints for it. A new setting
  _openccu-lite interfaces_ in the connection node chooses: _auto_ (the
  default; the CCU way on a CCU), _openccu-lite_ (lite-rpc only) or _CCU_ (the
  direct connection with callbacks, on openccu-lite too). An existing
  connection is moved to lite-rpc once, at its first start on openccu-lite,
  and the log says so; a choice made in the node is never changed by a later
  version. The value cache is filled from the system's state store at deploy,
  so nodes with _cache_ get a value on openccu-lite as well. CUxD and CCU-Jack
  keep their own connections. On a CCU, RaspberryMatic and OpenCCU nothing
  changes.

### Changed

- **An interface process that is not up yet is tried every 3 s for the first
  90 s, then every 15 s.** The 1, 2, 4, 8 s steps and the 15 s after them
  missed hmipserver's ready moment on a booting system by up to 15 s (measured
  on an openccu-lite Pi 4: hmipserver answers 50-55 s after the boot, the next
  attempt came at 61 s). The same holds after a process went away. When one
  interface appears, the others still waiting are tried at once, and the log
  line that reports the connection says how long after the start (or after the
  outage) it came. The metadata API's re-detection on openccu-lite follows the
  same schedule.
- **The port of each interface can be set in the connection node**, beside its
  checkbox: blank is the CCU's port for the transport as before (2001/42001 and
  so on, the 3xxxx ports on the CCU itself), a number replaces it - for a CCU
  behind port forwarding, or a simulator on another port.
- The test suite runs hm-simulator 1.4 on free ports, so it runs beside a CCU
  or another suite, and drives the simulator's scenario API: devices paired
  and removed while Node-RED runs, a ramp-time write, a service message, an
  interface process that restarts and forgets its clients, TLS with basic
  auth.
- **On openccu-lite the metadata stream reports as `Metadata`, not as
  "Interface ReGaHSS".** The system has no ReGaHSS; the connection borrowed
  that slot for the stream's state, so the log said "Interface ReGaHSS
  connected" at every start and reconnect, right next to "this box has no
  ReGaHSS". The log now says "Metadata stream connected", the nodes' status
  counts the stream under that name, and the editors' interface lists do not
  offer it.

## 4.6.2 (2026-10-23)

### Fixed

- **One event a few times a day was lost on the way from hmipserver, which
  logged a `RpcIOException … Connection reset` for it.** hmipserver delivers
  its events through a pooled HTTP keep-alive client whose idle timeout is
  1200 s and sends the next event on a pooled connection without checking it;
  the XML-RPC callback server closed an idle connection after Node's default
  5 s, so at the idle boundary the event went out onto a socket this side was
  closing. The callback server now keeps an idle connection open for 1300 s,
  longer than the client pool does, so it is always the client that lets go.

## 4.6.1 (2026-10-22)

### Fixed

- **Home Assistant logged an error for every published device: the
  maintenance channel's `STICKY_UNREACH`** went out as a `switch` with
  `device_class: problem`, a class only `binary_sensor` knows, and Home
  Assistant refused that component ("expected SwitchDeviceClass or one of
  'outlet', 'switch'") while it created the device and its other entities. `STICKY_UNREACH` is no longer announced at all
  (UNREACH covers it), and a device class a platform does not
  accept is dropped from any component before it goes out. A test now checks
  every component of every device the shipped paramsets know against Home
  Assistant's device classes per platform.

## 4.6.0 (2026-10-22)

### Added

- **A device is created in Home Assistant in the room of its channels.** The
  discovery config carries the room as the device's `suggested_area` (task
  18). It did so before only when every channel of the device lay in one and
  the same room: a device with channels in two rooms got no area, and on
  openccu-lite, whose rooms can be nested and whose room list of a channel
  names the parents too (`Küche`, `Erdgeschoss`), no device got one at all.
  Now the area is the room shared by all channels of the device that lie in a
  room, otherwise the room of the lowest-numbered channel that lies in one; a
  channel in several rooms counts with its first (on openccu-lite the most
  specific), and a room of the device itself comes first. The rooms are the
  ReGaHSS's on a CCU and the system's metadata's on openccu-lite. New option
  _Suggest the channel's room as the device's area_ on the node, on by
  default. Home Assistant applies the suggestion only when it first creates
  the device; a room changed later stays as assigned in Home Assistant.

## 4.5.3 (2026-10-05)

### Fixed

- **Home Assistant showed every entity of a device as "unavailable" for
  good** (reported by mail). The discovery configs name the device's
  `…:0/UNREACH` topic as its availability, and Home Assistant treats an
  entity as unavailable until that topic delivers a value. Only `ccu-mqtt`
  published UNREACH: when it changed, or once in its start-up burst of
  cached values - which is off unless the node's _Cache_ option is ticked,
  and lost when the MQTT broker is not connected yet at that moment (Node-RED's
  `mqtt out` drops what it gets while disconnected). A device that never went
  unreachable therefore never got a value on that topic, while its state
  updates arrived normally. The `ccu-homeassistant` node now publishes each
  device's current UNREACH itself, retained, right after the discovery
  configs (asking the CCU for it) and every change after that; _republish
  discovery_ sends it again. The example flow also wires Home Assistant's
  birth message (`homeassistant/status`) to the node, so a Home Assistant
  restart republishes discovery and availability; an `offline` there is
  ignored.

## 4.5.2 (2026-10-02)

### Fixed

- **No HmIP-RF events for up to 10 minutes after hmipserver restarted**. hmipserver keeps its subscribers over a restart: it calls
  `listDevices` and `newDevices` on them and answers their pings, but
  delivers no event to such a kept subscription until it is subscribed
  afresh. The liveness ping saw its PONG and was content, so the
  subscription came back only with the 600 s silence timeout. A
  `listDevices` or `newDevices` call that does not follow the connection's
  own `init` now makes it subscribe again at once, and events are back
  within seconds. A device paired while Node-RED runs costs one such `init`
  as well.

## 4.5.1 (2026-10-02)

### Fixed

- **A burst of `getParamsetDescription Error: XML-RPC fault: Invalid device`
  at the first start after an update**. A device deleted from the CCU
  while Node-RED was not running stayed in the cached device table
  (`ccu_<host>.json`) and in the values cache (`ccu_values_<host>.json`).
  At the start its paramset descriptions were queued from the cached table;
  hmipserver answered `-2 Invalid device`, a failed description was never
  remembered, so every lookup queued it again (one item per channel and
  paramset, duplicates included), each fault was logged twice without the
  address, and each one threw away and rebuilt the interface's RPC client.
  Seen on a CCU3 after a remote had been replaced: 150 failed calls in 40 s.
  Now a description the interface refuses with a fault is asked for once
  per address and paramset in a run, with one warning that names the
  address, the paramset and the fault (a device paired anew is asked
  again); the queue holds each description key once; `deleteDevices` drops
  the device's queued fetches and its address from the type lists, and the
  values cache is pruned against the device table at the start and a few
  seconds after a `deleteDevices` or the ReGa's value read (the ReGa keeps
  reporting the datapoints of a deleted device). An XML-RPC fault no longer
  closes and recreates the RPC client: only a transport error does; the
  fault is logged once, with the arguments of the call.

## 4.5.0 (2026-09-29)

### Added

- **TLS and authentication for every connection to a CCU on the network**
  (#27). With _TLS/SSL_ on, all XML-RPC interfaces are reached over
  the CCU's TLS ports (42000, 42001, 42010, 49292; CCU-Jack 2122), the ReGaHSS
  over 48181 and openccu-lite's metadata api over 443; with _Authentication_
  on, the username and password go out as HTTP basic auth on every call, the
  `init` included, to every XML-RPC interface and the ReGaHSS. Both are the
  CCU's web server's - a CCU3 switches them on in its firewall settings,
  openccu-lite under remote access. A local connection (Node-RED on the
  system, `localhost` / `127.0.0.1`) reaches the interface processes directly
  on the loopback and uses neither, whatever the dialog says: https to a plain
  port or credentials in a BIN-RPC frame only broke the connection before;
  the dialog hides the fields for a loopback address and says so. BIN-RPC has
  neither: with TLS on, BidCos-RF goes XML-RPC over TLS even when the hidden
  `bcrfBinRpc` property asked for BIN-RPC (a warning names it); CUxD's BIN-RPC
  never has them. Node-RED's own callback server for the CCU's events stays
  plain HTTP - the CCU presents no credentials and cannot verify our
  certificate; the help text says so and asks for a firewall rule on the
  Node-RED host. Ticking _Authentication_ ticks _TLS/SSL_ with a notice in the
  editor instead of a browser alert. Without _Ignore invalid TLS
  certificates_, the CCU's self-signed certificate is refused, as before.

- **One topic template in every node that emits, the value node's input
  takes the emitted shape** (#39 @psi-4ward). The `get value` node has a _Topic_
  field now, the same `${…}` template as rpc-event, value, sysvar, program,
  rpc and script; empty (the default, and every existing flow) leaves
  `msg.topic` as it came in. The value node's input accepts a datapoint
  address in `msg.topic` in the shape the nodes emit
  (`ccu3/BidCos-RF/OEQ1868878:1/STATE`, `hm/BidCos-RF/OEQ1868878:1/STATE`: the
  last three slash-separated segments) besides the old
  `BidCos-RF.OEQ1868878:1.STATE`, so an event's topic can be fed straight back.
  No default changed: whoever wants one scheme everywhere enters e.g.
  `hm/${Interface}/${channel}/${datapoint}` in each node; the README's _Topics_
  section lists the defaults and the placeholders, the help texts of
  rpc-event, value and get value the placeholders.

- **Help texts for every node in German and English, as locale files**
  (#58). The help moved from inline blocks in the node files into
  `nodes/locales/de/` and `nodes/locales/en-US/`, the layout Node-RED
  documents for node help: the runtime serves one language's text per
  request through the same lookup as its own nodes (`de` and `de-DE` both
  get the German text, everything else the English one) instead of shipping
  every language's block with the node. German is the source; the English texts of the connection,
  value, rpc-event, set-value, sysvar and switch nodes, which were missing or
  one-line stubs, are complete now, the mqtt node's help describes its topics,
  commands and payload formats in both languages, the set-value node's German
  configuration list (empty bullets since 3.x) and the rpc-event node's output
  section are written, and the value nodes link the eQ-3 HmIP device
  documentation for what a datapoint means (@lolli78). A unit test guards
  that every node has both files, that neither is a stub, and that no inline
  help is left.

### Fixed

- **Writing one party-mode datapoint of an HmIP thermostat reset the other
  two** (#156 @ben-5555, #161 @lolli78). An HmIP eTRV/WTH takes
  `PARTY_TIME_START`, `PARTY_TIME_END` and `PARTY_SET_POINT_TEMPERATURE` only
  together: a `setValue` of one of them put the others back to
  `1999_11_30 00:00`, so party or holiday mode could not be set from the
  value nodes at all. A write to one of the three through the value or
  set-value node now goes out as one `putParamset` on `VALUES` with all
  three, the other two taken from our own last write, the value cache or a
  `getParamset` read of the channel - the way the WebUI writes them. The two
  times may be given as the device's `YYYY_MM_DD HH:MM` string, a JavaScript
  Date, an ISO string or epoch milliseconds; they are formatted for the device
  in local time. Any other datapoint of the channel is written as before. The
  older HM thermostats (`PARTY_MODE_SUBMIT`) are not covered.
- **A callback call with an unknown interface id ended Node-RED**.
  Anything on the system can connect to the connection's callback ports on
  the loopback; a `system.listMethods` without parameters, an `event` with an
  id that is not one of ours, or a `newDevices` list with a malformed entry
  threw inside the RPC server's handler, which runs from an event emitter -
  an uncaught `TypeError`, and the whole Node-RED process exited. Such a call
  is now answered with an empty result (the method list for
  `system.listMethods`) and logged at debug; a throw inside a handler is
  logged as an error and answered instead of ending the process.
- **A metadata api detection that timed out at start left the connection in
  ReGa mode for good**. On openccu-lite the connection asks
  `GET /api/meta/v1/version` once at start; when that probe ran into its 5 s
  timeout - on a Raspberry Pi 3 Node-RED's own start blocks the event loop
  long enough for that at every start, on a busy system now and then - the
  connection settled for the ReGaHSS, the ReGa polls failed every 30 s and
  names, rooms and functions stayed empty; the only re-detection ran from rare
  error paths, at most every five minutes. A timeout, a refused connection or
  a 502/503/504 is now taken as "not decided": the ReGa path starts as before,
  the detection is repeated after 1, 2, 4, 8 s and then every 15 s (up to 20
  times, then the five-minute rule again), and the failing ReGa poll asks for
  a re-detection too. A CCU's 404 is still a conclusive "no".
- **After an hmipserver restart HmIP-RF events stopped for up to ten minutes**. hmipserver forgets its clients when it restarts and does not tell
  them: the `init` had succeeded, nothing failed, and the events simply stopped
  until the 600 s silence timeout called `init` again. The connection now
  pings HmIP-RF after 30 s without an event and, when no event (the PONG)
  arrives within 10 s, subscribes again at once - the interface shows
  _waiting_ meanwhile, one warning names the reason, and the retry of 4.4.4
  covers the time the process is down. A `newDevices` from the restarted
  hmipserver (it sends one about 16 s in) triggers the ping right away, so
  events are back well within a minute. An interface that never delivered an
  event since its `init` is not re-subscribed on a missing PONG alone.
- **A queued write of the same set point was dropped after the actuator had
  been operated by hand** (#151 @vigeland). The value node's _Queue_ compared the
  new value with the value cache, and the cache of a control channel
  (HmIP-FROLL/BROLL `:4`, the status lives in `:3`) holds the echo of our own
  last write for good - a blind moved by hand reports no new set point there,
  so the same `1` could never be sent again while Homematic Manager moved the
  blind at once. A cached value that is the echo of our own last write no
  longer dedupes; only a value from another source does. The value node has a
  _Force_ option (and `msg.config.force`), as set-value has it; set-value's
  own pre-check no longer drops a forced write when the cache already holds
  the value.

### Security

- **The CCU password and the openccu-lite token were stored in plain text in
  `flows.json`** and went out with every exported flow. Both are
  Node-RED credentials now (`flows_cred.json`, encrypted, never exported).
  A flow written before this version still carries them as plain properties:
  the connection uses them once, moves them into the credentials and warns;
  the editor no longer knows the two properties, so the next deploy removes
  them from `flows.json`. Nothing to do by hand.

### Changed

- **The device table follows the CCU, and can be re-read by hand** (#146 @guny74, #181 @vore). A device or channel the CCU reports with another TYPE,
  VERSION or FIRMWARE than the cache holds replaces the cached entry, leaves
  its old type list and gets its datapoints fetched again - a channel whose
  type changed in place kept its old datapoints before, until the cache file
  was deleted. The connection node's dialog has a _Re-read device data_
  button that asks every connected interface for its device list again
  (new and changed devices get their datapoints, removed ones go) and
  reports what changed. The editor's channel pickers no longer empty the
  configured channel when the connection is still initialising: they show
  _loading device data_ and ask again.
- **An interface without devices is watched too**. The
  ping watchdog returned early for an interface with no devices in the
  cache, so such an interface never pinged and never re-initialised after a
  CCU reboot. It pings now, and re-initialises after the ping timeout once
  it has ever delivered an event (a PONG counts) - a process that answers no
  ping at all is not asked to `init` every timeout.
- **The `listDevices` answer to hmipserver lists the CCU's virtual remote
  control (HmIP-RCV-1) again**. It was left out since CCU3 firmware
  3.43.15 (2019), whose hmipserver failed on an answer that held it; current
  hmipservers take it, and without it every `init` made hmipserver log a
  _handleIDMigration_ warning and send the whole virtual remote (52
  descriptions) again with `newDevices`.

## 4.4.5 (2026-09-26)

### Fixed

- **A Node-RED started before rfd went through the CCU's proxy for good.**
  The connection decides at start whether it runs on the CCU itself, and
  looked only for a listener on rfd's direct port. On openccu-lite, where
  RedMatic starts at boot before the interface processes (the early start),
  that port is not open yet, so every interface went through lighttpd's
  proxy ports (XML-RPC instead of BIN-RPC for BidCos) until the next restart.
  A loopback host on a system that has the CCU's interface list
  (`/etc/config/InterfacesList.xml`) is now taken as local as well.
- **Waiting for an interface process that is still starting is no warning**. Before the interface was ever connected, a refused connection
  is one info line (_"HmIP-RF not listening yet (connect ECONNREFUSED),
  waiting for it - retrying in 1 s"_); another transport error, or a refused
  connection after the interface had been connected, is still a warning, and
  a fault answer an error.

### Changed

- **A failed `init` is retried after 1 s, 2 s, 4 s and 8 s, then every 15 s**
  (was 2, 4, 8, 16 s, then every 30 s), the schedule of hm2mqtt.js and
  the Homematic Manager.

## 4.4.4 (2026-09-17)

### Fixed

- **An interface stayed without events for minutes, or for good, when its
  process did not answer the first `init`**. A failed `init` at
  start (connection refused, timeout) was only retried by the ping
  supervision, which does nothing without cached devices and waits the ping
  timeout otherwise: 60 s, and 600 s for HmIP-RF. A Node-RED that starts
  before the interface processes (a box still booting, a daemon restart) now
  retries the `init` on its own after 2 s, 4 s, 8 s, 16 s and then every 30 s,
  for every interface, until it succeeds or the node is closed or redeployed.
  While it waits, the log has one warning (_"HmIP-RF not reachable yet
  (connect ECONNREFUSED), retrying"_) instead of an error line, the success
  after retries is logged (_"HmIP-RF connected after 3 attempts"_), and the
  nodes show **waiting** (yellow ring) instead of disconnected. A fault answer
  of a running process stays an error. After a successful `init` the ping and
  re-`init` supervision works as before.

## 4.4.3 (2026-09-09)

### Fixed

- **Node-RED at 100 % CPU and unresponsive while ReGaHSS is unreachable**. binrpc up to 4.2.0 armed a new reconnect timer for both the `error`
  and the `close` event of every refused connect, so the number of attempts to
  the ReGaHSS port 31999 doubled every 2.5 s without bound: about 7,000 refused
  connects per second, 30,000 pending timers and 68 million connects in under
  three hours. On a CCU this hit whenever ReGaHSS was down for a while
  (restart, backup restore) and ended when the port came back. This release
  requires [binrpc 4.3.0](https://github.com/hobbyquaker/binrpc/blob/master/CHANGELOG.md),
  which keeps a single reconnect timer per client with exponential backoff
  (2.5 s doubling to 30 s) and has `close()`. The connection node now closes
  its rpc clients when it is removed or redeployed, and when it replaces a
  client after a failed call — a replaced binrpc client used to keep
  reconnecting in the background for the life of the process.

## 4.4.2 (2026-09-09)

### Fixed

- **`getRegaVariables Error: socket hang up` every few minutes on a CCU**
  ([RedMatic #601](https://github.com/rdmtc/RedMatic/issues/601)
  follow-up). Since 4.3.0 a local install talks to ReGaHSS itself on port 8183. ReGaHSS answers HTTP/1.1 without `Connection: close` — and then
  closes the connection 0.4–7 ms after every response (measured on a
  CCU3 3.89.8, median 0.55 ms). `homematic-rega` 2.0 (since 4.0.0) sent
  its requests through Node's `http.globalAgent`, which pools connections
  (`keepAlive: true` since Node 19), so the next request on such a socket —
  `regaPoll` right after a `setVariable`, or `getRegaPrograms` right after
  `getRegaVariables` — could land in that window and die with
  `ECONNRESET` / `socket hang up`; the sysvar nodes then showed
  "disconnected" until the next poll. lighttpd on 8181 (the remote path,
  and the local path before 4.3.0) keeps connections alive properly, which
  is why nobody saw it before. In the lab (CCU3 3.89.8, Node 24.18.1, ReGaHSS kept busy by a script loop) a poll every 10 s preceded by a write, timed as the addon does it, lost 20 of 810 requests in 45 minutes with the pooled socket (27 per hour; the reporter's log shows about 6), 7 of 807 with a few milliseconds of client-side jitter, and 0 of 807 without keep-alive. Fixed in
  `homematic-rega` 2.0.1, which uses an agent without keep-alive (the 1.x
  behaviour) and takes an `agent` option; this release requires it. No
  change to the addon's own code paths.

## 4.4.1 (2026-09-07)

### Fixed

- **Node-RED could be killed by a failed ReGaHSS write, seconds after
  start** ([RedMatic #601](https://github.com/rdmtc/RedMatic/issues/601)).
  A write to a system variable that arrives before the variable list is
  known is deferred into a queue and flushed once the first
  `getRegaVariables` completes. That flush dropped the resulting promise,
  so a rejected write — ReGaHSS closing the connection, `Error: socket
hang up` — became an **unhandled rejection**, which Node >= 15 turns
  into an uncaught exception: the whole Node-RED process exited with
  status 1 and its supervisor restarted it into the same crash. The
  rejection is now caught and logged.

  This became reachable in 4.3.0: the rewritten local-CCU detection made
  `isLocal` true again on RedMatic boxes (it had silently stopped
  matching on current firmware), which moves ReGa traffic from lighttpd
  on 8181 to ReGaHSS directly on 8183. lighttpd absorbed a busy ReGaHSS;
  the direct port simply closes the connection.

- The same floating-promise pattern in `ccu-mqtt`: `setVariable`,
  `programActive` and `programExecute` triggered over MQTT dropped their
  promises too, and now report through the node's error output instead of
  taking the process down.
- `regaPoll`'s `finally` chain is caught as well, so a throw in the
  follow-up scheduling cannot escape as an unhandled rejection.

## 4.4.0 (2026-09-06)

### Added

- connection node: the cached `ccu_rega_<host>.json` now also holds the
  room and function name lists, so the editor's room and function
  pickers are filled right after a restart instead of only after the
  first successful sync.

## 4.3.0 (2026-09-04)

### Added

- **Dynamic node configuration through `msg.config`**. Put
  an object in `msg.config` and its properties override that node's own
  configuration for that one message; the stored configuration is never
  modified, so the next message starts from the dialog settings again.
  Supported by the value, set-value, switch, sysvar, signal and display
  nodes; each node's help panel lists the keys it accepts, and anything
  else is ignored. `msg.ccu` could not be used for this because it
  already carries the CCU host name. (#172, #71, #103, #80, #56, #148,
  #185)
- signal node: every command field is reachable that way, including
  `soundList` and `dimmerList`, which now also accept a plain array of
  values (`msg.config.soundList = [1, 2]`) instead of the editor's
  list-of-objects shape. (#148, #80)
- sysvar node: a typed input selects where the value to write comes from
  (msg/flow/global/env). Computing a value and storing it in a variable
  no longer needs a change node to move it into `msg.payload` first.
  (#56)
- sysvar and rpc-event nodes show the last value and how long ago it
  arrived under the node — the sysvar node also when "emit value on
  start" is off, since the connection knows the value either way. (#54,
  #52)
- value and rpc-event nodes: new option **discard uncertain values**,
  which drops values the ReGa could not timestamp (`msg.uncertain`).
  Off by default, so existing flows are unaffected. (#96)
- ccu-mqtt: new **get** topic (`hm/get/<channel>/<datapoint>` by
  default) republishes the last known value on its status topic, so a
  refresh can be triggered over MQTT. An empty datapoint republishes the
  whole channel. (#115)
- ccu-mqtt: the **RPC** topics are implemented and visible in the editor.
  The dispatcher recognised the RPC topic before but the node had no
  handler for it, so such messages were silently dropped and the
  response topic was never used — which is why both fields were
  commented out. The result (or the error) is published on the response
  topic. (#22)
- switch node: rule values accept the **bool** type, as core Node-RED's
  switch node does. Without it `true` had to be entered as a string, and
  `true == "true"` is false in JavaScript, so boolean datapoints could
  only be compared by writing 0/1. (#51)
- connection node: **RPC ping** can be switched off, which disables the
  periodic ping and the timeout-triggered re-init for that connection.
  Setting the ping timeout to 0 never did this — it fell back to 60
  seconds. (#44)
- connection node: **names/rooms refresh** interval (default 15 minutes,
  0 = off). Channel names, rooms and functions used to be read once when
  the connection started, so anything added in the CCU WebUI stayed
  invisible until the flow was redeployed. (#167)

### Fixed

- set-value node: only the _first_ message ever configured the node.
  Message properties were written into the node's own configuration, so
  every later message hit the "already configured" guard and was
  ignored, and the node kept acting on the first message's rooms,
  functions or channel. Each message is now evaluated on its own. (#133)
- set-value node: the device-name filter tested whether the _channel_
  had a ReGa name while comparing the _device_ name, so channels without
  a name of their own were dropped even when their device matched.
- Enum names never worked: the CCU sends them in `VALUE_LIST`, but the
  code read `ENUM`, which no interface process sends. `msg.datapointEnum`
  and `msg.valueEnum` were always `undefined`, and writing an enum
  datapoint by name (`AUTO-MODE` rather than `0`) fell back to `0`.
- ccu-mqtt: the "is this parameter writeable" check was
  `!(desc.OPERATIONS) && 2`, which is always false — it never fired, and
  read-only parameters were written anyway.
- ccu-mqtt: `putParamset` cast every value against the description of a
  parameter that does not exist in that call, so the whole paramset went
  out uncast. Its private copy of the cast logic is gone; the shared one
  gained the MIN/MAX clamping that copy did. Unparseable numbers become
  0 instead of NaN, which XML-RPC cannot encode.
- Running on the CCU itself was not detected any more, so local installs
  (RedMatic) silently talked to the interface processes through the
  CCU's lighttpd proxy instead of their direct ports. The check grepped
  `/etc/lighttpd/conf.d/proxy.conf` for a port number; on current
  firmware that file is a one-line include and the port markers live two
  levels down. It now looks for a listener on the direct port instead.
- Writing several system variables at once left all but the first
  invisible until the next scheduled ReGa poll (30 s by default): the
  immediate re-poll each write triggers was dropped while another poll
  was still running. It is remembered and run once afterwards. (#166)
- RSSI values from the ReGa poll were converted from the unsigned byte
  unconditionally, so a value that was already negative, or the 0 that
  means "never received", became -318 or -256. (#183)
- Editor: the Channel and Datapoint fields were cleared whenever their
  content was not a known channel address, which also wiped
  `${PARAMETER}` placeholders every time the dialog was opened — so a
  node inside a subflow lost its subflow parameter. Placeholders are
  left alone now. (#158)
- The German help texts of the rpc-event node never loaded:
  `locales/de/ccu-rpc-event.json` had a trailing comma and was not valid
  JSON.

## 4.2.0 (2026-09-04)

### Added

- New node **ccu-homeassistant**: publishes Home Assistant MQTT
  auto-discovery configurations (device-based, HA >= 2024.11) for a
  checkbox-selected set of devices. It is a companion to the ccu-mqtt
  node and reuses its topic templates and payload format, so the
  discovery configs point at the topics ccu-mqtt already publishes and
  consumes; wire its output to the same mqtt-out node. Entities: switch,
  light (dimmers), cover (blinds/shutters incl. tilt), climate (HM and
  HmIP thermostats), binary_sensor (contact, rotary handle, motion,
  presence, smoke, water), event (keys), lock (KeyMatic), sensor (energy,
  weather, maintenance) plus, optionally, disabled-by-default entities for
  every other datapoint. Unchecking a device removes it from Home
  Assistant on the next deploy.
- ccu-mqtt: the setValue topic accepts Home Assistant's command words —
  `OPEN`, `CLOSE`, `STOP`, `ON`, `OFF` on LEVEL and `AUTO-MODE`,
  `MANU-MODE`, `BOOST-MODE`, `COMFORT-MODE`, `LOWERING-MODE` on the
  read-only CONTROL_MODE of HM thermostats (translated to the `*_MODE`
  actions).

### Fixed

- ccu-mqtt: channels without a ReGa name produced topics with an empty
  segment (`hm/status//STATE`); the channel address is used instead.
- Closing a ccu-mqtt or ccu-rpc-event node threw inside the connection's
  deregister, so the node was never reported as closed on deploy.

## 4.1.0 (2026-09-04)

### Fixed

- Slat positions on HmIP blind actuators (HmIP-FBL, HmIP-BBL,
  HmIP-DRBLI4, ...) can now be set through the value/set-value nodes:
  the actuators accept but ignore a lone LEVEL_2 write, so writes to
  LEVEL_2 are transparently remapped to the COMBINED_PARAMETER
  datapoint (`L2=<percent>`), which is what the CCU itself sends.
  Verified against the CCU's own commands and in unit tests, not yet on
  a physical actuator — feedback in the issues is welcome. (#136, #154,
  #175)

### Changed

- binrpc 3.3.2 -> 4.2.0: zero runtime dependencies (the unmaintained
  `binary`/`put` packages are gone from the whole tree), fragmented TCP
  frames are reassembled correctly (previously a header split across
  chunks caused "malformed response" errors or a hanging request), and
  truncated payloads no longer throw from inside socket handlers.
- New maintainer tooling for the shipped device descriptions:
  `tools/paramsets-fetch.js` fetches paramset descriptions from a live
  CCU, `tools/paramsets-join.js` merges dumps (including
  user-contributed `paramsets.json` files from issue reports). See
  docs/paramsets.md.
- Device descriptions refreshed from two lab CCUs on firmware 3.89.8:
  58 new entries (HmIPW-DRAP 3.0.36, HmIP-PDT 1.4.8, HmIP-WRC2 1.0.3,
  HmIP-RFUSB, RPI-RF-MOD, the CCU's own HM-RCV-50 / HmIP-RCV-50
  channels) and 9 refreshed ones (HmIPW-DRI16 1.2.2 and HmIPW-DRS8 1.2.4
  now include COMBINED_PARAMETER and the PRESS_* datapoints the current
  firmware reports). `paramsets.json` is now key-sorted, which makes this
  one diff large but future ones minimal.
- Device descriptions regenerated from the maintainer's production CCU3
  (firmware 3.87.6, ~70 device type/firmware combinations across
  BidCos-RF, BidCos-Wired, HmIP and heating groups): 547 new entries and
  32 refreshed ones. New, among others: HmIP-FBL 1.8.12, HmIP-BSL 1.0.2,
  HmIP-BSM 1.18.14, HmIP-DRSI4, HmIP-MOD-OC8, HmIP-MP3P, HmIP-SRH 1.2.12,
  HmIP-STHD / WTH-1 / WTH-2 2.8.10, HmIP-WRC6 2.2.14, HmIP-eTRV-2 2.2.8,
  HmIP-eTRV-B-2 R4M, HmIP-eTRV-C / C-2 1.4.14, HMIP-PSM 2.22.8,
  HMIP-SWDO 1.18.10, HMIP-WRC2 1.18.x and the HmIP-HEATING 2.0.0 group.
  Devices of these types no longer need a live paramset fetch before
  their channels show up in the node configuration dialogs, and the
  refreshed entries carry the CONTROL hints the current firmware sends.

## 4.0.0 (2026-09-02)

### Breaking

- Requires Node.js >= 20 and Node-RED >= 4.0 (previously Node 10 /
  Node-RED 1.0). The primary supported target is Node-RED 5 on Node 24.
  Flows and node configurations are unchanged — existing flows import as
  before.

### Added

- Importable example flows (`examples/`, shown in the editor's import
  dialog): switching a datapoint, receiving RPC events, reading and
  setting a system variable.
- CCU-Jack can be enabled as an additional interface on the connection
  node (XMLRPC on port 2121, or 2122 with TLS; port configurable). CCU
  discovery now probes for CCU-Jack as well. Based on PR #162, closes
  #164.

### Changed

- `homematic-rega` 1.5 -> 2.0 and `homematic-xmlrpc` 1.0 -> 2.0. This
  removes the long-deprecated `request` package and the fragile
  xmlbuilder GitHub-tarball reference from the dependency tree; ReGa
  timestamps are now converted inside the library, and the "uncertain
  value" detection (ReGa reporting 1970-01-01) works on the timestamp
  itself instead of a locale-dependent string compare. Requires Node
  20.19+/22.12+ (`require(esm)`).
- Runtime dependencies reduced from 10 to 4: the deprecated
  `string-similarity` package was replaced by an internal implementation
  with identical results, `hm-discover`, `nextport` and `buffer-base62`
  were vendored (the latter two rewritten without their abandoned
  transitive dependencies), the `promise.prototype.finally` polyfill
  (a no-op since Node 10) was dropped, and `obj-ease` moved to
  devDependencies. Fewer install warnings, smaller install. (#176)
- Tooling modernized: ESLint 9 + Prettier replace xo, c8 replaces
  nyc/coveralls, mocha 11 and node-red-node-test-helper 0.3.6 run the
  test suite against Node-RED 4.x, GitHub Actions CI covers Node
  20/22/24 x Node-RED 4/5, releases publish to npm via OIDC trusted
  publishing with provenance.

### Fixed

- Node-RED no longer crashes when the CCU connection drops at an
  unfortunate moment: binrpc 3.3.2 adds the missing socket error
  listener (a response arriving after a timeout killed the whole
  process) and stops the methodCall callback from firing twice on
  failed connections. (#160)
- The value node no longer writes to the CCU when the incoming message
  has no `payload` (previously `undefined` was passed to setValue).
  From PR #173.
- On Node-RED 4.x, node configuration dialogs had to be opened several
  times before the interface/device/channel/datapoint selects populated.
  The editor now triggers the initial load itself instead of relying on
  a change event Node-RED 4 no longer fires reliably, retries when the
  config node is not yet available in the runtime, and no longer wedges
  itself when the request fails or the config node is still unsaved.
- Removed 46 debug `console.log` statements that the node configuration
  dialogs wrote to the browser console.
