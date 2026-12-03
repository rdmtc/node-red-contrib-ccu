/* Home Assistant MQTT discovery, device-based (HA >= 2024.11):
   https://www.home-assistant.io/integrations/mqtt/#device-discovery-payload

   Ported from hm2mqtt.js lib/hadiscovery.js (+ the scaffold helpers of
   mqtt-interfaces-core) for the ccu-homeassistant node (B-16). One HA device
   per Homematic device, composite entities from the channel roles (light,
   cover, climate, lock, event, switch, ...) and generic entities for every
   other datapoint (disabled by default).

   Pure: devices, descriptions, names and topic builders in, discovery
   messages out. The topics are whole strings rendered by the caller from the
   ccu-mqtt node's templates — a controller has to be told where the values
   actually are, not where a convention would put them. */

const {channelRole, haUnit, isFraction, PARAMETERS} = require('./haroles.js');

const TILT_TYPES = /BLIND/;

/** Platforms without a state topic. */
const STATELESS = new Set(['button', 'notify', 'scene', 'tag']);

/**
 * The device classes Home Assistant accepts per platform (B-39). A component whose class is not in
 * its platform's list is refused by Home Assistant together with its error log line, so `e()` drops
 * such a class and the unit tests check every component of every known device against this table.
 * Platforms missing here (light, climate, lock, select) take no device class at all.
 */
const SENSOR_CLASSES = [
    'absolute_humidity',
    'apparent_power',
    'aqi',
    'area',
    'atmospheric_pressure',
    'battery',
    'blood_glucose_concentration',
    'carbon_dioxide',
    'carbon_monoxide',
    'conductivity',
    'current',
    'data_rate',
    'data_size',
    'distance',
    'duration',
    'energy',
    'energy_distance',
    'energy_storage',
    'frequency',
    'gas',
    'humidity',
    'illuminance',
    'irradiance',
    'moisture',
    'monetary',
    'nitrogen_dioxide',
    'nitrogen_monoxide',
    'nitrous_oxide',
    'ozone',
    'ph',
    'pm1',
    'pm10',
    'pm25',
    'pm4',
    'power',
    'power_factor',
    'precipitation',
    'precipitation_intensity',
    'pressure',
    'radon',
    'reactive_energy',
    'reactive_power',
    'signal_strength',
    'sound_pressure',
    'speed',
    'sulphur_dioxide',
    'temperature',
    'temperature_delta',
    'volatile_organic_compounds',
    'volatile_organic_compounds_parts',
    'voltage',
    'volume',
    'volume_flow_rate',
    'volume_storage',
    'water',
    'weight',
    'wind_direction',
    'wind_speed',
];
const DEVICE_CLASSES = {
    binary_sensor: new Set([
        'battery',
        'battery_charging',
        'carbon_monoxide',
        'cold',
        'connectivity',
        'door',
        'garage_door',
        'gas',
        'heat',
        'light',
        'lock',
        'moisture',
        'motion',
        'moving',
        'occupancy',
        'opening',
        'plug',
        'power',
        'presence',
        'problem',
        'running',
        'safety',
        'smoke',
        'sound',
        'tamper',
        'update',
        'vibration',
        'window',
    ]),
    sensor: new Set([...SENSOR_CLASSES, 'date', 'enum', 'timestamp', 'uptime']),
    number: new Set(SENSOR_CLASSES),
    switch: new Set(['outlet', 'switch']),
    button: new Set(['identify', 'restart', 'update']),
    cover: new Set(['awning', 'blind', 'curtain', 'damper', 'door', 'garage', 'gate', 'shade', 'shutter', 'window']),
    event: new Set(['button', 'doorbell', 'motion']),
};

/** true when Home Assistant accepts `deviceClass` on `platform` */
function validDeviceClass(platform, deviceClass) {
    return Boolean(DEVICE_CLASSES[platform] && DEVICE_CLASSES[platform].has(deviceClass));
}

/**
 * Datapoints that are never announced (B-39; the maintainer, 2026-10-22: "don't publish
 * STICKY_UNREACH to home assistant auto discovery. UNREACH is enough.").
 */
const NOT_ANNOUNCED = new Set(['STICKY_UNREACH']);

/** device classes that only binary_sensor knows — a sensor/number with one of them is rejected by HA */
const BINARY_ONLY_CLASSES = new Set([
    'running',
    'update',
    'problem',
    'tamper',
    'connectivity',
    'motion',
    'occupancy',
    'safety',
    'opening',
    'window',
    'door',
    'smoke',
    'plug',
    'light',
    'lock',
    'presence',
    'vibration',
    'sound',
]);

/**
 * @typedef {object} DiscoveryContext
 * @property {string} [prefix] discovery prefix (default homeassistant)
 * @property {{name: string, sw: string, url?: string}} origin the `o` block (package name/version/url)
 * @property {boolean} [jsonPayloads] status payloads are {val, ts, lc} (ccu-mqtt mqsh-*), false = plain
 * @property {boolean} [hmPayload] the payloads carry the `hm` block (ccu-mqtt mqsh-extended; default: jsonPayloads)
 * @property {boolean} [generic] generic entities for datapoints without a role (default true)
 * @property {Object<string, Object<string, object>>} devices metadata.devices (iface → address → device)
 * @property {string[]} selected device addresses to publish
 * @property {(iface: string, address: string) => object | undefined} description VALUES description of a channel
 * @property {(address: string) => string | undefined} channelName
 * @property {(address: string) => string[] | undefined} [rooms] the rooms of a channel (or device), the
 *           most specific first where rooms are nested (openccu-lite)
 * @property {boolean} [area] the room becomes the device's `suggested_area` (default true, task 18)
 * @property {(iface: string, address: string, datapoint: string) => string} statusTopicFor
 * @property {(iface: string, address: string, datapoint: string) => string} setTopicFor
 */

/**
 * A cover's state from its LEVEL message in ccu-mqtt's mqsh-extended format: `hm.working` and
 * `hm.direction` (1 up, 2 down; ACTIVITY_STATE mapped onto DIRECTION) say whether it moves, the
 * value whether it is closed. Closed is what Home Assistant calls closed without a state topic:
 * the position, rounded to a percent, is 0.
 */
const COVER_STATE_TEMPLATE =
    '{% set hm = value_json.hm | default({}) %}' +
    '{% set d = (hm.direction | default(0) | int(0)) if hm.working | default(false) else 0 %}' +
    "{{ 'opening' if d == 1 else 'closing' if d == 2 else" +
    " 'closed' if ((value_json.val | float(0)) * 100) | round == 0 else 'open' }}";

/** Stable device/unique-id base: ccu_<address>, sanitised. */
function discoveryId(address) {
    return 'ccu_' + String(address).replace(/[^a-zA-Z0-9_-]/g, '_');
}

function discoveryTopic(prefix, id) {
    return (prefix || 'homeassistant') + '/device/' + id + '/config';
}

function templates(json) {
    const v = json ? 'value_json.val' : 'value';
    return {
        v,
        num: `{{ ${v} }}`,
        bool: (on = 'ON', off = 'OFF') =>
            json
                ? `{{ '${on}' if ${v} else '${off}' }}`
                : `{{ '${on}' if (${v} | string | lower) in ('1', 'true', 'on') else '${off}' }}`,
        percent: `{{ ((${v} | float(0)) * 100) | round }}`,
        int: `${v} | int(0)`,
        float: `${v} | float(0)`,
    };
}

function labelOf(channel, deviceName, fallback) {
    const name = channel.name;
    if (!name) {
        return fallback;
    }

    if (deviceName && name !== deviceName && name.startsWith(deviceName)) {
        const rest = name.slice(deviceName.length).replace(/^[\s:.-]+/, '');
        return rest || fallback;
    }

    if (name === deviceName) {
        return fallback;
    }

    return name;
}

function prettify(dp) {
    return dp
        .toLowerCase()
        .split('_')
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
        .join(' ');
}

/** drops undefined values so `extra: {stat_t: undefined}` removes a default */
function compact(object) {
    const out = {};
    for (const [k, v] of Object.entries(object)) {
        if (v !== undefined) {
            out[k] = v;
        }
    }

    return out;
}

/**
 * Finds the interface a device address belongs to.
 * @param {Object<string, Object<string, object>>} devices
 * @param {string} address
 * @returns {string | undefined}
 */
function ifaceOf(devices, address) {
    return Object.keys(devices || {}).find((iface) => devices[iface] && devices[iface][address]);
}

/**
 * HmIP actuators: a *_TRANSMITTER channel (state) followed by three *_VIRTUAL_RECEIVER channels
 * (control). The first receiver becomes the control entity with the transmitter's state topic,
 * the others are secondary (disabled by default). `family` names the first channel of the group a
 * channel belongs to (the transmitter, the first receiver of a block, the real dimmer) - one unit
 * when channels become Home Assistant devices of their own (task 33).
 */
function resolveVirtualReceivers(channels) {
    const families = [
        {transmitter: 'switch_state', receiver: 'switch'},
        {transmitter: 'dimmer_state', receiver: 'dimmer'},
        {transmitter: 'cover_state', receiver: 'cover'},
    ];
    for (const {transmitter, receiver} of families) {
        let current = null;
        let block = null;
        let count = 0;
        for (const ch of channels) {
            if (ch.role === transmitter && /_TRANSMITTER$/.test(ch.TYPE)) {
                current = ch;
                count = 0;
                continue;
            }

            if (ch.role === receiver && /_VIRTUAL_RECEIVER$/.test(ch.TYPE) && current) {
                count += 1;
                ch.stateChannel = current;
                ch.family = current;
                if (count === 1) {
                    current.transmitterFor = ch;
                } else {
                    ch.secondary = true;
                }
            } else if (ch.role === receiver && /_VIRTUAL_RECEIVER$/.test(ch.TYPE)) {
                // standalone receiver blocks without a transmitter: first of three is primary
                count += 1;
                if (count > 1 && (count - 1) % 3 !== 0) {
                    ch.secondary = true;
                    ch.family = block;
                } else {
                    block = ch;
                }
            }
        }
    }

    // HM virtual dimmers (HM-LC-Dim1TPBU-FM ch 2/3) are secondaries of channel 1
    let dimmer = null;
    for (const ch of channels) {
        if (ch.TYPE === 'DIMMER') {
            dimmer = ch;
        }

        if (ch.TYPE === 'VIRTUAL_DIMMER') {
            ch.secondary = true;
            if (dimmer) {
                ch.family = dimmer;
            }
        }
    }
}

/**
 * The datapoint behind a device's availability topic (the maintenance channel's UNREACH).
 * @typedef {object} Availability
 * @property {string} iface
 * @property {string} channel address of the maintenance channel (…:0)
 * @property {string} datapoint always UNREACH
 * @property {string} topic the status topic the discovery config names in `avty`
 */

/**
 * The room Home Assistant is to suggest as the device's area (task 18). Home
 * Assistant's area is per device, the CCU's rooms are per channel, so: a room
 * every channel that lies in a room shares - the first one in the order of the
 * lowest-numbered such channel - or, when they share none, the first room of
 * the lowest-numbered channel that has one. A room of the device itself (an
 * openccu-lite device may be in a room as a whole) comes first. Home Assistant
 * applies `suggested_area` only when it creates the device; a room changed
 * later stays as assigned in Home Assistant.
 * @param {(address: string) => string[] | undefined} roomsOf
 * @param {string} deviceAddress
 * @param {Array<{ADDRESS: string}>} channels sorted by channel index
 * @returns {string | undefined}
 */
function suggestedArea(roomsOf, deviceAddress, channels) {
    const lists = [deviceAddress, ...channels.map((ch) => ch.ADDRESS)]
        .map((address) => roomsOf(address))
        .filter((rooms) => Array.isArray(rooms) && rooms.length > 0);
    if (lists.length === 0) {
        return undefined;
    }

    const [first, ...rest] = lists;
    return first.find((room) => rest.every((rooms) => rooms.includes(room))) || first[0];
}

/**
 * Builds the discovery block of one device.
 * @param {DiscoveryContext} ctx
 * @param {string} iface
 * @param {object} device device metadata (ADDRESS, TYPE, CHILDREN, FIRMWARE)
 * @returns {{id: string, device: object, components: object, availability: object[], unreach?: Availability} | null}
 *          null when the device yields no entity
 */
function deviceBlock(ctx, iface, device) {
    const json = ctx.jsonPayloads !== false;
    const hm = json && ctx.hmPayload !== false;
    const generic = ctx.generic !== false;
    const t = templates(json);
    const list = ctx.devices[iface];
    const st = ctx.statusTopicFor;
    const cmd = ctx.setTopicFor;
    const roomsOf = ctx.rooms || (() => []);

    const id = discoveryId(device.ADDRESS);
    const deviceName = ctx.channelName(device.ADDRESS) || device.ADDRESS;
    const channels = (device.CHILDREN || [])
        .map((address) => list[address])
        .filter(Boolean)
        .map((ch) => {
            const description = ctx.description(iface, ch.ADDRESS);
            return {
                ...ch,
                index: Number.parseInt(String(ch.ADDRESS).split(':')[1], 10),
                name: ctx.channelName(ch.ADDRESS),
                description: description || {},
                described: Boolean(description),
            };
        })
        .sort((a, b) => a.index - b.index);
    for (const ch of channels) {
        ch.role = channelRole(ch.TYPE, ch.description);
    }

    resolveVirtualReceivers(channels);

    const components = {};
    /** component key → the channel it comes from and whether it is a role's (not a generic) entity */
    const origins = {};
    let current;
    let inGeneric = false;
    const add = (key, e) => {
        components[key] = e;
        origins[key] = {ch: current, role: !inGeneric};
    };

    const area = ctx.area === false ? undefined : suggestedArea(roomsOf, device.ADDRESS, channels);

    const maintenance = channels.find((ch) => ch.index === 0);

    for (const ch of channels) {
        current = ch;
        inGeneric = false;
        const consumed = new Set();
        const stateCh = ch.stateChannel || ch;
        const sst = (dp) => st(iface, stateCh.ADDRESS, dp);
        const own = (dp) => st(iface, ch.ADDRESS, dp);
        const scmd = (dp) => cmd(iface, ch.ADDRESS, dp);

        /** one entity: common fields + the platform specific `extra` (which may override) */
        const e = (dp, platform, label, more = {}) => {
            const stateless = STATELESS.has(platform);
            const uid = more.uid || `${ch.index}_${dp}`;
            const component = compact({
                p: platform,
                uniq_id: `${id}_${uid}`,
                name: label,
                ...(!stateless && {stat_t: own(dp)}),
                ...(!stateless && json && {val_tpl: '{{ value_json.val }}'}),
                ...(more.command && {cmd_t: scmd(dp)}),
                ...(more.extra || {}),
            });
            // a class the platform does not know makes HA refuse the component (B-39)
            if (component.dev_cla !== undefined && !validDeviceClass(platform, component.dev_cla)) {
                delete component.dev_cla;
            }

            return component;
        };

        const fallback = ch.index === 0 ? 'Maintenance' : `Channel ${ch.index}`;
        const label = labelOf(ch, deviceName, fallback);
        ch.label = label;
        const has = (dp) => Boolean(ch.description[dp]);
        const key = (dp) => `${ch.index}_${dp}`;
        const disabled = ch.secondary ? {en: false} : {};

        /** key presses: one event entity per channel, fed by the aggregate <channel>/PRESS item
            that the ccu-homeassistant node publishes */
        const pressEvent = () => {
            const types = ['PRESS_SHORT', 'PRESS_LONG', 'PRESS_LONG_RELEASE', 'PRESS_CONT'].filter((dp) => has(dp));
            if (types.length === 0) {
                return;
            }

            add(
                key('PRESS'),
                e('PRESS', 'event', label, {
                    extra: {
                        dev_cla: 'button',
                        evt_typ: types.map((x) => x.toLowerCase()),
                        val_tpl: `{{ {'event_type': (${t.v} | string | lower)} | tojson }}`,
                    },
                }),
            );
            for (const dp of types) {
                consumed.add(dp);
            }
        };

        // HA compares the templated state with state_on/state_off, which default to the
        // command payloads — say explicitly that the template yields ON/OFF
        const onOff = {pl_on: 'true', pl_off: 'false', stat_on: 'ON', stat_off: 'OFF'};

        switch (ch.role) {
            case 'switch':
                if (has('STATE')) {
                    add(
                        key('STATE'),
                        e('STATE', 'switch', label, {
                            command: true,
                            extra: {
                                stat_t: sst('STATE'),
                                val_tpl: t.bool(),
                                ...onOff,
                                ...disabled,
                            },
                        }),
                    );
                    consumed.add('STATE');
                }

                break;
            case 'switch_state':
                if (has('STATE') && !ch.transmitterFor) {
                    add(key('STATE'), e('STATE', 'binary_sensor', label, {extra: {val_tpl: t.bool(), en: false}}));
                    consumed.add('STATE');
                }

                if (ch.transmitterFor) {
                    consumed.add('STATE');
                }

                break;
            case 'dimmer':
                if (has('LEVEL')) {
                    add(
                        key('LEVEL'),
                        e('LEVEL', 'light', label, {
                            command: true,
                            extra: {
                                stat_t: sst('LEVEL'),
                                val_tpl: undefined,
                                stat_val_tpl: `{{ 'ON' if (${t.float}) > 0 else 'OFF' }}`,
                                pl_on: 'ON',
                                pl_off: 'OFF',
                                on_cmd_type: 'brightness',
                                bri_cmd_t: scmd('LEVEL'),
                                bri_cmd_tpl: '{{ (value / 100) | round(3) }}',
                                bri_scl: 100,
                                bri_stat_t: sst('LEVEL'),
                                bri_val_tpl: t.percent,
                                ...disabled,
                            },
                        }),
                    );
                    consumed.add('LEVEL');
                }

                break;
            case 'dimmer_state':
                if (ch.transmitterFor) {
                    consumed.add('LEVEL');
                }

                break;
            case 'cover': {
                if (has('LEVEL')) {
                    const tilt = has('LEVEL_2');
                    add(
                        key('LEVEL'),
                        e('LEVEL', 'cover', label, {
                            command: true,
                            extra: {
                                stat_t: undefined,
                                val_tpl: undefined,
                                dev_cla: TILT_TYPES.test(ch.TYPE) ? 'blind' : 'shutter',
                                pl_open: 'OPEN',
                                pl_cls: 'CLOSE',
                                pl_stop: 'STOP',
                                pos_t: sst('LEVEL'),
                                pos_tpl: t.percent,
                                set_pos_t: scmd('LEVEL'),
                                set_pos_tpl: '{{ (position / 100) | round(3) }}',
                                pos_open: 100,
                                pos_clsd: 0,
                                // The state comes from the LEVEL message alone, which says in its
                                // hm block whether and where the cover is moving: every message is
                                // a whole state. A state topic that only says moving/stopped makes
                                // Home Assistant decide between open and closed from the position
                                // it has at that moment, and the 'stopped' of ACTIVITY_STATE/
                                // DIRECTION is published before the last LEVEL (which waits for
                                // WORKING, ccu-connection's publishEvent) - a closed cover stayed
                                // 'open' (hm2mqtt.js #35). Without the hm block there is no state
                                // topic: Home Assistant then takes open/closed from the position.
                                ...(hm && {
                                    stat_t: sst('LEVEL'),
                                    val_tpl: COVER_STATE_TEMPLATE,
                                    stat_open: 'open',
                                    stat_clsd: 'closed',
                                    stat_opening: 'opening',
                                    stat_closing: 'closing',
                                }),
                                ...(tilt && {
                                    tilt_cmd_t: scmd('LEVEL_2'),
                                    tilt_cmd_tpl: '{{ (tilt_position / 100) | round(3) }}',
                                    tilt_status_t: sst('LEVEL_2'),
                                    tilt_status_tpl: t.percent,
                                }),
                                ...disabled,
                            },
                        }),
                    );
                    for (const dp of ['LEVEL', 'LEVEL_2', 'STOP']) {
                        consumed.add(dp);
                    }
                }

                break;
            }

            case 'cover_state':
                if (ch.transmitterFor) {
                    for (const dp of ['LEVEL', 'LEVEL_2', 'ACTIVITY_STATE', 'DIRECTION']) {
                        consumed.add(dp);
                    }
                }

                break;
            case 'contact':
                if (has('STATE')) {
                    add(
                        key('STATE'),
                        e('STATE', 'binary_sensor', label, {
                            extra: {
                                dev_cla:
                                    ch.TYPE === 'MULTI_MODE_INPUT_TRANSMITTER'
                                        ? 'opening'
                                        : ch.TYPE === 'TILT_SENSOR'
                                          ? 'moving'
                                          : 'window',
                                val_tpl: t.bool(),
                            },
                        }),
                    );
                    consumed.add('STATE');
                }

                // HmIP input channels (FCI, DRI16/32, SCI) report presses as well
                pressEvent();
                break;
            case 'rotary_handle':
                if (has('STATE')) {
                    add(
                        key('STATE'),
                        e('STATE', 'binary_sensor', label, {
                            extra: {dev_cla: 'window', val_tpl: `{{ 'ON' if (${t.int}) != 0 else 'OFF' }}`},
                        }),
                    );
                    add(
                        key('STATE_text'),
                        e('STATE', 'sensor', `${label} handle`, {
                            uid: `${ch.index}_STATE_text`,
                            extra: {val_tpl: `{{ ['closed', 'tilted', 'open'][${t.int}] }}`, en: false},
                        }),
                    );
                    consumed.add('STATE');
                }

                break;
            case 'key':
                pressEvent();
                break;

            case 'climate_hmip':
                if (has('SET_POINT_TEMPERATURE')) {
                    const d = ch.description;
                    add(
                        key('CLIMATE'),
                        e('SET_POINT_TEMPERATURE', 'climate', label, {
                            uid: `${ch.index}_CLIMATE`,
                            extra: {
                                stat_t: undefined,
                                val_tpl: undefined,
                                temp_unit: 'C',
                                temp_step: 0.5,
                                min_temp: d.SET_POINT_TEMPERATURE.MIN ?? 4.5,
                                max_temp: d.SET_POINT_TEMPERATURE.MAX ?? 30.5,
                                temp_stat_t: own('SET_POINT_TEMPERATURE'),
                                temp_stat_tpl: t.num,
                                temp_cmd_t: scmd('SET_POINT_TEMPERATURE'),
                                ...(has('ACTUAL_TEMPERATURE') && {
                                    curr_temp_t: own('ACTUAL_TEMPERATURE'),
                                    curr_temp_tpl: t.num,
                                }),
                                ...(has('HUMIDITY') && {curr_hum_t: own('HUMIDITY'), curr_hum_tpl: t.num}),
                                modes: ['auto', 'heat'],
                                ...(has('SET_POINT_MODE') && {
                                    mode_stat_t: own('SET_POINT_MODE'),
                                    mode_stat_tpl: `{{ 'auto' if (${t.int}) == 0 else 'heat' }}`,
                                }),
                                ...(has('CONTROL_MODE') && {
                                    mode_cmd_t: scmd('CONTROL_MODE'),
                                    mode_cmd_tpl: "{{ 0 if value == 'auto' else 1 }}",
                                }),
                                ...(has('BOOST_MODE') && {
                                    pr_modes: ['boost'],
                                    pr_mode_stat_t: own('BOOST_MODE'),
                                    pr_mode_val_tpl: `{{ 'boost' if ${t.v} else 'none' }}`,
                                    pr_mode_cmd_t: scmd('BOOST_MODE'),
                                    pr_mode_cmd_tpl: "{{ 'true' if value == 'boost' else 'false' }}",
                                }),
                                ...(has('LEVEL') && {
                                    act_t: own('LEVEL'),
                                    act_tpl: `{{ 'heating' if (${t.float}) > 0 else 'idle' }}`,
                                }),
                            },
                        }),
                    );
                    for (const dp of [
                        'SET_POINT_TEMPERATURE',
                        'ACTUAL_TEMPERATURE',
                        'HUMIDITY',
                        'SET_POINT_MODE',
                        'CONTROL_MODE',
                        'BOOST_MODE',
                        'LEVEL',
                    ]) {
                        consumed.add(dp);
                    }
                }

                break;
            case 'climate_hm':
                if (has('SET_TEMPERATURE')) {
                    const d = ch.description;
                    add(
                        key('CLIMATE'),
                        e('SET_TEMPERATURE', 'climate', label, {
                            uid: `${ch.index}_CLIMATE`,
                            extra: {
                                stat_t: undefined,
                                val_tpl: undefined,
                                temp_unit: 'C',
                                temp_step: 0.5,
                                min_temp: d.SET_TEMPERATURE.MIN ?? 4.5,
                                max_temp: d.SET_TEMPERATURE.MAX ?? 30.5,
                                temp_stat_t: own('SET_TEMPERATURE'),
                                temp_stat_tpl: t.num,
                                temp_cmd_t: scmd('SET_TEMPERATURE'),
                                ...(has('ACTUAL_TEMPERATURE') && {
                                    curr_temp_t: own('ACTUAL_TEMPERATURE'),
                                    curr_temp_tpl: t.num,
                                }),
                                ...(has('ACTUAL_HUMIDITY') && {
                                    curr_hum_t: own('ACTUAL_HUMIDITY'),
                                    curr_hum_tpl: t.num,
                                }),
                                modes: ['auto', 'heat'],
                                ...(has('CONTROL_MODE') && {
                                    // CONTROL_MODE is read-only on HM thermostats; the words are
                                    // translated to the *_MODE actions by ccu-mqtt's setValue
                                    mode_stat_t: own('CONTROL_MODE'),
                                    mode_stat_tpl: `{{ 'heat' if (${t.int}) == 1 else 'auto' }}`,
                                    mode_cmd_t: scmd('CONTROL_MODE'),
                                    mode_cmd_tpl: "{{ 'AUTO-MODE' if value == 'auto' else 'MANU-MODE' }}",
                                    pr_modes: ['boost', 'comfort', 'eco'],
                                    pr_mode_stat_t: own('CONTROL_MODE'),
                                    pr_mode_val_tpl: `{{ 'boost' if (${t.int}) == 3 else 'none' }}`,
                                    pr_mode_cmd_t: scmd('CONTROL_MODE'),
                                    pr_mode_cmd_tpl:
                                        "{{ {'boost': 'BOOST-MODE', 'comfort': 'COMFORT-MODE', 'eco': 'LOWERING-MODE'}.get(value, 'AUTO-MODE') }}",
                                }),
                                ...(has('VALVE_STATE') && {
                                    act_t: own('VALVE_STATE'),
                                    act_tpl: `{{ 'heating' if (${t.int}) > 0 else 'idle' }}`,
                                }),
                            },
                        }),
                    );
                    for (const dp of [
                        'SET_TEMPERATURE',
                        'ACTUAL_TEMPERATURE',
                        'ACTUAL_HUMIDITY',
                        'CONTROL_MODE',
                        'BOOST_MODE',
                        'AUTO_MODE',
                        'MANU_MODE',
                        'COMFORT_MODE',
                        'LOWERING_MODE',
                    ]) {
                        consumed.add(dp);
                    }
                }

                break;
            case 'lock':
                if (has('STATE')) {
                    add(
                        key('STATE'),
                        e('STATE', 'lock', label, {
                            command: true,
                            extra: {
                                val_tpl: t.bool('UNLOCKED', 'LOCKED'),
                                stat_locked: 'LOCKED',
                                stat_unlocked: 'UNLOCKED',
                                pl_lock: 'false',
                                pl_unlk: 'true',
                            },
                        }),
                    );
                    consumed.add('STATE');
                }

                break;
            case 'smoke':
                if (has('SMOKE_DETECTOR_ALARM_STATUS')) {
                    add(
                        key('SMOKE'),
                        e('SMOKE_DETECTOR_ALARM_STATUS', 'binary_sensor', label, {
                            uid: `${ch.index}_SMOKE`,
                            extra: {dev_cla: 'smoke', val_tpl: `{{ 'ON' if (${t.int}) in (1, 3) else 'OFF' }}`},
                        }),
                    );
                    consumed.add('SMOKE_DETECTOR_ALARM_STATUS');
                } else if (has('STATE')) {
                    add(
                        key('STATE'),
                        e('STATE', 'binary_sensor', label, {extra: {dev_cla: 'smoke', val_tpl: t.bool()}}),
                    );
                    consumed.add('STATE');
                }

                break;
            case 'water':
                for (const dp of ['STATE', 'ALARMSTATE', 'MOISTURE_DETECTED', 'WATERLEVEL_DETECTED']) {
                    if (has(dp)) {
                        add(
                            key(dp),
                            e(
                                dp,
                                'binary_sensor',
                                dp === 'STATE' ? label : `${label} ${dp.toLowerCase().replace(/_/g, ' ')}`,
                                {extra: {dev_cla: 'moisture', val_tpl: t.bool()}},
                            ),
                        );
                        consumed.add(dp);
                    }
                }

                break;
            default:
                break;
        }

        // generic layer: everything else in the channel's VALUES description
        inGeneric = true;
        for (const [dp, d] of Object.entries(ch.description)) {
            if (consumed.has(dp) || NOT_ANNOUNCED.has(dp) || !d || typeof d !== 'object') {
                continue;
            }

            const facts = PARAMETERS[dp] || {};
            const semantic = Boolean(facts.dev_cla || facts.enabled);
            if (!generic && !semantic) {
                continue;
            }

            const ops = typeof d.OPERATIONS === 'number' ? d.OPERATIONS : 5;
            const readable = Boolean(ops & 1) || Boolean(ops & 4);
            const writable = Boolean(ops & 2);
            const dpLabel = ch.index === 0 && ch.role === 'maintenance' ? prettify(dp) : `${label} ${prettify(dp)}`;
            const enabled = facts.enabled === true;
            const entCat = facts.ent_cat || (ch.index === 0 && facts.ent_cat_ch0);
            const common = {
                ...(facts.dev_cla && {dev_cla: facts.dev_cla}),
                ...(entCat && {ent_cat: entCat}),
                ...(!enabled && {en: false}),
            };
            // sensor/number accept only their own device classes, select none at all
            const sensorCommon = BINARY_ONLY_CLASSES.has(common.dev_cla) ? {...common, dev_cla: undefined} : common;
            const selectCommon = {...common, dev_cla: undefined};
            const unit = facts.unit || haUnit(d.UNIT);
            const value = isFraction(d) ? t.percent : t.num;
            if (d.TYPE === 'BOOL' || d.TYPE === 'ACTION') {
                if (writable && !readable) {
                    if (d.TYPE === 'ACTION') {
                        add(key(dp), e(dp, 'button', dpLabel, {command: true, extra: {pl_prs: 'true', ...common}}));
                    }

                    continue;
                }

                if (writable && d.TYPE === 'BOOL') {
                    add(
                        key(dp),
                        e(dp, 'switch', dpLabel, {
                            command: true,
                            extra: {val_tpl: t.bool(), ...onOff, ...common},
                        }),
                    );
                } else if (d.TYPE === 'BOOL') {
                    add(
                        key(dp),
                        e(dp, 'binary_sensor', dpLabel, {
                            extra: {val_tpl: facts.inverted ? t.bool('OFF', 'ON') : t.bool(), ...common},
                        }),
                    );
                }

                continue;
            }

            if (d.TYPE === 'ENUM' && Array.isArray(d.VALUE_LIST)) {
                if (writable) {
                    add(
                        key(dp),
                        e(dp, 'select', dpLabel, {
                            command: true,
                            extra: {
                                options: d.VALUE_LIST,
                                val_tpl: `{{ ${JSON.stringify(d.VALUE_LIST)}[${t.int}] }}`,
                                cmd_tpl: `{{ ${JSON.stringify(d.VALUE_LIST)}.index(value) }}`,
                                ...selectCommon,
                            },
                        }),
                    );
                } else if (readable) {
                    add(
                        key(dp),
                        e(dp, 'sensor', dpLabel, {
                            extra: {val_tpl: `{{ ${JSON.stringify(d.VALUE_LIST)}[${t.int}] }}`, ...sensorCommon},
                        }),
                    );
                }

                continue;
            }

            if (d.TYPE === 'FLOAT' || d.TYPE === 'INTEGER') {
                if (writable && !readable) {
                    add(
                        key(dp),
                        e(dp, 'number', dpLabel, {
                            command: true,
                            extra: {
                                ...(typeof d.MIN === 'number' && {min: isFraction(d) ? d.MIN * 100 : d.MIN}),
                                ...(typeof d.MAX === 'number' && {
                                    max: isFraction(d) ? Math.min(d.MAX, 1) * 100 : d.MAX,
                                }),
                                step: d.TYPE === 'INTEGER' ? 1 : isFraction(d) ? 1 : 0.1,
                                ...(unit && {unit_of_meas: unit}),
                                ...(isFraction(d) && {cmd_tpl: '{{ (value / 100) | round(3) }}'}),
                                ...sensorCommon,
                            },
                        }),
                    );
                    continue;
                }

                add(
                    key(dp),
                    e(dp, 'sensor', dpLabel, {
                        extra: {
                            val_tpl: value,
                            ...(unit && {unit_of_meas: unit}),
                            ...(facts.stat_cla && {stat_cla: facts.stat_cla}),
                            ...sensorCommon,
                        },
                    }),
                );
                continue;
            }

            if (d.TYPE === 'STRING' && readable) {
                add(key(dp), e(dp, 'sensor', dpLabel, {extra: {val_tpl: t.num, ...sensorCommon}}));
            }
        }
    }

    if (Object.keys(components).length === 0) {
        return null;
    }

    // availability: the device's UNREACH — there is no bridge "connected" topic in the
    // ccu-mqtt topic scheme. HA shows every entity "unavailable" until this topic delivers
    // a value, and ccu-mqtt publishes UNREACH only on a change or in its start-up cache
    // burst, so the ccu-homeassistant node publishes the current value itself (B-38):
    // `unreach` tells it which datapoint and topic.
    // (an entry of the availability list takes `val_tpl`; `avty_tpl` is only valid at
    // the top level next to `avty_t` — HA rejects the whole device payload otherwise)
    const availability = [];
    let unreach;
    if (maintenance && maintenance.description.UNREACH) {
        const topic = st(iface, maintenance.ADDRESS, 'UNREACH');
        availability.push({t: topic, val_tpl: t.bool('offline', 'online')});
        unreach = {iface, channel: maintenance.ADDRESS, datapoint: 'UNREACH', topic};
    }

    const placed = placeUnits(ctx, {id, device, deviceName, channels, components, origins, area, roomsOf});

    return {
        id,
        device: compact({
            name: deviceName,
            mf: 'eQ-3',
            mdl: device.TYPE,
            sw: device.FIRMWARE ? String(device.FIRMWARE) : undefined,
            sa: area,
        }),
        components: placed.parent,
        children: placed.children,
        own: placed.own,
        all: components,
        unknown: new Set(channels.filter((ch) => !ch.described).map((ch) => ch.index)),
        units: [...placed.units.values()].map((unit) => ({
            index: unit.head.index,
            channels: unit.channels.map((ch) => ch.index),
            function: unit.function,
            place: placed.places.get(unit.head.index),
            platforms: unit.keys.map((key) => ({p: components[key].p, en: components[key].en !== false})),
        })),
        availability,
        unreach,
    };
}

/**
 * Whether a configuration puts channels into child devices (which need Home Assistant 2026.11).
 * @param {string} channelDevices the node's model
 * @param {Object<string, {enabled?: boolean, split?: string, channels?: object}>} devices
 * @returns {boolean}
 */
function usesChildDevices(channelDevices, devices) {
    if (channelDevices === 'children') {
        return true;
    }

    return Object.values(devices || {}).some(
        (entry) =>
            entry &&
            entry.enabled === true &&
            (entry.split === 'children' ||
                Object.values(entry.channels || {}).some((channel) => channel && channel.device === 'child')),
    );
}

/**
 * The units of a device as the editor shows them (task 33): per unit its channels, whether it is a
 * function unit and the entities it yields - from the same code that builds the payload.
 * @param {DiscoveryContext} ctx devices, description, channelName, generic
 * @param {string} iface
 * @param {object} device
 * @returns {Array<{index: number, channels: number[], function: boolean, platforms: Array<{p: string, en: boolean}>}>}
 */
function deviceSummary(ctx, iface, device) {
    const block = deviceBlock(
        {...ctx, channelDevices: 'off', overrides: {}, statusTopicFor: () => '', setTopicFor: () => ''},
        iface,
        device,
    );
    return block ? block.units.map(({place: _place, ...unit}) => unit) : [];
}

/** the values of the node option `channelDevices` and of a device's `split` (task 33) */
const MODELS = new Set(['off', 'children', 'devices']);
/** where a unit goes: on the device, a child device in its payload, a device of its own */
const PLACES = new Set(['parent', 'child', 'own']);

/**
 * The channels of a device grouped into units: a channel with the channels of its family (an HmIP
 * transmitter with its virtual receivers, a dimmer with its virtual dimmers). A unit is a
 * *function* unit when one of its components is a role's entity (switch, light, cover, event,
 * climate ...) rather than a generic datapoint; the maintenance channel `:0` never is.
 * @param {object[]} channels sorted by index, after resolveVirtualReceivers()
 * @param {Object<string, {ch: object, role: boolean}>} origins component key → its channel
 * @returns {Map<number, {head: object, channels: object[], keys: string[], function: boolean}>}
 */
function deviceUnits(channels, origins) {
    const units = new Map();
    for (const ch of channels) {
        const head = ch.family || ch;
        if (!units.has(head.index)) {
            units.set(head.index, {head, channels: [], keys: [], function: false});
        }

        units.get(head.index).channels.push(ch);
    }

    for (const [key, origin] of Object.entries(origins)) {
        const unit = units.get((origin.ch.family || origin.ch).index);
        unit.keys.push(key);
        if (origin.role && unit.head.index !== 0) {
            unit.function = true;
        }
    }

    // a channel whose description is not there yet may well be a function: counted as one, so a
    // device does not fall back to one device while its metadata is incomplete
    for (const unit of units.values()) {
        unit.unknown = unit.head.index !== 0 && unit.channels.some((ch) => ch.described === false);
    }

    return units;
}

/**
 * Where each unit of a device goes (task 33): `drop` (not published), `parent`, `child` or `own`.
 * A channel's own setting wins, then the device's `split`, then the node's `channelDevices`; a
 * model other than `off` moves the function units, and only on a device with two or more of them
 * (a plug or a contact stays one device). The maintenance channel stays on the device.
 * @param {DiscoveryContext} ctx
 * @param {string} deviceAddress
 * @param {Map<number, object>} units
 * @returns {Map<number, 'drop' | 'parent' | 'child' | 'own'>}
 */
function placement(ctx, deviceAddress, units) {
    const config = (ctx.overrides && ctx.overrides[deviceAddress]) || {};
    const model = MODELS.has(config.split) ? config.split : MODELS.has(ctx.channelDevices) ? ctx.channelDevices : 'off';
    const functions = [...units.values()].filter((unit) => unit.function || unit.unknown).length;
    const places = new Map();
    for (const [index, unit] of units) {
        const own = (config.channels && config.channels[index]) || {};
        if (own.publish === false) {
            places.set(index, 'drop');
        } else if (index === 0) {
            places.set(index, 'parent');
        } else if (PLACES.has(own.device)) {
            places.set(index, own.device);
        } else if (model !== 'off' && functions >= 2 && unit.function) {
            places.set(index, model === 'children' ? 'child' : 'own');
        } else {
            places.set(index, 'parent');
        }
    }

    return places;
}

/** a unit's channel whose name is a name of its own (not the CCU's default `<device> <address>:<n>`) */
function namedChannel(unit) {
    return [unit.head, ...unit.channels.filter((ch) => ch !== unit.head && !ch.secondary)].find(
        (ch) => ch.label && ch.label !== `Channel ${ch.index}` && !/^\d+$/.test(ch.label),
    );
}

/**
 * The name of an entity on a child or an own device: Home Assistant puts the device's name in
 * front, so the channel's part goes - the channel's main entity has no name of its own (`null`,
 * Home Assistant names it after the device), the others keep their datapoint or role label.
 * Secondary channels of a family keep their channel's label.
 */
function shortName(name, ch) {
    if (ch.secondary || typeof name !== 'string' || !ch.label) {
        return name;
    }

    if (name === ch.label) {
        return null;
    }

    if (name.startsWith(ch.label + ' ')) {
        const rest = name.slice(ch.label.length + 1);
        return rest[0].toUpperCase() + rest.slice(1);
    }

    return name;
}

/**
 * Splits the components of a device into the device's own, its child devices (`cdevs`, Home
 * Assistant 2026.11) and devices of their own, by the units' placement. With the model `off` and
 * no channel settings every component stays on the device, in its order - the payload is the one
 * of before.
 */
function placeUnits(ctx, {id, device, deviceName, channels, components, origins, area, roomsOf}) {
    const units = deviceUnits(channels, origins);
    const places = placement(ctx, device.ADDRESS, units);
    const placeOf = (key) => places.get((origins[key].ch.family || origins[key].ch).index);
    const parent = {};
    for (const key of Object.keys(components)) {
        if (placeOf(key) === 'parent') {
            parent[key] = components[key];
        }
    }

    const moved = (unit) => {
        const out = {};
        for (const key of Object.keys(components)) {
            if (unit.keys.includes(key)) {
                out[key] = {...components[key], name: shortName(components[key].name, origins[key].ch)};
            }
        }

        return out;
    };

    const children = [];
    const own = [];
    for (const [index, unit] of units) {
        const place = places.get(index);
        if ((place !== 'child' && place !== 'own') || unit.keys.length === 0) {
            continue;
        }

        const named = namedChannel(unit);
        if (place === 'child') {
            children.push({
                id: `${id}_${index}`,
                name: named ? named.label : `Channel ${index}`,
                components: moved(unit),
            });
            continue;
        }

        const rest = unit.channels.filter((ch) => ch !== unit.head);
        const ownArea = ctx.area === false ? undefined : suggestedArea(roomsOf, unit.head.ADDRESS, rest) || area;
        own.push({
            id: `${id}_${index}`,
            device: compact({
                name: named ? named.name || named.label : `${deviceName} Channel ${index}`,
                mf: 'eQ-3',
                mdl: device.TYPE,
                sw: device.FIRMWARE ? String(device.FIRMWARE) : undefined,
                sa: ownArea,
                via_device: id,
            }),
            components: moved(unit),
        });
    }

    return {parent, children, own, units, places};
}

/**
 * The full discovery message of one device block (with its child devices, if any).
 * @param {DiscoveryContext} ctx
 * @param {{id: string, device: object, components: object, availability: object[], children?: object[]}} block
 * @returns {{topic: string, payload: object}}
 */
function devicePayload(ctx, block) {
    const origin = ctx.origin || {name: 'node-red-contrib-ccu'};
    const payload = {
        dev: {ids: [block.id], ...block.device},
        o: compact({name: origin.name, sw: origin.sw, url: origin.url}),
        ...(block.availability.length > 0 && {avty: block.availability}),
        ...(block.availability.length > 1 && {avty_mode: 'all'}),
        qos: 0,
        cmps: block.components,
        ...(block.children &&
            block.children.length > 0 && {
                cdevs: block.children.map((child) => ({ids: [child.id], name: child.name, cmps: child.components})),
            }),
    };
    return {topic: discoveryTopic(ctx.prefix, block.id), payload};
}

/**
 * The discovery messages of a device's channels that are devices of their own (`devices`): the
 * device's model, firmware and availability, `via_device` the device.
 * @param {DiscoveryContext} ctx
 * @param {object} block
 * @returns {Array<{topic: string, payload: object}>}
 */
function ownPayloads(ctx, block) {
    return (block.own || []).map((own) =>
        devicePayload(ctx, {
            id: own.id,
            device: own.device,
            components: own.components,
            availability: block.availability,
        }),
    );
}

/**
 * Empty retained config: removes the device (and all its entities) from Home Assistant.
 * @param {string} prefix
 * @param {string} address device address
 * @returns {{topic: string, payload: string}}
 */
function removalMessage(prefix, address) {
    return {topic: discoveryTopic(prefix, discoveryId(address)), payload: ''};
}

/** component key → platform of a discovery payload, its children's included */
function keysOf(payload) {
    const keys = {};
    const take = (cmps) => {
        for (const [key, component] of Object.entries(cmps || {})) {
            if (component && Object.keys(component).length > 1) {
                keys[key] = component.p;
            }
        }
    };

    take(payload.cmps);
    for (const child of payload.cdevs || []) {
        take(child.cmps);
    }

    return keys;
}

/** the channel index a component key starts with (`<index>_<datapoint>`) */
function channelOfKey(key) {
    return Number.parseInt(String(key).split('_')[0], 10);
}

/**
 * Discovery messages for the selected devices.
 *
 * Removal (task 33): Home Assistant keeps a component that is left out of a device's payload, it
 * removes one that is sent with only its platform (`{p}`). `ctx.previous` holds, per device, what
 * the last run published (topic → component key → platform); a key published there and missing now
 * - a channel no longer published, or moved to a device of its own - is sent as such a stub once,
 * and a topic of the last run that has no payload now is cleared. Without a record for the device's
 * topic (the first run) every component of the device counts as published there. Components of
 * channels whose description is not known (yet) are neither removed nor forgotten.
 * @param {DiscoveryContext} ctx
 * @returns {{messages: Array<{topic: string, payload: object}>, clear: Array<{topic: string, payload: string}>,
 *            published: Object<string, Object<string, Object<string, string>>>,
 *            availability: Availability[], missing: string[], empty: string[]}}
 *          messages: the device payloads (devices of their own after their device); clear: topics to
 *          empty first; published: the record for the next run; availability: the UNREACH
 *          datapoints the configs use as availability (B-38); missing: selected addresses not
 *          found in the metadata; empty: devices without entities
 */
function discoveryMessages(ctx) {
    const messages = [];
    const clear = [];
    const published = {};
    const availability = [];
    const missing = [];
    const empty = [];
    const previous = ctx.previous || {};
    for (const address of ctx.selected || []) {
        const iface = ifaceOf(ctx.devices, address);
        const device = iface && ctx.devices[iface][address];
        if (!device || device.PARENT) {
            missing.push(address);
            if (previous[address]) {
                published[address] = previous[address];
            }

            continue;
        }

        const block = deviceBlock(ctx, iface, device);
        if (!block) {
            empty.push(address);
            if (previous[address]) {
                published[address] = previous[address];
            }

            continue;
        }

        const before = previous[address] || {};
        const parentTopic = discoveryTopic(ctx.prefix, block.id);
        const all = {};
        for (const [key, component] of Object.entries(block.all)) {
            all[key] = component.p;
        }

        const record = {};
        const out = [];
        const parent = devicePayload(ctx, block);
        const candidates = [parent, ...ownPayloads(ctx, block)];
        for (const message of candidates) {
            const now = keysOf(message.payload);
            const last = before[message.topic] || (!previous[address] && message.topic === parentTopic ? all : {});
            const stubs = {};
            const kept = {...now};
            for (const [key, platform] of Object.entries(last)) {
                if (key in now) {
                    continue;
                }

                if (block.unknown.has(channelOfKey(key))) {
                    kept[key] = platform;
                } else if (platform) {
                    stubs[key] = {p: platform};
                }
            }

            if (Object.keys(now).length === 0 && Object.keys(kept).length === 0) {
                // nothing left on this topic: clear it when the last run published it
                if (Object.keys(last).length > 0) {
                    clear.push({topic: message.topic, payload: ''});
                }

                continue;
            }

            if (Object.keys(stubs).length > 0) {
                message.payload.cmps = {...message.payload.cmps, ...stubs};
            }

            record[message.topic] = kept;
            out.push(message);
        }

        // topics of the last run this one has no payload for (a channel back on its device)
        for (const [topic, keys] of Object.entries(before)) {
            if (record[topic] || candidates.some((m) => m.topic === topic)) {
                continue;
            }

            if (Object.keys(keys).some((key) => block.unknown.has(channelOfKey(key)))) {
                record[topic] = keys;
            } else {
                clear.push({topic, payload: ''});
            }
        }

        published[address] = record;
        messages.push(...out);
        if (block.unreach && out.length > 0) {
            availability.push(block.unreach);
        }
    }

    return {messages, clear, published, availability, missing, empty};
}

module.exports = {
    COVER_STATE_TEMPLATE,
    DEVICE_CLASSES,
    NOT_ANNOUNCED,
    validDeviceClass,
    discoveryId,
    discoveryTopic,
    ifaceOf,
    resolveVirtualReceivers,
    suggestedArea,
    deviceBlock,
    devicePayload,
    ownPayloads,
    deviceUnits,
    placement,
    usesChildDevices,
    deviceSummary,
    removalMessage,
    discoveryMessages,
};
