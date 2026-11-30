const {test, describe} = require('node:test');
const assert = require('node:assert/strict');

const alarm = require('../../nodes/lib/alarm.js');

/* task 38: the pure pieces of the alarm areas (lite-addon-alarm's interface). */

describe('the alarm interface and its areas', () => {
    test('the interface is told by its addon id, else by its name', () => {
        assert.equal(alarm.isAlarmIface('Alarm'), true);
        assert.equal(alarm.isAlarmIface('Alarm', {addon: 'alarm'}), true);
        assert.equal(alarm.isAlarmIface('Alarmanlage', {addon: 'alarm'}), true);
        assert.equal(alarm.isAlarmIface('Alarm', {addon: 'logic'}), false);
        assert.equal(alarm.isAlarmIface('HmIP-RF'), false);
    });

    test("an area's device and value channel from what the editor stored", () => {
        const expected = {key: 'haus', device: 'area-haus', channel: 'area-haus:1'};
        assert.deepEqual(alarm.parseArea('area-haus'), expected);
        assert.deepEqual(alarm.parseArea('area-haus:1'), expected);
        assert.deepEqual(alarm.parseArea(' area-haus '), expected);
        assert.equal(alarm.parseArea('area-haus:0'), null);
        assert.equal(alarm.parseArea('var-regen'), null);
        assert.equal(alarm.parseArea(''), null);
        assert.equal(alarm.parseArea(undefined), null);
    });
});

describe('commands', () => {
    const cases = {
        arm_home: ['ARM', 1],
        arm_away: ['ARM', 2],
        disarm: ['ARM', 0],
        silence: ['SILENCE', true],
        acknowledge: ['ACKNOWLEDGE', true],
        panic: ['PANIC', true],
    };
    for (const [command, [datapoint, value]] of Object.entries(cases)) {
        test(command + ' writes ' + datapoint, () => {
            assert.deepEqual(alarm.parseCommand(command), {command, datapoint, value});
            assert.deepEqual(alarm.parseCommand(' ' + command.toUpperCase() + ' '), {command, datapoint, value});
        });
    }

    test("Home Assistant's services and states are taken", () => {
        assert.equal(alarm.parseCommand('alarm_arm_home').command, 'arm_home');
        assert.equal(alarm.parseCommand('armed_home').command, 'arm_home');
        assert.equal(alarm.parseCommand('alarm_arm_away').command, 'arm_away');
        assert.equal(alarm.parseCommand('armed_away').command, 'arm_away');
        assert.equal(alarm.parseCommand('alarm_disarm').command, 'disarm');
        assert.equal(alarm.parseCommand('disarmed').command, 'disarm');
        assert.equal(alarm.parseCommand('alarm_trigger').command, 'panic');
        assert.equal(alarm.parseCommand('ack').command, 'acknowledge');
        assert.equal(alarm.parseCommand('FULL').command, 'arm_away');
        assert.equal(alarm.parseCommand('perimeter').command, 'arm_home');
    });

    test('anything else is no command', () => {
        assert.equal(alarm.parseCommand('arm_night'), null);
        assert.equal(alarm.parseCommand(''), null);
        assert.equal(alarm.parseCommand(true), null);
        assert.equal(alarm.parseCommand(2), null);
        assert.equal(alarm.parseCommand(undefined), null);
        assert.equal(alarm.parseCommand('toString'), null);
        assert.equal(alarm.parseCommand('constructor'), null);
        assert.equal(alarm.parseCommand('__proto__'), null);
    });
});

describe('the area as the node puts it out', () => {
    test("STATE's entries are Home Assistant's states, in order", () => {
        const ha = ['disarmed', 'arming', 'armed_home', 'armed_away', 'pending', 'triggered'];
        alarm.STATES.forEach((name, index) => {
            assert.equal(alarm.areaState({STATE: index}).payload, ha[index]);
            assert.equal(alarm.areaState({STATE: index}).state, name);
            assert.equal(alarm.areaState({STATE: name}).payload, ha[index]);
            assert.equal(alarm.areaState({STATE: String(index)}).payload, ha[index]);
        });
    });

    test('all datapoints', () => {
        assert.deepEqual(
            alarm.areaState({
                STATE: 5,
                ALARM: true,
                ALARM_KIND: 1,
                ALARM_SENSOR: 'Haustür',
                READY: false,
                OPEN_SENSORS: 2,
                DELAY: 0,
                PREALARM: false,
            }),
            {
                payload: 'triggered',
                state: 'TRIGGERED',
                alarm: {active: true, kind: 'intrusion', sensor: 'Haustür'},
                ready: false,
                openSensors: 2,
                delay: 0,
                prealarm: false,
            },
        );
        assert.equal(alarm.areaState({ALARM_KIND: 'HAZARD'}).alarm.kind, 'hazard');
        assert.equal(alarm.areaState({ALARM_KIND: 3}).alarm.kind, 'panic');
        assert.equal(alarm.areaState({ALARM_KIND: 2}).alarm.kind, 'tamper');
    });

    test('nothing known yet, no alarm', () => {
        assert.deepEqual(alarm.areaState(), {
            payload: undefined,
            state: undefined,
            alarm: {active: undefined, kind: null, sensor: null},
            ready: undefined,
            openSensors: undefined,
            delay: undefined,
            prealarm: undefined,
        });
        const none = alarm.areaState({STATE: 9, ALARM: false, ALARM_KIND: 0, ALARM_SENSOR: ''});
        assert.equal(none.payload, undefined);
        assert.deepEqual(none.alarm, {active: false, kind: null, sensor: null});
    });

    test('enumIndex', () => {
        assert.equal(alarm.enumIndex(2, alarm.ARM_TARGETS), 2);
        assert.equal(alarm.enumIndex('full', alarm.ARM_TARGETS), 2);
        assert.equal(alarm.enumIndex(3, alarm.ARM_TARGETS), -1);
        assert.equal(alarm.enumIndex(1.5, alarm.ARM_TARGETS), -1);
        assert.equal(alarm.enumIndex(null, alarm.ARM_TARGETS), -1);
    });
});

describe('refusals', () => {
    const fault = (code, text) => Object.assign(new Error(text), {faultCode: code, faultString: text});

    test('the switch is off', () => {
        assert.deepEqual(alarm.refusal(fault(-6, 'ARM of area-haus: not allowed for this source')), {
            reason: 'switch',
            text: 'not allowed for this source',
        });
        assert.equal(alarm.refusal(fault(-6, 'SILENCE of area-haus: not allowed for this source')).reason, 'switch');
    });

    test('not ready, with the sensors', () => {
        assert.deepEqual(alarm.refusal(fault(-6, 'ARM of area-haus: not ready: Fenster Küche (open)')), {
            reason: 'not-ready',
            text: 'not ready: Fenster Küche (open)',
        });
    });

    test('armed at the other level, gone, anything else', () => {
        assert.equal(
            alarm.refusal(fault(-6, 'ARM of area-haus: the area is armed at another level: disarm first')).reason,
            'armed',
        );
        assert.equal(alarm.refusal(fault(-2, 'unknown device area-weg')).reason, 'unknown-area');
        assert.equal(alarm.refusal(fault(-2, 'ARM of area-weg: no such area')).reason, 'unknown-area');
        assert.deepEqual(alarm.refusal(new Error('socket hang up')), {reason: 'other', text: 'socket hang up'});
        assert.equal(alarm.refusal('plain').text, 'plain');
    });

    test('the log line names the switch and where it is', () => {
        const text = alarm.switchMessage('arm_away', 'Haus');
        assert.match(text, /^arm_away refused/);
        assert.ok(text.includes('"Scharf/Unscharf über lite-rpc erlauben"'));
        assert.ok(text.includes('Allow arming and disarming over lite-rpc'));
        assert.ok(text.includes('Bereiche → Haus → Scharf/Unscharf über lite-rpc erlauben'));
        assert.ok(text.includes('panic'));
    });
});
