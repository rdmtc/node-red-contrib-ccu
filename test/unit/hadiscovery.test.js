const {test} = require('node:test');
const assert = require('node:assert/strict');

const paramsets = require('../../paramsets.json');
const {
    COVER_STATE_TEMPLATE,
    DEVICE_CLASSES,
    NOT_ANNOUNCED,
    validDeviceClass,
    discoveryId,
    discoveryTopic,
    ifaceOf,
    suggestedArea,
    deviceBlock,
    devicePayload,
    removalMessage,
    discoveryMessages,
} = require('../../nodes/lib/hadiscovery.js');

/* Fixtures are built from the shipped paramsets.json — exactly what an
   existing install has (some entries carry CONTROL hints, others do not). */

function fixture(iface, address, type, firmware, version, channelTypes, names = {}) {
    const devices = {[iface]: {}};
    const children = channelTypes.map((_, i) => `${address}:${i}`);
    devices[iface][address] = {ADDRESS: address, TYPE: type, FIRMWARE: firmware, VERSION: version, CHILDREN: children};
    channelTypes.forEach((chType, i) => {
        devices[iface][children[i]] = {ADDRESS: children[i], TYPE: chType, PARENT: address, PARENT_TYPE: type};
    });
    const description = (ifc, chAddress) => {
        const ch = devices[ifc][chAddress];
        const key = `${ifc}/${type}/${firmware}/${version}/${ch.TYPE}/VALUES`;
        assert.ok(paramsets[key], `fixture key ${key} missing in paramsets.json`);
        return paramsets[key];
    };
    return {devices, description, channelName: (a) => names[a]};
}

function ctxFor(fx, more = {}) {
    return {
        prefix: 'homeassistant',
        origin: {name: 'node-red-contrib-ccu', sw: '4.2.0-test', url: 'https://example.invalid'},
        jsonPayloads: true,
        devices: fx.devices,
        selected: Object.keys(fx.devices).flatMap((iface) =>
            Object.values(fx.devices[iface])
                .filter((d) => !d.PARENT)
                .map((d) => d.ADDRESS),
        ),
        description: fx.description,
        channelName: fx.channelName,
        rooms: () => [],
        statusTopicFor: (iface, address, dp) => `hm/status/${fx.channelName(address) || address}/${dp}`,
        setTopicFor: (iface, address, dp) => `hm/set/${address}/${dp}`,
        ...more,
    };
}

function block(fx, more) {
    const ctx = ctxFor(fx, more);
    const address = ctx.selected[0];
    const iface = ifaceOf(fx.devices, address);
    return deviceBlock(ctx, iface, fx.devices[iface][address]);
}

const bsm = () =>
    fixture(
        'HmIP-RF',
        'ABC0001',
        'HmIP-BSM',
        '1.10.12',
        3,
        [
            'MAINTENANCE',
            'KEY_TRANSCEIVER',
            'KEY_TRANSCEIVER',
            'SWITCH_TRANSMITTER',
            'SWITCH_VIRTUAL_RECEIVER',
            'SWITCH_VIRTUAL_RECEIVER',
            'SWITCH_VIRTUAL_RECEIVER',
        ],
        {ABC0001: 'Küche Licht', 'ABC0001:4': 'Küche Licht:4', 'ABC0001:1': 'Küche Taster oben'},
    );

test('discoveryId/discoveryTopic', () => {
    assert.equal(discoveryId('ABC0001'), 'ccu_ABC0001');
    assert.equal(discoveryId('BidCoS-RF:1'), 'ccu_BidCoS-RF_1');
    assert.equal(discoveryTopic('homeassistant', 'ccu_X'), 'homeassistant/device/ccu_X/config');
    assert.equal(discoveryTopic(undefined, 'ccu_X'), 'homeassistant/device/ccu_X/config');
});

test('ifaceOf finds the interface of an address', () => {
    const fx = bsm();
    assert.equal(ifaceOf(fx.devices, 'ABC0001'), 'HmIP-RF');
    assert.equal(ifaceOf(fx.devices, 'ABC0001:3'), 'HmIP-RF');
    assert.equal(ifaceOf(fx.devices, 'NOPE'), undefined);
    assert.equal(ifaceOf(undefined, 'NOPE'), undefined);
});

test('HmIP switch actuator: one switch from the first virtual receiver, state from the transmitter', () => {
    const b = block(bsm());
    assert.equal(b.id, 'ccu_ABC0001');
    assert.deepEqual(b.device, {name: 'Küche Licht', mf: 'eQ-3', mdl: 'HmIP-BSM', sw: '1.10.12'});

    const sw = b.components['4_STATE'];
    assert.equal(sw.p, 'switch');
    assert.equal(sw.uniq_id, 'ccu_ABC0001_4_STATE');
    assert.equal(sw.name, '4', 'device name prefix is stripped from the channel name');
    assert.equal(sw.stat_t, 'hm/status/ABC0001:3/STATE', 'state topic is the SWITCH_TRANSMITTER channel');
    assert.equal(sw.cmd_t, 'hm/set/ABC0001:4/STATE');
    assert.equal(sw.pl_on, 'true');
    assert.equal(sw.pl_off, 'false');
    assert.equal(sw.stat_on, 'ON', 'templated state must be compared with ON/OFF, not the command payloads');
    assert.equal(sw.stat_off, 'OFF');
    assert.equal(sw.val_tpl, "{{ 'ON' if value_json.val else 'OFF' }}");
    assert.equal(sw.en, undefined, 'first receiver is enabled');

    assert.equal(b.components['5_STATE'].en, false, 'second receiver disabled by default');
    assert.equal(b.components['6_STATE'].en, false);
    assert.equal(b.components['3_STATE'], undefined, 'transmitter STATE is consumed by the switch');
});

test('HmIP key channels become event entities', () => {
    const b = block(bsm());
    const ev = b.components['1_PRESS'];
    assert.equal(ev.p, 'event');
    assert.equal(ev.name, 'Küche Taster oben');
    assert.equal(ev.stat_t, 'hm/status/Küche Taster oben/PRESS');
    assert.deepEqual(ev.evt_typ, ['press_short', 'press_long']);
    assert.equal(ev.dev_cla, 'button');
    assert.equal(b.components['2_PRESS'].name, 'Channel 2', 'unnamed channel gets the fallback label');
    assert.equal(b.components['1_PRESS_SHORT'], undefined, 'PRESS_* are consumed by the event');
});

test('maintenance channel: availability from UNREACH, diagnostics disabled by default', () => {
    const b = block(bsm());
    assert.deepEqual(b.availability, [
        {t: 'hm/status/ABC0001:0/UNREACH', val_tpl: "{{ 'offline' if value_json.val else 'online' }}"},
    ]);
    const rssi = b.components['0_RSSI_DEVICE'];
    assert.equal(rssi.p, 'sensor');
    assert.equal(rssi.name, 'Rssi Device');
    assert.equal(rssi.ent_cat, 'diagnostic');
    assert.equal(rssi.dev_cla, 'signal_strength');
    assert.equal(rssi.unit_of_meas, 'dBm');
    assert.equal(rssi.en, false);
    const unreach = b.components['0_UNREACH'];
    assert.equal(unreach.p, 'binary_sensor');
    assert.equal(unreach.dev_cla, 'connectivity');
    assert.equal(unreach.val_tpl, "{{ 'OFF' if value_json.val else 'ON' }}", 'connectivity is inverted UNREACH');
});

test('ACTUAL_TEMPERATURE: diagnostic on channel 0 (the temperature inside an HmIP actuator), a measurement elsewhere', () => {
    const chip = block(bsm()).components['0_ACTUAL_TEMPERATURE'];
    assert.equal(chip.ent_cat, 'diagnostic');
    // nothing else of the entity changes: topic, unique id, classes, enabled by default
    assert.equal(chip.p, 'sensor');
    assert.equal(chip.dev_cla, 'temperature');
    assert.equal(chip.stat_cla, 'measurement');
    assert.equal(chip.unit_of_meas, '°C');
    assert.equal(chip.en, undefined);
    assert.match(chip.uniq_id, /_0_ACTUAL_TEMPERATURE$/);
    assert.equal(chip.stat_t, 'hm/status/ABC0001:0/ACTUAL_TEMPERATURE');

    // a thermostat's room temperature stays the climate entity's current temperature
    const trv = block(
        fixture('HmIP-RF', 'ABC0003', 'HmIP-eTRV-2', '2.2.8', 4, ['MAINTENANCE', 'HEATING_CLIMATECONTROL_TRANSCEIVER']),
    );
    assert.equal(trv.components['1_CLIMATE'].curr_temp_t, 'hm/status/ABC0003:1/ACTUAL_TEMPERATURE');
    assert.equal(trv.components['1_CLIMATE'].ent_cat, undefined);
    assert.equal(trv.components['0_ACTUAL_TEMPERATURE'], undefined);

    // a temperature sensor: the same datapoint on channel 0 and on channels 1 and 2 of one device
    const temperature = {TYPE: 'FLOAT', UNIT: '°C', OPERATIONS: 5, MIN: -3276.8, MAX: 3276.7, DEFAULT: 0};
    const devices = {
        'HmIP-RF': {
            SENSOR: {ADDRESS: 'SENSOR', TYPE: 'HmIP-TEST', CHILDREN: ['SENSOR:0', 'SENSOR:1', 'SENSOR:2']},
            'SENSOR:0': {ADDRESS: 'SENSOR:0', TYPE: 'MAINTENANCE', PARENT: 'SENSOR', PARENT_TYPE: 'HmIP-TEST'},
            'SENSOR:1': {ADDRESS: 'SENSOR:1', TYPE: 'CLIMATE_TRANSCEIVER', PARENT: 'SENSOR', PARENT_TYPE: 'HmIP-TEST'},
            'SENSOR:2': {ADDRESS: 'SENSOR:2', TYPE: 'CLIMATE_TRANSCEIVER', PARENT: 'SENSOR', PARENT_TYPE: 'HmIP-TEST'},
        },
    };
    const sensor = block({
        devices,
        description: () => ({ACTUAL_TEMPERATURE: temperature}),
        channelName: () => undefined,
    });
    assert.equal(sensor.components['0_ACTUAL_TEMPERATURE'].ent_cat, 'diagnostic');
    for (const key of ['1_ACTUAL_TEMPERATURE', '2_ACTUAL_TEMPERATURE']) {
        const room = sensor.components[key];
        assert.equal(room.p, 'sensor');
        assert.equal('ent_cat' in room, false, key);
        assert.equal(room.dev_cla, 'temperature');
        assert.equal(room.stat_cla, 'measurement');
        assert.equal(room.en, undefined);
    }
});

test('generic: false keeps only semantic entities', () => {
    const b = block(bsm(), {generic: false});
    assert.ok(b.components['0_UNREACH'], 'has a device class → kept');
    assert.ok(b.components['0_RSSI_DEVICE'], 'signal_strength device class → kept (disabled)');
    assert.equal(b.components['0_CONFIG_PENDING'], undefined, 'category only → dropped');
    assert.equal(b.components['0_ERROR_OVERHEAT'], undefined);
    assert.ok(b.components['4_STATE']);
    assert.equal(b.components['4_ON_TIME'], undefined);
    assert.equal(b.components['4_SECTION'], undefined);
    const withGeneric = block(bsm());
    assert.ok(withGeneric.components['0_CONFIG_PENDING']);
    assert.ok(withGeneric.components['4_SECTION']);
});

test('generic entities: write-only ACTION → button, writable FLOAT → number, ENUM → sensor', () => {
    const b = block(bsm());
    const onTime = b.components['4_ON_TIME'];
    assert.equal(onTime.p, 'number');
    assert.equal(onTime.cmd_t, 'hm/set/ABC0001:4/ON_TIME');
    assert.equal(onTime.min, 0);
    assert.equal(onTime.max, 8580000);
    assert.equal(onTime.unit_of_meas, 's');
    assert.equal(onTime.ent_cat, 'config');
    assert.equal(onTime.en, false);
    const process = b.components['4_PROCESS'];
    assert.equal(process.p, 'sensor');
    assert.equal(process.val_tpl, '{{ ["STABLE","NOT_STABLE"][value_json.val | int(0)] }}');
    assert.equal(process.dev_cla, undefined, '"running" is a binary_sensor class — HA rejects it on a sensor');
    assert.equal(b.components['4_ON_TIME'].dev_cla, undefined);
});

test('HM blind: cover with position, the state from the LEVEL message and no tilt', () => {
    const fx = fixture('BidCos-RF', 'LEQ0001', 'HM-LC-Bl1-FM', '1.5', 1, ['MAINTENANCE', 'BLIND'], {
        LEQ0001: 'Rollo',
        'LEQ0001:1': 'Rollo Wohnzimmer',
    });
    const b = block(fx);
    const cover = b.components['1_LEVEL'];
    assert.equal(cover.p, 'cover');
    assert.equal(cover.dev_cla, 'blind');
    assert.equal(cover.name, 'Wohnzimmer', 'device name prefix stripped from the channel name');
    assert.equal(cover.pos_t, 'hm/status/Rollo Wohnzimmer/LEVEL');
    assert.equal(cover.pos_tpl, '{{ ((value_json.val | float(0)) * 100) | round }}');
    assert.equal(cover.set_pos_t, 'hm/set/LEQ0001:1/LEVEL');
    assert.equal(cover.cmd_t, 'hm/set/LEQ0001:1/LEVEL');
    assert.equal(cover.pl_stop, 'STOP');
    // the state topic is the position topic: one message is a whole state (hm2mqtt.js #35)
    assert.equal(cover.stat_t, cover.pos_t);
    assert.equal(cover.val_tpl, COVER_STATE_TEMPLATE);
    assert.equal(cover.stat_stopped, undefined);
    assert.deepEqual(
        [cover.stat_open, cover.stat_clsd, cover.stat_opening, cover.stat_closing],
        ['open', 'closed', 'opening', 'closing'],
    );
    assert.equal(cover.tilt_cmd_t, undefined);
    assert.equal(b.components['1_STOP'], undefined, 'STOP is consumed by the cover');
    assert.equal(b.components['1_WORKING'].p, 'binary_sensor');
    assert.equal(b.components['1_WORKING'].dev_cla, 'running');
});

test('HmIP shutter actuator: one shutter cover from the first virtual receiver', () => {
    const fx = fixture('HmIP-RF', 'ABC0002', 'HmIP-BROLL', '1.6.2', 3, [
        'MAINTENANCE',
        'KEY_TRANSCEIVER',
        'KEY_TRANSCEIVER',
        'SHUTTER_TRANSMITTER',
        'SHUTTER_VIRTUAL_RECEIVER',
        'SHUTTER_VIRTUAL_RECEIVER',
        'SHUTTER_VIRTUAL_RECEIVER',
    ]);
    const b = block(fx);
    const cover = b.components['4_LEVEL'];
    assert.equal(cover.p, 'cover');
    assert.equal(cover.dev_cla, 'shutter');
    assert.equal(cover.pos_t, 'hm/status/ABC0002:3/LEVEL', 'position from the transmitter channel');
    assert.equal(cover.set_pos_t, 'hm/set/ABC0002:4/LEVEL');
    assert.equal(cover.en, undefined);
    assert.equal(b.components['5_LEVEL'].en, false);
    assert.equal(b.components['6_LEVEL'].en, false);
    assert.equal(b.components['3_LEVEL'], undefined);
    assert.equal(b.device.name, 'ABC0002', 'unnamed device falls back to its address');
    assert.equal(b.components['7_LEVEL'], undefined, 'no week profile channel in the fixture');
    assert.equal(cover.stat_t, 'hm/status/ABC0002:3/LEVEL', 'the state from the same message as the position');
    assert.equal(cover.val_tpl, COVER_STATE_TEMPLATE);
    assert.equal(cover.stat_stopped, undefined);
});

test('cover state template: moving from hm.working/hm.direction, open/closed from the value, never "stopped"', () => {
    for (const word of ['hm.working | default(false)', 'hm.direction | default(0)', 'value_json.hm | default({})']) {
        assert.ok(COVER_STATE_TEMPLATE.includes(word), word);
    }
    for (const state of ['opening', 'closing', 'closed', 'open']) {
        assert.ok(COVER_STATE_TEMPLATE.includes(`'${state}'`), state);
    }
    assert.doesNotMatch(COVER_STATE_TEMPLATE, /stopped/);
});

test('covers without the hm block (mqsh-basic, plain): no state topic, the position says open/closed', () => {
    const blind = () => fixture('BidCos-RF', 'LEQ0001', 'HM-LC-Bl1-FM', '1.5', 1, ['MAINTENANCE', 'BLIND']);
    const broll = () =>
        fixture('HmIP-RF', 'ABC0002', 'HmIP-BROLL', '1.6.2', 3, [
            'MAINTENANCE',
            'KEY_TRANSCEIVER',
            'KEY_TRANSCEIVER',
            'SHUTTER_TRANSMITTER',
            'SHUTTER_VIRTUAL_RECEIVER',
        ]);
    for (const more of [{hmPayload: false}, {jsonPayloads: false}, {jsonPayloads: false, hmPayload: true}]) {
        for (const [fx, key] of [
            [blind(), '1_LEVEL'],
            [broll(), '4_LEVEL'],
        ]) {
            const cover = block(fx, more).components[key];
            assert.equal(cover.p, 'cover');
            assert.equal('stat_t' in cover, false);
            assert.equal('val_tpl' in cover, false);
            assert.equal(cover.stat_stopped, undefined);
            assert.match(cover.pos_t, /\/LEVEL$/);
        }
    }
});

test('HM thermostat: climate with mode words for ccu-mqtt to translate', () => {
    const fx = fixture(
        'BidCos-RF',
        'MEQ0001',
        'HM-CC-RT-DN',
        '1.4',
        29,
        [
            'MAINTENANCE',
            'WEATHER_RECEIVER',
            'CLIMATECONTROL_RECEIVER',
            'WINDOW_SWITCH_RECEIVER',
            'CLIMATECONTROL_RT_TRANSCEIVER',
            'CLIMATECONTROL_RT_RECEIVER',
            'REMOTECONTROL_RECEIVER',
        ],
        {MEQ0001: 'Heizung Bad'},
    );
    const b = block(fx);
    const climate = b.components['4_CLIMATE'];
    assert.equal(climate.p, 'climate');
    assert.equal(climate.uniq_id, 'ccu_MEQ0001_4_CLIMATE');
    assert.equal(climate.name, 'Channel 4');
    assert.equal(climate.stat_t, undefined);
    assert.equal(climate.val_tpl, undefined);
    assert.equal(climate.min_temp, 4.5);
    assert.equal(climate.max_temp, 30.5);
    assert.equal(climate.temp_cmd_t, 'hm/set/MEQ0001:4/SET_TEMPERATURE');
    assert.equal(climate.temp_stat_t, 'hm/status/MEQ0001:4/SET_TEMPERATURE');
    assert.equal(climate.curr_temp_t, 'hm/status/MEQ0001:4/ACTUAL_TEMPERATURE');
    assert.equal(climate.mode_cmd_t, 'hm/set/MEQ0001:4/CONTROL_MODE');
    assert.equal(climate.mode_cmd_tpl, "{{ 'AUTO-MODE' if value == 'auto' else 'MANU-MODE' }}");
    assert.deepEqual(climate.pr_modes, ['boost', 'comfort', 'eco']);
    assert.equal(climate.act_t, 'hm/status/MEQ0001:4/VALVE_STATE');
    assert.equal(b.components['4_BOOST_MODE'], undefined, 'mode actions are consumed');
    const valve = b.components['4_VALVE_STATE'];
    assert.equal(valve.p, 'sensor', 'VALVE_STATE stays a sensor next to the climate action');
    assert.equal(valve.unit_of_meas, '%');
    assert.equal(valve.en, undefined, 'enabled by default');
    assert.equal(b.components['4_BATTERY_STATE'].p, 'sensor');
});

test('HmIP thermostat: climate from the HEATING_CLIMATECONTROL_TRANSCEIVER channel', () => {
    const fx = fixture(
        'HmIP-RF',
        'ABC0003',
        'HmIP-eTRV-2',
        '2.2.8',
        4,
        ['MAINTENANCE', 'HEATING_CLIMATECONTROL_TRANSCEIVER'],
        {ABC0003: 'Heizung Büro', 'ABC0003:1': 'Heizung Büro'},
    );
    const b = block(fx);
    const climate = b.components['1_CLIMATE'];
    assert.equal(climate.p, 'climate');
    assert.equal(climate.name, 'Channel 1', 'channel named like the device gets the fallback label');
    assert.equal(climate.temp_cmd_t, 'hm/set/ABC0003:1/SET_POINT_TEMPERATURE');
    assert.equal(climate.temp_stat_t, 'hm/status/Heizung Büro/SET_POINT_TEMPERATURE');
    assert.deepEqual(climate.modes, ['auto', 'heat']);
    assert.equal(climate.mode_stat_t, 'hm/status/Heizung Büro/SET_POINT_MODE');
    assert.equal(climate.mode_cmd_t, 'hm/set/ABC0003:1/CONTROL_MODE');
    assert.deepEqual(climate.pr_modes, ['boost']);
    assert.equal(climate.act_t, 'hm/status/Heizung Büro/LEVEL');
    assert.ok(b.components['0_LOW_BAT'], 'battery sensor');
    assert.equal(b.components['0_LOW_BAT'].dev_cla, 'battery');
    assert.equal(b.components['0_LOW_BAT'].en, undefined, 'LOW_BAT enabled by default');
});

test('HM shutter contact: window binary_sensor and battery', () => {
    const fx = fixture('BidCos-RF', 'LEQ0002', 'HM-Sec-SC-2', '2.4', 16, ['MAINTENANCE', 'SHUTTER_CONTACT'], {
        LEQ0002: 'Fenster Bad',
    });
    const b = block(fx);
    const contact = b.components['1_STATE'];
    assert.equal(contact.p, 'binary_sensor');
    assert.equal(contact.dev_cla, 'window');
    assert.equal(contact.stat_t, 'hm/status/LEQ0002:1/STATE');
    assert.equal(contact.cmd_t, undefined);
    assert.equal(b.components['0_LOWBAT'].dev_cla, 'battery');
});

test('KEYMATIC: lock entity plus a button for the write-only OPEN action', () => {
    const fx = fixture('BidCos-RF', 'LEQ0003', 'HM-Sec-Key', '2.5', 7, ['MAINTENANCE', 'KEYMATIC'], {
        LEQ0003: 'Haustür',
    });
    const b = block(fx);
    const lock = b.components['1_STATE'];
    assert.equal(lock.p, 'lock');
    assert.equal(lock.pl_lock, 'false');
    assert.equal(lock.pl_unlk, 'true');
    assert.equal(lock.val_tpl, "{{ 'UNLOCKED' if value_json.val else 'LOCKED' }}");
    assert.equal(b.components['1_OPEN'].p, 'button');
    assert.equal(b.components['1_OPEN'].pl_prs, 'true');
});

test('plain payloads: templates read `value` and parse 0/1/true/on', () => {
    const b = block(bsm(), {jsonPayloads: false});
    const sw = b.components['4_STATE'];
    assert.equal(sw.val_tpl, "{{ 'ON' if (value | string | lower) in ('1', 'true', 'on') else 'OFF' }}");
    assert.equal(b.components['0_RSSI_DEVICE'].val_tpl, '{{ value }}');
    assert.deepEqual(
        b.availability[0].val_tpl,
        "{{ 'offline' if (value | string | lower) in ('1', 'true', 'on') else 'online' }}",
    );
});

test("suggestedArea: the room the roomed channels share, else the lowest-numbered roomed channel's first (task 18)", () => {
    const chs = (...addresses) => addresses.map((ADDRESS) => ({ADDRESS}));
    const by = (map) => (address) => map[address];
    const three = chs('D:0', 'D:1', 'D:2');
    assert.equal(suggestedArea(by({}), 'D', three), undefined, 'no room anywhere');
    assert.equal(suggestedArea(by({'D:1': []}), 'D', three), undefined, 'empty lists count as no room');
    assert.equal(suggestedArea(by({'D:1': ['Küche']}), 'D', three), 'Küche', 'one channel in one room');
    assert.equal(suggestedArea(by({'D:2': ['Flur']}), 'D', three), 'Flur', 'the maintenance channel needs no room');
    assert.equal(
        suggestedArea(by({'D:1': ['Küche'], 'D:2': ['Flur']}), 'D', three),
        'Küche',
        "different rooms → the lowest-numbered channel's",
    );
    assert.equal(
        suggestedArea(by({'D:1': ['Küche', 'Flur'], 'D:2': ['Flur']}), 'D', three),
        'Flur',
        "a room all roomed channels share wins over the first channel's first room",
    );
    assert.equal(
        suggestedArea(by({'D:1': ['Küche', 'Erdgeschoss'], 'D:2': ['Flur', 'Erdgeschoss']}), 'D', three),
        'Erdgeschoss',
        'nested rooms (most specific first): the parent they share',
    );
    assert.equal(
        suggestedArea(by({'D:1': ['Küche', 'Erdgeschoss'], 'D:2': ['Küche', 'Erdgeschoss']}), 'D', three),
        'Küche',
        'nested rooms: the most specific shared one',
    );
    assert.equal(
        suggestedArea(by({'D:1': ['Küche', 'Erdgeschoss']}), 'D', three),
        'Küche',
        'one nested room: the leaf',
    );
    assert.equal(
        suggestedArea(by({D: ['Keller'], 'D:1': ['Küche']}), 'D', three),
        'Keller',
        'a room of the device itself comes first',
    );
});

test('the suggested area in the device block, and the option that drops it', () => {
    const rooms = (address) => (address === 'ABC0001:4' ? ['Küche'] : []);
    assert.equal(block(bsm(), {rooms}).device.sa, 'Küche');
    assert.equal(block(bsm(), {rooms, area: true}).device.sa, 'Küche');
    assert.equal(block(bsm(), {rooms, area: false}).device.sa, undefined, 'area off → no suggested_area');
    assert.equal(block(bsm(), {rooms: () => undefined}).device.sa, undefined, 'no rooms known (no ReGa yet)');
    const two = (address) => (address === 'ABC0001:4' ? ['Küche'] : ['Flur']);
    assert.equal(block(bsm(), {rooms: two}).device.sa, 'Flur', "several rooms → the first roomed address's");
});

/* B-39: every component of every device paramsets.json knows, built as a synthetic device with one
   channel per channel type, must carry a device class its platform accepts - Home Assistant refuses
   the component otherwise and logs an error for it. */
function allKnownBlocks() {
    const groups = new Map();
    for (const key of Object.keys(paramsets)) {
        const [iface, type, firmware, version, chType, paramset] = key.split('/');
        if (paramset !== 'VALUES' || !iface || !type || !chType) {
            continue;
        }

        const gkey = [iface, type, firmware, version].join('/');
        if (!groups.has(gkey)) {
            groups.set(gkey, {iface, type, firmware, version: Number(version), channelTypes: []});
        }

        const g = groups.get(gkey);
        if (!g.channelTypes.includes(chType)) {
            g.channelTypes.push(chType);
        }
    }

    const blocks = [];
    for (const g of groups.values()) {
        // the maintenance channel is :0 on every device; the others follow in the order found
        const channelTypes = [
            ...g.channelTypes.filter((t) => t === 'MAINTENANCE'),
            ...g.channelTypes.filter((t) => t !== 'MAINTENANCE'),
        ];
        const address = 'SYN' + String(blocks.length).padStart(7, '0');
        const fx = fixture(g.iface, address, g.type, g.firmware, g.version, channelTypes);
        const b = block(fx, {generic: true});
        if (b) {
            blocks.push({group: `${g.iface}/${g.type}/${g.firmware}/${g.version}`, block: b});
        }
    }

    return blocks;
}

test('B-39: every announced component carries a device class its platform accepts', () => {
    const blocks = allKnownBlocks();
    assert.ok(blocks.length > 50, 'the shipped paramsets yield many devices');
    const wrong = [];
    let classed = 0;
    for (const {group, block: b} of blocks) {
        for (const [key, c] of Object.entries(b.components)) {
            if (c.dev_cla === undefined) {
                continue;
            }

            classed += 1;
            if (!validDeviceClass(c.p, c.dev_cla)) {
                wrong.push(`${group} ${key}: ${c.p} with ${c.dev_cla}`);
            }
        }
    }

    assert.deepEqual(wrong, []);
    assert.ok(classed > 100, 'the check saw many classed components');
    assert.equal(validDeviceClass('switch', 'problem'), false);
    assert.equal(validDeviceClass('switch', 'outlet'), true);
    assert.equal(validDeviceClass('sensor', 'running'), false);
    assert.equal(validDeviceClass('binary_sensor', 'running'), true);
    assert.equal(validDeviceClass('light', 'anything'), false, 'platforms without classes accept none');
    assert.ok(DEVICE_CLASSES.number.size < DEVICE_CLASSES.sensor.size, 'number lacks date/enum/timestamp/uptime');
});

test('B-39: STICKY_UNREACH is not announced, UNREACH is (the maintainer, 2026-10-22)', () => {
    assert.ok(NOT_ANNOUNCED.has('STICKY_UNREACH'));
    const b = block(bsm(), {generic: true});
    const keys = Object.keys(b.components);
    assert.ok(keys.includes('0_UNREACH'), 'UNREACH stays: ' + keys.join(','));
    assert.equal(keys.includes('0_STICKY_UNREACH'), false, 'STICKY_UNREACH gone');
    assert.equal(b.components['0_UNREACH'].p, 'binary_sensor');
    assert.equal(b.components['0_UNREACH'].dev_cla, 'connectivity');
    for (const {block: any} of allKnownBlocks()) {
        for (const key of Object.keys(any.components)) {
            assert.equal(key.endsWith('_STICKY_UNREACH'), false, key);
        }
    }
});

test('devicePayload: HA device discovery structure', () => {
    const fx = bsm();
    const ctx = ctxFor(fx);
    const b = deviceBlock(ctx, 'HmIP-RF', fx.devices['HmIP-RF'].ABC0001);
    const {topic, payload} = devicePayload(ctx, b);
    assert.equal(topic, 'homeassistant/device/ccu_ABC0001/config');
    assert.deepEqual(payload.dev, {
        ids: ['ccu_ABC0001'],
        name: 'Küche Licht',
        mf: 'eQ-3',
        mdl: 'HmIP-BSM',
        sw: '1.10.12',
    });
    assert.deepEqual(payload.o, {name: 'node-red-contrib-ccu', sw: '4.2.0-test', url: 'https://example.invalid'});
    assert.equal(payload.qos, 0);
    assert.equal(payload.avty.length, 1);
    assert.equal(payload.avty_mode, undefined);
    assert.equal(payload.cmps, b.components);
    assert.doesNotThrow(() => JSON.stringify(payload));
});

test('removalMessage clears the retained config', () => {
    assert.deepEqual(removalMessage('homeassistant', 'ABC0001'), {
        topic: 'homeassistant/device/ccu_ABC0001/config',
        payload: '',
    });
});

test('discoveryMessages: selected devices, missing addresses, devices without entities', () => {
    const fx = bsm();
    fx.devices['HmIP-RF'].EMPTY01 = {ADDRESS: 'EMPTY01', TYPE: 'HmIP-Nothing', CHILDREN: ['EMPTY01:1']};
    fx.devices['HmIP-RF']['EMPTY01:1'] = {ADDRESS: 'EMPTY01:1', TYPE: 'BLIND_WEEK_PROFILE', PARENT: 'EMPTY01'};
    const description = fx.description;
    fx.description = (iface, address) => (address.startsWith('EMPTY01') ? {} : description(iface, address));
    const ctx = ctxFor(fx, {selected: ['ABC0001', 'EMPTY01', 'GONE01', 'ABC0001:4']});
    const {messages, availability, missing, empty} = discoveryMessages(ctx);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].topic, 'homeassistant/device/ccu_ABC0001/config');
    // B-38: the datapoint behind each config's availability topic, for the node to publish
    assert.deepEqual(availability, [
        {iface: 'HmIP-RF', channel: 'ABC0001:0', datapoint: 'UNREACH', topic: messages[0].payload.avty[0].t},
    ]);
    assert.deepEqual(missing, ['GONE01', 'ABC0001:4'], 'channels are not devices');
    assert.deepEqual(empty, ['EMPTY01']);
});

test('HmIP wired input channel: opening binary_sensor plus a key event for its presses', () => {
    const fx = fixture(
        'HmIP-RF',
        'ABC0004',
        'HmIPW-DRI16',
        '1.2.2',
        1,
        ['MAINTENANCE', 'MULTI_MODE_INPUT_TRANSMITTER'],
        {
            ABC0004: 'Eingänge',
        },
    );
    const b = block(fx);
    const contact = b.components['1_STATE'];
    assert.equal(contact.p, 'binary_sensor');
    assert.equal(contact.dev_cla, 'opening');
    const ev = b.components['1_PRESS'];
    assert.equal(ev.p, 'event');
    assert.deepEqual(ev.evt_typ, ['press_short', 'press_long', 'press_long_release']);
    assert.equal(b.components['1_PRESS_SHORT'], undefined);
    assert.equal(b.components['1_PRESS_LONG_START'], undefined, 'readable-only ACTION yields no generic entity');
});

test('topics are taken verbatim from the callbacks (custom ccu-mqtt templates)', () => {
    const calls = [];
    const b = block(bsm(), {
        statusTopicFor: (iface, address, dp) => {
            calls.push([iface, address, dp]);
            return `ccu3/${iface}/${address}/${dp}`;
        },
        setTopicFor: (iface, address, dp) => `ccu3/${iface}/${address}/${dp}/set`,
    });
    assert.equal(b.components['4_STATE'].stat_t, 'ccu3/HmIP-RF/ABC0001:3/STATE');
    assert.equal(b.components['4_STATE'].cmd_t, 'ccu3/HmIP-RF/ABC0001:4/STATE/set');
    assert.ok(calls.some(([iface, address, dp]) => iface === 'HmIP-RF' && address === 'ABC0001:0' && dp === 'UNREACH'));
});
