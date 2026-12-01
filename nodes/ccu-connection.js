const os = require('os');
const dns = require('dns');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const base62 = require('./lib/base62.js').toBase62;
const {castValue, castSysvar} = require('./lib/cast.js');
const {combinedParameterValue} = require('./lib/combined.js');
const {isPartyWrite, mergePartyValues, PARTY_DATAPOINTS} = require('./lib/party.js');
const {createMessage, savedValue, restoreMessage} = require('./lib/message.js');
const {topicReplace} = require('./lib/topic.js');
const {isLocalCcu} = require('./lib/localccu.js');
const {resolveTransport} = require('./lib/transport.js');
const {bestMatch} = require('./lib/similarity.js');
const nextport = require('./lib/nextport.js');
const hmDiscover = require('./lib/discover.js');
const {Rega} = require('homematic-rega'); // ES module - require(esm) needs Node >= 20.19 / >= 22.12
const metaProvider = require('./lib/metaprovider.js');
const {InitRetry, retryDelay, RETRY_INTERVAL} = require('./lib/initretry.js');
const lite = require('./lib/lite.js');
const logic = require('./lib/logic.js');
const alarm = require('./lib/alarm.js');
const {Pairings} = require('./lib/pairing.js');
const {
    writeJsonAtomic,
    writeJsonIfChanged,
    readText,
    lastWritten,
    contextStoreModule,
    DebouncedSave,
} = require('./lib/cachefile.js');
const {SubscriptionIndex, matches: filterMatches} = require('./lib/subscriptions.js');
const {deviceSummary: haDeviceSummary} = require('./lib/hadiscovery.js');
const xmlrpc = require('homematic-xmlrpc');
const binrpc = require('binrpc');

/** how long the XML-RPC callback server keeps an idle keep-alive connection open: longer than
 * hmipserver's HTTP client pool (1200 s), so the pool never reuses a connection this side closed */
const KEEP_ALIVE_TIMEOUT_MS = 1300 * 1000;

const pkg = require(path.join(__dirname, '..', 'package.json'));

// B-37: how long after our init the process's listDevices/newDevices still belong to it -
// hmipserver answers the init at once and calls listDevices and newDevices afterwards. Such a
// call later than this is the process calling on its own: it restarted and kept the subscription.
const INIT_GRACE_MS = 30000;

/**
 * check if an object is iterable
 * @link https://stackoverflow.com/a/37837872
 * @param obj
 * @returns {boolean}
 */
/* homematic-rega 2.x has a promise API; these adapters feed the existing
   callback-style call sites. execToCallback maps exec()'s {output, objects}
   to the old (err, output, objects) signature. */
function toCallback(promise, callback) {
    promise.then(
        (res) => callback(null, res),
        (err) => callback(err),
    );
}

function execToCallback(promise, callback) {
    promise.then(
        ({output, objects}) => callback(null, output, objects),
        (err) => callback(err),
    );
}

/**
 * task 16: the pseudo-interface that carries the metadata stream's state on openccu-lite in
 * ifaceTypes/ifaceStatus, where the ReGaHSS slot was borrowed before - the nodes' status logic
 * works on those tables, and the system has no ReGaHSS to report. Never an RPC interface: no
 * client, no init, not offered in the editors' interface lists (pseudo).
 */
const META_IFACE = 'Metadata';

/**
 * B-28: how often an inconclusive metadata api detection is repeated on the init retry's schedule
 * (task 17: every 3 s for 90 s, then every 15 s - 41 attempts reach the same 255 s the 1/2/4/8/15 s
 * steps covered in 20)
 */
const META_REDETECT_ATTEMPTS = 41;

/**
 * task 9: has a device description changed in a way that changes its paramsets?
 * (the paramset key is TYPE/FIRMWARE/VERSION of the device and the channel TYPE)
 * @param {object} known the cached description
 * @param {object} device the one the process reports
 * @returns {boolean}
 */
function deviceChanged(known, device) {
    return ['TYPE', 'VERSION', 'FIRMWARE', 'PARENT_TYPE'].some(
        (key) =>
            (known[key] === undefined ? '' : String(known[key])) !==
            (device[key] === undefined ? '' : String(device[key])),
    );
}

function isIterable(object) {
    return object != null && typeof object[Symbol.iterator] === 'function' && typeof object.forEach === 'function';
}

module.exports = function (RED) {
    RED.log.info('node-red-contrib-ccu version: ' + pkg.version);

    const ccu = {network: {listen: [], ports: []}};

    // the callback ports the connection nodes of this runtime listen on, port -> {node, protocol}:
    // a port that is taken names the config node holding it (two connection nodes with the same
    // port, e.g. after importing a flow that carried a copy of one)
    const callbackPorts = new Map();

    /**
     *
     * @param start
     * @returns {Promise<any>}
     */
    function findport(start) {
        return new Promise((resolve, reject) => {
            nextport(start, (port) => {
                if (port) {
                    ccu.network.ports.push(port);
                    resolve();
                } else {
                    reject();
                }
            });
        });
    }

    hmDiscover((res) => {
        ccu.network.discover = res;
    });

    const networkInterfaces = os.networkInterfaces();
    Object.keys(networkInterfaces).forEach((name) => {
        networkInterfaces[name].forEach((addr) => {
            if (addr.family === 'IPv4') {
                ccu.network.listen.push(addr.address);
            }
        });
    });
    ccu.network.listen.push('0.0.0.0');

    /**
     * task 9: the editor's channel pickers ask while the connection may still be
     * initialising - an empty answer then means "not yet", not "nothing". The
     * header lets the dialog show "loading" and ask again instead of emptying
     * the picker (and the configured channel with it).
     * @param {object} config the connection node
     * @param {string} [iface] the interface asked for, or every enabled one
     * @returns {boolean}
     */
    function deviceDataLoading(config, iface) {
        const ifaces = iface ? [iface] : Object.keys(config.ifaceTypes).filter((i) => config.ifaceTypes[i].enabled);
        const connecting = ifaces.some(
            (i) =>
                config.ifaceTypes[i] &&
                config.ifaceTypes[i].init &&
                config.ifaceTypes[i].enabled &&
                !config.ifaceStatus[i],
        );
        const fetching = Boolean(config.paramsetPending) || (config.paramsetQueue && config.paramsetQueue.length > 0);
        return connecting || fetching;
    }

    // task 9: "re-read device data" from the connection node's dialog
    RED.httpAdmin.post('/ccu/:id/reread', RED.auth.needsPermission('ccu.write'), (request, res) => {
        const config = RED.nodes.getNode(request.params.id);
        if (!config || typeof config.rereadDevices !== 'function') {
            res.status(404).send(JSON.stringify({error: 'connection not deployed'}));
            return;
        }

        config
            .rereadDevices()
            .then((summary) => res.status(200).send(JSON.stringify(summary)))
            .catch((error) => res.status(500).send(JSON.stringify({error: error.message})));
    });

    // pairing with an openccu-lite system from the connection node's dialog (lib/pairing.js) - for a
    // Node-RED elsewhere; on the system itself the connection configures itself and pairs nothing
    const pairings = new Pairings({
        load: lite.load,
        isLocal: (host) => isLocalCcu(host),
        appVersion: pkg.version,
        logger: {
            info: (message) => RED.log.info('ccu: ' + message),
            warn: (message) => RED.log.warn('ccu: ' + message),
        },
    });

    RED.httpAdmin.post('/ccu/pair', RED.auth.needsPermission('ccu.write'), (request, res) => {
        const {host, tls, port} = request.body;
        try {
            const id = pairings.start({host, tls: tls === true || tls === 'true', port});
            res.status(202).json({id});
        } catch (error) {
            res.status(error.status).json({error: error.code, message: error.message});
        }
    });

    RED.httpAdmin.get('/ccu/pair/:id', RED.auth.needsPermission('ccu.write'), (request, res) => {
        const view = pairings.get(request.params.id);
        if (view) {
            res.status(200).json(view);
        } else {
            res.status(404).json({error: 'not-found', message: 'No such pairing request (it ended or was withdrawn).'});
        }
    });

    RED.httpAdmin.delete('/ccu/pair/:id', RED.auth.needsPermission('ccu.write'), (request, res) => {
        pairings.cancel(request.params.id);
        res.status(204).end();
    });

    RED.httpAdmin.get('/ccu', RED.auth.needsPermission('ccu.read'), (request, res) => {
        if (request.query.config && request.query.config !== '_ADD_') {
            const config = RED.nodes.getNode(request.query.config);
            if (!config) {
                res.status(500).send(JSON.stringify({}));
                return;
            }

            const object = {};

            if (['channels', 'tree'].includes(request.query.type) && deviceDataLoading(config, request.query.iface)) {
                res.set('X-CCU-Loading', '1');
            }

            switch (request.query.type) {
                case 'ifaces': {
                    Object.keys(config.ifaceTypes).forEach((iface) => {
                        if (config.ifaceTypes[iface].pseudo) {
                            // task 16: the metadata stream is not an interface a node could address
                            return;
                        }

                        object[iface] = {
                            enabled: Boolean(config.ifaceTypes[iface].enabled),
                            connected: Boolean(config.ifaceStatus[iface]),
                            waiting: Boolean(config.ifaceWaiting && config.ifaceWaiting[iface]),
                        };
                    });
                    res.status(200).send(JSON.stringify(object));
                    break;
                }

                case 'channels': {
                    const devices = config.metadata.devices[request.query.iface];
                    if (devices) {
                        Object.keys(devices).forEach((addr) => {
                            if (addr.match(/:\d+$/)) {
                                const psKey = config.paramsetName(request.query.iface, devices[addr], 'VALUES');
                                if (config.paramsetDescriptions[psKey]) {
                                    object[addr] = {
                                        name: config.channelNames[addr],
                                        datapoints: Object.keys(config.paramsetDescriptions[psKey]),
                                        rxMode: devices[devices[addr].PARENT] && devices[devices[addr].PARENT].RX_MODE,
                                    };
                                }
                            }
                        });
                    }

                    res.status(200).send(JSON.stringify(object));
                    break;
                }

                case 'tree': {
                    const processChannels = (iface, devices, callback) => {
                        if (!devices) {
                            return;
                        }

                        Object.keys(devices).forEach((addr) => {
                            if (addr.match(/:\d+$/)) {
                                const psKey = config.paramsetName(iface, devices[addr], 'VALUES');
                                if (config.paramsetDescriptions[psKey]) {
                                    const devID = devices[addr].PARENT;
                                    const dps = [];
                                    const chName = config.channelNames[addr];

                                    Object.keys(config.paramsetDescriptions[psKey]).forEach((dp) => {
                                        dps.push({
                                            id: iface + '.' + addr + '.' + dp,
                                            iface,
                                            channel: chName ? addr + ' ' + chName : addr,
                                            label: dp,
                                            icon: 'fa fa-tag fa-fw',
                                            class: request.query.classDp,
                                        });
                                    });
                                    dps.sort((a, b) => a.label.localeCompare(b.label));
                                    const channel = {
                                        id: iface + '.' + addr,
                                        iface,
                                        label: chName ? chName + '  (' + addr + ')' : addr,
                                        children: dps,
                                        rooms: config.channelRooms[addr],
                                        functions: config.channelFunctions[addr],
                                        icon: 'fa fa-tags fa-fw',
                                        class: request.query.classCh,
                                    };
                                    callback(iface, devID, channel, addr);
                                }
                            }
                        });
                    };

                    if (request.query.iface) {
                        const devices = config.metadata.devices[request.query.iface];
                        processChannels(request.query.iface, devices, (iface, devID, channel, chID) => {
                            if (!channel.children || channel.children.length === 0) {
                                return;
                            }

                            if (!object[devID]) {
                                object[devID] = {
                                    id: iface + '.' + devID,
                                    name: config.channelNames[devID],
                                    label: config.channelNames[devID]
                                        ? config.channelNames[devID] + '  (' + devID + ')'
                                        : devID,
                                    type: devices[devID].TYPE,
                                    iface,
                                    icon: 'fa fa-archive fa-fw',
                                    channels: {},
                                    children: [],
                                };
                            }

                            object[devID].channels[chID] = channel;
                            object[devID].children.push(channel);
                        });
                    } else {
                        Object.keys(config.metadata.devices).forEach((iface) => {
                            const devices = config.metadata.devices[iface];
                            processChannels(iface, devices, (iface, devID, channel, chID) => {
                                if (!channel.children || channel.children.length === 0) {
                                    return;
                                }

                                object[chID] = channel;
                            });
                        });
                    }

                    res.status(200).send(JSON.stringify(object));
                    break;
                }

                case 'devices': {
                    // ccu-homeassistant editor: every device (not channel) of every, or the
                    // given, interface with its channels, their rooms and functions, and the
                    // units the Home Assistant discovery makes of them (task 33) - from the
                    // descriptions there are, none is fetched for this
                    const all = (config.metadata && config.metadata.devices) || {};
                    const summary = {
                        devices: all,
                        generic: request.query.generic !== 'false',
                        channelName: (address) => config.channelNames[address],
                        description: (iface, address) => {
                            const channel = all[iface] && all[iface][address];
                            const key = channel && config.paramsetName(iface, channel, 'VALUES');
                            return key ? config.paramsetDescriptions[key] : undefined;
                        },
                    };
                    const ifaces = request.query.iface ? [request.query.iface] : Object.keys(all);
                    ifaces.forEach((iface) => {
                        const devices = all[iface] || {};
                        Object.keys(devices).forEach((addr) => {
                            const device = devices[addr];
                            if (!device || device.PARENT) {
                                return;
                            }

                            object[addr] = {
                                name: config.channelNames[addr],
                                type: device.TYPE,
                                iface,
                                firmware: device.FIRMWARE,
                                channels: (device.CHILDREN || [])
                                    .filter((ch) => devices[ch])
                                    .map((ch) => ({
                                        address: ch,
                                        name: config.channelNames[ch],
                                        type: devices[ch].TYPE,
                                        rooms: (config.channelRooms && config.channelRooms[ch]) || [],
                                        functions: (config.channelFunctions && config.channelFunctions[ch]) || [],
                                    })),
                                units: haDeviceSummary(summary, iface, device),
                            };
                        });
                    });

                    res.status(200).send(JSON.stringify(object));
                    break;
                }

                case 'rooms':
                    res.status(200).send(
                        JSON.stringify({
                            rooms: config.rooms,
                        }),
                    );
                    break;

                case 'functions':
                    res.status(200).send(
                        JSON.stringify({
                            functions: config.functions,
                        }),
                    );
                    break;

                case 'sysvar':
                    res.status(200).send(JSON.stringify(config.sysvar));
                    break;

                case 'program':
                    res.status(200).send(JSON.stringify(config.program));
                    break;

                case 'alarm': {
                    // task 38: the alarm addon's areas - only devices of the type ALARM-AREA
                    const all = (config.metadata && config.metadata.devices) || {};
                    Object.keys(all).forEach((iface) => {
                        const devices = all[iface] || {};
                        Object.keys(devices).forEach((addr) => {
                            const device = devices[addr];
                            if (device && !device.PARENT && device.TYPE === alarm.AREA_TYPE) {
                                object[addr] = {
                                    name: config.channelNames[addr + ':1'] || config.channelNames[addr] || addr,
                                    iface,
                                };
                            }
                        });
                    });
                    res.status(200).send(JSON.stringify(object));
                    break;
                }

                case 'signal': {
                    const devices = config.metadata.devices[request.query.iface];
                    if (devices) {
                        Object.keys(devices).forEach((addr) => {
                            if (
                                [
                                    'SIGNAL_CHIME',
                                    'SIGNAL_LED',
                                    'ALARM_SWITCH_VIRTUAL_RECEIVER',
                                    'OPTICAL_SIGNAL_RECEIVER',
                                ].includes(devices[addr].TYPE)
                            ) {
                                object[addr] = {
                                    name: config.channelNames[addr],
                                    type: devices[addr].TYPE,
                                    deviceType: devices[addr].PARENT_TYPE,
                                };
                            }

                            if (
                                ['HmIP-MP3P', 'HmIP-BSL'].includes(devices[addr].PARENT_TYPE) &&
                                ['ACOUSTIC_SIGNAL_VIRTUAL_RECEIVER', 'DIMMER_VIRTUAL_RECEIVER'].includes(
                                    devices[addr].TYPE,
                                )
                            ) {
                                object[addr] = {
                                    name: config.channelNames[addr],
                                    type: devices[addr].TYPE,
                                    deviceType: devices[addr].PARENT_TYPE,
                                };
                            }
                        });
                    }

                    res.status(200).send(JSON.stringify(object));
                    break;
                }

                case 'display': {
                    const devices = config.metadata.devices[request.query.iface];
                    if (devices) {
                        Object.keys(devices).forEach((addr) => {
                            if (devices[addr].TYPE === 'ACOUSTIC_DISPLAY_RECEIVER') {
                                // the HmIP-WRCD's display and sound channel (#144)
                                object[addr] = {
                                    name: config.channelNames[addr],
                                    type: 'HmIP-WRCD',
                                };
                            } else if (
                                (addr.endsWith(':3') && String(devices[addr].PARENT_TYPE).match(/HM-Dis-EP-WM55/)) ||
                                ((addr.endsWith(':1') || addr.endsWith(':2')) &&
                                    String(devices[addr].PARENT_TYPE).match(/HM-Dis-WM55/))
                            ) {
                                object[addr] = {
                                    name: config.channelNames[addr],
                                    type: devices[addr].PARENT_TYPE,
                                };
                            }
                        });
                    }

                    res.status(200).send(JSON.stringify(object));
                    break;
                }

                default:
                    res.status(200).send(
                        JSON.stringify({
                            channelNames: config.channelNames,
                            metadata: config.metadata,
                            paramsetDescriptions: config.paramsetDescriptions,
                            rooms: config.rooms,
                            functions: config.functions,
                            sysvar: config.sysvar,
                            program: config.program,
                            channelRooms: config.channelRooms,
                            channelFunctions: config.channelFunctions,
                            enabledIfaces: config.enabledIfaces,
                        }),
                    );
            }
        } else {
            ccu.network.ports = [];
            const start = 2040 + Math.floor(Math.random() * 50);
            findport(start)
                .then(() => findport(ccu.network.ports[0] + 1))
                .then(() => {
                    res.status(200).send(JSON.stringify(ccu.network));
                });
        }
    });

    /**
     *
     * @returns {number}
     */
    function now() {
        return new Date().getTime();
    }

    /**
     *
     * @param host
     * @returns {Promise<any>}
     */
    function resolveHost(host) {
        function unifyLoopback(addr) {
            if (addr.startsWith('127.')) {
                return '127.0.0.1';
            }

            return addr;
        }

        return new Promise((resolve) => {
            if (
                /^([01]?\d?\d|2[0-4]\d|25[0-5])\\.([01]?\d?\d|2[0-4]\d|25[0-5])\\.([01]?\d?\d|2[0-4]\d|25[0-5])\\.([01]?\d?\d|2[0-4]\d|25[0-5])$/g.test(
                    host,
                )
            ) {
                resolve(unifyLoopback(host));
            } else if (
                /^([\dA-Fa-f]{1,4})((?::[\dA-Fa-f]{1,4}))*::([\dA-Fa-f]{1,4})((?::[\dA-Fa-f]{1,4}))*|([\dA-Fa-f]{1,4})((?::[\dA-Fa-f]{1,4})){7}$/g.test(
                    host,
                )
            ) {
                resolve(host);
            } else {
                dns.lookup(host, (err, addr) => {
                    if (err) {
                        resolve(host);
                    } else {
                        resolve(unifyLoopback(addr));
                    }
                });
            }
        });
    }

    class CcuConnectionNode {
        /**
         *
         * @param config
         */
        constructor(config) {
            RED.nodes.createNode(this, config);

            // B-31: the CCU password and the openccu-lite token come from Node-RED's
            // credentials. A flow written by an older version still carries them as
            // plain properties: use them once and move them into the credentials, so
            // the next deploy drops them from flows.json.
            const secrets = this.migrateSecrets(config);
            config = {...config, password: secrets.password, metaToken: secrets.metaToken};

            this.logger.debug('ccu-connection', config.host);

            this.checkDuplicateConfig(config);

            // B-4: this used to grep /etc/lighttpd/conf.d/proxy.conf for the
            // direct port. That file is a bare include on current firmware, so
            // the check never matched and every local install went through the
            // proxy. Ask the kernel for a listener instead.
            this.isLocal = isLocalCcu(config.host);
            if (this.isLocal) {
                this.logger.info('local connection on ccu >= v3.41 detected');
            }

            // task 5 (#27): TLS and credentials belong to the CCU's web server, which
            // fronts the interface processes for the LAN; a local connection reaches
            // them directly and uses neither, BIN-RPC has neither (lib/transport.js)
            const transport = resolveTransport({
                isLocal: this.isLocal,
                tls: config.tls,
                authentication: config.authentication,
                inSecure: config.inSecure,
                bcrfBinRpc: config.bcrfBinRpc,
            });
            transport.notes.forEach((note) => this.logger[note.level](note.message));
            const {tls, auth, inSecure} = transport;
            const user = auth ? config.username : undefined;
            const pass = auth ? config.password : undefined;

            this.ifaceTypes = {
                // task 15: a port set in the dialog wins over the default of the transport (a CCU
                // behind port forwarding, hm-simulator on a free port); blank is the default
                ReGaHSS: {
                    conf: 'rega',
                    rpc: this.isLocal ? binrpc : xmlrpc,
                    port: this.isLocal ? 31999 : 1999,
                    protocol: this.isLocal ? 'binrpc' : 'http',
                    init: false,
                    ping: false,
                },
                'BidCos-RF': {
                    conf: 'bcrf',
                    rpc: this.isLocal || transport.bcrfBinRpc ? binrpc : xmlrpc,
                    port: Number(config.bcrfPort) || (this.isLocal ? 32001 : tls ? 42001 : 2001),
                    protocol: this.isLocal || transport.bcrfBinRpc ? 'binrpc' : 'http',
                    auth,
                    user,
                    pass,
                    tls,
                    inSecure,
                    init: true,
                    ping: true,
                },
                'BidCos-Wired': {
                    conf: 'bcwi',
                    rpc: this.isLocal ? binrpc : xmlrpc,
                    port: Number(config.bcwiPort) || (this.isLocal ? 32000 : tls ? 42000 : 2000),
                    protocol: this.isLocal ? 'binrpc' : 'http',
                    auth,
                    user,
                    pass,
                    tls,
                    inSecure,
                    init: true,
                    ping: true,
                },
                'HmIP-RF': {
                    conf: 'iprf',
                    rpc: xmlrpc,
                    port: Number(config.iprfPort) || (this.isLocal ? 32010 : tls ? 42010 : 2010),
                    protocol: 'http',
                    auth,
                    user,
                    pass,
                    tls,
                    inSecure,
                    init: true,
                    ping: true, // Todo https://github.com/eq-3/occu/issues/42 - should be fixed, but isn't
                    pingTimeout: 600, // Overwrites ccu-connection config
                    // B-29: hmipserver forgets its clients when it restarts and does not tell them;
                    // a ping every 30 s without an event, and init again when no PONG comes within 10 s
                    pingInterval: 30,
                    pongTimeout: 10,
                },
                VirtualDevices: {
                    conf: 'virt',
                    rpc: xmlrpc,
                    port: Number(config.virtPort) || (this.isLocal ? 39292 : tls ? 49292 : 9292),
                    path: 'groups',
                    protocol: 'http',
                    auth,
                    user,
                    pass,
                    tls,
                    inSecure,
                    init: true,
                    ping: false, // Todo ?
                },
                CUxD: {
                    conf: 'cuxd',
                    rpc: binrpc,
                    port: Number(config.cuxdPort) || 8701,
                    protocol: 'binrpc',
                    init: true,
                    ping: true,
                },
                'CCU-Jack': {
                    conf: 'jack',
                    rpc: xmlrpc,
                    port: Number(config.jackPort) || (tls ? 2122 : 2121),
                    path: 'RPC3',
                    protocol: 'http',
                    auth,
                    user,
                    pass,
                    tls,
                    inSecure,
                    init: true,
                    ping: false,
                },
            };

            this.name = config.name;
            this.host = config.host;
            this.users = {};

            this.globalContext = this.context().global;
            this.contextStore = config.contextStore;
            if (contextStoreModule(RED.settings, this.contextStore) === 'localfilesystem') {
                // the values object goes into the global context once and changes in place: a
                // file store writes the whole global context, these values with it, whenever
                // anything else in it is set
                this.logger.warn(
                    'context store "' +
                        this.contextStore +
                        '" keeps the global context in a file: every change of the global context rewrites it with all values of this connection - a memory store writes nothing to disk',
                );
            }

            if (ccu.network.listen.includes(config.rpcServerHost)) {
                this.rpcServerHost = config.rpcServerHost;
            } else {
                this.rpcServerHost = bestMatch(config.rpcServerHost, ccu.network.listen);
                this.logger.error(
                    'Local address ' +
                        config.rpcServerHost +
                        ' not available. Using ' +
                        this.rpcServerHost +
                        ' instead.',
                );
            }

            this.rpcInitAddress = config.rpcInitAddress || this.rpcServerHost;
            this.rpcBinPort = Number.parseInt(config.rpcBinPort, 10);
            this.rpcXmlPort = Number.parseInt(config.rpcXmlPort, 10);
            this.rpcPingTimeout = Number.parseInt(config.rpcPingTimeout, 10) || 60;
            // #44: opt out of the periodic ping/timeout supervision. Off means
            // no pings and no timeout-triggered re-init for this connection -
            // reconnecting after a CCU restart is then up to the CCU.
            this.rpcPingEnabled = config.rpcPing === undefined ? true : Boolean(config.rpcPing);
            this.rpcPingTimer = {};
            // B-29: the liveness ping per interface, and when an event (PONG included) last arrived
            this.liveness = {};
            this.lastRealEvent = {};
            this.ifaceStatus = {};
            // task 11: interfaces whose init failed and is retried (InitRetry per iface),
            // and which of them are waiting for an unreachable process; task 17: when this
            // node started, for the retry's "connected … after the start" line
            this.initRetry = {};
            this.startedAt = Date.now();
            this.ifaceWaiting = {};
            // B-37: per interface {inFlight, at, reinit} of our own init, and how long after it the
            // process's listDevices/newDevices still answer it (see keptSubscription())
            this.initState = {};
            this.initGrace = INIT_GRACE_MS;
            this.closing = false;
            this.serverError = {};
            this.queueTimeout = Number.parseInt(config.queueTimeout, 10) || 5000;
            this.queuePause = Number.parseInt(config.queuePause, 10) || 0;

            this.methodCallQueue = {};

            this.regaEnabled = config.regaEnabled;
            this.regaPollEnabled = config.regaPoll;
            // B-17 openccu-lite: the metadata api sits behind the box's
            // lighttpd, i.e. on the plain http(s) port. The field exists for
            // reverse proxies and tests, it is empty in every normal install.
            this.tlsEnabled = tls;
            this.inSecure = inSecure;
            this.metaPort = Number.parseInt(config.metaPort, 10) || (tls ? 443 : 80);
            this.metaToken = config.metaToken || metaProvider.readLocalToken();
            // the system's certificate as pinned at pairing (the dialog fills it): the metadata
            // api and lite-rpc accept exactly that one, whatever "ignore invalid certificates" says
            this.fingerprint256 = tls ? String((this.credentials && this.credentials.fingerprint256) || '').trim() : '';
            // task 14: the way to the interfaces on openccu-lite - `auto` (the default) goes through
            // the system's lite-rpc where the system is openccu-lite and a credential allows it,
            // `openccu-lite` insists on it, `ccu` keeps the direct connection with callbacks there
            // too. The credential for lite-rpc: the node's token, else the addon's own (RedMatic's,
            // minted by the system); the local token reads names only and is no credential here.
            this.connectionType = ['ccu', 'openccu-lite'].includes(config.connectionType)
                ? config.connectionType
                : 'auto';
            this.liteToken = config.metaToken || lite.readAddonToken();
            // the enabled interfaces, for startMeta()'s choice of one client for names and interfaces
            this.liteConfig = config;
            this.lite = null;
            this.liteIfaces = [];
            // B-48: the interfaces lite-rpc carried when onGone closed it, for resumeLite()
            this.liteResume = null;
            // B-44: the scopes the system lists for the lite-rpc credential (undefined: not known)
            // and, per interface, why it cannot be reached (the nodes show it)
            this.liteScopes = undefined;
            this.ifaceError = {};
            // task 32: Logic (lite-addon-logic), the interface of the system variables and programs on
            // openccu-lite - its name once lite-rpc listed it, whether the list was read, the objects by
            // their value channel, and the writes waiting for the first picture
            this.logicIface = null;
            this.liteListed = false;
            this.logicObjects = {};
            this.logicWaiters = [];
            // B-52: the state store's picture was taken - Logic objects announced after it are read
            this.litePictured = false;
            this.metaMode = false;
            this.meta = null;
            // #167: minutes between re-reads of channel names, rooms and
            // functions. 0 switches it off.
            this.regaMetaInterval =
                config.regaMetaInterval === undefined ? 15 : Number.parseInt(config.regaMetaInterval, 10) || 0;
            this.regaInterval = Number.parseInt(config.regaInterval, 10);
            // #184: the internal system variables (homematic-rega >= 2.1.0 lists them, marked), off by default
            this.regaInternal = Boolean(config.regaInternal);
            // the values cache file is written at stop, and while running at most every this many
            // minutes (after the start's read of all values, a resync, a prune); 0 = only at stop.
            // A write is the whole file - megabytes on a big system, on the SD card.
            this.valuesSaveInterval =
                config.valuesSaveInterval === undefined || config.valuesSaveInterval === ''
                    ? 60
                    : Math.max(0, Number.parseInt(config.valuesSaveInterval, 10) || 0);
            this.valuesSaveTimer = null;
            this.hadTimeout = new Set();

            this.enabledIfaces = [];

            this.clients = {};
            this.servers = {};

            this.paramsetQueue = [];
            // B-36: iface/address/paramset whose description the interface refused
            // with a fault (-2 Invalid device for an address it does not know) - not
            // asked again in this run, so a stale cache entry costs one call, not one
            // per lookup
            this.paramsetFailed = new Set();
            this.valuesPruneTimer = null;
            this.valuesPruneDelay = 5000;
            this.paramsQueue = [];

            this.paramsetFile = path.join(RED.settings.userDir || path.join(__dirname, '..'), 'paramsets.json');
            // task 28: the descriptions in memory are those of the device types present (and
            // whatever was fetched); the file on disk keeps them all. Fetched since the last
            // save, merged into the file by saveParamsets():
            this.paramsetNew = {};
            // names the file does not have, so a miss does not parse it again
            this.paramsetFileMissing = new Set();
            this.paramsetFilePass = null;
            this.paramsetDescriptions = {};

            // task 27: the datapoint subscriptions, indexed by their exact key - memory grows with
            // the subscriptions, not with datapoints x subscriptions as the per-datapoint
            // whitelists/blacklists did
            this.subscriptions = new SubscriptionIndex();

            this.sysvarCallbacks = {};
            this.idSysvarCallback = 0;

            this.programCallbacks = {};
            this.idProgramCallback = 0;

            this.channelNames = {};
            this.regaIdChannel = {};
            this.regaChannels = [];
            this.channelRooms = {};
            this.channelFunctions = {};

            this.groups = {};

            this.sysvar = {};
            this.program = {};
            this.setVariableQueue = {};
            this.setVariableQueueTimeout = {};

            this.values = {};
            this.params = {MASTER: {}};
            this.links = {};

            this.workingTimeout = {};

            this.setValueThrottle = 500;
            this.setValueTimers = {};
            this.setValueCache = {};
            // B-19: the value this connection last wrote to a datapoint, so the queued
            // write's dedupe can tell the echo of its own write from another source
            this.lastWrite = {};
            this.setValueQueue = [];

            this.lastEvent = {};
            this.rxCounters = {};
            this.txCounters = {};

            this.metadataFile = path.join(
                RED.settings.userDir || path.join(__dirname, '..'),
                'ccu_' + this.host + '.json',
            );
            this.regadataFile = path.join(
                RED.settings.userDir || path.join(__dirname, '..'),
                'ccu_rega_' + this.host + '.json',
            );
            this.valuesFile = path.join(
                RED.settings.userDir || path.join(__dirname, '..'),
                'ccu_values_' + this.host + '.json',
            );
            // task 14: written once, when a connection of type `auto` first went through lite-rpc -
            // the one-time move is said in the log once, not at every start
            this.liteMarkerFile = path.join(
                RED.settings.userDir || path.join(__dirname, '..'),
                'ccu_lite_' + this.host + '.json',
            );
            // task 24: the device lists of all interfaces arrive within a second at start -
            // one write of the metadata file for the burst, flushed at close
            this.metadataSave = new DebouncedSave(() => this.writeMetadata(), 1000);

            this.loadMetadata();
            // after the metadata: the descriptions of the device table's types are what is loaded
            this.loadParamsets();
            this.loadRegadata();
            this.loadValues();
            this.pruneCaches();

            this.setContext();

            this.rega = new Rega({
                host: this.host,
                port: Number(config.regaPort) || (this.isLocal ? 8183 : tls ? 48181 : 8181),
                tls,
                insecure: inSecure,
                username: user,
                password: pass,
            });

            this.enabledIfaces = [];
            Object.keys(this.ifaceTypes).forEach((iface) => {
                const enabled = config[this.ifaceTypes[iface].conf + 'Enabled'];
                if (enabled) {
                    this.enabledIfaces.push(iface);
                    this.ifaceStatus[iface] = null;
                }
            });

            // B-17: ask the box once whether it speaks the openccu-lite metadata api. It does not
            // on a CCU/RaspberryMatic/OpenCCU, where everything below runs exactly as before.
            // B-46: asked whatever the ReGaHSS checkbox says - on openccu-lite there is no ReGaHSS
            // the checkbox could switch, the names come from the metadata api and the interfaces
            // through lite-rpc; only the ReGa path (names, sysvars, programs) stays behind it.
            this.lastMetaProbe = now();
            this.detectMetaOutcome()
                .then((outcome) => {
                    if (outcome.info) {
                        return this.startMeta(outcome.info);
                    }

                    // B-28: a timeout or a refused connection decides nothing -
                    // the ReGa path starts, and the detection is repeated
                    this.scheduleMetaRedetect(outcome);
                    if (!config.regaEnabled) {
                        return;
                    }

                    this.lastRegaDataRefresh = now();
                    return this.getRegaData().then(() => {
                        this.regaPoll();
                    });
                })
                .catch((error) => {
                    this.logger.error('name sync ' + error.message);
                })
                .then(() => {
                    this.initIfaces(config);
                });

            this.stats(true);

            this.on('close', this.destructor);
        }

        /**
         * B-31: the password and the token, from the credentials or - once - from the
         * plain properties of a flow written before 4.5.0.
         * @param {object} config the node's configuration as deployed
         * @returns {{password: string, metaToken: string}}
         */
        migrateSecrets(config) {
            const credentials = this.credentials || {};
            const result = {
                password: credentials.password || config.password || '',
                metaToken: credentials.metaToken || config.metaToken || '',
            };
            const plain = ['password', 'metaToken'].filter((key) => config[key] && !credentials[key]);
            if (plain.length > 0) {
                const moved = {...credentials};
                plain.forEach((key) => {
                    moved[key] = config[key];
                });
                if (typeof RED.nodes.addCredentials === 'function') {
                    RED.nodes.addCredentials(this.id, moved);
                    this.warn(
                        'the ' +
                            plain.join(' and ') +
                            ' of this connection came from the flow in plain text - moved into the credentials, the next deploy removes ' +
                            (plain.length > 1 ? 'them' : 'it') +
                            ' from flows.json',
                    );
                } else {
                    this.warn('the ' + plain.join(' and ') + ' of this connection is stored in the flow in plain text');
                }
            }

            return result;
        }

        get logger() {
            return {
                trace: (...args) => {
                    this.trace(args.join(' ').slice(0, 300));
                },
                debug: (...args) => {
                    this.debug(args.join(' ').slice(0, 300));
                },
                info: (...args) => {
                    this.log(args.join(' ').slice(0, 300));
                },
                warn: (...args) => {
                    this.warn(args.join(' ').slice(0, 300));
                },
                error: (...args) => {
                    this.error(args.join(' ').slice(0, 300));
                },
            };
        }

        /**
         *
         * @param config
         */
        checkDuplicateConfig(config) {
            resolveHost(config.host).then((myAddr) => {
                RED.nodes.eachNode((n) => {
                    if (n.type === this.type && n.id !== this.id) {
                        resolveHost(n.host).then((addr) => {
                            if (myAddr === addr) {
                                this.logger.error(
                                    'ccu-connection node ' +
                                        n.name +
                                        ' (' +
                                        n.id +
                                        ') is configured to connect to the same ccu. this leads to problems - only one ccu-connection node per ccu should exist!',
                                );
                            }
                        });
                    }
                });
            });
        }

        /**
         *
         */
        setContext() {
            if (this.contextStore) {
                this.globalContext.set(
                    'ccu-' + this.host.replace(/\./g, '_'),
                    {
                        values: this.values,
                        sysvar: this.sysvar,
                        program: this.program,
                    },
                    this.contextStore,
                );
            }
        }

        /**
         *
         * @param node
         */
        register(node) {
            this.users[node.id] = node;
        }

        /**
         *
         * @param node
         * @param done
         * @returns {*}
         */
        deregister(node, done) {
            delete this.users[node.id];
            if (typeof done === 'function') {
                done();
            }
        }

        /**
         *
         * @param enable
         */
        stats(enable) {
            if (!enable) {
                clearInterval(this.statsInterval);
                return;
            }

            if (RED.settings.logging) {
                const [firstLogger] = Object.keys(RED.settings.logging);
                if (
                    RED.settings.logging[firstLogger] &&
                    RED.settings.logging[firstLogger].level !== 'debug' &&
                    RED.settings.logging[firstLogger].level !== 'trace'
                ) {
                    return;
                }
            }

            this.statsInterval = setInterval(() => {
                this.logger.debug(
                    'stats rpc rx: ' + JSON.stringify(this.rxCounters) + ' tx: ' + JSON.stringify(this.txCounters),
                );
                this.logger.debug('stats rpc subscribers ' + this.subscriptions.size);
                this.logger.debug(
                    'stats rega subscribers ' +
                        (Object.keys(this.programCallbacks).length + Object.keys(this.sysvarCallbacks).length),
                );
            }, 60000);
        }

        /**
         *
         * @param iface
         * @param connected
         */
        setIfaceStatus(iface, connected, waiting = false) {
            if (!iface || !this.ifaceTypes[iface]) {
                // B-32: never a status line for something that is not an interface of ours
                return;
            }

            waiting = Boolean(waiting) && !connected;
            if (connected && this.ifaceError[iface] && !this.serverError[iface]) {
                delete this.ifaceError[iface];
                this.ifaceStatus[iface] = null; // the nodes drop the error text
            }

            const waitingChanged = Boolean(this.ifaceWaiting[iface]) !== waiting;
            if (this.ifaceStatus[iface] !== connected || waitingChanged) {
                if (this.ifaceStatus[iface] !== connected) {
                    if (this.ifaceTypes[iface].pseudo) {
                        // task 16: the stream of the system's metadata api, not an interface process
                        this.logger.info(iface, 'stream', connected ? 'connected' : 'disconnected');
                    } else if (iface === 'ReGaHSS') {
                        this.logger.info('Interface', iface, connected ? 'connected' : 'disconnected');
                    } else if (waiting) {
                        // task 11: the retry logs the one warn line, this stays quiet
                        this.logger.debug('Interface', iface, 'waiting');
                    } else {
                        this.logger.info(
                            'Interface',
                            iface,
                            connected
                                ? this.lite && this.lite.has(iface)
                                    ? 'lite-rpc connected'
                                    : this.ifaceTypes[iface].protocol +
                                      ' port ' +
                                      this.ifaceTypes[iface].port +
                                      ' connected'
                                : 'disconnected',
                        );
                    }
                }

                this.ifaceStatus[iface] = !this.serverError[iface] && connected;
                if (waiting) {
                    this.ifaceWaiting[iface] = true;
                } else {
                    delete this.ifaceWaiting[iface];
                }

                this.pushStatus();
            }
        }

        /**
         * task 11: the init retry of an interface, created on its first failure.
         * @param iface
         * @returns {InitRetry}
         */
        getInitRetry(iface) {
            if (!this.initRetry[iface]) {
                this.initRetry[iface] = new InitRetry({
                    iface,
                    logger: this.logger,
                    startedAt: this.startedAt,
                    attempt: () => this.rpcInit(iface, {retry: true}),
                    onState: (state) => {
                        if (state === 'connected') {
                            this.setIfaceStatus(iface, true);
                        } else {
                            this.hadTimeout.add(iface);
                            this.setIfaceStatus(iface, false, state === 'waiting');
                        }
                    },
                });
            }

            return this.initRetry[iface];
        }

        /** the interface tables as they are now, to every node of this connection */
        pushStatus() {
            Object.keys(this.users).forEach((id) => {
                if (typeof this.users[id].setStatus === 'function') {
                    this.users[id].setStatus({
                        ifaceStatus: this.ifaceStatus,
                        ifaceWaiting: this.ifaceWaiting,
                        ifaceError: this.ifaceError,
                    });
                }
            });
        }

        /**
         * An init succeeded (the first one, a retry, or a re-init after a ping timeout).
         * @param iface
         */
        rpcInitSucceeded(iface) {
            if (this.initRetry[iface]) {
                this.initRetry[iface].succeeded();
            } else {
                this.setIfaceStatus(iface, true);
            }

            this.retryMissingNow(iface);
        }

        /**
         * task 17: an interface appeared - every other one whose init retry is waiting on its timer
         * is tried at once (rfd and hmipserver come up close together on a booting system).
         * @param {string} iface the one that appeared
         */
        retryMissingNow(iface) {
            Object.keys(this.initRetry).forEach((other) => {
                if (other !== iface) {
                    this.initRetry[other].poke();
                }
            });
        }

        /**
         * An init failed: retry it with backoff, whether or not the interface has
         * cached devices or a ping (task 11).
         * @param iface
         * @param error
         */
        rpcInitFailed(iface, error) {
            if (this.closing || !this.ifaceTypes[iface] || !this.ifaceTypes[iface].enabled) {
                return;
            }

            this.getInitRetry(iface).failed(error);
        }

        /** stop every scheduled init retry (close, redeploy) */
        stopInitRetries() {
            Object.keys(this.initRetry).forEach((iface) => {
                this.initRetry[iface].stop();
            });
            this.initRetry = {};
        }

        /**
         *
         * @returns {Promise<any>}
         */
        saveMetadata() {
            // task 24: a burst (every interface's device list at start) is one write and one line
            this.metadataSave.request();
            return Promise.resolve();
        }

        /** writes the metadata file now (the debounce's write, and the flush at close) */
        writeMetadata() {
            this.writeCache(this.metadataFile, 'metadata', this.metadata);
        }

        /**
         * task 24: one of the cache files, written atomically; a failure is logged, never thrown
         * (the caches are a convenience, the connection works without them)
         * @param {string} file
         * @param {string} what for the log line
         * @param {*} data
         */
        writeCache(file, what, data) {
            try {
                if (writeJsonIfChanged(file, data)) {
                    this.logger.info(what + ' saved to', file);
                } else {
                    this.logger.debug(what + ' unchanged, not written');
                }
            } catch (error) {
                this.logger.error(what + ' not saved to ' + file + ': ' + error.message);
            }
        }

        /**
         *
         * @returns {Promise<any>}
         */
        saveRegadata() {
            this.writeCache(this.regadataFile, 'regadata', {
                channelNames: this.channelNames,
                regaIdChannel: this.regaIdChannel,
                regaChannels: this.regaChannels,
                channelRooms: this.channelRooms,
                channelFunctions: this.channelFunctions,
                rooms: this.rooms,
                functions: this.functions,
                groups: this.groups,
                // no system variables and programs: they are not read back at start (see
                // loadRegadata), and their values and timestamps made the file differ at every
                // write, so it was rewritten although nothing it is read for had changed
            });
            return Promise.resolve();
        }

        /**
         * task 36: the values cache file now - per datapoint only what the restore needs
         * (savedValue), the rest is the metadata's
         */
        writeValues() {
            const values = {};
            for (const datapointName of Object.keys(this.values)) {
                values[datapointName] = savedValue(this.values[datapointName]);
            }

            this.writeCache(this.valuesFile, 'values', {format: 2, values});
        }

        /**
         * The values cache file. At stop and after a prune (`now`: datapoints of deleted devices
         * must leave the file) it is written at once; otherwise at most every `valuesSaveInterval`
         * minutes, counted from the file's last write (the one at the previous stop too), so a
         * redeploy or a restart does not write it twice - the values in it are the cache for the
         * next start, the live ones come from the interfaces.
         * @param {boolean} [now] write at once
         * @returns {Promise<any>}
         */
        saveValues(now) {
            clearTimeout(this.valuesSaveTimer);
            this.valuesSaveTimer = null;
            if (now) {
                this.writeValues();
                return Promise.resolve();
            }

            if (!this.valuesSaveInterval) {
                return Promise.resolve();
            }

            const due = lastWritten(this.valuesFile) + this.valuesSaveInterval * 60000 - Date.now();
            if (due <= 0) {
                this.writeValues();
            } else {
                this.valuesSaveTimer = setTimeout(() => this.saveValues(), Math.min(due, 2147483647));
                if (typeof this.valuesSaveTimer.unref === 'function') {
                    this.valuesSaveTimer.unref();
                }
            }

            return Promise.resolve();
        }

        /**
         *
         * @returns {Promise<any>}
         */
        loadMetadata() {
            return new Promise((resolve) => {
                try {
                    this.metadata = JSON.parse(readText(this.metadataFile));
                    this.logger.info('metadata loaded from', this.metadataFile);
                    resolve();
                } catch {
                    this.logger.info('no cached metadata yet, starting empty');
                    this.metadata = {
                        devices: {},
                        types: {},
                    };
                    resolve();
                }
            });
        }

        /**
         *
         * @returns {Promise<any>}
         */
        loadRegadata() {
            return new Promise((resolve) => {
                try {
                    const regadata = JSON.parse(readText(this.regadataFile));
                    this.logger.info('regadata loaded from', this.regadataFile);
                    this.channelNames = regadata.channelNames;
                    this.regaIdChannel = regadata.regaIdChannel;
                    this.regaChannels = regadata.regaChannels;
                    this.channelRooms = regadata.channelRooms;
                    this.channelFunctions = regadata.channelFunctions;
                    this.groups = regadata.groups;
                    // written since 4.4.0 - the editor's room/function pickers
                    // were empty until the first successful sync before that
                    if (Array.isArray(regadata.rooms)) {
                        this.rooms = regadata.rooms;
                    }

                    if (Array.isArray(regadata.functions)) {
                        this.functions = regadata.functions;
                    }

                    /* system variables and programs are polled anew and no longer saved in the file
                    this.sysvar = regadata.sysvar;
                    Object.keys(this.sysvar).forEach(s => {
                        this.sysvar[s].fromFile = true;
                    });
                    this.program = regadata.program;
                    Object.keys(this.program).forEach(s => {
                        this.program[s].fromFile = true;
                    });
                    */
                    resolve();
                } catch (error) {
                    if (error.code === 'ENOENT') {
                        this.logger.info('no cached regadata yet (first start)');
                    } else {
                        this.logger.error('error loading regadata ' + error.message);
                    }

                    resolve();
                }
            });
        }

        /**
         *
         * @returns {Promise<any>}
         */
        loadValues() {
            return new Promise((resolve) => {
                try {
                    const {values} = JSON.parse(fs.readFileSync(this.valuesFile));
                    this.logger.info('values loaded from', this.valuesFile);

                    // task 36: the file keeps a value and its timestamps; the message around it
                    // (names, types, rooms, functions) is built from the device table, the names
                    // and the descriptions loaded before. An entry of the old format (the whole
                    // message) is read too, the next write is the short one.
                    for (const datapointName in values) {
                        const message = restoreMessage(this, datapointName, values[datapointName]);
                        if (message) {
                            this.values[datapointName] = message;
                        }
                    }

                    resolve();
                } catch (error) {
                    if (error.code === 'ENOENT') {
                        this.logger.info('no cached values yet (first start)');
                    } else {
                        this.logger.error('error loading values ' + error.message);
                    }

                    resolve();
                }
            });
        }

        /**
         * Merges the descriptions fetched since the last save into the file on disk. The file
         * holds every description ever known (the vendored ones and the fetched ones, in the
         * format other consumers and the editor read); the memory holds only the present types,
         * so the file is read, merged and written back atomically (task 28). Descriptions the
         * file holds as they are already are no reason to write it.
         * @returns {Promise<any>}
         */
        saveParamsets() {
            return new Promise((resolve) => {
                const names = Object.keys(this.paramsetNew);
                if (names.length === 0) {
                    resolve();
                    return;
                }

                try {
                    const all = this.readParamsetFile() || {};
                    const changed = names.filter(
                        (name) => JSON.stringify(all[name]) !== JSON.stringify(this.paramsetNew[name]),
                    );
                    for (const name of changed) {
                        all[name] = this.paramsetNew[name];
                    }

                    this.paramsetNew = {};
                    if (changed.length === 0) {
                        this.logger.debug('paramsets: the fetched descriptions are in the file already');
                        resolve();
                        return;
                    }

                    writeJsonAtomic(this.paramsetFile, all, '  ');
                    this.logger.info(
                        'paramsets saved to',
                        this.paramsetFile,
                        changed.length,
                        'new,',
                        Object.keys(all).length,
                        'total',
                    );
                } catch (error) {
                    this.logger.error('error saving paramsets ' + error.message);
                }

                resolve();
            });
        }

        /**
         * Parses the paramsets file - the userDir's, or the shipped one while the userDir has none
         * yet. The userDir's is written the first time a description the shipped file lacks is
         * saved (the whole set, in the same format); a copy of 14 MB at the first start, before,
         * was a write for nothing on a system whose devices the shipped file knows.
         * @returns {object|null} every description the file holds, or null when there is none
         */
        readParamsetFile() {
            const file = fs.existsSync(this.paramsetFile)
                ? this.paramsetFile
                : path.join(__dirname, '..', 'paramsets.json');
            try {
                return JSON.parse(fs.readFileSync(file));
            } catch (error) {
                if (error.code === 'ENOENT') {
                    this.logger.info('paramsets new empty');
                } else {
                    this.logger.error('error loading paramsets ' + error.message);
                }

                return null;
            }
        }

        /**
         * The paramset names the device table needs: every PARAMSETS entry of every device and
         * channel of every interface.
         * @returns {Set<string>}
         */
        neededParamsetNames() {
            const names = new Set();
            const tables = (this.metadata && this.metadata.devices) || {};
            for (const iface of Object.keys(tables)) {
                for (const address of Object.keys(tables[iface])) {
                    const device = tables[iface][address];
                    if (device && Array.isArray(device.PARAMSETS)) {
                        for (const paramset of device.PARAMSETS) {
                            const name = this.paramsetName(iface, device, paramset);
                            if (name) {
                                names.add(name);
                            }
                        }
                    }
                }
            }

            return names;
        }

        /**
         * Takes the descriptions the device table needs (and `extra`) from the file into memory;
         * one parse of the file per call. A name the file does not have is remembered, so the
         * queue asks the interface for it without another parse.
         * @param {Iterable<string>} [extra] further names
         * @returns {number} how many descriptions came in
         */
        paramsetsFromFile(extra) {
            const needed = this.neededParamsetNames();
            for (const name of extra || []) {
                needed.add(name);
            }

            const all = this.readParamsetFile();
            let loaded = 0;
            for (const name of needed) {
                if (this.paramsetDescriptions[name]) {
                    continue;
                }

                if (all && all[name]) {
                    this.paramsetDescriptions[name] = all[name];
                    this.paramsetFileMissing.delete(name);
                    loaded += 1;
                } else {
                    this.paramsetFileMissing.add(name);
                }
            }

            this.logger.info(
                'paramsets loaded from',
                this.paramsetFile,
                loaded,
                'of',
                all ? Object.keys(all).length : 0,
                '(' + Object.keys(this.paramsetDescriptions).length + ' in memory for the device types present)',
            );
            if (loaded > 0) {
                this.refreshLogicShapesSoon();
            }

            return loaded;
        }

        /**
         * One file pass on the next turn of the event loop, however often it is asked for until then.
         */
        paramsetFilePassSoon() {
            if (this.paramsetFilePass) {
                return;
            }

            this.paramsetFilePass = setImmediate(() => {
                this.paramsetFilePass = null;
                try {
                    this.paramsetsFromFile();
                } catch (error) {
                    this.logger.error('error loading paramsets ' + error.message);
                }
            });
        }

        /**
         * At start: the descriptions of the cached device table's types from the file. An obsolete
         * `ccu_paramsets_v2.json` (the format of 2019) still lying in the userDir is removed.
         * @returns {Promise<any>}
         */
        loadParamsets() {
            return new Promise((resolve) => {
                const obsolete = path.join(path.dirname(this.paramsetFile), 'ccu_paramsets_v2.json');
                try {
                    if (fs.existsSync(obsolete)) {
                        fs.unlinkSync(obsolete);
                        this.logger.info('removed the obsolete', obsolete);
                    }
                } catch (error) {
                    this.logger.warn('could not remove ' + obsolete + ': ' + error.message);
                }

                try {
                    this.paramsetsFromFile();
                } catch (error) {
                    this.logger.error('error loading paramsets ' + error.message);
                }

                resolve();
            });
        }

        /**
         *
         * @param done
         */
        destructor(done) {
            this.logger.debug('ccu-connection destructor');
            this.closing = true;
            this.stopInitRetries();
            this.stopLite();
            this.stats(false);

            this.logger.debug('clear regaPollTimeout');
            this.cancelRegaPoll = true;
            clearTimeout(this.regaPollTimeout);
            clearTimeout(this.metaRedetectTimeout);
            this.metaRedetectTimeout = null;

            if (this.meta) {
                this.logger.debug('stop metadata event stream');
                this.meta.stop();
                this.meta = null;
            }

            Object.keys(this.rpcPingTimer).forEach((iface) => {
                this.logger.debug('clear rpcPingTimer', iface);
                clearTimeout(this.rpcPingTimer[iface]);
            });
            Object.keys(this.liveness).forEach((iface) => this.stopLiveness(iface));
            clearTimeout(this.valuesPruneTimer);
            clearTimeout(this.getParamsetTimeout);
            clearImmediate(this.paramsetFilePass);
            this.paramsetFilePass = null;

            this.metadataSave.flush();
            this.saveRegadata();
            this.saveValues(true);
            // descriptions fetched since the last save (a stop in the middle of the queue)
            this.saveParamsets();

            this.rpcClose()
                .then(() => {
                    this.logger.info('rpc close done');
                    done();
                })
                .catch((error) => {
                    this.logger.warn(error);
                    done();
                });

            this.setContext();
        }

        /**
         *
         * @param data
         * @param key
         * @param val
         * @returns {*}
         */
        getEntry(data, key, value) {
            if (!data) {
                return {};
            }

            for (const element of data) {
                if (element[key] === value) {
                    return element;
                }
            }
        }

        /**
         *
         * @returns {Promise<any>}
         */
        getGroupsData() {
            return new Promise((resolve) => {
                this.logger.debug('virtualdevices get groups');
                execToCallback(
                    this.rega.exec(`
                    var stdoutGroups;
                    var stderrGroups;
                    system.Exec("cat /etc/config/groups.gson", &stdoutGroups, &stderrGroups);
                `),
                    (err, stdout, objects) => {
                        if (!err && objects && objects.stderrGroups === 'null') {
                            try {
                                const {groups} = JSON.parse(objects.stdoutGroups);
                                groups.forEach((group) => {
                                    this.groups[group.id] = group;
                                });
                            } catch {}
                        }

                        resolve();
                    },
                );
            });
        }

        /**
         *
         * @returns {Promise<any | never>}
         */
        getRegaData() {
            return this.getRegaChannels()
                .then(() => this.getRegaRooms())
                .then(() => this.getRegaFunctions())
                .then(() => this.getRegaValues())
                .then(() => this.getGroupsData())
                .catch((error) => {
                    this.logger.error(error);
                    this.recheckMeta();
                });
        }

        /**
         * B-17: is this box an openccu-lite? `GET /api/meta/v1/version` needs
         * no credential and answers only there - a CCU replies 404 or HTML.
         * Never rejects; an unreachable box is simply "no".
         * @returns {Promise<object|null>}
         */
        detectMeta() {
            return this.detectMetaOutcome().then((outcome) => outcome.info);
        }

        /**
         * B-28: the detection with its outcome - `info` for an openccu-lite,
         * `inconclusive` when nothing was decided (timeout, refused connection,
         * the web server up but the api behind it not yet).
         * @returns {Promise<{info: object|null, inconclusive: boolean, reason?: string}>}
         */
        detectMetaOutcome() {
            return metaProvider.detectOutcome({
                host: this.host,
                port: this.metaPort,
                tls: Boolean(this.tlsEnabled),
                insecure: Boolean(this.inSecure),
                fingerprint256: this.fingerprint256,
                logger: this.logger,
            });
        }

        /**
         * B-28: an inconclusive detection (the box busy or still starting) used
         * to leave the connection in ReGa mode for good - the only re-detection
         * ran from rare error paths, at most every five minutes. Ask again on the
         * init retry's schedule (every 3 s for 90 s, then every 15 s - task 17), up
         * to META_REDETECT_ATTEMPTS times; after that the five-minute rule of
         * recheckMeta() applies.
         * @param {{inconclusive: boolean, reason?: string}} outcome
         */
        scheduleMetaRedetect(outcome) {
            if (!outcome || !outcome.inconclusive || this.metaMode || this.cancelRegaPoll) {
                this.metaRedetectAttempt = 0;
                return;
            }

            this.metaRedetectAttempt = (this.metaRedetectAttempt || 0) + 1;
            if (this.metaRedetectAttempt > META_REDETECT_ATTEMPTS) {
                this.logger.info(
                    'meta api detection still inconclusive (' +
                        outcome.reason +
                        ') after ' +
                        META_REDETECT_ATTEMPTS +
                        ' attempts - staying with the ' +
                        (this.regaEnabled ? 'ReGaHSS, detecting again every five minutes' : 'CCU way'),
                );
                this.metaRedetectAttempt = 0;
                return;
            }

            const delay = retryDelay((this.metaRedetectAttempt - 1) * RETRY_INTERVAL);
            const line =
                'meta api detection inconclusive (' +
                outcome.reason +
                ') - ' +
                (this.regaEnabled ? 'names come from the ReGaHSS' : 'the interfaces are reached the CCU way') +
                ' until the system answers, detecting again in ' +
                delay / 1000 +
                ' s';
            if (this.metaRedetectAttempt === 1) {
                this.logger.info(line);
            } else {
                this.logger.debug(line);
            }

            clearTimeout(this.metaRedetectTimeout);
            this.metaRedetectTimeout = setTimeout(() => this.redetectMeta(), delay);
        }

        /** B-28: one scheduled re-detection. */
        redetectMeta() {
            this.metaRedetectTimeout = null;
            if (this.metaMode || this.cancelRegaPoll) {
                return;
            }

            this.lastMetaProbe = now();
            this.detectMetaOutcome().then((outcome) => {
                if (this.metaMode || this.cancelRegaPoll) {
                    return;
                }

                if (outcome.info) {
                    this.logger.info('meta api detected after ' + (this.metaRedetectAttempt + 1) + ' attempts');
                    this.metaRedetectAttempt = 0;
                    return this.startMeta(outcome.info);
                }

                if (outcome.inconclusive) {
                    this.scheduleMetaRedetect(outcome);
                    return;
                }

                this.metaRedetectAttempt = 0;
                this.logger.info(
                    'not an openccu-lite (' +
                        outcome.reason +
                        ') - ' +
                        (this.regaEnabled
                            ? 'names, rooms and functions come from the ReGaHSS'
                            : 'the interfaces are reached the CCU way'),
                );
            });
        }

        /**
         * Take names, rooms and functions from the openccu-lite metadata api
         * instead of from the ReGaHSS. Resolves as soon as the first snapshot
         * has been applied (or after 5 s, so a missing credential does not hold
         * up the interfaces).
         * @param {object} info the /version document
         * @returns {Promise<any>}
         */
        startMeta(info) {
            this.metaMode = true;
            this.lastMetaProbe = now();
            clearTimeout(this.regaPollTimeout);
            if (this.clients.ReGaHSS) {
                // the box became an openccu-lite while Node-RED was running
                // (recheckMeta): no ReGaHSS to talk to any more (B-27)
                this.logger.info('rpc client ReGaHSS closed: openccu-lite has no ReGaHSS');
                this.closeClient('ReGaHSS');
            }

            // task 16: the metadata stream's state is the Metadata pseudo-interface's, not the
            // ReGaHSS slot's - the system has none, and "Interface ReGaHSS connected" misled
            this.ifaceTypes[META_IFACE] = {
                conf: 'meta',
                pseudo: true,
                init: false,
                ping: false,
                protocol: this.tlsEnabled ? 'https' : 'http',
                port: this.metaPort,
                enabled: true,
            };
            delete this.ifaceStatus.ReGaHSS;
            delete this.ifaceWaiting.ReGaHSS;
            this.ifaceStatus[META_IFACE] = null;
            // task 25: the system has no ReGaHSS - the "Interfaces:" line and the counters leave it out
            this.enabledIfaces = this.enabledIfaces.filter((iface) => iface !== 'ReGaHSS');

            this.logger.info(
                'openccu-lite detected (' +
                    (info.implementation || 'meta api') +
                    ', api version ' +
                    info.version +
                    ') - names, rooms and functions come from its metadata api',
            );
            this.logger.info(
                'this system has no ReGaHSS: system variables and programs come from the Logic addon through lite-rpc where it is installed, HM-Script is not available (the script node stays idle)',
            );
            if (!this.regaEnabled) {
                // B-46: the checkbox has nothing to switch here - the names are the metadata api's
                this.logger.debug('the ReGaHSS checkbox is off - it has no effect on openccu-lite');
            }

            if (info.version > 1) {
                this.logger.warn(
                    'the system speaks metadata api version ' +
                        info.version +
                        ', this version of node-red-contrib-ccu implements version 1',
                );
            }

            if (!this.metaToken) {
                this.logger.warn(
                    'no metadata api token: create one on the system (Users page) and enter it in the connection node, or run on the system where ' +
                        metaProvider.LOCAL_TOKEN_FILE +
                        ' is readable. Without it the nodes work with addresses only.',
                );
            }

            return this.checkLiteScopes()
                .then(() => this.startMetaProvider())
                .then(() => this.resumeLite());
        }

        /**
         * B-48: openccu-lite detected again after onGone closed lite-rpc - the interfaces it
         * carried go through it again, without a deploy. A no-op at the first detection.
         */
        resumeLite() {
            const ifaces = this.liteResume;
            this.liteResume = null;
            if (!ifaces || ifaces.length === 0 || this.closing || this.lite) {
                return;
            }

            this.logger.info('openccu-lite detected again: lite-rpc starts again for ' + ifaces.join(', '));
            this.startLite(ifaces);
        }

        /**
         * B-44: what the lite-rpc credential may do, asked once before the interfaces are moved
         * there - a token made for the names alone (meta:read, enough for the CCU way up to 4.6)
         * cannot follow them to lite-rpc, and liteInterfaces() keeps them on the direct path then.
         * @returns {Promise<void>}
         */
        checkLiteScopes() {
            if (
                this.connectionType === 'ccu' ||
                !this.liteToken ||
                !lite.LITE_INTERFACES.some((iface) => this.liteConfig[this.ifaceTypes[iface].conf + 'Enabled'])
            ) {
                return Promise.resolve();
            }

            return lite
                .tokenScopes({
                    url: (this.tlsEnabled ? 'https' : 'http') + '://' + this.host + ':' + this.metaPort,
                    token: this.liteToken,
                    insecure: Boolean(this.inSecure),
                    fingerprint256: this.fingerprint256,
                })
                .then((scopes) => {
                    this.liteScopes = scopes;
                    if (scopes) {
                        this.logger.debug('openccu-lite: the lite-rpc credential holds ' + scopes.join(', '));
                    }
                });
        }

        /**
         * The names from the system's metadata api (startMeta's second half).
         * @returns {Promise<void>}
         */
        startMetaProvider() {
            // one client for names and interfaces where the lite-rpc credential reads the names too
            // (the connection node's own token, as pairing makes it); a names-only client of its own
            // where they differ (RedMatic: the system's local token for the names, the addon token
            // for lite-rpc) or where the interfaces go another way
            const shared =
                Boolean(this.metaToken) &&
                this.metaToken === this.liteToken &&
                this.liteInterfaces(this.liteConfig, true).length > 0;
            return new Promise((resolve) => {
                const done = setTimeout(resolve, shared ? 0 : 5000);
                this.meta = new metaProvider.MetaProvider({
                    host: this.host,
                    port: this.metaPort,
                    tls: Boolean(this.tlsEnabled),
                    insecure: Boolean(this.inSecure),
                    fingerprint256: this.fingerprint256,
                    token: this.metaToken,
                    shared,
                    logger: this.logger,
                    onNames: (names) => {
                        this.applyMetaNames(names);
                        clearTimeout(done);
                        resolve();
                    },
                    onStatus: (connected) => {
                        this.setIfaceStatus(META_IFACE, connected);
                    },
                    onGone: () => {
                        this.metaMode = false;
                        this.meta = null;
                        this.lastMetaProbe = 0;
                        if (this.lite) {
                            // task 14: lite-rpc went with the system's answer; the CCU way needs a deploy.
                            // B-48: the provider calls this only for a system that answers as something
                            // else (never for one that does not answer); should it be openccu-lite again
                            // at the next detection, lite-rpc starts again with the same interfaces
                            this.liteResume = this.liteIfaces.slice();
                            this.stopLite();
                            this.liteIfaces.forEach((iface) => this.setIfaceStatus(iface, false));
                            this.logger.warn(
                                'lite-rpc closed: the system no longer answers as openccu-lite - deploy again to reach the interfaces the CCU way (lite-rpc starts again by itself if the system answers as openccu-lite again)',
                            );
                        }

                        // task 16: the ReGaHSS slot is the interface again
                        delete this.ifaceTypes[META_IFACE];
                        delete this.ifaceStatus[META_IFACE];
                        if (this.ifaceTypes.ReGaHSS.enabled) {
                            this.ifaceStatus.ReGaHSS = null;
                            if (!this.enabledIfaces.includes('ReGaHSS')) {
                                this.enabledIfaces.unshift('ReGaHSS');
                            }
                        }

                        this.pushStatus();
                        this.logger.warn('this system no longer answers as openccu-lite - detecting again');
                        this.detectMetaOutcome().then((outcome) => {
                            if (outcome.info) {
                                return this.startMeta(outcome.info);
                            }

                            // B-28: an unreachable box is not a CCU yet - keep asking
                            this.scheduleMetaRedetect(outcome);

                            if (!this.regaEnabled) {
                                // B-46: the ReGaHSS is switched off in the connection node
                                return;
                            }

                            if (this.ifaceTypes.ReGaHSS.enabled && !this.clients.ReGaHSS) {
                                this.createClient('ReGaHSS').then(() => this.setIfaceStatus('ReGaHSS', true));
                            }

                            return this.getRegaData().then(() => this.regaPoll());
                        });
                    },
                });
                this.meta.start();
            });
        }

        /**
         * The metadata api's answer, in the shape the rest of the code expects
         * from the ReGa: names by address, rooms and functions as arrays of
         * names. Called for the snapshot and again for every change event.
         * @param {object} names
         */
        applyMetaNames(names) {
            this.channelNames = names.channelNames;
            this.channelRooms = names.channelRooms;
            this.channelFunctions = names.channelFunctions;
            this.rooms = names.rooms;
            this.functions = names.functions;
            this.logger.debug(
                'meta revision ' +
                    names.revision +
                    ': ' +
                    Object.keys(names.channelNames).length +
                    ' names, ' +
                    names.rooms.length +
                    ' rooms, ' +
                    names.functions.length +
                    ' functions',
            );
            this.saveRegadata();
            this.relabelLogic();
        }

        /**
         * The ReGa did not answer. Maybe this box became an openccu-lite (a
         * restored backup, a firmware swap) - probe again, at most every five
         * minutes, so a box that changes underneath a running Node-RED is
         * picked up without a redeploy.
         */
        recheckMeta() {
            if (this.metaMode || this.cancelRegaPoll || this.metaRecheckPending || this.metaRedetectTimeout) {
                return;
            }

            if (now() - (this.lastMetaProbe || 0) < 300000) {
                return;
            }

            this.lastMetaProbe = now();
            this.metaRecheckPending = true;
            this.detectMeta()
                .then((info) => {
                    this.metaRecheckPending = false;
                    if (info && !this.metaMode) {
                        return this.startMeta(info);
                    }
                })
                .catch(() => {
                    this.metaRecheckPending = false;
                });
        }

        /**
         * The error a ReGa-only feature answers with on openccu-lite. The
         * nodes stay in the palette and in the flow, every message gets this.
         * @param {string} feature
         * @returns {Error}
         */
        regaMissingError(feature) {
            return new Error(feature + ' are not available on this system (openccu-lite has no ReGaHSS)');
        }

        /**
         *
         * @returns {Promise<any>}
         */
        getRegaValues() {
            return new Promise((resolve, reject) => {
                this.logger.info('rega getValues');
                toCallback(this.rega.getValues(), (err, res) => {
                    if (err) {
                        reject(new Error('rega getValues ' + err.message));
                    } else {
                        res.forEach((dp) => {
                            // dp.ts is epoch ms since homematic-rega 2.x (0 = never)
                            const ts = dp.ts;
                            const [iface, channel, datapoint] = dp.name.split('.');
                            if (this.enabledIfaces.includes(iface) && datapoint) {
                                if (
                                    ['RSSI_DEVICE', 'RSSI_PEER'].includes(datapoint) &&
                                    typeof dp.value === 'number' &&
                                    dp.value > 127
                                ) {
                                    // the ReGa reports the unsigned byte; without
                                    // the guard an already-signed value or the 0
                                    // for "never received" became -318 / -256 (#183)
                                    dp.value -= 256;
                                }

                                const message = this.createMessage(iface, channel, datapoint, dp.value, {
                                    cache: true,
                                    change: false,
                                    working: false,
                                    uncertain: dp.ts === 0,
                                    ts,
                                    lc: ts,
                                });
                                this.values[message.datapointName] = message;
                                if (!datapoint.startsWith('PRESS_')) {
                                    this.callCallbacks(message);
                                }
                            }
                        });
                        this.cachedValuesReceived = true;
                        this.saveValues();
                        // B-36: ReGa keeps the datapoints of a deleted device
                        this.scheduleValuesPrune();
                        resolve();
                    }
                });
            });
        }

        /**
         *
         * @returns {Promise<any>}
         */
        getRegaChannels() {
            return new Promise((resolve, reject) => {
                this.logger.debug('rega getChannels');
                toCallback(this.rega.getChannels(), (err, res) => {
                    if (err) {
                        reject(new Error('rega getChannels ' + err.message));
                    } else {
                        if (res.length > 0) {
                            this.regaChannels = [];
                            this.regaIdChannel = {};
                            this.channelNames = {};
                        }

                        res.forEach((ch) => {
                            this.regaChannels.push(ch);
                            this.regaIdChannel[ch.id] = ch.address;
                            this.channelNames[ch.address] = ch.name;
                        });
                        resolve();
                    }
                });
            });
        }

        /**
         *
         * @returns {Promise<any>}
         */
        getRegaRooms() {
            return new Promise((resolve, reject) => {
                this.logger.debug('rega getRooms');
                toCallback(this.rega.getRooms(), (err, res) => {
                    if (err) {
                        reject(new Error('rega getRooms ' + err.message));
                    } else {
                        this.rooms = [];
                        if (res.length > 0) {
                            this.channelRooms = {};
                        }

                        res.forEach((room) => {
                            this.rooms.push(room.name);
                            room.channels.forEach((chId) => {
                                const regaChannel = this.getEntry(this.regaChannels, 'id', chId);
                                const address = regaChannel && regaChannel.address;
                                if (address) {
                                    if (this.channelRooms[address]) {
                                        this.channelRooms[address].push(room.name);
                                    } else {
                                        this.channelRooms[address] = [room.name];
                                    }
                                }
                            });
                        });
                        resolve();
                    }
                });
            });
        }

        /**
         *
         * @returns {Promise<any>}
         */
        getRegaFunctions() {
            return new Promise((resolve, reject) => {
                this.logger.debug('rega getFunctions');
                toCallback(this.rega.getFunctions(), (err, res) => {
                    if (err) {
                        reject(new Error('rega getFunctions ' + err.message));
                    } else {
                        this.functions = [];
                        if (res.length > 0) {
                            this.channelFunctions = {};
                        }

                        res.forEach((func) => {
                            this.functions.push(func.name);
                            func.channels.forEach((chId) => {
                                const regaChannel = this.getEntry(this.regaChannels, 'id', chId);
                                const address = regaChannel && regaChannel.address;
                                if (address) {
                                    if (this.channelFunctions[address]) {
                                        this.channelFunctions[address].push(func.name);
                                    } else {
                                        this.channelFunctions[address] = [func.name];
                                    }
                                }
                            });
                        });
                        resolve();
                    }
                });
            });
        }

        /**
         * Set ReGaHSS program active/inactive
         * @param {string} name
         * @param {boolean} active
         * @returns {Promise}
         */
        programActive(name, active) {
            if (this.metaMode) {
                return this.logicProgramCall(name, 'ACTIVE', Boolean(active));
            }

            return new Promise((resolve, reject) => {
                const program = this.program[name];
                if (program) {
                    const script = `dom.GetObject(${program.id}).Active(${active});`;
                    this.logger.debug('rega programActive', name, script);
                    execToCallback(this.rega.exec(script + '\n'), (err) => {
                        if (err) {
                            reject(err);
                        } else {
                            Object.assign(program, {
                                active,
                            });
                            resolve(program);
                        }
                    });
                } else {
                    reject(new Error('programActive ' + name + ' not found'));
                }
            });
        }

        /**
         * Execute ReGaHSS program
         * @param {string} name
         * @returns {Promise}
         */
        programExecute(name) {
            if (this.metaMode) {
                return this.logicProgramCall(name, 'RUN_THEN', true);
            }

            return new Promise((resolve, reject) => {
                const program = this.program[name];
                if (program) {
                    const d = new Date();
                    const script = `dom.GetObject(${program.id}).ProgramExecute();`;
                    this.logger.debug('rega programExecute', name, script);
                    execToCallback(
                        this.rega.exec(
                            script + `\nvar lastExecTime = dom.GetObject(${program.id}).ProgramLastExecuteTime();\n`,
                        ),
                        (err, res, objects) => {
                            if (err) {
                                reject(err);
                            } else {
                                program.ts = new Date(
                                    objects.lastExecTime + ' UTC+' + d.getTimezoneOffset() / -60,
                                ).getTime();
                                resolve(program);
                            }
                        },
                    );
                } else {
                    reject(new Error('programExecute ' + name + ' not found'));
                }
            });
        }

        /**
         * Set a ReGaHSS variable
         * @param {string} name
         * @param {string|number|boolean} value
         * @returns {Promise}
         */
        setVariable(name, value) {
            if (this.metaMode) {
                return this.setLogicVariable(name, value);
            }

            return new Promise((resolve, reject) => {
                if (!this.hasRegaVariables) {
                    this.logger.debug('variables not yet known. defer setVariable ' + name);
                    clearTimeout(this.setVariableQueueTimeout[name]);
                    this.setVariableQueue[name] = value;
                    this.setVariableQueueTimeout[name] = setTimeout(() => {
                        this.logger.error('setVariable failed. variables still not known after timeout');
                        delete this.setVariableQueue[name];
                    }, 30000);
                    return;
                }

                const sysvar = this.sysvar[name];
                delete this.setVariableQueue[name];
                if (sysvar) {
                    value = castSysvar(value, sysvar);

                    const script = `dom.GetObject(${sysvar.id}).State(${value});`;
                    this.logger.debug('setVariable', name, script);
                    execToCallback(this.rega.exec(script + '\n'), (err) => {
                        if (err) {
                            reject(err);
                        } else {
                            if (!this.regaPollPending) {
                                this.regaPoll();
                            }

                            resolve(sysvar);
                        }
                    });
                } else {
                    reject(new Error('setVariable ' + name + ' unknown'));
                }
            });
        }

        /**
         * Poll ReGaHSS variables and programs
         */
        regaPoll() {
            //this.logger.trace('regaPoll');
            if (this.metaMode) {
                // nothing to poll: no variables, no programs, and names arrive
                // over the metadata api's event stream
                return;
            }

            if (this.regaPollPending) {
                // #166: writing several variables at once used to lose all but
                // the first immediate re-poll, so their new values only showed
                // up at the next scheduled one (30 s by default). Remember the
                // request and run exactly one more poll afterwards.
                this.logger.debug('rega poll already pending, will repeat');
                this.regaPollAgain = true;
            } else {
                this.regaPollPending = true;
                clearTimeout(this.regaPollTimeout);
                this.getRegaVariables()
                    .catch((error) => {
                        this.logger.error('getRegaVariables', error);
                        // B-28: the poll is what fails on a box without ReGaHSS
                        this.recheckMeta();
                    })
                    .then(() => this.getRegaPrograms())
                    .catch((error) => {
                        this.logger.error('getRegaPrograms', error);
                        this.recheckMeta();
                    })
                    .finally(() => {
                        if (this.regaInterval && this.regaPollEnabled && !this.cancelRegaPoll) {
                            //this.logger.trace('rega next poll in', this.regaInterval, 'seconds');
                            this.regaPollTimeout = setTimeout(() => {
                                this.regaPoll();
                            }, this.regaInterval * 1000);
                        }

                        if (!this.firstRegaPollDone) {
                            this.saveRegadata();
                        }

                        this.firstRegaPollDone = true;
                        this.regaPollPending = false;

                        if (this.regaPollAgain && !this.cancelRegaPoll) {
                            this.regaPollAgain = false;
                            this.regaPoll();
                        } else {
                            this.regaPollAgain = false;
                            this.refreshRegaDataIfDue();
                        }
                    })
                    // a throw inside the finally above would otherwise be an
                    // unhandled rejection, see #601
                    .catch((error) => this.logger.error('regaPoll', error));
            }
        }

        /**
         * Find interface of a given channel
         * @param channel
         * @returns {String|undefined}
         */
        findIface(channel) {
            for (const iface in this.metadata.devices) {
                if (this.metadata.devices[iface][channel]) {
                    return iface;
                }
            }
        }

        /**
         * Find channel or device by name
         * @param {string} name
         * @param {boolean} noDevices
         * @returns {String|undefined} channel/device address
         */
        findChannel(name, noDevices) {
            for (const addr in this.channelNames) {
                if (this.channelNames[addr] === name) {
                    if (!noDevices || addr.includes(':')) {
                        return addr;
                    }
                }
            }
        }

        /**
         *
         * @param sysvar
         */
        updateRegaVariable(sysvar) {
            //this.logger.trace('updateRegaVariable', JSON.stringify(sysvar));
            let isNew = false;

            if (!this.sysvar[sysvar.name]) {
                isNew = true;
                this.sysvar[sysvar.name] = {
                    topic: '',
                    payload: sysvar.val,
                    ccu: this.host,
                    iface: 'ReGaHSS',
                    type: 'SYSVAR',
                    name: sysvar.name,
                    info: sysvar.info,
                    value: sysvar.val,
                    valueType: sysvar.type,
                    valueEnum: sysvar.enum[Number(sysvar.val)],
                    unit: sysvar.unit,
                    enum: sysvar.enum,
                    id: sysvar.id,
                    cache: isNew,
                };
                if (sysvar.channel) {
                    const channel = this.regaIdChannel[sysvar.channel];
                    const iface = this.findIface(channel);
                    const device =
                        this.metadata.devices[iface] &&
                        this.metadata.devices[iface][channel] &&
                        this.metadata.devices[iface][channel].PARENT;
                    Object.assign(this.sysvar[sysvar.name], {
                        device,
                        deviceName: this.channelNames[device],
                        deviceType:
                            this.metadata.devices[iface] &&
                            this.metadata.devices[iface][device] &&
                            this.metadata.devices[iface][device].TYPE,
                        channel,
                        channelName: this.channelNames[channel],
                        channelType:
                            this.metadata.devices[iface] &&
                            this.metadata.devices[iface][channel] &&
                            this.metadata.devices[iface][channel].TYPE,
                        channelIndex: channel && Number.parseInt(channel.split(':')[1], 10),
                        rooms: this.channelRooms[channel],
                        room:
                            this.channelRooms[channel] && this.channelRooms[channel].length === 1
                                ? this.channelRooms[channel][0]
                                : undefined,
                        functions: this.channelFunctions[channel],
                        function:
                            this.channelFunctions[channel] && this.channelFunctions[channel].length === 1
                                ? this.channelFunctions[channel][0]
                                : undefined,
                    });
                }
            } else if (this.sysvar[sysvar.name].fromFile) {
                isNew = true;
                delete this.sysvar[sysvar.name].fromFile;
            }

            if (isNew || this.sysvar[sysvar.name].ts !== sysvar.ts) {
                Object.assign(this.sysvar[sysvar.name], {
                    payload: sysvar.val,
                    info: sysvar.info,
                    value: sysvar.val,
                    valueEnum: this.sysvar[sysvar.name].enum[Number(sysvar.val)],
                    valuePrevious: this.sysvar[sysvar.name].value,
                    valueEnumPrevious: this.sysvar[sysvar.name].valueEnum,
                    ts: sysvar.ts,
                    tsPrevious: this.sysvar[sysvar.name].ts,
                    lc:
                        this.sysvar[sysvar.name].value !== sysvar.val && !isNew
                            ? sysvar.ts
                            : this.sysvar[sysvar.name].lc,
                    lcPrevious: this.sysvar[sysvar.name].lc,
                    change: isNew ? false : this.sysvar[sysvar.name].value !== sysvar.val,
                    cache: isNew,
                });

                this.dispatchSysvar(sysvar.name);
            }
        }

        /**
         * A system variable's state to the sysvar subscriptions whose filter takes it: its name, a
         * value from the start (cache) only where the filter asks for one, a value that did not
         * change only where the filter does not ask for changes alone.
         * @param {string} name
         */
        dispatchSysvar(name) {
            const sysvar = this.sysvar[name];
            if (!sysvar) {
                return;
            }

            Object.keys(this.sysvarCallbacks).forEach((key) => {
                const {filter, callback} = this.sysvarCallbacks[key];
                let match = !filter.name || filter.name === name;
                if (sysvar.cache && !filter.cache) {
                    match = false;
                } else if (filter.change && !sysvar.change) {
                    if (!(sysvar.cache && filter.cache)) {
                        match = false;
                    }
                }

                if (match) {
                    callback(RED.util.cloneMessage(sysvar));
                }
            });
        }

        /**
         * A program's state to the program subscriptions of its name (or of every program).
         * @param {string} name
         */
        dispatchProgram(name) {
            const program = this.program[name];
            if (!program) {
                return;
            }

            Object.keys(this.programCallbacks).forEach((key) => {
                const {filter, callback} = this.programCallbacks[key];
                if (!filter.name || filter.name === name) {
                    callback(program);
                }
            });
        }

        /**
         * Re-read the ReGa metadata that only ever got fetched once, in the
         * constructor: channel names, rooms and functions. A room or function
         * added in the CCU WebUI was invisible until the flow was redeployed
         * (#167). Cheap enough for a slow schedule - three small scripts.
         * @returns {Promise<any>}
         */
        refreshRegaData() {
            this.lastRegaDataRefresh = now();
            this.logger.debug('refreshRegaData');
            return this.getRegaChannels()
                .then(() => this.getRegaRooms())
                .then(() => this.getRegaFunctions())
                .then(() => this.saveRegadata())
                .catch((error) => {
                    this.logger.error('refreshRegaData', error);
                    this.recheckMeta();
                });
        }

        /** Runs refreshRegaData() when the configured interval has elapsed. */
        refreshRegaDataIfDue() {
            if (!this.regaMetaInterval || this.cancelRegaPoll) {
                return;
            }

            const elapsed = now() - (this.lastRegaDataRefresh || 0);
            if (elapsed >= this.regaMetaInterval * 60000) {
                this.refreshRegaData();
            }
        }

        /**
         * #184: a variable the CCU keeps for itself (`internal`, homematic-rega >= 2.1.0) only with
         * the connection node's "Include internal system variables"; the alarm and service
         * messages (40, 41) always, as before.
         * @param {{id: number, internal?: boolean}} sysvar
         * @returns {boolean}
         */
        regaVariableWanted(sysvar) {
            return this.regaInternal || !sysvar.internal || sysvar.id === 40 || sysvar.id === 41;
        }

        getRegaVariables() {
            return new Promise((resolve, reject) => {
                this.logger.debug('getRegaVariables');
                toCallback(this.rega.getVariables(), (err, res) => {
                    if (err) {
                        reject(err);
                        this.hadTimeout.add('ReGaHSS');
                        this.setIfaceStatus('ReGaHSS', false);
                    } else {
                        res.filter((sysvar) => this.regaVariableWanted(sysvar)).forEach((sysvar) => {
                            //this.logger.trace(JSON.stringify(sysvar));
                            // sysvar.ts is epoch ms since homematic-rega 2.x (0 = never)
                            sysvar.ts = sysvar.ts || Date.now();
                            this.updateRegaVariable(sysvar);
                        });
                        if (!this.hasRegaVariables) {
                            this.hasRegaVariables = true;
                            Object.keys(this.setVariableQueueTimeout).forEach((name) =>
                                clearTimeout(this.setVariableQueueTimeout[name]),
                            );
                            // #601: a rejected write here used to be an
                            // unhandled rejection, which Node >= 15 turns into
                            // an uncaught exception - it killed the whole
                            // process seconds after start whenever ReGaHSS
                            // dropped the connection (RedMatic #601).
                            Object.keys(this.setVariableQueue)
                                .reduce(
                                    (p, name) => p.then((_) => this.setVariable(name, this.setVariableQueue[name])),
                                    Promise.resolve(),
                                )
                                .catch((error) => this.logger.error('deferred setVariable', error));
                        }

                        resolve();
                        this.setIfaceStatus('ReGaHSS', true);
                    }
                });
            });
        }

        /**
         * Poll ReGaHSS programs and call subscription callbacks
         * @returns {Promise}
         */
        getRegaPrograms() {
            return new Promise((resolve, reject) => {
                this.logger.debug('getRegaPrograms');
                toCallback(this.rega.getPrograms(), (err, res) => {
                    if (err) {
                        reject(err);
                        this.hadTimeout.add('ReGaHSS');
                        this.setIfaceStatus('ReGaHSS', false);
                    } else if (res && Array.isArray(res)) {
                        res.forEach((prg) => {
                            prg.type = 'PROGRAM';
                            // prg.ts is epoch ms since homematic-rega 2.x (0 = never)
                            if (!this.program[prg.name]) {
                                this.program[prg.name] = {};
                            }

                            if (this.program[prg.name].fromFile) {
                                delete this.program[prg.name].fromFile;
                                return;
                            }

                            if (this.program[prg.name].active !== prg.active || this.program[prg.name].ts !== prg.ts) {
                                this.program[prg.name] = {
                                    id: prg.id,
                                    ccu: this.host,
                                    iface: 'ReGaHSS',
                                    type: 'PROGRAM',
                                    name: prg.name,
                                    payload: prg.active,
                                    value: prg.active,
                                    active: prg.active,
                                    activePrevious: this.program[prg.name].active,
                                    ts: prg.ts,
                                    tsPrevious: this.program[prg.name].ts,
                                };
                                this.dispatchProgram(prg.name);
                            }
                        });
                        resolve();
                    }
                });
            });
        }

        /**
         *
         * @param config
         */
        initIfaces(config) {
            // task 14: the interfaces that go through lite-rpc get no client and no init of their own
            const liteIfaces = this.liteInterfaces(config);
            this.liteIfaces = liteIfaces;
            Object.keys(this.ifaceTypes).forEach((iface) => {
                const enabled = config[this.ifaceTypes[iface].conf + 'Enabled'];
                this.ifaceTypes[iface].enabled = enabled;
                if (enabled && liteIfaces.includes(iface)) {
                    return;
                }

                if (enabled && iface === 'ReGaHSS' && this.metaMode) {
                    // B-27: openccu-lite has no ReGaHSS, nothing listens on 31999.
                    // A client would only reconnect forever (with binrpc < 4.3.0
                    // exponentially, at 100 % CPU). The metadata api reports the
                    // interface status instead; the client is created if the box
                    // stops being an openccu-lite (onGone).
                    this.logger.info('rpc client ReGaHSS not created: openccu-lite has no ReGaHSS');
                    return;
                }

                if (enabled) {
                    this.createClient(iface)
                        .then(() => {
                            if (this.ifaceTypes[iface].init) {
                                return this.rpcInit(iface)
                                    .then(() => {
                                        this.rpcInitSucceeded(iface);
                                    })
                                    .catch((error) => {
                                        this.rpcInitFailed(iface, error);
                                    });
                            }

                            this.setIfaceStatus(iface, true);
                        })
                        .catch(() => {});
                }
            });
            this.logger.info('Interfaces:', this.enabledIfaces.join(', '));
            if (liteIfaces.length > 0) {
                this.startLite(liteIfaces);
            }
        }

        /**
         * task 14: which of the enabled interfaces go through the system's lite-rpc - the ones
         * lite-rpc carries (not CUxD, not CCU-Jack), on an openccu-lite system, with a credential,
         * unless the connection type says `ccu`.
         * @param {object} config the node's config
         * @param {boolean} [quiet] no log line for a CCU by choice (startMeta's look ahead, which runs
         *     with the system detected and a credential at hand)
         * @returns {string[]}
         */
        liteInterfaces(config, quiet = false) {
            const enabled = lite.LITE_INTERFACES.filter((iface) => config[this.ifaceTypes[iface].conf + 'Enabled']);
            if (this.connectionType === 'ccu') {
                if (this.metaMode && !quiet) {
                    this.logger.info(
                        'openccu-lite: the direct connection with callbacks by choice (connection type CCU) - the interfaces are reached on their own ports',
                    );
                }

                return [];
            }

            if (!this.metaMode) {
                if (this.connectionType === 'openccu-lite') {
                    this.logger.warn(
                        'connection type openccu-lite, but the system did not answer as openccu-lite - the interfaces are reached the CCU way until it does',
                    );
                }

                return [];
            }

            if (!this.liteToken) {
                this.logger.info(
                    'openccu-lite without a credential for lite-rpc (no token in the connection node, no addon token in ' +
                        lite.ADDON_TOKEN_FILE +
                        ') - the interfaces are reached directly, with callbacks',
                );
                return [];
            }

            if (enabled.length === 0) {
                return [];
            }

            // B-44: a token without rpc:read (one made for the names, as the CCU way needed up to
            // 4.6) cannot follow the interfaces to lite-rpc: `auto` keeps the direct connection that
            // worked with it; `openccu-lite` insists, and startLite() says what the token lacks
            const missing = lite.missingTiers(this.liteScopes);
            if (missing.includes('rpc:read') && this.connectionType === 'auto') {
                if (!quiet) {
                    this.logger.warn(
                        'openccu-lite: the token in the connection node holds ' +
                            (this.liteScopes.join(', ') || 'no scope') +
                            ' - lite-rpc needs ' +
                            lite.describeTiers(missing) +
                            ', so the interfaces stay on the direct connection with callbacks. To use lite-rpc, give the token these scopes on the system or pair the connection node with it',
                    );
                }

                return [];
            }

            return enabled;
        }

        /**
         * task 14: the init id the callback table expects for an interface - the same shape rpcInit
         * registers, so getIfaceFromIdInit() recognises the stream's calls.
         * @param {string} iface
         * @returns {string}
         */
        liteInitId(iface) {
            const hash = base62(crypto.createHash('sha1').update(this.initUrl(iface)).digest()).slice(0, 6);
            return 'nr_' + hash + '_' + iface;
        }

        /**
         * task 14: the interfaces through the system's lite-rpc with occulite-client - one client,
         * the stream's events into the same rpcMethods table the callback servers feed, the
         * requests through methodCall. The one-time move of an `auto` connection is said once
         * (the marker file); `ccu` in the connection node is never moved.
         * @param {string[]} ifaces
         */
        startLite(ifaces) {
            if (this.connectionType === 'auto') {
                let marker = null;
                try {
                    marker = JSON.parse(fs.readFileSync(this.liteMarkerFile, 'utf8'));
                } catch {
                    marker = null;
                }

                if (!marker) {
                    this.logger.info(
                        'openccu-lite: ' +
                            ifaces.join(', ') +
                            " go through the system's lite-rpc from now on, the default on openccu-lite - moved once; connection type CCU in the connection node keeps the direct connection with callbacks, and is never changed again",
                    );
                    try {
                        fs.writeFileSync(
                            this.liteMarkerFile,
                            JSON.stringify({migrated: new Date().toISOString(), host: this.host}),
                        );
                    } catch (error) {
                        this.logger.warn('cannot write ' + this.liteMarkerFile + ': ' + error.message);
                    }
                }
            }

            const url = (this.tlsEnabled ? 'https' : 'http') + '://' + this.host + ':' + this.metaPort;
            const running = (iface) => this.lite && this.lite.running(iface) !== false;
            this.lite = new lite.LiteConnection({
                url,
                token: this.liteToken,
                insecure: Boolean(this.inSecure),
                fingerprint256: this.fingerprint256,
                interfaces: ifaces,
                // the names from the same client (startMeta decided it): its live copy to the provider
                meta: Boolean(this.meta && this.meta.shared),
                onBox: (box) => {
                    if (this.meta && this.meta.shared) {
                        this.meta.attach(box);
                    }
                },
                // task 32: the client follows every interface the system lists; the stream's calls of an
                // interface this connection does not use (unticked) get an id no handler takes
                initId: (iface) => (this.liteWants(iface) ? this.liteInitId(iface) : 'nr_ignored'),
                logger: this.logger,
                createClient: this.liteCreateClient,
                onCallback: (method, err, parameters, callback) => {
                    if (err) {
                        this.logger.error('rpc <', 'lite', method, err);
                    }

                    this.logger.debug('rpc <', 'lite', method, JSON.stringify(parameters));
                    const handler = method === 'event' ? 'eventSingle' : method;
                    if (isIterable(parameters)) {
                        this.callRpcMethod(handler, err, parameters, callback);
                    } else {
                        this.logger.error(
                            'rpc <',
                            'lite',
                            'method',
                            method,
                            'params not iterable',
                            JSON.stringify(parameters),
                        );
                        callback(null, this.rpcDefaultAnswer(method));
                    }
                },
                onInterface: (iface, state) => {
                    if (this.closing) {
                        return;
                    }

                    if (state === 'removed' && iface === this.logicIface) {
                        this.logicGone();
                        return;
                    }

                    if (state !== 'removed' && !this.liteWants(iface)) {
                        return;
                    }

                    if (!this.liteIfaces.includes(iface)) {
                        return;
                    }

                    this.logger.debug('lite-rpc interface', iface, state);
                    if (state === 'up' || state === 'added' || state === 'restarted') {
                        this.lastEvent[iface] = now();
                        this.setIfaceStatus(iface, true);
                        if (state === 'restarted' || state === 'added') {
                            this.getDevices(iface).catch(() => {});
                        }
                    } else {
                        this.setIfaceStatus(iface, false, true);
                    }
                },
                onStatus: (state) => {
                    if (this.closing) {
                        return;
                    }

                    this.logger.debug('lite-rpc client', state);
                    const followed = this.liteIfaces.slice();
                    if (state === 'ready') {
                        followed.forEach((iface) => this.setIfaceStatus(iface, running(iface), !running(iface)));
                    } else if (state === 'degraded' || state === 'offline' || state === 'connecting') {
                        followed.forEach((iface) => this.setIfaceStatus(iface, false, true));
                    } else if (state === 'closed') {
                        followed.forEach((iface) => this.setIfaceStatus(iface, false));
                    }
                },
                onValues: (values) => this.applyLiteValues(values),
                onState: (event) => this.applyLiteState(event),
            });
            this.logger.info(
                'lite-rpc: ' + ifaces.join(', ') + ' through ' + url + ' (occulite-client), no callback server',
            );
            ifaces.forEach((iface) => this.setIfaceStatus(iface, false, true));
            this.lite
                .start()
                .then(() => {
                    if (this.closing || !this.lite) {
                        return;
                    }

                    // task 32: the addon interfaces the system lists (Logic), followed without a checkbox
                    this.liteAddonsListed();
                    const up = this.liteIfaces.filter((iface) => running(iface));
                    this.logger.info('lite-rpc connected: ' + (up.join(', ') || 'no interface running'));
                    if (!this.lite.may('rpc:operate')) {
                        // B-44: events and device lists, but every command refused
                        this.logger.warn(
                            'lite-rpc: the openccu-lite token lacks ' +
                                lite.describeTiers(['rpc:operate']) +
                                ' - events arrive, but setValue, putParamset and the other commands are refused. Give the token rpc:operate on the system or pair the connection node with it',
                        );
                    }

                    return Promise.all(
                        up.map((iface) =>
                            this.getDevices(iface)
                                .then(() => {
                                    if (['BidCos-RF', 'BidCos-Wired', 'HmIP-RF'].includes(iface)) {
                                        return this.methodCall(iface, 'getLinks', [], {quiet: true})
                                            .then((res) => {
                                                this.links[iface] = res;
                                            })
                                            .catch(() => {});
                                    }
                                })
                                .catch((error) => {
                                    this.logger.warn('lite-rpc ' + iface + ' listDevices: ' + error.message);
                                }),
                        ),
                    );
                })
                .catch((error) => {
                    if (this.closing) {
                        return;
                    }

                    if (error.kind === 'forbidden' || error.kind === 'unauthenticated') {
                        // B-44: a refused credential is not tried again - said as an error, and
                        // the nodes show what the token lacks instead of "waiting"
                        const missing = error.missing || (error.scope ? [error.scope] : []);
                        this.logger.error(
                            'lite-rpc: ' +
                                (error.message || error) +
                                (error.kind === 'forbidden'
                                    ? '. Give the token ' +
                                      (missing.join(' and ') || 'rpc:read and rpc:operate') +
                                      ' on the system, pair the connection node with it, or set the connection type to CCU for the direct connection with callbacks'
                                    : ''),
                        );
                        const text =
                            error.kind === 'forbidden'
                                ? 'token lacks ' + (missing.join(', ') || 'rpc:read')
                                : 'token not accepted';
                        ifaces.forEach((iface) => {
                            this.ifaceError[iface] = text;
                            this.ifaceStatus[iface] = null;
                            this.setIfaceStatus(iface, false);
                        });
                        this.logicSettled();
                        return;
                    }

                    this.logger.warn('lite-rpc: ' + (error.message || error) + ' - the client keeps trying');
                    ifaces.forEach((iface) => this.setIfaceStatus(iface, false, true));
                });
        }

        /**
         * task 14: the state store's picture into the values cache at connect (what a CCU's ReGa
         * getValues gave): the nodes with "cache" get a value at deploy on openccu-lite as well.
         * @param {Map<string, {value: *, ts: number, lc?: number, confirmed: boolean}>} values box.values
         */
        applyLiteValues(values) {
            if (!values || typeof values.forEach !== 'function') {
                return;
            }

            let count = 0;
            values.forEach((entry, ref) => {
                const [iface, channel, datapoint] = String(ref).split('.');
                if (!channel || !datapoint || !this.liteWants(iface)) {
                    return;
                }

                const ts = entry.ts || 0;
                const message = this.createMessage(iface, channel, datapoint, entry.value, {
                    cache: true,
                    change: false,
                    working: false,
                    uncertain: entry.confirmed === false,
                    ts,
                    lc: entry.lc || ts,
                });
                this.values[message.datapointName] = message;
                count += 1;
                if (iface === this.logicIface) {
                    this.logicValue(iface, channel, datapoint, entry.value, {ts: ts || now(), picture: true});
                }

                if (!datapoint.startsWith('PRESS_')) {
                    this.callCallbacks(message);
                }
            });
            this.logicPictureDone();
            this.litePictured = true;
            this.logger.debug('lite-rpc: ' + count + ' values from the state store');
            this.cachedValuesReceived = true;
            this.saveValues();
            this.scheduleValuesPrune();
        }

        /** task 14: close the lite-rpc client, if any */
        stopLite() {
            if (this.lite) {
                this.logger.debug('lite-rpc client closing');
                this.lite.close();
                this.lite = null;
            }
        }

        /**
         * task 32: whether this connection uses an interface the system's lite-rpc carries - one whose
         * checkbox put it on lite-rpc, or an addon's interface (Logic), which needs no checkbox: it is
         * taken the first time the stream or the system's list names it. An interface this package
         * knows by name (CUxD, CCU-Jack, an unticked one) keeps what its checkbox says.
         * @param {string} iface
         * @returns {boolean}
         */
        liteWants(iface) {
            if (typeof iface !== 'string' || iface === '') {
                return false;
            }

            if (this.liteIfaces.includes(iface)) {
                return true;
            }

            if (this.ifaceTypes[iface] || iface === META_IFACE || !this.lite || this.closing) {
                return false;
            }

            return this.liteAddonIface(iface);
        }

        /**
         * task 32: an addon's interface the system lists, followed through lite-rpc from now on: its
         * devices, datapoints and events are those of any interface (the value and event nodes can
         * address them), and Logic's are the system variables and programs as well.
         * @param {string} iface
         * @returns {boolean} whether it is followed
         */
        liteAddonIface(iface) {
            if (!/^[\w.-]+$/.test(iface)) {
                this.logger.warn('lite-rpc: the interface "' + iface + '" has a name this package cannot follow');
                return false;
            }

            const info =
                (this.lite &&
                    this.lite.box &&
                    Array.isArray(this.lite.box.interfaces) &&
                    this.lite.box.interfaces.find((entry) => entry.name === iface)) ||
                {};
            this.ifaceTypes[iface] = {
                conf: 'addon',
                addonIface: true,
                addon: info.addon || '',
                protocol: 'lite-rpc',
                init: false,
                ping: false,
                enabled: true,
            };
            this.liteIfaces.push(iface);
            this.lite.follow(iface);
            if (!this.enabledIfaces.includes(iface)) {
                this.enabledIfaces.push(iface);
            }

            this.ifaceStatus[iface] = null;
            const isLogic = logic.isLogicIface(iface, info);
            if (isLogic) {
                this.logicIface = iface;
            }

            const isAlarm = !isLogic && alarm.isAlarmIface(iface, info);
            this.logger.info(
                'lite-rpc: the interface ' +
                    iface +
                    (info.addon ? ' of the addon ' + info.addon : '') +
                    ' is followed as well' +
                    (isLogic ? ' - the system variables and programs' : '') +
                    (isAlarm ? ' - the alarm areas' : ''),
            );
            this.pushStatus();
            return true;
        }

        /**
         * task 32: the system's list of interfaces, read by the client at connect: every addon
         * interface in it is followed. Then it is known whether Logic is installed.
         */
        liteAddonsListed() {
            const list = this.lite && this.lite.box && this.lite.box.interfaces;
            if (Array.isArray(list)) {
                list.forEach((entry) => this.liteWants(entry && entry.name));
            }

            this.liteListed = true;
            if (!this.logicIface) {
                this.logger.info(
                    'openccu-lite: the Logic addon is not installed - the sysvar and program nodes have nothing to reach until it is',
                );
            }

            this.logicSettled();
            this.pushStatus();
        }

        /**
         * task 32: the Logic interface was removed (the addon uninstalled): its variables and programs
         * are gone, the nodes say so.
         */
        logicGone() {
            const iface = this.logicIface;
            this.logger.warn('lite-rpc: the interface ' + iface + ' was removed - the Logic addon is gone');
            Object.keys(this.logicObjects).forEach((channel) => this.forgetLogicObject(channel));
            this.setIfaceStatus(iface, false);
            this.logicIface = null;
            this.pushStatus();
        }

        /** task 32: whether Logic is installed is known now (or cannot be known): waiting writes go on */
        logicSettled() {
            const waiters = this.logicWaiters;
            this.logicWaiters = [];
            waiters.forEach((resolve) => resolve());
        }

        /**
         * task 32: resolves once it is known whether Logic is installed and its picture is loaded, or
         * after `timeout` - a write in the first seconds after a deploy waits for it, as the CCU path
         * waits for the first poll of the ReGa.
         * @param {number} [timeout] ms
         * @returns {Promise<void>}
         */
        whenLogicKnown(timeout = 30000) {
            if (this.liteListed || !this.lite) {
                return Promise.resolve();
            }

            return new Promise((resolve) => {
                const timer = setTimeout(resolve, timeout);
                this.logicWaiters.push(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }

        /**
         * task 32: why system variables and programs cannot be reached on this openccu-lite system, or
         * null when they can (or it is not known yet).
         * @param {string} feature for the message, e.g. "system variables"
         * @returns {Error|null}
         */
        logicUnavailable(feature) {
            if (this.logicIface) {
                return null;
            }

            if (!this.lite) {
                return new Error(
                    feature +
                        " are reached through the system's lite-rpc (the Logic addon's interface), which this connection does not use - see the log for why",
                );
            }

            if (this.liteListed) {
                return new Error(feature + ' are not available: the Logic addon is not installed on this system');
            }

            return null;
        }

        /**
         * task 32: what the sysvar, program and poll nodes show: the ReGaHSS's state on a CCU; on
         * openccu-lite the Logic interface's, or why there is none.
         * @returns {{iface: string, error?: string, waiting?: boolean}}
         */
        sysvarSource() {
            if (!this.metaMode) {
                return {iface: 'ReGaHSS'};
            }

            if (this.logicIface) {
                return {iface: this.logicIface};
            }

            if (!this.lite) {
                return {iface: logic.LOGIC_IFACE, error: 'needs lite-rpc'};
            }

            if (this.liteListed) {
                return {iface: logic.LOGIC_IFACE, error: 'Logic addon not installed'};
            }

            return {iface: logic.LOGIC_IFACE, waiting: true};
        }

        /**
         * task 38: the alarm addon's interface this connection follows, else null.
         * @returns {string|null}
         */
        alarmIface() {
            const found = Object.keys(this.ifaceTypes).find(
                (iface) =>
                    this.ifaceTypes[iface].addonIface &&
                    !logic.isLogicIface(iface, {addon: this.ifaceTypes[iface].addon}) &&
                    alarm.isAlarmIface(iface, {addon: this.ifaceTypes[iface].addon}),
            );
            return found || null;
        }

        /**
         * task 38: what the alarm node shows: the alarm interface, or why there is none (a CCU, a
         * connection without lite-rpc, the addon not installed), or that it is not known yet.
         * @returns {{iface: string, error?: string, waiting?: boolean}}
         */
        alarmSource() {
            const iface = this.alarmIface();
            if (iface) {
                return {iface};
            }

            if (!this.metaMode) {
                // a CCU once its interfaces answer; until then it may still turn out to be openccu-lite
                const ccuUp = Object.keys(this.ifaceStatus).some((name) => this.ifaceStatus[name]);
                return ccuUp
                    ? {iface: alarm.ALARM_IFACE, error: 'needs openccu-lite'}
                    : {iface: alarm.ALARM_IFACE, waiting: true};
            }

            if (!this.lite) {
                return {iface: alarm.ALARM_IFACE, error: 'needs lite-rpc'};
            }

            if (this.liteListed) {
                return {iface: alarm.ALARM_IFACE, error: 'alarm addon not installed'};
            }

            return {iface: alarm.ALARM_IFACE, waiting: true};
        }

        /**
         * task 32: the description of a datapoint of a Logic channel, where it was fetched.
         * @param {string} channel
         * @param {string} datapoint
         * @returns {object|undefined}
         */
        logicDescription(channel, datapoint) {
            const devices = this.metadata.devices[this.logicIface];
            const description = devices && devices[channel];
            if (!description) {
                return undefined;
            }

            const psKey = this.paramsetName(this.logicIface, description, 'VALUES');
            const paramset = psKey && this.paramsetDescriptions[psKey];
            return paramset ? paramset[datapoint] : undefined;
        }

        /**
         * task 32: a variable's shape (type, list, unit, limits) comes from its VALUE description,
         * which may be fetched after the value came in (the start's picture): once descriptions
         * arrive, the entries that were made without one take it. Once per burst.
         */
        refreshLogicShapesSoon() {
            if (this.logicShapeTimer || !this.logicIface) {
                return;
            }

            this.logicShapeTimer = setImmediate(() => {
                this.logicShapeTimer = null;
                Object.keys(this.logicObjects).forEach((channel) => {
                    const entry = this.logicObjects[channel];
                    if (entry.type !== 'SYSVAR') {
                        return;
                    }

                    const description = this.logicDescription(channel, 'VALUE');
                    if (!description) {
                        return;
                    }

                    const shape = logic.variableShape(description, entry.value);
                    Object.assign(entry, {
                        valueType: shape.valueType,
                        enum: shape.enum,
                        unit: shape.unit,
                        valueEnum: shape.enum[Number(entry.value)],
                    });
                    if (shape.min !== undefined) {
                        entry.min = shape.min;
                    }

                    if (shape.max !== undefined) {
                        entry.max = shape.max;
                    }
                });
            });
        }

        /**
         * task 32: a datapoint of Logic's interface - a variable's VALUE, a program's ACTIVE or
         * LAST_RUN - into the tables the sysvar and program nodes read (this.sysvar, this.program).
         * @param {string} iface
         * @param {string} channel
         * @param {string} datapoint
         * @param {*} value
         * @param {{ts: number, picture?: boolean}} options picture: from the state store at connect
         */
        logicValue(iface, channel, datapoint, value, {ts, picture = false}) {
            const ref = logic.parseAddress(channel);
            if (!ref) {
                return;
            }

            if (ref.kind === 'variable') {
                if (datapoint === 'VALUE') {
                    this.updateLogicVariable(ref, value, ts, picture);
                }
            } else if (datapoint === 'ACTIVE') {
                this.updateLogicProgram(ref, {active: Boolean(value)}, ts, picture);
            } else if (datapoint === 'LAST_RUN') {
                this.updateLogicProgram(ref, {ran: true}, ts, picture);
            }
        }

        /**
         * B-52: Logic announced variables or programs (newDevices): one made after the start has no
         * value event until it is written, so it would be missing from the editor's lists and from
         * its nodes until then. Its datapoints are read once, as the start's picture would have
         * given them. The objects of the connect itself come with the picture and are skipped.
         * @param {Array<object>} devices the descriptions of the newDevices call
         */
        logicAnnounced(devices) {
            if (!this.litePictured || !this.logicIface || !Array.isArray(devices)) {
                return;
            }

            const iface = this.logicIface;
            devices.forEach((device) => {
                const ref = logic.parseAddress(device && device.ADDRESS);
                if (!ref || this.logicObjects[ref.channel]) {
                    return;
                }

                this.methodCall(iface, 'getParamset', [ref.channel, 'VALUES'], {quiet: true})
                    .then((values) => {
                        if (iface !== this.logicIface || this.logicObjects[ref.channel]) {
                            // an event came first, or the addon went
                            return;
                        }

                        const paramset = values && typeof values === 'object' ? values : {};
                        const ts = now();
                        if (ref.kind === 'variable') {
                            this.logicValue(iface, ref.channel, 'VALUE', paramset.VALUE, {ts, picture: true});
                        } else {
                            this.updateLogicProgram(ref, {active: Boolean(paramset.ACTIVE)}, ts, true);
                            this.logicPictureDone();
                        }

                        this.logger.debug(
                            'Logic',
                            ref.channel,
                            'announced:',
                            JSON.stringify(this.logicObjects[ref.channel] && this.logicObjects[ref.channel].name),
                        );
                    })
                    .catch((error) => {
                        this.logger.warn(
                            'Logic: ' + ref.channel + ' announced but not readable: ' + (error.message || error),
                        );
                    });
            });
        }

        /**
         * task 32: the entry of a Logic object under its current name in `table` (this.sysvar or
         * this.program): a rename moves it, a name another object holds is not taken over.
         * @param {object} table
         * @param {object} ref from logic.parseAddress()
         * @returns {{entry: object|undefined, name: string}}
         */
        logicEntry(table, ref) {
            const name = logic.nameOf(this.channelNames, ref);
            const entry = this.logicObjects[ref.channel];
            if (entry && entry.name !== name) {
                if (table[entry.name] === entry) {
                    delete table[entry.name];
                }

                entry.name = name;
            }

            if (entry) {
                table[name] = entry;
            }

            return {entry, name};
        }

        /**
         * task 32: a system variable's value. A write is an event at every write, so a value that did
         * not change is an update (change false), as the CCU's poll reported a new timestamp.
         * @param {object} ref
         * @param {*} value
         * @param {number} ts
         * @param {boolean} picture
         */
        updateLogicVariable(ref, value, ts, picture) {
            const {entry, name} = this.logicEntry(this.sysvar, ref);
            const shape = logic.variableShape(this.logicDescription(ref.channel, 'VALUE'), value);
            if (entry && picture && entry.ts >= ts) {
                // the picture again (a resync): nothing new
                return;
            }

            const isNew = !entry;
            const sysvar = entry || {
                topic: '',
                ccu: this.host,
                iface: this.logicIface,
                type: 'SYSVAR',
                name,
                info: '',
                key: ref.key,
                address: ref.channel,
            };
            Object.assign(sysvar, {
                payload: value,
                value,
                valueType: shape.valueType,
                enum: shape.enum,
                unit: shape.unit,
                valueEnum: shape.enum[Number(value)],
                valuePrevious: isNew ? undefined : sysvar.value,
                valueEnumPrevious: isNew ? undefined : sysvar.valueEnum,
                ts,
                tsPrevious: isNew ? undefined : sysvar.ts,
                lc: isNew || sysvar.value !== value ? ts : sysvar.lc,
                lcPrevious: isNew ? undefined : sysvar.lc,
                change: isNew ? false : sysvar.value !== value,
                // a value from the start is the cache; the first event of a variable made later is an event
                cache: isNew && picture,
            });
            if (shape.min !== undefined) {
                sysvar.min = shape.min;
            }

            if (shape.max !== undefined) {
                sysvar.max = shape.max;
            }

            if (isNew) {
                this.logicObjects[ref.channel] = sysvar;
                this.sysvar[name] = sysvar;
            }

            this.dispatchSysvar(name);
        }

        /**
         * task 32: a program's state: ACTIVE, and LAST_RUN as the time it last ran (the CCU's
         * ProgramLastExecuteTime, `ts`). The state store's picture is said once per program, after
         * both datapoints are in (logicPictureDone).
         * @param {object} ref
         * @param {{active?: boolean, ran?: boolean}} change
         * @param {number} ts
         * @param {boolean} picture
         */
        updateLogicProgram(ref, change, ts, picture) {
            const {entry, name} = this.logicEntry(this.program, ref);
            const program = entry || {
                ccu: this.host,
                iface: this.logicIface,
                type: 'PROGRAM',
                name,
                key: ref.key,
                address: ref.channel,
            };
            const previous = {active: program.active, ts: program.ts};
            if (change.active !== undefined) {
                program.active = change.active;
                program.payload = change.active;
                program.value = change.active;
            }

            if (change.ran) {
                program.ts = ts;
            }

            if (!entry) {
                this.logicObjects[ref.channel] = program;
                this.program[name] = program;
                program.pictured = picture;
            }

            if (picture) {
                program.pictured = true;
                return;
            }

            if (previous.active === program.active && previous.ts === program.ts) {
                return;
            }

            program.activePrevious = previous.active;
            program.tsPrevious = previous.ts;
            this.dispatchProgram(name);
        }

        /**
         * task 32: the state store's picture is in: each program once to its nodes, as the CCU's
         * first poll does.
         */
        logicPictureDone() {
            Object.keys(this.program).forEach((name) => {
                const program = this.program[name];
                if (program.pictured) {
                    delete program.pictured;
                    this.dispatchProgram(name);
                }
            });
        }

        /**
         * task 32: the names changed - a variable or program that was renamed (or whose name came
         * after its value) is found by its new name; a node waiting for it gets the value it would
         * have got at the start.
         */
        relabelLogic() {
            Object.keys(this.logicObjects).forEach((channel) => {
                const entry = this.logicObjects[channel];
                const ref = logic.parseAddress(channel);
                const before = entry.name;
                const {name} = this.logicEntry(entry.type === 'SYSVAR' ? this.sysvar : this.program, ref);
                if (name === before) {
                    return;
                }

                this.logger.debug(
                    'Logic',
                    channel,
                    'is',
                    JSON.stringify(name),
                    'now (was',
                    JSON.stringify(before) + ')',
                );
                if (entry.type === 'SYSVAR') {
                    const {cache, change} = entry;
                    entry.cache = true;
                    entry.change = false;
                    this.dispatchSysvar(name);
                    entry.cache = cache;
                    entry.change = change;
                } else {
                    this.dispatchProgram(name);
                }
            });
        }

        /**
         * task 32: a variable or program deleted in Logic (its device, or its value channel).
         * @param {string} address
         */
        forgetLogicObject(address) {
            const channel = String(address).includes(':') ? address : address + ':1';
            const entry = this.logicObjects[channel];
            if (!entry) {
                return;
            }

            delete this.logicObjects[channel];
            const table = entry.type === 'SYSVAR' ? this.sysvar : this.program;
            if (table[entry.name] === entry) {
                delete table[entry.name];
            }
        }

        /**
         * task 32: a write to a system variable on openccu-lite - setValue of VALUE on Logic's
         * interface, cast as the CCU path casts it; the addon refuses what the variable does not take.
         * @param {string} name
         * @param {*} value
         * @returns {Promise<object>} the variable
         */
        setLogicVariable(name, value) {
            return this.whenLogicKnown().then(() => {
                const unavailable = this.logicUnavailable('system variables');
                if (unavailable) {
                    throw unavailable;
                }

                const sysvar = this.sysvar[name];
                if (!sysvar || sysvar.iface !== this.logicIface) {
                    throw new Error('setVariable ' + name + ' unknown');
                }

                const shape = logic.variableShape(this.logicDescription(sysvar.address, 'VALUE'), sysvar.value);
                const cast = logic.castVariable(value, shape);
                this.logger.debug('setVariable', name, sysvar.address, JSON.stringify(cast));
                return this.methodCall(this.logicIface, 'setValue', [sysvar.address, 'VALUE', cast]).then(() => sysvar);
            });
        }

        /**
         * task 32: a program on openccu-lite: ACTIVE, or RUN_THEN - what the CCU's ProgramExecute()
         * does, the first "Then" without the conditions (the addon's interface calls it the CCU's
         * "Start"); RUN would evaluate the conditions first.
         * @param {string} name
         * @param {string} datapoint ACTIVE | RUN_THEN
         * @param {boolean} value
         * @returns {Promise<object>} the program
         */
        logicProgramCall(name, datapoint, value) {
            return this.whenLogicKnown().then(() => {
                const unavailable = this.logicUnavailable('programs');
                if (unavailable) {
                    throw unavailable;
                }

                const program = this.program[name];
                if (!program || program.iface !== this.logicIface) {
                    throw new Error(
                        (datapoint === 'ACTIVE' ? 'programActive ' : 'programExecute ') + name + ' not found',
                    );
                }

                return this.methodCall(this.logicIface, 'setValue', [program.address, datapoint, value]).then(() => {
                    if (datapoint === 'ACTIVE') {
                        program.activePrevious = program.active;
                        program.active = value;
                        program.payload = value;
                        program.value = value;
                    } else {
                        program.ts = now();
                    }

                    return program;
                });
            });
        }

        /**
         *
         * @param iface
         * @returns {Promise<any>}
         */
        /**
         * Drop an rpc client and stop its reconnect timer (binrpc >= 4.3.0 has
         * close(); the xmlrpc client holds no timer). Without this a replaced
         * client kept reconnecting in the background for the life of the process.
         * @param iface
         */
        closeClient(iface) {
            const client = this.clients[iface];
            if (!client) {
                return;
            }

            delete this.clients[iface];
            if (typeof client.close === 'function') {
                try {
                    client.close();
                } catch (error) {
                    this.logger.debug('close rpc client ' + iface + ': ' + error.message);
                }
            }
        }

        createClient(iface, {quiet = false} = {}) {
            return new Promise((resolve) => {
                const {rpc, port, path, protocol, auth, user, pass, tls, inSecure} = this.ifaceTypes[iface];
                const clientOptions = {};
                if (path) {
                    clientOptions.url = protocol + '://' + this.host + ':' + port + '/' + path;
                } else {
                    clientOptions.host = this.host;
                    clientOptions.port = port;
                }

                if (auth) {
                    clientOptions.basic_auth = {user, pass};
                }

                clientOptions.rejectUnauthorized = !inSecure; // https://github.com/baalexander/node-xmlrpc/issues/84

                if (tls) {
                    this.clients[iface] = rpc.createSecureClient(clientOptions);
                } else {
                    this.clients[iface] = rpc.createClient(clientOptions);
                }

                this.logger[quiet ? 'debug' : 'info'](
                    'rpc client ' +
                        iface +
                        ' ' +
                        (protocol === 'binrpc' ? 'binrpc' : tls ? 'xmlrpc/tls' : 'xmlrpc') +
                        ' ' +
                        this.host +
                        ':' +
                        port +
                        (path ? '/' + path : ''),
                );
                if (this.methodCallQueue[iface]) {
                    this.methodCallQueue[iface].forEach((c) => {
                        this.methodCall(iface, c[0], c[1]).then(c[2]).catch(c[3]);
                    });
                    delete this.methodCallQueue[iface];
                }

                resolve(iface);
            });
        }

        /**
         *
         * @param iface
         * @returns {Promise<any>}
         */
        rpcInit(iface, {retry = false} = {}) {
            return new Promise((resolve, reject) => {
                const initUrl = this.rpcServer(iface);
                const hash = base62(crypto.createHash('sha1').update(initUrl).digest()).slice(0, 6);
                const initId = 'nr_' + hash + '_' + iface;
                this.lastEvent[iface] = now();

                const {protocol, port} = this.ifaceTypes[iface];
                // task 11: a retry logs its attempt at debug level
                this.logger[retry ? 'debug' : 'info'](
                    'init ' +
                        iface +
                        ' (' +
                        (protocol === 'binrpc' ? 'binrpc' : 'xmlrpc') +
                        ' ' +
                        this.host +
                        ':' +
                        port +
                        ') callback ' +
                        initUrl +
                        ' ' +
                        initId,
                );
                if (retry) {
                    // a fresh client: the one created after the failure (binrpc) may
                    // still wait for its own reconnect timer and fail the write at once
                    this.closeClient(iface);
                    this.createClient(iface, {quiet: true});
                }

                // B-37: listDevices/newDevices while this init runs or shortly after belong to it
                this.initState[iface] = {inFlight: true, at: 0, reinit: false};
                // a failed init is logged by the retry (InitRetry), not here
                this.methodCall(iface, 'init', [initUrl, initId], {quiet: true})
                    .then(() => {
                        this.initState[iface] = {inFlight: false, at: now(), reinit: false};
                        // the ping/re-init liveness starts after a successful init only;
                        // a failed one is retried by rpcInitFailed (task 11)
                        if (this.ifaceTypes[iface].ping && !this.closing) {
                            this.rpcCheckInit(iface);
                            this.startLiveness(iface);
                        }

                        if (iface === 'CUxD') {
                            this.getDevices(iface)
                                .then(() => resolve(iface))
                                .catch(() => resolve(iface));
                        } else if (['BidCos-RF', 'BidCos-Wired', 'HmIP-RF'].includes(iface)) {
                            this.methodCall(iface, 'getLinks', [])
                                .then((res) => {
                                    this.links[iface] = res;
                                    resolve(iface);
                                })
                                .catch(() => resolve(iface));
                        } else {
                            resolve(iface);
                        }
                    })
                    .catch((error) => {
                        this.initState[iface] = {inFlight: false, at: 0, reinit: false};
                        reject(error);
                    });
            });
        }

        /**
         * B-37: the interface process called listDevices or newDevices. Outside our own init it
         * restarted and kept the subscription: hmipserver restores its subscribers from its
         * handlers file, calls listDevices and newDevices on them and answers their pings (the
         * PONG arrives, so neither the liveness ping nor the 600 s watchdog fires), but delivers
         * no event to such a kept subscription until a fresh init (openccu-lite B-286, measured).
         * So init again at once. A device paired while Node-RED runs costs one init the same way.
         * @param iface
         * @param {string} method
         * @returns {boolean} whether a fresh init was started
         */
        keptSubscription(iface, method) {
            const type = this.ifaceTypes[iface];
            const state = this.initState[iface];
            if (this.closing || !type || !type.enabled || !type.init) {
                return false;
            }

            // never subscribed, an init running or already started for this restart
            if (!state || state.inFlight || state.reinit || !state.at) {
                return false;
            }

            if (this.initRetry[iface] && this.initRetry[iface].pending) {
                return false;
            }

            if (now() - state.at < this.initGrace) {
                return false;
            }

            state.reinit = true;
            this.logger.info(
                iface +
                    ': ' +
                    method +
                    ' outside our init - the interface process restarted and kept the subscription, subscribing afresh',
            );
            this.rpcInit(iface)
                .then(() => this.rpcInitSucceeded(iface))
                .catch((error) => this.rpcInitFailed(iface, error));
            return true;
        }

        /**
         * Returns the links of a specific channel
         * @param {String} iface
         * @param {String} address
         * @param {Boolean} receiver direction: true=RECEIVER, false=SENDER
         * @returns {Array}
         */
        getLinks(iface, address, receiver) {
            const links = [];
            if (this.links[iface]) {
                this.links[iface].forEach((link) => {
                    if (link[receiver ? 'RECEIVER' : 'SENDER'] === address) {
                        links.push(link[receiver ? 'SENDER' : 'RECEIVER']);
                    }
                });
            }

            return links;
        }

        /**
         *
         * @param iface
         * @returns {Promise<any>}
         */
        getDevices(iface) {
            return new Promise((resolve, reject) => {
                this.methodCall(iface, 'listDevices', [])
                    .then((devices) => {
                        if (!this.metadata.devices[iface]) {
                            this.metadata.devices[iface] = {};
                        }

                        const knownDevices = [];
                        const summary = {total: 0, added: 0, changed: 0, removed: 0};
                        devices.forEach((device) => {
                            if (!device || typeof device.ADDRESS !== 'string' || !device.TYPE) {
                                return;
                            }

                            knownDevices.push(device.ADDRESS);
                            const known = this.metadata.devices[iface][device.ADDRESS];
                            if (!known) {
                                this.newDevice(iface, device);
                                summary.added += 1;
                            } else if (deviceChanged(known, device)) {
                                // task 9: a TYPE/VERSION change since the cache was written
                                this.newDevice(iface, device);
                                summary.changed += 1;
                            }
                        });

                        Object.keys(this.metadata.devices[iface]).forEach((addr) => {
                            if (!knownDevices.includes(addr)) {
                                this.deleteDevice(iface, addr);
                                summary.removed += 1;
                            }
                        });

                        summary.total = Object.keys(this.metadata.devices[iface]).length;
                        if (summary.added || summary.changed || summary.removed) {
                            this.saveMetadata();
                        }

                        if (summary.removed) {
                            this.scheduleValuesPrune();
                        }

                        resolve(summary);
                    })
                    .catch(reject);
            });
        }

        /**
         * task 9: re-read the device table of every connected interface from its
         * process (the button in the connection node's dialog). New and changed
         * devices get their paramset descriptions fetched, vanished ones go.
         * @returns {Promise<object>} per interface: total, added, changed, removed - or an error text
         */
        rereadDevices() {
            const ifaces = Object.keys(this.ifaceTypes).filter(
                (iface) =>
                    this.ifaceTypes[iface].enabled &&
                    (this.ifaceTypes[iface].init || this.ifaceTypes[iface].addonIface) &&
                    iface !== 'CUxD',
            );
            this.logger.info('re-reading device data:', ifaces.join(', '));
            return Promise.all(
                ifaces.map((iface) =>
                    this.getDevices(iface)
                        .then((summary) => [iface, summary])
                        .catch((error) => [iface, {error: error.message || String(error)}]),
                ),
            ).then((entries) => {
                const summary = {};
                entries.forEach(([iface, result]) => {
                    summary[iface] = result;
                });
                this.logger.info('device data re-read', JSON.stringify(summary));
                return summary;
            });
        }

        /**
         * B-29: the liveness ping of an interface with a `pingInterval` (HmIP-RF).
         * hmipserver forgets its clients when it restarts and does not tell them:
         * `init` had succeeded, so nothing failed, and the events simply stopped
         * until the 600 s silence timeout of rpcCheckInit(). After `pingInterval`
         * seconds without an event a `ping` goes out; when no event (the PONG)
         * arrives within `pongTimeout` seconds the subscription is lost and `init`
         * is called again at once - task 11's retry then covers the time the
         * process is down. Only an event counts as proof; a device callback
         * (newDevices after a restart) triggers the ping instead. An interface
         * that never delivered an event since its init is not re-subscribed by
         * this (a callback address the CCU cannot reach would cost an init, and
         * hmipserver's full newDevices re-send, every 40 s).
         * @param iface
         */
        startLiveness(iface) {
            const {pingInterval} = this.ifaceTypes[iface] || {};
            if (!pingInterval || !this.rpcPingEnabled || this.closing) {
                return;
            }

            this.stopLiveness(iface);
            this.liveness[iface] = {initAt: now(), pingAt: 0, timer: null, pongTimer: null, quietLogged: false};
            this.scheduleLiveness(iface, pingInterval * 1000);
        }

        /** @param iface */
        stopLiveness(iface) {
            const state = this.liveness[iface];
            if (state) {
                clearTimeout(state.timer);
                clearTimeout(state.pongTimer);
                delete this.liveness[iface];
            }
        }

        /**
         * @param iface
         * @param {number} delay ms until the next check
         */
        scheduleLiveness(iface, delay) {
            const state = this.liveness[iface];
            if (!state) {
                return;
            }

            clearTimeout(state.timer);
            state.timer = setTimeout(() => this.livenessCheck(iface), Math.max(delay, 100));
        }

        /** @param iface */
        livenessCheck(iface) {
            const state = this.liveness[iface];
            if (!state || this.closing) {
                return;
            }

            const {pingInterval} = this.ifaceTypes[iface];
            const sinceEvent = now() - (this.lastRealEvent[iface] || 0);
            if (sinceEvent < pingInterval * 1000) {
                // events arrive: the subscription is alive, no ping needed
                this.scheduleLiveness(iface, pingInterval * 1000 - sinceEvent);
                return;
            }

            this.livenessPing(iface);
        }

        /** @param iface */
        livenessPing(iface) {
            const state = this.liveness[iface];
            if (!state || state.pongTimer || this.closing) {
                return;
            }

            const {pongTimeout} = this.ifaceTypes[iface];
            clearTimeout(state.timer);
            state.pingAt = now();
            this.logger.debug('liveness ping', iface);
            state.pongTimer = setTimeout(() => this.livenessPongMissing(iface), pongTimeout * 1000);
            this.methodCall(iface, 'ping', ['nr'], {quiet: true}).catch((error) => {
                // the process itself does not answer: no need to wait for the PONG
                const current = this.liveness[iface];
                if (current && current.pongTimer) {
                    clearTimeout(current.pongTimer);
                    current.pongTimer = null;
                    this.livenessLost(iface, 'ping failed: ' + (error && error.message ? error.message : error));
                }
            });
        }

        /** the PONG did not arrive in time @param iface */
        livenessPongMissing(iface) {
            const state = this.liveness[iface];
            if (!state) {
                return;
            }

            state.pongTimer = null;
            const {pingInterval, pongTimeout} = this.ifaceTypes[iface];
            if (!this.lastRealEvent[iface] || this.lastRealEvent[iface] < state.initAt) {
                // never an event since the init: do not re-subscribe on that alone
                if (!state.quietLogged) {
                    state.quietLogged = true;
                    this.logger.debug(
                        'liveness',
                        iface,
                        'no PONG within ' + pongTimeout + ' s and no event since init - not subscribing again',
                    );
                }

                this.scheduleLiveness(iface, pingInterval * 1000);
                return;
            }

            this.livenessLost(iface, 'no answer to a ping within ' + pongTimeout + ' s');
        }

        /**
         * The subscription is lost: init again at once.
         * @param iface
         * @param {string} reason
         */
        livenessLost(iface, reason) {
            if (!this.liveness[iface] || this.closing) {
                return;
            }

            this.stopLiveness(iface);
            this.logger.warn(iface + ': ' + reason + ' - subscribing again');
            this.hadTimeout.add(iface);
            this.setIfaceStatus(iface, false, true);
            this.rpcInit(iface)
                .then(() => {
                    this.logger.info(iface + ' subscribed again');
                    this.rpcInitSucceeded(iface);
                })
                .catch((error) => this.rpcInitFailed(iface, error));
        }

        /**
         * An event arrived (PONG included): the subscription delivers.
         * @param iface
         */
        livenessEvent(iface) {
            this.lastRealEvent[iface] = now();
            const state = this.liveness[iface];
            if (state && state.pongTimer) {
                clearTimeout(state.pongTimer);
                state.pongTimer = null;
                this.scheduleLiveness(iface, this.ifaceTypes[iface].pingInterval * 1000);
            }
        }

        /**
         * A device callback (newDevices, deleteDevices, ...) arrived. After a
         * restart hmipserver sends newDevices to the read-back handler about
         * 16 s in, before any event: ask for the PONG at once instead of
         * waiting for the interval.
         * @param iface
         */
        deviceCallback(iface) {
            const state = this.liveness[iface];
            if (state && !state.pongTimer && !this.closing) {
                this.livenessPing(iface);
            }
        }

        /**
         *
         * @param iface
         */
        rpcCheckInit(iface) {
            if (!this.rpcPingEnabled) {
                return;
            }

            // task 9 (old B-11): the watchdog used to return here for an interface without
            // devices in the cache, so such an interface never pinged and never re-initialised
            // after a CCU reboot. It pings now; it re-initialises only when the interface has
            // devices or has ever delivered an event (a PONG counts) - a process that answers
            // no ping at all is not asked to init every timeout.
            const hasDevices = Boolean(
                this.metadata.devices[iface] && Object.keys(this.metadata.devices[iface]).length > 0,
            );
            const mayReinit = hasDevices || Boolean(this.lastRealEvent[iface]);

            clearTimeout(this.rpcPingTimer[iface]);
            const pingTimeout = this.ifaceTypes[iface].pingTimeout || this.rpcPingTimeout;
            const elapsed = Math.round((now() - (this.lastEvent[iface] || 0)) / 1000);
            this.logger.debug('rpcCheckInit', iface, elapsed, pingTimeout);
            if (elapsed > pingTimeout && mayReinit) {
                this.hadTimeout.add(iface);
                this.setIfaceStatus(iface, false);
                this.logger.warn('ping timeout', iface, elapsed);
                this.rpcInit(iface)
                    .then(() => this.rpcInitSucceeded(iface))
                    .catch((error) => this.rpcInitFailed(iface, error));
                return;
            }

            if (elapsed >= pingTimeout / 2) {
                //this.logger.trace('ping', iface, elapsed);
                this.methodCall(iface, 'ping', ['nr']).catch(() => {
                    this.setIfaceStatus(iface, false);
                });
            }

            this.rpcPingTimer[iface] = setTimeout(() => {
                this.rpcCheckInit(iface);
            }, pingTimeout * 250);
        }

        /**
         *
         * @returns {*}
         */
        rpcClose() {
            this.logger.debug('rpcClose');
            const calls = [];
            Object.keys(this.clients).forEach((iface) => {
                // an interface still waiting for its process never took our init
                if (this.ifaceTypes[iface].init && !this.ifaceWaiting[iface]) {
                    this.logger.debug('queue de-init ' + iface + ' ' + this.initUrl(iface));
                    calls.push(() => {
                        return new Promise((resolve) => {
                            this.logger.debug('de-init ' + iface + ' ' + this.initUrl(iface));
                            this.methodCall(iface, 'init', [this.initUrl(iface), ''])
                                .then(() => {
                                    this.logger.info('de-init ' + iface + ' ' + this.initUrl(iface) + ' done');
                                    resolve();
                                })
                                .catch((error) => {
                                    this.logger.error(
                                        'de-init ' + iface + ' ' + this.initUrl(iface) + ' failed ' + error,
                                    );
                                    resolve();
                                });
                        });
                    });
                }
            });

            callbackPorts.forEach((holder, port) => {
                if (holder.node === this) {
                    callbackPorts.delete(port);
                }
            });

            this.logger.debug('queue binrpc server closing');
            calls.push(() => {
                return new Promise((resolve) => {
                    this.logger.debug('binrpc server closing');
                    let timeout;
                    if (this.servers.binrpc && this.servers.binrpc.server) {
                        timeout = setTimeout(() => {
                            this.logger.error('binrpc server close timeout');
                            resolve();
                        }, 2000);
                        this.servers.binrpc.server.close(() => {
                            clearTimeout(timeout);
                            this.logger.info('binrpc server closed');
                            resolve();
                        });
                    } else {
                        clearTimeout(timeout);
                        resolve();
                    }
                });
            });

            this.logger.debug('xmlrpc binrpc server closing');
            calls.push(() => {
                return new Promise((resolve) => {
                    this.logger.debug('xmlrpc server closing');
                    let timeout;
                    if (this.servers.http && this.servers.http.close) {
                        timeout = setTimeout(() => {
                            delete this.servers.http;
                            this.logger.error('xmlrpc server close timeout');
                            resolve();
                        }, 2000);
                        this.logger.debug('xmlrpc server closing');
                        this.servers.http.close(() => {
                            clearTimeout(timeout);
                            this.logger.info('xmlrpc server closed');
                            resolve();
                        });
                    } else {
                        clearTimeout(timeout);
                        resolve();
                    }
                });
            });

            // last: the clients themselves, so their reconnect timers die with the
            // node (a redeploy used to leave every binrpc client reconnecting)
            calls.push(() => {
                Object.keys(this.clients).forEach((iface) => {
                    this.closeClient(iface);
                });
                return Promise.resolve();
            });

            this.logger.debug('shutdown tasks: ' + calls.length);
            return calls.reduce((p, task) => p.then(task), Promise.resolve());
        }

        /**
         *
         * @param iface
         * @returns {string}
         */
        initUrl(iface) {
            const {protocol} = this.ifaceTypes[iface];
            const port = protocol === 'binrpc' ? this.rpcBinPort : this.rpcXmlPort;
            return protocol + '://' + (this.rpcInitAddress || this.rpcServerHost) + ':' + port;
        }

        /**
         * The callback server of a protocol could not listen (the port is taken, the address is
         * gone): the interfaces that use it show why, the log names the port and who holds it, and
         * the rest of the runtime keeps running.
         * @param {string} protocol binrpc, http or https
         * @param {number} port the callback port
         * @param {Error} err the socket's error
         */
        callbackServerError(protocol, port, err) {
            const kind = protocol === 'binrpc' ? 'BINRPC' : 'XMLRPC';
            let text;
            if (err && err.code === 'EADDRINUSE') {
                const holder = callbackPorts.get(port);
                const other = holder && holder.node !== this ? holder.node : null;
                const name = other ? '"' + (other.name || other.id) + '" (' + other.id + ')' : '';
                this.logger.error(
                    kind +
                        ' listening port ' +
                        port +
                        ' is already in use' +
                        (other
                            ? ' by the ccu-connection config node ' + name
                            : ' by another process or an older ccu-connection config node') +
                        ' - give this config node "' +
                        (this.name || this.id) +
                        '" (' +
                        this.id +
                        ') another ' +
                        kind +
                        ' listening port, or delete one of the two',
                );
                text = 'port ' + port + ' in use' + (other ? ' by ' + (other.name || other.id) : '');
            } else {
                const message = (err && err.message) || String(err);
                this.logger.error(kind + ' server on port ' + port + ': ' + message);
                text = kind + ' server: ' + ((err && err.code) || message);
            }

            Object.keys(this.ifaceTypes).forEach((iface) => {
                if (this.enabledIfaces.includes(iface) && this.ifaceTypes[iface].protocol === protocol) {
                    this.serverError[iface] = text;
                    this.ifaceError[iface] = text;
                    this.ifaceStatus[iface] = false;
                }
            });
            this.pushStatus();
        }

        /**
         *
         * @param iface
         * @returns {string}
         */
        rpcServer(iface) {
            const url = this.initUrl(iface);
            const {rpc, protocol} = this.ifaceTypes[iface];
            const port = protocol === 'binrpc' ? this.rpcBinPort : this.rpcXmlPort;
            if (!this.servers[protocol]) {
                this.servers[protocol] = rpc.createServer({host: this.rpcServerHost, port}, () => {
                    // Todo homematic-xmlrpc and binrpc module: clarify onListening callback params
                    this.logger.info(protocol === 'binrpc' ? 'binrpc' : 'xmlrpc', 'server listening on', url);
                    callbackPorts.set(port, {node: this, protocol});
                    this.serverError[iface] = null;
                });
                if (this.servers[protocol].httpServer) {
                    // hmipserver delivers its events through a pooled HTTP keep-alive client whose idle
                    // timeout is 1200 s, and sends the next event on a pooled connection without
                    // checking it. Node closes an idle keep-alive connection after 5 s by default, so
                    // at the idle boundary the two raced: the event went out onto a socket this side was
                    // closing, hmipserver logged "Connection reset" and the event was lost, a few times a
                    // day. The callback server keeps an idle connection longer than the client pool
                    // does, so it is always the client that lets go.
                    this.servers[protocol].httpServer.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
                    this.servers[protocol].httpServer.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 5000;
                }

                // Both modules re-emit the errors of their listening socket on the server object.
                // The listener sits there: binrpc >= 4.2 re-emits on its Server, and an 'error'
                // without a listener is thrown - a taken callback port (EADDRINUSE) ended the
                // whole Node-RED process instead of this connection.
                this.servers[protocol].on('error', (err) => this.callbackServerError(protocol, port, err));

                Object.keys(this.rpcMethods).forEach((method) => {
                    this.servers[protocol].on(method, (err, parameters, callback) => {
                        if (err) {
                            this.logger.error('rpc <', protocol, method, err);
                        }

                        this.logger.debug('rpc <', protocol, method, JSON.stringify(parameters));
                        const handler = method === 'event' ? 'eventSingle' : method;

                        if (isIterable(parameters)) {
                            this.callRpcMethod(handler, err, parameters, callback);
                        } else {
                            this.logger.error(
                                'rpc <',
                                protocol,
                                'method',
                                method,
                                'params not iterable',
                                JSON.stringify(parameters),
                            );
                            callback(null, this.rpcDefaultAnswer(method));
                        }
                    });
                });
                this.servers[protocol].on('NotFound', (method, parameters) => {
                    this.logger.error('rpc <', protocol, 'method', method, 'not found:', JSON.stringify(parameters));
                });
            }

            return url;
        }

        /**
         *
         * @param iface
         * @param device
         * @param paramset
         * @returns {string}
         */
        paramsetName(iface, device, paramset) {
            let cType = '';
            let d;
            if (device) {
                if (device.PARENT) {
                    // channel
                    cType = device.TYPE;
                    d = this.metadata.devices[iface][device.PARENT];
                } else {
                    // device
                    d = device;
                }

                if (paramset.match(/[\da-f]+:\d+/i)) {
                    paramset = 'LINK';
                }

                if (d) {
                    return [iface, d.TYPE, d.FIRMWARE, d.VERSION, cType, paramset].join('/');
                }
            }
        }

        paramsQueuePush(iface, device, paramset = 'MASTER') {
            this.paramsQueue.push({
                iface,
                address: device.ADDRESS,
                paramset,
            });
        }

        paramsQueueShift() {
            const item = this.paramsQueue.shift();
            if (item) {
                const {iface, address, paramset} = item;
                this.methodCall(iface, 'getParamset', [address, paramset])
                    .then((res) => {
                        this.params[paramset][address] = res;
                    })
                    .catch((error) => this.logger.error(error))
                    .then(() => {
                        clearTimeout(this.getParamsTimeout);
                        this.getParamsTimeout = setTimeout(() => {
                            this.paramsQueueShift();
                        }, 200);
                    })
                    .catch(() => {});
            } else {
                this.logger.debug(JSON.stringify(this.params));
            }
        }

        /**
         *
         * @param iface
         * @param device
         */
        paramsetQueuePush(iface, device) {
            if (device && device.PARAMSETS) {
                device.PARAMSETS.forEach((paramset) => {
                    const name = this.paramsetName(iface, device, paramset);
                    if (name && !this.paramsetDescriptions[name] && !this.paramsetFileMissing.has(name)) {
                        // task 28: the file may have it - one pass after this burst of pushes (a
                        // device list arrives as one callback), not one parse per device
                        this.paramsetFilePassSoon();
                    }

                    if (
                        !this.paramsetDescriptions[name] &&
                        // B-36: once per description key in the queue, and never again
                        // for an address/paramset the interface refused in this run
                        !this.paramsetFailed.has(iface + '/' + device.ADDRESS + '/' + paramset) &&
                        !(name && this.paramsetQueue.some((item) => item.name === name))
                    ) {
                        this.paramsetQueue.push({
                            iface,
                            name,
                            address: device.ADDRESS,
                            paramset,
                        });
                    }
                });
            }

            clearTimeout(this.getParamsetTimeout);
            this.getParamsetTimeout = setTimeout(() => {
                this.paramsetQueueShift();
            }, 1000);
        }

        /**
         *
         */
        paramsetQueueShift() {
            this.logger.debug('paramsetQueueShift');
            if (!this.paramsetPending) {
                this.paramsetPending = true;
            }

            const item = this.paramsetQueue.shift();
            if (item) {
                const {iface, name, address, paramset} = item;

                if (!this.paramsetDescriptions[name] && name && !this.paramsetFileMissing.has(name)) {
                    // task 28: the file first - one parse takes every name the device table
                    // needs by now, the rest is asked of the interface
                    try {
                        this.paramsetsFromFile([name]);
                    } catch (error) {
                        this.logger.error('error loading paramsets ' + error.message);
                        this.paramsetFileMissing.add(name);
                    }
                }

                if (this.paramsetDescriptions[name]) {
                    //this.logger.trace('paramset', name, 'already known');
                    this.paramsetPending = false;
                    clearTimeout(this.getParamsetTimeout);
                    setImmediate(() => this.paramsetQueueShift());
                } else {
                    this.methodCall(iface, 'getParamsetDescription', [address, paramset], {quiet: true})
                        .then((res) => {
                            //this.logger.trace('paramsetDescription', name);
                            this.newParamsetDescription = true;
                            this.paramsetDescriptions[name] = res;
                            this.paramsetNew[name] = res;
                            if (iface === this.logicIface) {
                                this.refreshLogicShapesSoon();
                            }

                            this.paramsetFileMissing.delete(name);
                            // saved once the queue is through (or at stop): every save rewrites the
                            // whole file, 14 MB and more - one every 30 descriptions was a dozen
                            // rewrites for a system whose firmwares the shipped file lacks
                        })
                        .catch((error) => {
                            // B-36: one line naming the address and the paramset; a
                            // fault is remembered, a transport error may be retried
                            if (error && error.faultCode !== undefined) {
                                this.paramsetFailed.add(iface + '/' + address + '/' + paramset);
                                this.logger.warn(
                                    'getParamsetDescription',
                                    iface,
                                    address,
                                    paramset,
                                    'fault',
                                    error.faultCode,
                                    error.faultString || error.message,
                                    '- not asked again until the device is added anew',
                                );
                            } else {
                                this.logger.error(
                                    'getParamsetDescription',
                                    iface,
                                    address,
                                    paramset,
                                    error && error.message ? error.message : error,
                                );
                            }
                        })
                        .then(() => {
                            this.paramsetPending = false;
                            clearTimeout(this.getParamsetTimeout);
                            this.getParamsetTimeout = setTimeout(() => {
                                this.paramsetQueueShift();
                            }, 200);
                        })
                        .catch(() => {});
                }
            } else {
                this.paramsetPending = false;
                if (this.newParamsetDescription) {
                    this.newParamsetDescription = false;
                    this.saveParamsets();
                }

                this.paramsQueueShift();
            }
        }

        /**
         * getParamsetDescription without asking the interface for a missing one (task 36: the
         * values cache's messages are built at start, before any interface is connected)
         * @param iface
         * @param device
         * @param paramset
         * @param parameter
         * @returns {*}
         */
        peekParamsetDescription(iface, device, paramset, parameter) {
            const descriptions = this.paramsetDescriptions[this.paramsetName(iface, device, paramset)];
            if (!descriptions) {
                return {};
            }

            return parameter ? descriptions[parameter] : descriptions;
        }

        /**
         *
         * @param iface
         * @param device
         * @param paramset
         * @param param
         * @returns {*}
         */
        getParamsetDescription(iface, device, paramset, parameter) {
            const name = this.paramsetName(iface, device, paramset);
            if (this.paramsetDescriptions[name]) {
                if (parameter) {
                    return this.paramsetDescriptions[name][parameter];
                }

                return this.paramsetDescriptions[name];
            }

            this.paramsetQueuePush(iface, device);
            return {};
        }

        /**
         * Takes a device description into the device table.
         * @param iface
         * @param device
         * @returns {boolean} whether the table changed: the device is new, or its data changed
         *   (a description equal to the cached one, as the lite-rpc stream's snapshot sends at
         *   every connect, changes nothing - task 24)
         */
        newDevice(iface, device) {
            if (!this.metadata.devices[iface]) {
                this.metadata.devices[iface] = {};
            }

            if (!this.metadata.types[iface]) {
                this.metadata.types[iface] = {};
            }

            const known = this.metadata.devices[iface][device.ADDRESS];
            if (known && deviceChanged(known, device)) {
                // task 9 (#146, #181): a channel whose TYPE (or the device's VERSION/FIRMWARE)
                // changed in place kept its old datapoints; the paramset key changes with
                // it, so the description is fetched anew below, and the old type list
                // forgets the address
                this.logger.info(
                    'device data changed',
                    iface,
                    device.ADDRESS,
                    known.TYPE + '/' + (known.FIRMWARE || '-') + '/' + (known.VERSION || '-'),
                    '->',
                    device.TYPE + '/' + (device.FIRMWARE || '-') + '/' + (device.VERSION || '-'),
                );
                if (this.metadata.types[iface][known.TYPE]) {
                    this.metadata.types[iface][known.TYPE] = this.metadata.types[iface][known.TYPE].filter(
                        (addr) => addr !== device.ADDRESS,
                    );
                    if (this.metadata.types[iface][known.TYPE].length === 0) {
                        delete this.metadata.types[iface][known.TYPE];
                    }
                }
            } else if (known) {
                this.logger.trace('newDevice (already known)', iface, device.ADDRESS);
            } else {
                this.logger.debug('newDevice', iface, device.ADDRESS);
            }

            const changed = !known || deviceChanged(known, device);
            if (changed) {
                // B-36: a device added anew (re-paired, or its data changed) is asked again
                this.forgetParamsetFailures(iface, device.ADDRESS);
            }

            this.metadata.devices[iface][device.ADDRESS] = device;

            if (!device.TYPE) {
                // TODO rethink.
                throw new Error('device type undefined: ' + JSON.stringify(device));
            }

            if (!this.metadata.types[iface][device.TYPE]) {
                this.metadata.types[iface][device.TYPE] = [device.ADDRESS];
            } else if (!this.metadata.types[iface][device.TYPE].includes(device.ADDRESS)) {
                // an address already listed stays listed with the others (the old
                // else branch replaced the whole list with it)
                this.metadata.types[iface][device.TYPE].push(device.ADDRESS);
            }

            if (device.TYPE === 'MULTI_MODE_INPUT_TRANSMITTER') {
                //this.paramsQueuePush(iface, device);
            }

            this.paramsetQueuePush(iface, device);
            return changed;
        }

        /**
         *
         * @param iface
         * @param device
         */
        deleteDevice(iface, device) {
            this.logger.debug('deleteDevice', iface, device);
            if (iface === this.logicIface) {
                this.forgetLogicObject(device);
            }
            const known = this.metadata.devices[iface] && this.metadata.devices[iface][device];
            if (this.metadata.devices[iface]) {
                delete this.metadata.devices[iface][device];
            }

            // B-36: nothing of a deleted device is fetched or listed by type any more -
            // its queued descriptions (with those of its channels) and its address in
            // metadata.types go with it. Its cached values go with the next
            // scheduleValuesPrune(): hmipserver has been seen to answer an init with
            // deleteDevices and newDevices for every device it has (eq-3/occu#45), so
            // a value dropped here could belong to a device that is back a moment later.
            const ofDevice = (address) => address === device || address.startsWith(device + ':');
            this.paramsetQueue = this.paramsetQueue.filter((item) => item.iface !== iface || !ofDevice(item.address));
            this.paramsQueue = this.paramsQueue.filter((item) => item.iface !== iface || !ofDevice(item.address));

            const types = this.metadata.types && this.metadata.types[iface];
            if (types) {
                const typeNames = known && known.TYPE ? [known.TYPE] : Object.keys(types);
                typeNames.forEach((type) => {
                    if (Array.isArray(types[type])) {
                        types[type] = types[type].filter((addr) => addr !== device);
                        if (types[type].length === 0) {
                            delete types[type];
                        }
                    }
                });
            }
        }

        /**
         * B-36: the device table decides which cached values and type lists are
         * kept - at the start the cache files may still hold a device that was
         * deleted while Node-RED was not running.
         */
        pruneCaches() {
            const types = (this.metadata && this.metadata.types) || {};
            Object.keys(types).forEach((iface) => {
                const devices = this.metadata.devices && this.metadata.devices[iface];
                if (!devices) {
                    return;
                }

                Object.keys(types[iface]).forEach((type) => {
                    if (!Array.isArray(types[iface][type])) {
                        return;
                    }

                    types[iface][type] = types[iface][type].filter((addr) => devices[addr]);
                    if (types[iface][type].length === 0) {
                        delete types[iface][type];
                    }
                });
            });

            const pruned = this.pruneValues();
            if (pruned) {
                this.logger.info('values cache: dropped', pruned, 'values of devices not in the device table');
                this.saveValues(true);
            }
        }

        /**
         * B-36: prune the values cache against the device table a few seconds after
         * the last deleteDevices or ReGa getValues - once hmipserver's
         * deleteDevices/newDevices pair of an init has settled, and after ReGa
         * reported the datapoints it keeps of a deleted device again.
         */
        scheduleValuesPrune() {
            clearTimeout(this.valuesPruneTimer);
            this.valuesPruneTimer = setTimeout(() => {
                this.valuesPruneTimer = null;
                const pruned = this.pruneValues();
                if (pruned) {
                    this.logger.info('values cache: dropped', pruned, 'values of devices not in the device table');
                    this.saveValues(true);
                }
            }, this.valuesPruneDelay);
        }

        /**
         * B-36: drop cached values whose channel is not in its interface's device
         * table. An interface without a table (not read yet) keeps its values.
         * @returns {number} how many were dropped
         */
        pruneValues() {
            let pruned = 0;
            const tables = (this.metadata && this.metadata.devices) || {};
            Object.keys(this.values).forEach((datapointName) => {
                const [iface, channel] = datapointName.split('.');
                const devices = tables[iface];
                if (channel && devices && Object.keys(devices).length > 0 && !devices[channel]) {
                    delete this.values[datapointName];
                    pruned += 1;
                }
            });
            return pruned;
        }

        /**
         * B-36: a device added anew is asked for its descriptions again.
         * @param iface
         * @param address device or channel address
         */
        forgetParamsetFailures(iface, address) {
            const prefix = iface + '/' + address;
            for (const key of this.paramsetFailed) {
                if (key.startsWith(prefix + '/') || key.startsWith(prefix + ':')) {
                    this.paramsetFailed.delete(key);
                }
            }
        }

        /**
         *
         * @param iface
         * @returns {Array}
         */
        listDevices(iface) {
            const result = [];
            if (this.metadata.devices[iface]) {
                Object.keys(this.metadata.devices[iface]).forEach((addr) => {
                    const dev = this.metadata.devices[iface][addr];
                    // The CCU's own virtual remote control (HmIP-RCV-1, type HmIP-RCV-50) is listed
                    // like any other device. It was left out since CCU3 firmware 3.43.15 (2019),
                    // whose hmipserver failed on an answer that held it; current hmipservers do
                    // not, and without it every init made hmipserver log a handleIDMigration
                    // warning and send the whole virtual remote again with newDevices (task 13).

                    if (dev.TYPE === 'MULTI_MODE_INPUT_TRANSMITTER') {
                        //this.paramsQueuePush(iface, dev);
                    }

                    this.paramsetQueuePush(iface, this.metadata.devices[iface][addr]);
                    result.push(this.listDevicesAnswer(iface, this.metadata.devices[iface][addr]));
                });
            }

            return result;
        }

        /**
         *
         * @param iface
         * @param device
         * @returns {*}
         */
        listDevicesAnswer(iface, device) {
            switch (iface) {
                case 'HmIP-RF':
                // fallthrough by intention
                case 'VirtualDevices': {
                    const d = {
                        ADDRESS: device.ADDRESS,
                        VERSION: device.VERSION,
                        AES_ACTIVE: device.AES_ACTIVE,
                        CHILDREN: device.CHILDREN,
                        DIRECTION: device.DIRECTION,
                        FIRMWARE: device.FIRMWARE,
                        FLAGS: device.FLAGS,
                        GROUP: device.GROUP,
                        INDEX: device.INDEX,
                        INTERFACE: device.INTERFACE,
                        LINK_SOURCE_ROLES: device.LINK_SOURCE_ROLES,
                        LINK_TARGET_ROLES: device.LINK_TARGET_ROLES,
                        PARAMSETS: device.PARAMSETS,
                        PARENT: device.PARENT,
                        PARENT_TYPE: device.PARENT_TYPE,
                        RF_ADDRESS: device.RF_ADDRESS,
                        ROAMING: device.ROAMING,
                        RX_MODE: device.RX_MODE,
                        TEAM: device.TEAM,
                        TEAM_CHANNELS: device.TEAM_CHANNELS,
                        TEAM_TAG: device.TEAM_TAG,
                        TYPE: device.TYPE,
                    };
                    Object.keys(d).forEach((k) => {
                        if (typeof d[k] === 'undefined') {
                            delete d[k];
                        }

                        if (d[k] === '') {
                            // Würgaround https://github.com/eq-3/occu/issues/83
                            delete d[k];
                        }
                    });

                    return d;
                }

                default:
                    return {ADDRESS: device.ADDRESS, VERSION: device.VERSION};
            }
        }

        /**
         *
         * @param idInit
         * @returns {*}
         */
        getIfaceFromIdInit(idInit) {
            if (typeof idInit !== 'string') {
                return null;
            }

            if (idInit === 'CUxD') {
                return idInit;
            }

            const match = idInit.match(/^nr_[\da-zA-Z]{6}_([\w.-]+)$/);
            return match && this.ifaceTypes[match[1]] ? match[1] : null;
        }

        /**
         * B-32: the interface a callback call belongs to, or null with a debug line when the
         * first parameter is not one of our own init ids. Anything on the system can connect
         * to the callback ports on the loopback; such a call is answered, never thrown on.
         * @param {string} method
         * @param {Array} parameters
         * @returns {string|null}
         */
        rpcIface(method, parameters) {
            const [idInit] = parameters;
            const iface = this.getIfaceFromIdInit(idInit);
            if (!iface) {
                this.logger.debug('rpc <', method, 'unknown interface id', JSON.stringify(idInit));
            }

            return iface;
        }

        /**
         * B-32: what a callback call is answered with when it cannot be handled.
         * @param {string} method
         * @returns {Array|string}
         */
        rpcDefaultAnswer(method) {
            if (method === 'system.listMethods') {
                return Object.keys(this.rpcMethods);
            }

            if (method === 'listDevices' || method === 'system.multicall') {
                return [];
            }

            return '';
        }

        /**
         * B-32: run a callback handler so that a throw inside it is logged and answered
         * instead of ending the process (the RPC servers call us from an event emitter,
         * so an exception there is uncaught). The callback is answered exactly once.
         * @param {string} method the key in rpcMethods
         * @param {*} err
         * @param {Array} parameters
         * @param {function} callback
         */
        callRpcMethod(method, err, parameters, callback) {
            let answered = false;
            const answer = (error, result) => {
                if (!answered) {
                    answered = true;
                    callback(error, result);
                }
            };

            try {
                this.rpcMethods[method](err, parameters, answer);
            } catch (error) {
                this.logger.error(
                    'rpc <',
                    method,
                    'failed:',
                    error && error.message ? error.message : String(error),
                    JSON.stringify(parameters),
                );
                answer(null, this.rpcDefaultAnswer(method === 'eventSingle' ? 'event' : method));
            }
        }

        get rpcMethods() {
            return {
                'system.listMethods': (_, parameters, callback) => {
                    const iface = this.rpcIface('system.listMethods', parameters);
                    const res = Object.keys(this.rpcMethods);
                    if (iface) {
                        this.lastEvent[iface] = now();
                        this.setIfaceStatus(iface, true);
                    }

                    this.logger.debug('    >', iface, 'system.listMethods', JSON.stringify(res));
                    callback(null, res);
                },
                setReadyConfig: (_, parameters, callback) => {
                    const iface = this.rpcIface('setReadyConfig', parameters);
                    this.logger.debug('    >', iface, 'setReadyConfig ""');
                    callback(null, '');
                },
                updateDevice: (_, parameters, callback) => {
                    const iface = this.rpcIface('updateDevice', parameters);
                    this.logger.debug('    >', iface, 'updateDevice ""');
                    callback(null, '');
                    if (iface) {
                        this.deviceCallback(iface);
                    }
                },
                replaceDevice: (_, parameters, callback) => {
                    const iface = this.rpcIface('replaceDevice', parameters);
                    this.logger.debug('    >', iface, 'replaceDevice ""');
                    callback(null, '');
                    if (iface) {
                        this.deviceCallback(iface);
                    }
                },
                readdedDevice: (_, parameters, callback) => {
                    const iface = this.rpcIface('readdedDevice', parameters);
                    this.logger.debug('    >', iface, 'readdedDevice ""');
                    callback(null, '');
                    if (iface) {
                        this.deviceCallback(iface);
                    }
                },
                newDevices: (_, parameters, callback) => {
                    const [, devices] = parameters;
                    const iface = this.rpcIface('newDevices', parameters);

                    let changed = false;
                    if (iface && Array.isArray(devices)) {
                        devices.forEach((device) => {
                            if (device && typeof device.ADDRESS === 'string' && device.TYPE) {
                                if (this.newDevice(iface, device)) {
                                    changed = true;
                                }
                            } else {
                                this.logger.warn(
                                    'newDevices',
                                    iface,
                                    'skipping malformed entry',
                                    JSON.stringify(device),
                                );
                            }
                        });
                    }

                    this.logger.debug('    >', iface, 'newDevices ""');
                    callback(null, '');

                    if (changed) {
                        this.saveMetadata();
                    }

                    if (iface && iface === this.logicIface) {
                        this.logicAnnounced(devices);
                    }

                    // B-37: a restart that kept the subscription gets a fresh init, no ping
                    if (iface && !this.keptSubscription(iface, 'newDevices')) {
                        this.deviceCallback(iface);
                    }
                },
                deleteDevices: (_, parameters, callback) => {
                    const [, devices] = parameters;
                    const iface = this.rpcIface('deleteDevices', parameters);

                    let changed = false;
                    if (iface && Array.isArray(devices) && this.metadata.devices[iface]) {
                        devices.forEach((device) => {
                            if (typeof device === 'string' && this.metadata.devices[iface][device]) {
                                this.deleteDevice(iface, device);
                                changed = true;
                            }
                        });
                    }

                    this.logger.debug('    >', iface, 'deleteDevices ""');
                    callback(null, '');

                    if (changed) {
                        this.saveMetadata();
                        this.scheduleValuesPrune();
                    }

                    if (iface) {
                        this.deviceCallback(iface);
                    }
                },
                listDevices: (_, parameters, callback) => {
                    const iface = this.rpcIface('listDevices', parameters);
                    let res = [];
                    if (iface) {
                        this.lastEvent[iface] = now();
                        this.setIfaceStatus(iface, true);
                        res = this.listDevices(iface) || [];
                    }

                    this.logger.debug('    >', iface, 'listDevices', JSON.stringify(res));
                    callback(null, res);
                    if (iface) {
                        this.keptSubscription(iface, 'listDevices');
                    }
                },
                event: (_, parameters, callback) => {
                    const iface = this.rpcIface('event', parameters);
                    this.logger.debug('    >', iface, 'event ""');
                    this.publishEvent(parameters);
                    callback(null, '');
                },
                eventSingle: (_, parameters, callback) => {
                    const iface = this.rpcIface('event', parameters);
                    this.logger.debug('    >', iface, 'event ""');
                    this.publishEvent(parameters);

                    if (iface && parameters[2] !== 'PONG') {
                        if (this.rxCounters[iface]) {
                            this.rxCounters[iface] += 1;
                        } else {
                            this.rxCounters[iface] = 1;
                        }
                    }

                    callback(null, '');
                },
                'system.multicall': (_, parameters, callback) => {
                    const result = [];
                    let iface;

                    const queue = [];
                    let working;
                    let direction;
                    let pong = true;
                    if (isIterable(parameters[0])) {
                        parameters[0].forEach((call) => {
                            if (call && call.methodName === 'event') {
                                if (isIterable(call.params)) {
                                    queue.push(call);
                                    const [idInit, , datapoint, value] = call.params;
                                    if (datapoint !== 'PONG') {
                                        pong = false;
                                    }

                                    if (datapoint === 'WORKING' || datapoint === 'WORKING_SLATS') {
                                        working = value;
                                    } else if (datapoint === 'PROCESS') {
                                        working = Boolean(value);
                                    } else if (datapoint === 'DIRECTION') {
                                        direction = value;
                                    } else if (datapoint === 'ACTIVITY_STATE') {
                                        if (value === 3) {
                                            direction = 0;
                                        } else if (value === 0) {
                                            direction = 3;
                                        } else {
                                            direction = value;
                                        }
                                    }

                                    iface = this.getIfaceFromIdInit(idInit) || iface;
                                } else {
                                    this.logger.debug(
                                        'rpc <',
                                        'event',
                                        'params not iterable',
                                        JSON.stringify(call.params),
                                    );
                                }

                                result.push('');
                            } else if (
                                call &&
                                call.methodName !== 'system.multicall' &&
                                this.rpcMethods[call.methodName]
                            ) {
                                pong = false;
                                if (isIterable(call.params)) {
                                    let answered = false;
                                    this.callRpcMethod(call.methodName, null, call.params, (_, res) => {
                                        answered = true;
                                        result.push(res);
                                    });
                                    if (!answered) {
                                        result.push(this.rpcDefaultAnswer(call.methodName));
                                    }
                                } else {
                                    this.logger.error(
                                        'rpc <',
                                        call.methodName,
                                        'params not iterable',
                                        JSON.stringify(call.params),
                                    );
                                    result.push(this.rpcDefaultAnswer(call.methodName));
                                }
                            } else {
                                // B-32: an unknown or nested method keeps the answer's shape
                                result.push('');
                            }
                        });
                        queue.forEach((call) => {
                            this.publishEvent(call.params, working, direction);
                        });
                    }

                    this.logger.debug('    >', iface, 'system.multicall', JSON.stringify(result));

                    if (!pong && iface) {
                        if (this.rxCounters[iface]) {
                            this.rxCounters[iface] += 1;
                        } else {
                            this.rxCounters[iface] = 1;
                        }
                    }

                    callback(null, result);
                },
            };
        }

        /**
         * Subscribe to variable changes and register a callback
         * @param {string} name
         * @param {function} callback
         * @returns {number|null} subscription id
         */
        subscribeSysvar(filter, callback) {
            if (typeof callback === 'function') {
                const id = this.idSysvarCallback;
                this.idSysvarCallback += 1;
                this.logger.debug('subscribeSysvar', id, JSON.stringify(filter));
                this.sysvarCallbacks[id] = {filter, callback};
                return id;
            }

            this.logger.error('subscribeSysvar called without callback');
            return null;
        }

        /**
         * Remove a subscription to variable changes
         * @param {number} id subscription id
         * @returns {boolean}
         */
        unsubscribeSysvar(id) {
            if (this.sysvarCallbacks[id]) {
                this.logger.trace('unsubscribeSysvar', id);
                delete this.sysvarCallbacks[id];
                return true;
            }

            this.logger.error('unsubscribeSysvar called for unknown callback', id);
            return false;
        }

        /**
         * Subscribe to program changes and register a callback
         * @param {string} name
         * @param {function} callback
         * @returns {number|null} subscription id
         */
        subscribeProgram(name, callback) {
            if (typeof callback === 'function') {
                const id = this.idProgramCallback;
                this.idProgramCallback += 1;
                const filter = {name};
                this.logger.debug('subscribeProgram', JSON.stringify(filter));
                this.programCallbacks[id] = {filter, callback};
                return id;
            }

            this.logger.error('subscribeProgram called without callback');
            return null;
        }

        /**
         * Remove a subscription to program changes
         * @param {number} id subscription id
         * @returns {boolean}
         */
        unsubscribeProgram(id) {
            if (this.programCallbacks[id]) {
                this.logger.trace('unsubscribeProgram', id);
                delete this.programCallbacks[id];
                return true;
            }

            this.logger.error('unsubscribeProgram called for unknown callback', id);
            return false;
        }

        /**
         * One value of the state store's picture that changed after it was taken: the store's sweep,
         * its re-read of a virtual heating group after a write, or a maintenance read found a value
         * no event announced. It goes into the values cache and to the nodes as the picture does -
         * a cached value (`cache: true`), not a device's event - and only when it differs from what
         * the cache holds: a confirmation of the same value is nothing new.
         * @param {{interface: string, address: string, key: string, value: *, ts?: number, lc?: number, confirmed?: boolean}} event
         */
        applyLiteState(event) {
            const {interface: iface, address: channel, key: datapoint} = event || {};
            if (
                !this.litePictured ||
                !channel ||
                !datapoint ||
                !this.liteWants(iface) ||
                iface === this.logicIface ||
                datapoint.startsWith('PRESS_')
            ) {
                return;
            }

            const datapointName = iface + '.' + channel + '.' + datapoint;
            const cached = this.values[datapointName];
            const ts = event.ts || now();
            const message = this.createMessage(iface, channel, datapoint, event.value, {
                cache: true,
                change: false,
                working: false,
                uncertain: event.confirmed === false,
                ts,
                lc: event.lc || ts,
            });
            if (cached && cached.value === message.value) {
                if (cached.uncertain && !message.uncertain) {
                    // confirmed: the same value, now a certain one
                    this.values[datapointName] = message;
                }

                return;
            }

            this.logger.debug(
                'lite-rpc: the state store reports ' + datapointName + ' = ' + JSON.stringify(message.value),
            );
            this.values[datapointName] = message;
            this.callCallbacks(message);
        }

        /**
         *
         * @param filter
         * @param callback
         * @returns {*}
         */
        subscribe(filter, callback) {
            if (typeof callback !== 'function') {
                this.logger.error('subscribe called without callback');
                return null;
            }

            filter = filter || {};

            if (typeof filter.interface !== 'undefined') {
                filter.iface = filter.interface;
                delete filter.interface;
            }

            const validFilterProperties = new Set([
                'change',
                'cache',
                'stable',
                'uncertain',
                'iface',
                'device',
                'deviceType',
                'deviceName',
                'channel',
                'channelType',
                'channelName',
                'channelIndex',
                'datapoint',
                'datapointName',
                'room',
                'function',
                'rooms',
                'functions',
            ]);

            const propertiesArray = Object.keys(filter);

            for (let i = 0, {length} = propertiesArray; i < length; i++) {
                if (!validFilterProperties.has(propertiesArray[i])) {
                    this.logger.error('subscribe called with invalid filter property ' + propertiesArray[i]);
                    return null;
                }
            }

            const id = this.subscriptions.add(filter, callback);

            if (filter.cache && this.cachedValuesReceived) {
                // the replay goes through the index: one lookup for a filter that names its
                // datapoint, a walk over the cached values for the others (as before, but
                // nothing is remembered per datapoint any more)
                for (const cached of SubscriptionIndex.replayCandidates(filter, this.values)) {
                    const message = {...cached};
                    message.cache = true;
                    message.change = false;
                    this.callCallback(message, id);
                }
            }

            return id;
        }

        /**
         *
         * @param id
         * @returns {boolean}
         */
        unsubscribe(id) {
            if (this.subscriptions.remove(id)) {
                this.logger.trace('unsubscribe', id);
                return true;
            }

            this.logger.error('unsubscribe called for unknown callback', id);
            return false;
        }

        /**
         *
         * @param topic
         * @param msg
         * @returns {*}
         */
        topicReplace(topic, message) {
            return topicReplace(topic, message);
        }

        /**
         *
         * @param iface
         * @param channel
         * @param datapoint
         * @param payload
         * @param additions
         * @returns {*}
         */
        createMessage(iface, channel, datapoint, payload, additions) {
            return createMessage(this, iface, channel, datapoint, payload, additions);
        }

        /**
         *
         * @param params
         * @param working
         * @param direction
         */
        publishEvent(parameters, working, direction) {
            const [idInit, channel, datapoint, payload] = parameters;
            const iface = this.getIfaceFromIdInit(idInit);

            if (!iface || typeof channel !== 'string' || typeof datapoint !== 'string') {
                // B-32: not one of our interfaces, or not an event's shape - nothing to publish
                this.logger.debug('rpc <', 'event', 'ignored', JSON.stringify(parameters));
                return;
            }

            this.lastEvent[iface] = now();
            this.livenessEvent(iface);
            if (this.hadTimeout.has(iface)) {
                this.setIfaceStatus(iface, true);
            }

            if (channel.includes('CENTRAL') && datapoint === 'PONG') {
                this.logger.debug('    < ' + iface + ' PONG ' + payload);
                return;
            }

            if (iface === this.logicIface) {
                // task 32: a variable's or a program's datapoint is the sysvar or program nodes' event too
                this.logicValue(iface, channel, datapoint, payload, {ts: now()});
            }

            //this.logger.trace('publishEvent', JSON.stringify(params));

            const message = this.createMessage(iface, channel, datapoint, payload, {
                cache: false,
                uncertain: false,
                working,
                direction,
            });

            let waitForWorking = false;

            if (message.channelType && !working) {
                if (
                    message.datapoint === 'STATE' &&
                    message.channelType.match(/SIGNAL|SWITCH|RAINDETECTOR_HEAT|ALARMACTUATOR/)
                ) {
                    waitForWorking = true;
                } else if (message.datapoint === 'ARMSTATE' && message.channelType === 'ARMING') {
                    waitForWorking = true;
                } else if (
                    message.datapoint.startsWith('LEVEL') &&
                    message.channelType.match(/DIMMER|DUAL_WHITE|BLIND|SHUTTER|JALOUSIE|WINMATIC|KEYMATIC/)
                ) {
                    waitForWorking = true;
                }
            }

            if (waitForWorking) {
                clearTimeout(this.workingTimeout[message.datapointName]);
                this.workingTimeout[message.datapointName] = setTimeout(() => {
                    const datapointNamePrefix = iface + '.' + channel + '.';

                    if (
                        this.values[datapointNamePrefix + 'WORKING'] ||
                        this.values[datapointNamePrefix + 'WORKING_SLATS']
                    ) {
                        message.working =
                            this.values[datapointNamePrefix + 'WORKING'] &&
                            this.values[datapointNamePrefix + 'WORKING'].value;
                        message.working =
                            message.working ||
                            (this.values[datapointNamePrefix + 'WORKING_SLATS'] &&
                                this.values[datapointNamePrefix + 'WORKING_SLATS'].value);
                        message.working = Boolean(message.working);
                    } else if (this.values[datapointNamePrefix + 'PROCESS']) {
                        message.working = Boolean(this.values[datapointNamePrefix + 'PROCESS'].value);
                    }

                    if (this.values[datapointNamePrefix + 'DIRECTION']) {
                        message.direction = this.values[datapointNamePrefix + 'DIRECTION'].value;
                    } else if (this.values[datapointNamePrefix + 'ACTIVITY_STATE']) {
                        const activityState = this.values[datapointNamePrefix + 'ACTIVITY_STATE'].value;
                        if (activityState === 0) {
                            message.direction = 3;
                        } else if (activityState === 3) {
                            message.direction = 0;
                        } else {
                            message.direction = activityState;
                        }
                    }

                    message.stable = !message.working;
                    this.values[message.datapointName] = message;
                    this.callCallbacks(message);
                }, 300);
            } else {
                this.values[message.datapointName] = message;
                this.callCallbacks(message);
            }
        }

        /**
         * Call a subscription callback if filters match
         * @param msg
         * @param id
         * @returns {boolean}
         */
        callCallback(message, id) {
            const subscription = this.subscriptions.get(id);
            if (!subscription) {
                return false;
            }

            const {filter, callback} = subscription;
            if (!filterMatches(filter, message, id, this.logger)) {
                return false;
            }

            callback(RED.util.cloneMessage(message));
            return true;
        }

        /**
         * Apply msg to callCallback() for every subscription the index names as a candidate
         * for it (task 27: those keyed by one of the message's own attribute values, plus the
         * generic ones), in subscription order
         * @param msg
         */
        callCallbacks(message) {
            for (const id of this.subscriptions.candidates(message)) {
                this.callCallback(message, id);
            }
        }

        /**
         * Call a RPC method on an interface process
         * @param iface
         * @param method
         * @param params
         * @returns {Promise<any>}
         */
        methodCall(iface, method, parameters, {quiet = false} = {}) {
            return new Promise((resolve, reject) => {
                if (this.lite && this.lite.has(iface)) {
                    // task 14: through the system's lite-rpc; a fault keeps its code, a scope the
                    // token lacks is said as such - the interface stays connected either way
                    this.logger.debug('rpc >', iface, method, JSON.stringify(parameters));
                    this.lite.call(iface, method, parameters).then(
                        (res) => {
                            this.logger.debug('    <', iface, method, JSON.stringify(res));
                            resolve(res);
                        },
                        (error) => {
                            this.logger[quiet ? 'debug' : 'error'](
                                '    <',
                                iface,
                                method,
                                JSON.stringify(parameters),
                                error.faultCode === undefined
                                    ? error.message
                                    : 'fault ' + error.faultCode + ' ' + error.faultString,
                            );
                            reject(error);
                        },
                    );
                    return;
                }

                if (this.clients[iface]) {
                    this.logger.debug('rpc >', iface, method, JSON.stringify(parameters));
                    this.clients[iface].methodCall(method, parameters, (err, res) => {
                        if (err && err.faultCode !== undefined) {
                            // B-36: homematic-xmlrpc delivers a fault as an Error with
                            // faultCode/faultString. The process answered - the client is
                            // fine and stays; one line, with the arguments that were refused.
                            this.logger[quiet ? 'debug' : 'error'](
                                '    <',
                                iface,
                                method,
                                JSON.stringify(parameters),
                                'fault',
                                err.faultCode,
                                err.faultString,
                            );
                            if (err.faultString === undefined) {
                                err.faultString = err.message;
                            }

                            reject(err);
                        } else if (err) {
                            this.logger[quiet ? 'debug' : 'error']('    <', iface, method, err);
                            this.closeClient(iface);
                            // a closed node creates no new client (it would reconnect forever)
                            if (!this.closing) {
                                this.createClient(iface, {quiet});
                            }

                            reject(err);
                        } else if (res && res.faultCode) {
                            this.logger[quiet ? 'debug' : 'error'](
                                '    <',
                                iface,
                                method,
                                JSON.stringify(parameters),
                                'fault',
                                res.faultCode,
                                res.faultString,
                            );
                            const fault = new Error(res.faultString);
                            fault.faultCode = res.faultCode;
                            fault.faultString = res.faultString;
                            reject(fault);
                        } else {
                            this.logger.debug('    <', iface, method, JSON.stringify(res));
                            resolve(res);
                        }
                    });
                    if (['setValue', 'putParamset', 'activateLinkParamset'].includes(method)) {
                        if (this.txCounters[iface]) {
                            this.txCounters[iface] += 1;
                        } else {
                            this.txCounters[iface] = 1;
                        }
                    }
                } else if (this.ifaceTypes[iface]) {
                    this.logger.debug('defering methodCall ' + iface + ' ' + method + ' ' + JSON.stringify(parameters));
                    if (this.methodCallQueue[iface]) {
                        this.methodCallQueue[iface].push([method, parameters, resolve, reject]);
                    } else {
                        this.methodCallQueue[iface] = [[method, parameters, resolve, reject]];
                    }
                } else {
                    reject(
                        new Error(
                            'unknown interface ' +
                                iface +
                                ' ' +
                                Object.keys(this.clients) +
                                ' ' +
                                Object.keys(this.ifaceTypes),
                        ),
                    );
                }
            });
        }

        /**
         * Call setValue on interface process. Queues all calls
         * @param iface
         * @param address
         * @param datapoint
         * @param value
         * @param burst
         * @param force
         * @returns {Promise<any>}
         */
        setValueQueued(iface, address, datapoint, value, burst, force) {
            return new Promise((resolve, reject) => {
                this.setValueQueue = this.setValueQueue.filter((element) => {
                    return element.iface !== iface || element.address !== address || element.datapoint !== datapoint;
                });
                const datapointName = iface + '.' + address + '.' + datapoint;
                const currentValue = this.values[datapointName] && this.values[datapointName].value;
                const cache = this.values[datapointName] && this.values[datapointName].cache;
                // B-19: a cached value that is the echo of our own last write does not
                // prove the actuator is there - a blind moved by hand keeps its control
                // channel's set point (#151). Only a value from another source dedupes:
                // one that differs from what we wrote last, or one reported before it.
                const lastWrite = this.lastWrite[datapointName];
                const cachedTs = this.values[datapointName] && this.values[datapointName].ts;
                const ownEcho = Boolean(lastWrite) && lastWrite.value === currentValue && cachedTs > lastWrite.ts;
                if (force || value !== currentValue || cache || ownEcho || datapoint.startsWith('PRESS_')) {
                    this.setValueQueue.push({iface, address, datapoint, value, burst, resolve, reject});
                    this.setValueShiftQueue();
                } else {
                    setTimeout(() => {
                        resolve();
                    }, 100);
                }
            });
        }

        /**
         *
         */
        setValueShiftQueue() {
            if (this.setValuePending || this.setValueQueue.length === 0) {
                return;
            }

            this.setValuePending = true;
            const {iface, address, datapoint, value, burst, resolve, reject} = this.setValueQueue.shift();
            let timeout;

            this.setValuePendingTimeout = setTimeout(() => {
                timeout = true;
                reject(new Error('setValueQueued timeout'));
                this.setValuePending = false;
                this.setValueShiftQueue();
            }, this.queueTimeout);

            this.setValue(iface, address, datapoint, value, burst)
                .then(() => {
                    if (!timeout) {
                        resolve();
                    }
                })
                .catch((error) => {
                    if (!timeout) {
                        reject(error);
                    }
                })
                .finally(() => {
                    clearTimeout(this.setValuePendingTimeout);
                    if (!timeout) {
                        this.setValuePending = false;
                        setTimeout(() => {
                            this.setValueShiftQueue();
                        }, this.queuePause);
                    }
                });
        }

        /**
         * Call setValue on interface process. Defers/overwrites calls to the same datapoint
         * @param iface
         * @param address
         * @param datapoint
         * @param value
         * @param burst
         * @returns {Promise<any>}
         */
        setValue(iface, address, datapoint, value, burst) {
            this.lastWrite[iface + '.' + address + '.' + datapoint] = {value, ts: now()};
            const device = this.metadata.devices[iface] && this.metadata.devices[iface][address];
            const description = this.paramsetDescriptions[this.paramsetName(iface, device, 'VALUES')];
            if (isPartyWrite(datapoint, description)) {
                // an HmIP thermostat takes PARTY_TIME_START, PARTY_TIME_END and
                // PARTY_SET_POINT_TEMPERATURE only together - one alone resets the
                // other two (#156, #161): write all three in one putParamset
                return this.setPartyValues(iface, address, datapoint, value);
            }

            const combined = combinedParameterValue(datapoint, value, description);
            if (combined !== null) {
                // HmIP actuators accept but ignore a lone LEVEL_2 write; the CCU
                // itself writes COMBINED_PARAMETER instead (#136 #154 #175)
                this.logger.debug('setValue', datapoint, value, '-> COMBINED_PARAMETER', combined);
                datapoint = 'COMBINED_PARAMETER';
                value = combined;
            }

            return new Promise((resolve, reject) => {
                const id = `${iface}.${address}.${datapoint}`;
                value = this.paramCast(iface, address, 'VALUES', datapoint, value);
                const parameters = [address, datapoint, value];
                if (iface === 'BidCos-RF' && burst) {
                    parameters.push(burst);
                }

                if (this.setValueTimers[id]) {
                    if (this.setValueCache[id] && typeof this.setValueCache[id].reject === 'function') {
                        this.setValueCache[id].reject(new Error('overwritten'));
                    }

                    this.setValueCache[id] = {params: parameters, resolve, reject};
                    this.logger.debug('deferred', id);
                } else {
                    if (iface !== 'BidCos-Wired') {
                        this.setValueTimers[id] = setTimeout(() => {
                            delete this.setValueTimers[id];
                            this.setValueDeferred(id);
                        }, this.setValueThrottle);
                    }

                    this.methodCall(iface, 'setValue', parameters)
                        .then(resolve)
                        .catch((error) => {
                            this.logger.error('rpc >', iface, 'setValue', JSON.stringify(parameters), '<', error);
                            reject(error);
                        });
                }
            });
        }

        /**
         * Party mode on an HmIP thermostat (task 2, #156, #161): the written
         * datapoint merged with the current values of the other two - our own
         * last write when it is newer than the cache, else the cached value,
         * else the values read from the interface process (hmipserver answers
         * getParamset from its own state) - into one putParamset on VALUES.
         * @param {string} iface
         * @param {string} address the channel
         * @param {string} datapoint the one being written
         * @param {*} value
         * @returns {Promise<any>}
         */
        setPartyValues(iface, address, datapoint, value) {
            const current = {};
            for (const name of PARTY_DATAPOINTS) {
                if (name === datapoint) {
                    continue;
                }

                const key = iface + '.' + address + '.' + name;
                const cached = this.values[key];
                const written = this.lastWrite[key];
                if (written && (!cached || !(cached.ts > written.ts))) {
                    current[name] = written.value;
                } else if (cached && cached.value !== undefined) {
                    current[name] = cached.value;
                }
            }

            let merged = mergePartyValues(datapoint, value, current);
            const read =
                merged.missing.length > 0
                    ? this.methodCall(iface, 'getParamset', [address, 'VALUES']).then((values) => {
                          merged.missing.forEach((name) => {
                              if (values && values[name] !== undefined) {
                                  current[name] = values[name];
                              }
                          });
                          merged = mergePartyValues(datapoint, value, current);
                      })
                    : Promise.resolve();

            return read.then(() => {
                if (merged.missing.length > 0) {
                    throw new Error(
                        'party mode: no current value for ' +
                            merged.missing.join(', ') +
                            ' on ' +
                            iface +
                            ' ' +
                            address,
                    );
                }

                const parameters = {};
                Object.keys(merged.values).forEach((name) => {
                    parameters[name] = this.paramCast(iface, address, 'VALUES', name, merged.values[name]);
                    this.lastWrite[iface + '.' + address + '.' + name] = {value: merged.values[name], ts: now()};
                });
                this.logger.debug('setValue', datapoint, value, '-> putParamset VALUES', JSON.stringify(parameters));
                return this.methodCall(iface, 'putParamset', [address, 'VALUES', parameters]).catch((error) => {
                    this.logger.error(
                        'rpc >',
                        iface,
                        'putParamset',
                        JSON.stringify([address, 'VALUES', parameters]),
                        '<',
                        error,
                    );
                    throw error;
                });
            });
        }

        /**
         *
         * @param id
         * @returns {Promise<any | never>}
         */
        setValueDeferred(id) {
            if (this.setValueCache[id]) {
                this.logger.debug('setValueDeferred', id, this.setValueCache[id].params);
                const [iface] = id.split('.');
                const {params, resolve, reject} = this.setValueCache[id];
                delete this.setValueCache[id];
                return this.methodCall(iface, 'setValue', params)
                    .then(resolve)
                    .catch((error) => {
                        this.logger.error('rpc >', iface, 'setValue', JSON.stringify(params), '<', error);
                        reject(error);
                    });
            }
        }

        /**
         * Cast a param to type given by corresponding paramsetDescription
         * @param iface
         * @param address
         * @param psName
         * @param datapoint
         * @param value
         * @returns {*}
         */
        paramCast(iface, address, psName, datapoint, value) {
            const device = this.metadata.devices[iface] && this.metadata.devices[iface][address];
            const psKey = this.paramsetName(iface, device, psName);
            const description = this.paramsetDescriptions[psKey] && this.paramsetDescriptions[psKey][datapoint];
            if (!description) {
                this.logger.warn('unknown paramsetDescription ', psKey, datapoint);
            }

            return castValue(value, description);
        }

        /**
         * Execute a ReGaHss script
         * @param script
         * @returns {Promise<any>}
         */
        script(script) {
            return new Promise((resolve, reject) => {
                if (this.metaMode) {
                    reject(this.regaMissingError('HM-Script and ReGaHSS scripts'));
                    return;
                }

                execToCallback(this.rega.exec(script), (err, payload, objects) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve({payload, objects});
                    }
                });
            });
        }
    }

    RED.nodes.registerType('ccu-connection', CcuConnectionNode, {
        credentials: {
            password: {type: 'password'},
            metaToken: {type: 'password'},
            fingerprint256: {type: 'text'},
        },
    });
};
