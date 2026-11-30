/*
 * task 38: an alarm area of openccu-lite's alarm addon as one node - its state and alarm out,
 * arm/disarm/silence/acknowledge/panic in. The area is a device of the addon's interface (see
 * lib/alarm.js); the node follows its value channel like a value node would, folds the datapoints
 * into one message and writes the commands with setValue.
 */

const path = require('path');

const statusHelper = require(path.join(__dirname, '/lib/status.js'));
const alarm = require(path.join(__dirname, '/lib/alarm.js'));

/** events of one change come in one multicall; they are folded into one message */
const FOLD_MS = 25;

module.exports = function (RED) {
    class CcuAlarm {
        constructor(config) {
            RED.nodes.createNode(this, config);

            this.config = config;
            this.ccu = RED.nodes.getNode(config.ccuConfig);
            this.iface = alarm.ALARM_IFACE;

            if (!this.ccu) {
                return;
            }

            this.area = alarm.parseArea(config.area);
            this.values = {};
            this.changed = new Set();
            this.foldCache = true;
            this.foldTimer = null;
            this.sent = false;
            this.lastPayload = undefined;
            this.refused = null;

            this.ccu.register(this);

            if (this.area) {
                this.idSubscription = this.ccu.subscribe({cache: true, channel: this.area.channel}, (message) =>
                    this.take(message),
                );
            }

            this.on('input', (message, send, done) => {
                this.command(message)
                    .then(() => done())
                    .catch((error) => done(error));
            });
            this.on('close', this._destructor);
        }

        /** the area's name on the system: the channel's, else the device's, else its key */
        areaName() {
            const names = this.ccu.channelNames || {};
            return names[this.area.channel] || names[this.area.device] || this.area.key;
        }

        /**
         * One datapoint of the area: kept, and put out with the others of the same change.
         * @param {object} message as the connection makes it
         */
        take(message) {
            if (!alarm.DATAPOINTS.includes(message.datapoint)) {
                return;
            }

            this.values[message.datapoint] = message.value;
            if (!message.cache) {
                this.foldCache = false;
                this.changed.add(message.datapoint);
            }

            if (message.datapoint === 'STATE' || message.datapoint === 'ALARM') {
                // a new state or alarm ends what a refused command said
                this.refused = null;
            }

            if (!this.foldTimer) {
                this.foldTimer = setTimeout(() => this.flush(), FOLD_MS);
            }
        }

        /** the folded change as one message */
        flush() {
            this.foldTimer = null;
            const cache = this.foldCache;
            const changed = [...this.changed];
            this.foldCache = true;
            this.changed = new Set();

            const state = alarm.areaState(this.values);
            this.showState();
            if (cache && (this.sent || !this.config.cache)) {
                return;
            }

            const message = {
                ...state,
                payloadPrevious: this.lastPayload,
                area: {key: this.area.key, address: this.area.device, name: this.areaName()},
                iface: this.ccu.alarmIface() || alarm.ALARM_IFACE,
                channel: this.area.channel,
                changed,
                cache,
                ts: Date.now(),
            };
            message.name = message.area.name;
            message.topic = this.ccu.topicReplace(this.config.topic, message);
            this.lastPayload = state.payload;
            this.sent = true;
            this.send(message);
        }

        /**
         * A command in msg.payload: written to the area, or refused with the reason.
         * @param {object} message
         * @returns {Promise<void>}
         */
        async command(message) {
            const command = alarm.parseCommand(message.payload);
            if (!command) {
                throw new Error(
                    'unknown command ' +
                        JSON.stringify(message.payload) +
                        ' - one of ' +
                        Object.keys(alarm.COMMANDS).join(', '),
                );
            }

            if (!this.area) {
                throw new Error('no alarm area chosen');
            }

            let source = this.ccu.alarmSource();
            if (source.waiting && typeof this.ccu.whenLogicKnown === 'function') {
                // the system's list of interfaces is read at connect; a command right after a deploy waits for it
                await this.ccu.whenLogicKnown();
                source = this.ccu.alarmSource();
            }

            if (source.error || source.waiting) {
                throw new Error(
                    command.command + ': the alarm area cannot be reached - ' + (source.error || 'not connected yet'),
                );
            }

            try {
                await this.ccu.methodCall(source.iface, 'setValue', [
                    this.area.channel,
                    command.datapoint,
                    command.value,
                ]);
            } catch (error) {
                const refused = alarm.refusal(error);
                const name = this.areaName();
                let text;
                switch (refused.reason) {
                    case 'switch':
                        this.refused = 'refused: lite-rpc switch off';
                        text = alarm.switchMessage(command.command, name);
                        break;
                    case 'not-ready':
                        this.refused = refused.text;
                        text = command.command + ' refused: the alarm area "' + name + '" is ' + refused.text;
                        break;
                    case 'armed':
                        this.refused = 'refused: armed at the other level';
                        text = command.command + ' refused: the alarm area "' + name + '" ' + refused.text;
                        break;
                    case 'unknown-area':
                        this.refused = 'area not found';
                        text = command.command + ': the alarm area ' + this.area.device + ' is not on the system';
                        break;
                    default:
                        this.refused = 'error';
                        text = command.command + ' failed for the alarm area "' + name + '": ' + refused.text;
                }

                this.showState();
                const failure = new Error(text);
                failure.reason = refused.reason;
                throw failure;
            }

            this.refused = null;
            this.showState();
        }

        /**
         * The status: why the area cannot be reached, a refusal, or the area's state.
         * @param {object} [data] what the connection pushed last
         */
        showState(data) {
            if (data) {
                this.lastData = data;
            }

            const source = this.ccu.alarmSource();
            if (source.iface) {
                this.iface = source.iface;
            }

            const set = (status) => {
                const key = JSON.stringify(status);
                if (this.currentStatus !== key) {
                    this.status(status);
                    this.currentStatus = key;
                }
            };

            if (source.error) {
                set({fill: 'red', shape: 'ring', text: source.error});
                return;
            }

            if (source.waiting) {
                set({fill: 'yellow', shape: 'ring', text: 'waiting'});
                return;
            }

            if (!this.area) {
                set({fill: 'red', shape: 'ring', text: 'no area chosen'});
                return;
            }

            const connected = this.lastData && this.lastData.ifaceStatus && this.lastData.ifaceStatus[this.iface];
            if (!connected) {
                this.currentStatus = null;
                statusHelper(this, this.lastData);
                this.currentStatus = 'iface';
                return;
            }

            if (this.refused) {
                set({fill: 'red', shape: 'ring', text: this.refused.slice(0, 60)});
                return;
            }

            const devices = this.ccu.metadata && this.ccu.metadata.devices && this.ccu.metadata.devices[this.iface];
            if (this.ccu.litePictured && devices && !devices[this.area.device]) {
                set({fill: 'red', shape: 'ring', text: 'area not found'});
                return;
            }

            const state = alarm.areaState(this.values);
            if (!state.payload) {
                set({fill: 'green', shape: 'ring', text: 'connected'});
                return;
            }

            let text = state.payload;
            let fill = 'green';
            let shape = 'dot';
            if (state.payload === 'disarmed') {
                shape = 'ring';
                if (state.ready === false) {
                    text += ', not ready' + (state.openSensors ? ' (' + state.openSensors + ')' : '');
                }
            } else if (state.payload === 'arming' || state.payload === 'pending') {
                fill = 'yellow';
                if (state.delay) {
                    text += ' ' + state.delay + ' s';
                }
            } else if (state.payload === 'triggered') {
                fill = 'red';
            }

            if (state.alarm.active && state.payload !== 'triggered') {
                fill = 'red';
                shape = 'ring';
                text += ', alarm' + (state.alarm.kind ? ': ' + state.alarm.kind : '');
            } else if (state.alarm.active && state.alarm.kind) {
                text += ': ' + state.alarm.kind;
            }

            if (state.prealarm) {
                fill = fill === 'red' ? fill : 'yellow';
                text += ', pre-alarm';
            }

            set({fill, shape, text});
        }

        setStatus(data) {
            this.showState(data);
        }

        _destructor(done) {
            clearTimeout(this.foldTimer);
            if (this.idSubscription) {
                this.ccu.unsubscribe(this.idSubscription);
            }

            done();
        }
    }

    RED.nodes.registerType('ccu-alarm', CcuAlarm);
};
