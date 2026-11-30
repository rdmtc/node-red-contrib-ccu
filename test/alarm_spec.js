/* task 38: the alarm areas of openccu-lite's alarm addon (lite-addon-alarm), through lite-rpc
   (FakeBox stands in for the system, FakeAlarm below for the addon's interface `Alarm`):
   - the interface is followed without a checkbox; the value node reaches an area like any device;
   - the editor's area list has only ALARM-AREA devices;
   - the alarm node: the state at start, one message per change (the multicall folded), the status;
   - each command maps to its write: arm_home/arm_away/disarm -> ARM 1/2/0, silence, acknowledge,
     panic -> the ACTION;
   - the area's lite-rpc switch off: arm, disarm, silence, acknowledge refused, the node says
     which switch; panic is taken all the same; not ready names the sensors;
   - without the addon the node says so. */

const os = require('os');
const fs = require('fs');
const path = require('path');
const {Readable} = require('stream');
const should = require('should');
const helper = require('node-red-node-test-helper');
const {FakeBox} = require('occulite-client/testing');

const nodeConnection = require('../nodes/ccu-connection.js');
const nodeAlarm = require('../nodes/ccu-alarm.js');
const nodeValue = require('../nodes/ccu-value.js');
const lite = require('../nodes/lib/lite.js');
const {userDir} = require('./utils');

helper.init(require.resolve('node-red'));

const HOST = '127.0.0.1';
const CACHE_FILES = [
    'ccu_127.0.0.1.json',
    'ccu_rega_127.0.0.1.json',
    'ccu_values_127.0.0.1.json',
    'ccu_lite_127.0.0.1.json',
].map((f) => path.join(userDir(), f));
const PARAMSETS_SCRATCH = path.join(userDir(), 'nrccu-alarm-paramsets.json');
const TOKEN = 'olt_alarm';

const STATES = ['DISARMED', 'ARMING', 'ARMED_PERIMETER', 'ARMED_FULL', 'ENTRY_DELAY', 'TRIGGERED'];

function areaDevice(key) {
    const address = 'area-' + key;
    return [
        {
            ADDRESS: address,
            TYPE: 'ALARM-AREA',
            FIRMWARE: '1.1',
            VERSION: 1,
            CHILDREN: [address + ':0', address + ':1'],
            PARAMSETS: ['MASTER'],
        },
        {ADDRESS: address + ':0', TYPE: 'MAINTENANCE', PARENT: address, PARENT_TYPE: 'ALARM-AREA', VERSION: 1},
        {
            ADDRESS: address + ':1',
            TYPE: 'ALARM_AREA',
            PARENT: address,
            PARENT_TYPE: 'ALARM-AREA',
            VERSION: 1,
            PARAMSETS: ['MASTER', 'VALUES'],
        },
    ];
}

/** lite-addon-alarm's paramset of an area's value channel (internal/rpciface/devices.go) */
const AREA_DESCRIPTION = {
    STATE: {ID: 'STATE', TYPE: 'ENUM', OPERATIONS: 5, MIN: 0, MAX: 5, DEFAULT: 0, VALUE_LIST: STATES},
    ARM: {
        ID: 'ARM',
        TYPE: 'ENUM',
        OPERATIONS: 2,
        MIN: 0,
        MAX: 2,
        DEFAULT: 0,
        VALUE_LIST: ['DISARMED', 'PERIMETER', 'FULL'],
    },
    ALARM: {ID: 'ALARM', TYPE: 'BOOL', OPERATIONS: 5},
    ALARM_KIND: {
        ID: 'ALARM_KIND',
        TYPE: 'ENUM',
        OPERATIONS: 5,
        MIN: 0,
        MAX: 4,
        VALUE_LIST: ['NONE', 'INTRUSION', 'TAMPER', 'PANIC', 'HAZARD'],
    },
    ALARM_SENSOR: {ID: 'ALARM_SENSOR', TYPE: 'STRING', OPERATIONS: 5},
    READY: {ID: 'READY', TYPE: 'BOOL', OPERATIONS: 5},
    OPEN_SENSORS: {ID: 'OPEN_SENSORS', TYPE: 'INTEGER', OPERATIONS: 5, MIN: 0, MAX: 1000},
    DELAY: {ID: 'DELAY', TYPE: 'INTEGER', OPERATIONS: 5, MIN: 0, MAX: 300, UNIT: 's'},
    PREALARM: {ID: 'PREALARM', TYPE: 'BOOL', OPERATIONS: 5},
    SILENCE: {ID: 'SILENCE', TYPE: 'ACTION', OPERATIONS: 2},
    ACKNOWLEDGE: {ID: 'ACKNOWLEDGE', TYPE: 'ACTION', OPERATIONS: 2},
    PANIC: {ID: 'PANIC', TYPE: 'ACTION', OPERATIONS: 2},
};

function areaValues(key, values) {
    const out = {};
    for (const [dp, value] of Object.entries(values)) {
        out['Alarm.area-' + key + ':1.' + dp] = {value, ts: '2026-11-30T08:00:00Z'};
    }

    return out;
}

const DISARMED = {
    STATE: 0,
    ALARM: false,
    ALARM_KIND: 0,
    ALARM_SENSOR: '',
    READY: true,
    OPEN_SENSORS: 0,
    DELAY: 0,
    PREALARM: false,
};

const HMIP_DEVICES = [
    {ADDRESS: 'ABC1', TYPE: 'HmIP-PDT', FIRMWARE: '1.4.8', VERSION: 1, CHILDREN: ['ABC1:1'], PARAMSETS: ['MASTER']},
    {
        ADDRESS: 'ABC1:1',
        TYPE: 'SWITCH_TRANSCEIVER',
        PARENT: 'ABC1',
        PARENT_TYPE: 'HmIP-PDT',
        VERSION: 1,
        PARAMSETS: ['MASTER', 'VALUES'],
    },
];

/**
 * The addon's interface as lite-addon-alarm's engine answers a lite-rpc client: the area's
 * switch decides arm, disarm, silence and acknowledge; arming is refused over open sensors; panic
 * is always taken. A change goes out as one multicall (one batch on the stream).
 */
class FakeAlarm extends FakeBox {
    constructor(opts) {
        super(opts);
        this.areas = {};
    }

    area(key) {
        if (!this.areas[key]) {
            this.areas[key] = {allow: false, blockers: []};
        }

        return this.areas[key];
    }

    values(key) {
        const prefix = 'Alarm.area-' + key + ':1.';
        const out = {};
        for (const [ref, entry] of Object.entries(this.opts.values || {})) {
            if (ref.startsWith(prefix)) {
                out[ref.slice(prefix.length)] = entry.value;
            }
        }

        return out;
    }

    /** a change of the area: the values that differ, in one batch */
    change(key, values) {
        const now = this.values(key);
        const batch = this.nextSeq();
        for (const [dp, value] of Object.entries(values)) {
            if (now[dp] !== value) {
                this.event('Alarm', 'area-' + key + ':1', dp, value, batch);
            }
        }
    }

    setValue(address, datapoint, value) {
        const match = /^area-(.+):1$/.exec(address);
        if (!match || !this.areas[match[1]]) {
            return {code: -2, message: 'unknown device ' + address};
        }

        const key = match[1];
        const area = this.area(key);
        const refuse = (what) => ({code: -6, message: datapoint + ' of area-' + key + ': ' + what});
        switch (datapoint) {
            case 'ARM': {
                if (!area.allow) {
                    return refuse('not allowed for this source');
                }

                if (value === 0) {
                    this.change(key, {STATE: 0, ALARM: false, ALARM_KIND: 0, ALARM_SENSOR: '', DELAY: 0});
                    return null;
                }

                if (area.blockers.length > 0) {
                    return refuse('not ready: ' + area.blockers.map((name) => name + ' (open)').join(', '));
                }

                this.change(key, value === 1 ? {STATE: 2} : {STATE: 1, DELAY: 30});
                return null;
            }

            case 'SILENCE':
            case 'ACKNOWLEDGE':
                if (!area.allow) {
                    return refuse('not allowed for this source');
                }

                if (datapoint === 'ACKNOWLEDGE') {
                    this.change(key, {ALARM: false, ALARM_KIND: 0, ALARM_SENSOR: ''});
                }

                return null;
            case 'PANIC':
                this.change(key, {STATE: 5, ALARM: true, ALARM_KIND: 3, ALARM_SENSOR: 'panic (lite-rpc)'});
                return null;
            default:
                return {code: -6, message: datapoint + ' of area-' + key + ' cannot be written'};
        }
    }

    async handle(req, res) {
        if (req.method === 'POST' && (req.url || '').startsWith('/api/rpc/v1/json/Alarm')) {
            const raw = await this.body(req);
            if (raw && !Array.isArray(raw) && raw.method === 'setValue') {
                this.calls.push({interface: 'Alarm', method: 'setValue', params: raw.params});
                const error = this.setValue(...raw.params);
                res.writeHead(200, {'Content-Type': 'application/json'});
                res.end(
                    JSON.stringify(
                        error ? {jsonrpc: '2.0', id: raw.id, error} : {jsonrpc: '2.0', id: raw.id, result: ''},
                    ),
                );
                return;
            }

            // anything else goes to FakeBox as it came
            const replay = Readable.from(raw === undefined ? [] : [JSON.stringify(raw)]);
            replay.method = req.method;
            replay.url = req.url;
            replay.headers = req.headers;
            return super.handle(replay, res);
        }

        return super.handle(req, res);
    }
}

function removeFiles() {
    for (const file of [...CACHE_FILES, PARAMSETS_SCRATCH]) {
        try {
            fs.unlinkSync(file);
        } catch {}
    }
}

function flow(port) {
    return [
        {
            id: 'nc',
            type: 'ccu-connection',
            name: 'lite',
            host: HOST,
            metaPort: String(port),
            connectionType: 'auto',
            regaEnabled: true,
            bcrfEnabled: false,
            iprfEnabled: true,
            virtEnabled: false,
            bcwiEnabled: false,
            cuxdEnabled: false,
            regaPoll: false,
            regaInterval: '30',
            rpcPingTimeout: '60',
            rpcInitAddress: HOST,
            rpcServerHost: HOST,
            rpcBinPort: '2167',
            rpcXmlPort: '2168',
        },
        {
            id: 'al',
            type: 'ccu-alarm',
            ccuConfig: 'nc',
            area: 'area-haus',
            topic: 'hm/status/alarm/${Name}',
            cache: true,
            wires: [['alh']],
        },
        {id: 'alh', type: 'helper'},
        {id: 'ga', type: 'ccu-alarm', ccuConfig: 'nc', area: 'area-garage', topic: '', cache: false, wires: [['gah']]},
        {id: 'gah', type: 'helper'},
        {
            id: 'va',
            type: 'ccu-value',
            ccuConfig: 'nc',
            iface: 'Alarm',
            channel: 'area-haus:1',
            datapoint: 'STATE',
            topic: '',
            change: false,
            cache: false,
            queue: false,
            wires: [['vah']],
        },
        {id: 'vah', type: 'helper'},
    ];
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(predicate, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (predicate()) {
            return true;
        }

        await wait(50);
    }

    return Boolean(predicate());
}

function load(nodes, flowJson, credentials) {
    return new Promise((resolve) => helper.load(nodes, flowJson, credentials, resolve));
}

function collect(id) {
    const received = [];
    helper.getNode(id).on('input', (message) => received.push(message));
    return received;
}

/** the node's status as it is set, and the errors it reports (done(error) -> node.error) */
function watch(id) {
    const node = helper.getNode(id);
    const status = node.status.bind(node);
    node.statuses = [];
    node.status = (s) => {
        node.statuses.push(s);
        status(s);
    };
    node.errors = [];
    const error = node.error.bind(node);
    node.error = (e, message) => {
        node.errors.push(String(e && e.message ? e.message : e));
        error(e, message);
    };
    return node;
}

function lastText(node) {
    return node.statuses.length > 0 ? node.statuses.at(-1).text : undefined;
}

function setValueCalls(fake, datapoint) {
    return fake.calls.filter(
        (call) => call.interface === 'Alarm' && call.method === 'setValue' && call.params[1] === datapoint,
    );
}

describe('openccu-lite: the alarm node on the alarm addon (task 38)', function () {
    this.timeout(30000);
    const addonTokenFile = lite.ADDON_TOKEN_FILE;
    let fake;
    let port;

    async function startFake(withAlarm) {
        removeFiles();
        fake = new FakeAlarm({
            token: TOKEN,
            interfaces: withAlarm ? ['HmIP-RF', 'Alarm'] : ['HmIP-RF'],
            devices: withAlarm
                ? {'HmIP-RF': HMIP_DEVICES, Alarm: [...areaDevice('haus'), ...areaDevice('garage')]}
                : {'HmIP-RF': HMIP_DEVICES},
            values: withAlarm
                ? {...areaValues('haus', DISARMED), ...areaValues('garage', {...DISARMED, STATE: 3})}
                : {},
            descriptions: {'Alarm.area-haus:1': AREA_DESCRIPTION, 'Alarm.area-garage:1': AREA_DESCRIPTION},
            meta: {
                revision: 3,
                objects: {
                    'HmIP-RF.ABC1': {name: 'Lamp'},
                    'Alarm.area-haus': {name: 'Haus'},
                    'Alarm.area-haus:1': {name: 'Haus'},
                    'Alarm.area-garage:1': {name: 'Garage'},
                },
                enums: {},
            },
        });
        fake.area('haus');
        fake.area('garage');
        port = new URL(await fake.start()).port;
    }

    before(async () => {
        await new Promise((resolve) => helper.startServer(resolve));
    });

    beforeEach(() => {
        lite.ADDON_TOKEN_FILE = path.join(os.tmpdir(), 'nrccu-no-such-token');
    });

    afterEach(async () => {
        lite.ADDON_TOKEN_FILE = addonTokenFile;
        await helper.unload();
        if (fake) {
            await fake.stop();
            fake = null;
        }

        removeFiles();
    });

    after(async () => {
        await new Promise((resolve) => helper.stopServer(resolve));
    });

    async function start() {
        await load([nodeConnection, nodeAlarm, nodeValue], flow(port), {nc: {metaToken: TOKEN}});
        const nc = helper.getNode('nc');
        nc.paramsetFile = PARAMSETS_SCRATCH;
        const al = watch('al');
        const ga = watch('ga');
        return {nc, al, ga, received: {al: collect('alh'), ga: collect('gah'), va: collect('vah')}};
    }

    function send(node, payload) {
        return new Promise((resolve) => {
            node.receive({payload});
            setTimeout(resolve, 100);
        });
    }

    it('the interface without a checkbox, the area list, the state at start, the value node on an area', async () => {
        await startFake(true);
        const {nc, al, received} = await start();
        (await until(() => nc.ifaceStatus.Alarm === true, 15000)).should.be.true();
        nc.alarmIface().should.equal('Alarm');
        nc.ifaceTypes.Alarm.addonIface.should.be.true();
        should(nc.logicIface).be.null();

        // the editor's picker: only the areas
        const areas = JSON.parse((await helper.request().get('/ccu?type=alarm&config=nc').expect(200)).text);
        areas.should.deepEqual({
            'area-garage': {name: 'Garage', iface: 'Alarm'},
            'area-haus': {name: 'Haus', iface: 'Alarm'},
        });

        // the state at start, once, folded
        (await until(() => received.al.length > 0, 10000)).should.be.true();
        await wait(200);
        received.al.length.should.equal(1);
        received.al[0].should.have.properties({
            topic: 'hm/status/alarm/Haus',
            payload: 'disarmed',
            state: 'DISARMED',
            ready: true,
            openSensors: 0,
            delay: 0,
            prealarm: false,
            cache: true,
            iface: 'Alarm',
        });
        received.al[0].alarm.should.deepEqual({active: false, kind: null, sensor: null});
        received.al[0].area.should.deepEqual({key: 'haus', address: 'area-haus', name: 'Haus'});
        (await until(() => lastText(al) === 'disarmed', 5000)).should.be.true();

        // "emit the state on start" off: the garage node is quiet, its status has the state
        received.ga.length.should.equal(0);
        (await until(() => lastText(helper.getNode('ga')) === 'armed_away', 5000)).should.be.true();

        // the value node reaches the area like any device: an event and a write
        fake.change('haus', {READY: false, OPEN_SENSORS: 1});
        (await until(() => received.al.length === 2, 5000)).should.be.true();
        received.al[1].should.have.properties({
            ready: false,
            openSensors: 1,
            cache: false,
            payloadPrevious: 'disarmed',
        });
        received.al[1].changed.should.deepEqual(['READY', 'OPEN_SENSORS']);
        (await until(() => lastText(al) === 'disarmed, not ready (1)', 5000)).should.be.true();

        // the area's description is fetched like any device's (the value node names the entry)
        (
            await until(
                () => Object.keys(nc.paramsetDescriptions).some((name) => name.endsWith('/ALARM_AREA/VALUES')),
                15000,
            )
        ).should.be.true();
        fake.change('haus', {STATE: 4, DELAY: 30});
        (await until(() => received.va.length === 1, 5000)).should.be.true();
        received.va[0].should.have.properties({iface: 'Alarm', channel: 'area-haus:1', datapoint: 'STATE', value: 4});
        received.va[0].valueEnum.should.equal('ENTRY_DELAY');
        (await until(() => received.al.length === 3, 5000)).should.be.true();
        received.al[2].should.have.properties({payload: 'pending', delay: 30});
        lastText(al).should.equal('pending 30 s');

        // a plain write meets the same rules: refused with the switch off, taken with it on
        await nc.setValue('Alarm', 'area-haus:1', 'ARM', 0).should.be.rejectedWith(/not allowed for this source/);
        fake.area('haus').allow = true;
        await nc.setValue('Alarm', 'area-haus:1', 'ARM', 1);
        setValueCalls(fake, 'ARM')
            .map((call) => call.params[2])
            .should.deepEqual([0, 1]);
        (await until(() => received.al.at(-1).payload === 'armed_home', 5000)).should.be.true();
    });

    it('with the switch off: arm, disarm, silence, acknowledge refused naming the switch; panic taken', async () => {
        await startFake(true);
        const {nc, al, received} = await start();
        (await until(() => received.al.length > 0 && nc.ifaceStatus.Alarm === true, 15000)).should.be.true();

        for (const command of ['arm_home', 'arm_away', 'disarm', 'silence', 'acknowledge']) {
            al.errors.length = 0;
            await send(al, command);
            (await until(() => al.errors.length === 1, 5000)).should.be.true(command);
            al.errors[0].should.startWith(command + ' refused');
            al.errors[0].should.containEql('"Scharf/Unscharf über lite-rpc erlauben"');
            al.errors[0].should.containEql('Bereiche → Haus → Scharf/Unscharf über lite-rpc erlauben');
            lastText(al).should.equal('refused: lite-rpc switch off');
        }

        setValueCalls(fake, 'ARM')
            .map((call) => call.params[2])
            .should.deepEqual([1, 2, 0]);
        setValueCalls(fake, 'SILENCE').length.should.equal(1);
        setValueCalls(fake, 'ACKNOWLEDGE').length.should.equal(1);
        received.al.length.should.equal(1);

        // panic: always
        al.errors.length = 0;
        await send(al, 'panic');
        setValueCalls(fake, 'PANIC')[0].params.should.deepEqual(['area-haus:1', 'PANIC', true]);
        (await until(() => received.al.length === 2, 5000)).should.be.true();
        await wait(150);
        received.al.length.should.equal(2);
        received.al[1].should.have.properties({payload: 'triggered', state: 'TRIGGERED', cache: false});
        received.al[1].alarm.should.deepEqual({active: true, kind: 'panic', sensor: 'panic (lite-rpc)'});
        received.al[1].changed.should.deepEqual(['STATE', 'ALARM', 'ALARM_KIND', 'ALARM_SENSOR']);
        al.errors.length.should.equal(0);
        (await until(() => lastText(al) === 'triggered: panic', 5000)).should.be.true();
    });

    it('with the switch on: each command its write, the state follows; not ready names the sensors', async () => {
        await startFake(true);
        const {nc, al, received} = await start();
        (await until(() => received.al.length > 0 && nc.ifaceStatus.Alarm === true, 15000)).should.be.true();
        fake.area('haus').allow = true;

        await send(al, 'arm_home');
        (await until(() => received.al.at(-1).payload === 'armed_home', 5000)).should.be.true();
        (await until(() => lastText(al) === 'armed_home', 5000)).should.be.true();

        await send(al, 'DISARM');
        (await until(() => received.al.at(-1).payload === 'disarmed', 5000)).should.be.true();
        received.al.at(-1).payloadPrevious.should.equal('armed_home');

        await send(al, 'alarm_arm_away');
        (await until(() => received.al.at(-1).payload === 'arming', 5000)).should.be.true();
        received.al.at(-1).delay.should.equal(30);
        fake.change('haus', {STATE: 3, DELAY: 0});
        (await until(() => received.al.at(-1).payload === 'armed_away', 5000)).should.be.true();

        // an alarm, silenced and acknowledged
        fake.change('haus', {STATE: 5, ALARM: true, ALARM_KIND: 1, ALARM_SENSOR: 'Haustür'});
        (await until(() => received.al.at(-1).payload === 'triggered', 5000)).should.be.true();
        received.al.at(-1).alarm.should.deepEqual({active: true, kind: 'intrusion', sensor: 'Haustür'});
        await send(al, 'silence');
        await send(al, 'disarm');
        (await until(() => received.al.at(-1).payload === 'disarmed', 5000)).should.be.true();
        fake.change('haus', {ALARM: true, ALARM_KIND: 1, ALARM_SENSOR: 'Haustür'});
        (await until(() => lastText(al) === 'disarmed, alarm: intrusion', 5000)).should.be.true();
        await send(al, 'ack');
        (await until(() => received.al.at(-1).alarm.active === false, 5000)).should.be.true();

        setValueCalls(fake, 'ARM')
            .map((call) => call.params[2])
            .should.deepEqual([1, 0, 2, 0]);
        setValueCalls(fake, 'SILENCE')[0].params.should.deepEqual(['area-haus:1', 'SILENCE', true]);
        setValueCalls(fake, 'ACKNOWLEDGE')[0].params.should.deepEqual(['area-haus:1', 'ACKNOWLEDGE', true]);
        al.errors.length.should.equal(0);

        // not ready: the sensors in the way
        fake.area('haus').blockers = ['Fenster Küche'];
        await send(al, 'arm_away');
        (await until(() => al.errors.length === 1, 5000)).should.be.true();
        al.errors[0].should.equal('arm_away refused: the alarm area "Haus" is not ready: Fenster Küche (open)');
        lastText(al).should.equal('not ready: Fenster Küche (open)');

        // the next state ends the refusal on the status
        fake.change('haus', {PREALARM: true});
        await wait(200);
        lastText(al).should.equal('not ready: Fenster Küche (open)');
        fake.change('haus', {STATE: 2});
        (await until(() => lastText(al) === 'armed_home, pre-alarm', 5000)).should.be.true();

        // an unknown command
        await send(al, 'arm_night');
        (await until(() => al.errors.length === 2, 5000)).should.be.true();
        al.errors[1].should.startWith('unknown command "arm_night"');
    });

    it('without the addon the node says so and a command is refused', async () => {
        await startFake(false);
        const {nc, al} = await start();
        (await until(() => nc.liteListed === true, 15000)).should.be.true();
        should(nc.alarmIface()).be.null();
        (await until(() => lastText(al) === 'alarm addon not installed', 5000)).should.be.true();
        await send(al, 'panic');
        (await until(() => al.errors.length === 1, 5000)).should.be.true();
        al.errors[0].should.equal('panic: the alarm area cannot be reached - alarm addon not installed');
        const areas = JSON.parse((await helper.request().get('/ccu?type=alarm&config=nc').expect(200)).text);
        areas.should.deepEqual({});
    });
});
