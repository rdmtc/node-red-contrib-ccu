/*
 * task 38: the alarm areas of openccu-lite's alarm addon (lite-addon-alarm). The addon offers each
 * area as a device of an interface of its own, which the system's lite-rpc carries like the radio
 * interfaces (and like the Logic addon's):
 *
 *   area `haus`   device area-haus (ALARM-AREA), channel area-haus:1
 *     read/event  STATE (ENUM: DISARMED, ARMING, ARMED_PERIMETER, ARMED_FULL, ENTRY_DELAY,
 *                 TRIGGERED - Home Assistant's alarm_control_panel states disarmed, arming,
 *                 armed_home, armed_away, pending, triggered, in this order), ALARM, ALARM_KIND
 *                 (NONE, INTRUSION, TAMPER, PANIC, HAZARD), ALARM_SENSOR, READY, OPEN_SENSORS,
 *                 DELAY (s), PREALARM
 *     write       ARM (ENUM: DISARMED, PERIMETER, FULL), SILENCE, ACKNOWLEDGE, PANIC (ACTION)
 *
 * The addon decides what a write may do: arming, disarming, silencing and acknowledging are refused
 * (fault -6, "... not allowed for this source") unless the area's switch "Scharf/Unscharf über
 * lite-rpc erlauben" is on - off for a new area; arming is refused over sensors that are not in
 * order ("not ready: ..."); a panic alarm is always taken.
 *
 * Pure helpers, no connection state: the node (ccu-alarm.js) keeps the area's values.
 */

/** the interface's name as lite-addon-alarm registers it */
const ALARM_IFACE = 'Alarm';

/** the addon's id, `addon` in GET /api/rpc/v1/interfaces */
const ALARM_ADDON = 'alarm';

/** an area's device type */
const AREA_TYPE = 'ALARM-AREA';

/** STATE's entries, by index, and Home Assistant's state for each */
const STATES = ['DISARMED', 'ARMING', 'ARMED_PERIMETER', 'ARMED_FULL', 'ENTRY_DELAY', 'TRIGGERED'];
const HA_STATES = ['disarmed', 'arming', 'armed_home', 'armed_away', 'pending', 'triggered'];

/** ALARM_KIND's entries, by index */
const ALARM_KINDS = ['NONE', 'INTRUSION', 'TAMPER', 'PANIC', 'HAZARD'];

/** ARM's entries, by index */
const ARM_TARGETS = ['DISARMED', 'PERIMETER', 'FULL'];

/** the datapoints of an area's value channel the node follows */
const DATAPOINTS = ['STATE', 'ALARM', 'ALARM_KIND', 'ALARM_SENSOR', 'READY', 'OPEN_SENSORS', 'DELAY', 'PREALARM'];

/** the switch a refused command needs, as the addon names it (de, en) */
const SWITCH_DE = 'Scharf/Unscharf über lite-rpc erlauben';
const SWITCH_EN = 'Allow arming and disarming over lite-rpc';

/**
 * The commands msg.payload may carry: each to a write of the area's value channel. Home
 * Assistant's service names (alarm_arm_home, ...) and its states (armed_home, ...) are taken as
 * well, so a payload from HA needs no change node.
 */
const COMMANDS = {
    arm_home: {command: 'arm_home', datapoint: 'ARM', value: 1},
    arm_away: {command: 'arm_away', datapoint: 'ARM', value: 2},
    disarm: {command: 'disarm', datapoint: 'ARM', value: 0},
    silence: {command: 'silence', datapoint: 'SILENCE', value: true},
    acknowledge: {command: 'acknowledge', datapoint: 'ACKNOWLEDGE', value: true},
    panic: {command: 'panic', datapoint: 'PANIC', value: true},
};

const ALIASES = {
    armed_home: 'arm_home',
    alarm_arm_home: 'arm_home',
    perimeter: 'arm_home',
    armed_perimeter: 'arm_home',
    armed_away: 'arm_away',
    alarm_arm_away: 'arm_away',
    full: 'arm_away',
    armed_full: 'arm_away',
    disarmed: 'disarm',
    alarm_disarm: 'disarm',
    ack: 'acknowledge',
    alarm_trigger: 'panic',
    trigger: 'panic',
};

/**
 * Whether an interface the system lists is the alarm addon's: by its addon id, else by its name.
 * @param {string} name
 * @param {{addon?: string}} [info] the entry of GET /api/rpc/v1/interfaces
 * @returns {boolean}
 */
function isAlarmIface(name, info) {
    if (info && info.addon) {
        return info.addon === ALARM_ADDON;
    }

    return name === ALARM_IFACE;
}

/**
 * An area's device address and value channel from what the editor stored (the device address, or
 * its channel), else null.
 * @param {string} area e.g. area-haus, area-haus:1
 * @returns {{key: string, device: string, channel: string}|null}
 */
function parseArea(area) {
    const match = /^area-([^:\s]+)(?::1)?$/.exec(String(area || '').trim());
    if (!match) {
        return null;
    }

    return {key: match[1], device: 'area-' + match[1], channel: 'area-' + match[1] + ':1'};
}

/**
 * The command a payload stands for, else null.
 * @param {*} payload
 * @returns {{command: string, datapoint: string, value: *}|null}
 */
function parseCommand(payload) {
    if (typeof payload !== 'string') {
        return null;
    }

    const word = payload.trim().toLowerCase();
    const own = (table, key) => Object.prototype.hasOwnProperty.call(table, key);
    const name = own(COMMANDS, word) ? word : own(ALIASES, word) ? ALIASES[word] : null;
    return name ? {...COMMANDS[name]} : null;
}

/**
 * An ENUM value as its index: the number, or the entry's name.
 * @param {*} value
 * @param {string[]} list
 * @returns {number} -1 when it is none of them
 */
function enumIndex(value, list) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < list.length) {
        return value;
    }

    if (typeof value === 'string') {
        const index = list.indexOf(value.toUpperCase());
        if (index !== -1) {
            return index;
        }

        if (/^\d+$/.test(value)) {
            return enumIndex(Number(value), list);
        }
    }

    return -1;
}

/**
 * The area as the node puts it out, from the values of its datapoints.
 * @param {object} values STATE, ALARM, ... as the interface sent them (missing ones are not known yet)
 * @returns {{payload: string|undefined, state: string|undefined, alarm: object, ready: boolean|undefined,
 *   openSensors: number|undefined, delay: number|undefined, prealarm: boolean|undefined}}
 */
function areaState(values) {
    const v = values || {};
    const state = enumIndex(v.STATE, STATES);
    const kind = enumIndex(v.ALARM_KIND, ALARM_KINDS);
    const bool = (x) => (x === undefined || x === null ? undefined : Boolean(x));
    const number = (x) => (x === undefined || x === null || Number.isNaN(Number(x)) ? undefined : Number(x));
    return {
        payload: state === -1 ? undefined : HA_STATES[state],
        state: state === -1 ? undefined : STATES[state],
        alarm: {
            active: bool(v.ALARM),
            kind: kind > 0 ? ALARM_KINDS[kind].toLowerCase() : null,
            sensor: typeof v.ALARM_SENSOR === 'string' && v.ALARM_SENSOR !== '' ? v.ALARM_SENSOR : null,
        },
        ready: bool(v.READY),
        openSensors: number(v.OPEN_SENSORS),
        delay: number(v.DELAY),
        prealarm: bool(v.PREALARM),
    };
}

/**
 * What a refused write means, from the interface's fault: the area's switch is off, it is not
 * ready (the sensors in the way), it is armed at the other level, or it is gone.
 * @param {Error} error with faultCode/faultString where the interface answered
 * @returns {{reason: 'switch'|'not-ready'|'armed'|'unknown-area'|'other', text: string}}
 */
function refusal(error) {
    const text = String((error && (error.faultString || error.message)) || error || '');
    // the interface's words: "<DATAPOINT> of <address>: <the engine's refusal>"
    const reason = text.replace(/^[A-Z_]+ of area-\S+: /, '');
    if (/not allowed for this source/.test(text)) {
        return {reason: 'switch', text: reason};
    }

    if (/not ready/.test(text)) {
        return {reason: 'not-ready', text: reason};
    }

    if (/armed at another level|armed at the other level/.test(text)) {
        return {reason: 'armed', text: reason};
    }

    if ((error && error.faultCode === -2) || /no such area|unknown (device|channel)|is gone/.test(text)) {
        return {reason: 'unknown-area', text: reason};
    }

    return {reason: 'other', text: reason};
}

/**
 * The log line for a command the area's switch refused: what to switch on, and where.
 * @param {string} command e.g. arm_away
 * @param {string} areaName
 * @returns {string}
 */
function switchMessage(command, areaName) {
    return (
        command +
        ' refused: the alarm area "' +
        areaName +
        '" does not let lite-rpc clients arm, disarm, silence or acknowledge. Switch on "' +
        SWITCH_DE +
        '" (' +
        SWITCH_EN +
        ') in the alarm addon: Bereiche → ' +
        areaName +
        ' → ' +
        SWITCH_DE +
        '. A panic alarm needs no switch.'
    );
}

module.exports = {
    ALARM_IFACE,
    ALARM_ADDON,
    AREA_TYPE,
    STATES,
    HA_STATES,
    ALARM_KINDS,
    ARM_TARGETS,
    DATAPOINTS,
    SWITCH_DE,
    SWITCH_EN,
    COMMANDS,
    isAlarmIface,
    parseArea,
    parseCommand,
    enumIndex,
    areaState,
    refusal,
    switchMessage,
};
