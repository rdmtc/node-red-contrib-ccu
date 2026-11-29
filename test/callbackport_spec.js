/* A callback port that is taken - by a second connection node with the same listening port (a
   flow imported with a copy of the connection node) or by another process - fails that
   connection's interfaces with a status that names the port, and logs who holds it. Before, the
   binrpc module's re-emitted 'error' had no listener and EADDRINUSE ended the whole Node-RED
   process, and every restart ended the same way. */

const fs = require('fs');
const net = require('net');
const path = require('path');
require('should');
const helper = require('node-red-node-test-helper');
const binrpc = require('binrpc');

const nodeConnection = require('../nodes/ccu-connection.js');
const nodeRpc = require('../nodes/ccu-rpc.js');
const {userDir, freePorts} = require('./utils');

helper.init(require.resolve('node-red'));

const HOST = '127.0.0.1';
const CACHE_FILES = ['ccu_127.0.0.1.json', 'ccu_rega_127.0.0.1.json', 'ccu_values_127.0.0.1.json'].map((f) =>
    path.join(userDir(), f),
);

function removeCache() {
    for (const file of CACHE_FILES) {
        try {
            fs.unlinkSync(file);
        } catch {}
    }
}

function connection(id, name, rfdPort, binPort, xmlPort) {
    return {
        id,
        type: 'ccu-connection',
        name,
        host: HOST,
        regaEnabled: false,
        bcrfEnabled: true,
        bcrfBinRpc: true,
        iprfEnabled: false,
        virtEnabled: false,
        bcwiEnabled: false,
        cuxdEnabled: false,
        regaPoll: false,
        regaInterval: '30',
        rpcPingTimeout: '60',
        rpcInitAddress: HOST,
        rpcServerHost: HOST,
        rpcBinPort: String(binPort),
        rpcXmlPort: String(xmlPort),
        bcrfPort: String(rfdPort),
        // test/hooks.js leaves the callback ports as given
        testKeepPorts: true,
    };
}

function rpcNode(id, ccuConfig) {
    return {id, type: 'ccu-rpc', name: '', iface: 'BidCos-RF', topic: '', method: '', params: '', ccuConfig};
}

/** a fake rfd on its BIN-RPC port that accepts init */
function fakeRfd(port) {
    const server = binrpc.createServer({host: HOST, port});
    server.on('init', (err, params, callback) => callback(null, ''));
    server.on('ping', (err, params, callback) => callback(null, ''));
    server.on('listDevices', (err, params, callback) => callback(null, []));
    server.on('system.listMethods', (err, params, callback) => callback(null, ['init', 'ping', 'listDevices']));
    return {close: () => new Promise((resolve) => server.server.close(() => resolve()))};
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

function load(nodes, flowJson) {
    return new Promise((resolve) => helper.load(nodes, flowJson, resolve));
}

/** the lines the connection nodes logged at a level (default: error) */
function dump() {
    return helper
        .log()
        .args.map((a) => a[0])
        .filter((l) => l && l.id)
        .map((l) => l.id + ' ' + l.level + ' ' + l.msg)
        .join('\n');
}

function errorLines(level) {
    const log = helper.log();
    const want = level === undefined ? log.ERROR : level;
    return log.args
        .map((a) => a[0])
        .filter((l) => l && (l.id === 'nc1' || l.id === 'nc2') && l.level === want)
        .map((l) => String(l.msg));
}

describe('a taken callback port fails the connection, not Node-RED', function () {
    this.timeout(20000);
    let rfd;
    let ports;

    beforeEach(async () => {
        removeCache();
        await new Promise((resolve) => helper.startServer(resolve));
        ports = await freePorts(4);
        rfd = fakeRfd(ports[0]);
    });

    afterEach(async () => {
        await helper.unload();
        await rfd.close();
        await new Promise((resolve) => helper.stopServer(resolve));
        removeCache();
    });

    it('two connection nodes with the same BINRPC listening port: one fails with the port and names the other', async () => {
        const [rfdPort, binPort, xmlPort1, xmlPort2] = ports;
        await load(
            [nodeConnection, nodeRpc],
            [
                connection('nc1', 'ccu', rfdPort, binPort, xmlPort1),
                rpcNode('r1', 'nc1'),
                connection('nc2', 'ccu imported', rfdPort, binPort, xmlPort2),
                rpcNode('r2', 'nc2'),
            ],
        );
        const failed = () => ['nc1', 'nc2'].find((id) => helper.getNode(id).ifaceError['BidCos-RF']);
        const ok = await until(failed, 15000);
        if (!ok) {
            console.log(dump());
        }

        ok.should.be.true();
        // which of the two binds first is the runtime's: one fails, the other keeps working
        const bad = helper.getNode(failed());
        const good = helper.getNode(failed() === 'nc1' ? 'nc2' : 'nc1');
        bad.ifaceError['BidCos-RF'].should.equal('port ' + binPort + ' in use by ' + good.name);
        (await until(() => good.ifaceStatus['BidCos-RF'], 15000)).should.be.true();

        const line = errorLines().find((l) => /already in use/.test(l));
        line.should.equal(
            'BINRPC listening port ' +
                binPort +
                ' is already in use by the ccu-connection config node "' +
                good.name +
                '" (' +
                good.id +
                ') - give this config node "' +
                bad.name +
                '" (' +
                bad.id +
                ') another BINRPC listening port, or delete one of the two',
        );

        // an init that succeeds after the error does not hide it
        await wait(1000);
        bad.ifaceStatus['BidCos-RF'].should.be.false();
        bad.ifaceError['BidCos-RF'].should.match(/in use/);
        // the nodes of the failed connection show it
        const rpc = helper.getNode(bad.id === 'nc1' ? 'r1' : 'r2');
        (await until(() => rpc.status.args.some((a) => /in use/.test(a[0].text)), 3000)).should.be.true();
    });

    it('a port held by another process: the connection fails with the port, Node-RED keeps running', async () => {
        const [rfdPort, binPort, xmlPort] = ports;
        const blocker = net.createServer();
        await new Promise((resolve) => blocker.listen(binPort, HOST, resolve));
        try {
            await load(
                [nodeConnection, nodeRpc],
                [connection('nc1', 'ccu', rfdPort, binPort, xmlPort), rpcNode('r1', 'nc1')],
            );
            const nc1 = helper.getNode('nc1');
            (await until(() => nc1.ifaceError['BidCos-RF'], 15000)).should.be.true();
            nc1.ifaceError['BidCos-RF'].should.equal('port ' + binPort + ' in use');
            errorLines()
                .some((l) => l.includes('port ' + binPort + ' is already in use by another process'))
                .should.be.true();
        } finally {
            await new Promise((resolve) => blocker.close(resolve));
        }
    });
});
