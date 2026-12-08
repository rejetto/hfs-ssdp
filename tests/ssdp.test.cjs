const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
function setup(failingAddress = '') {
    const packets = [];
    const sockets = [];
    const timers = new Map();
    class FakeSocket extends EventEmitter {
        closed = false;
        bind(_port, callback) { queueMicrotask(callback); }
        addMembership(_group, address) { if (address === failingAddress)
            throw Error('multicast unavailable'); }
        setMulticastInterface() { }
        setMulticastTTL(ttl) { assert.equal(ttl, 2); }
        send(buffer, port, address, callback) {
            packets.push({ text: buffer.toString(), port, address });
            callback();
        }
        close(callback) { this.closed = true; callback?.(); }
    }
    const outputText = readFileSync(resolve(__dirname, '../dist/ssdp.js'), 'utf8');
    const module = { exports: {} };
    const schedule = (callback, delay) => {
        const handle = { unref() { return this; } };
        timers.set(handle, { callback, delay });
        return handle;
    };
    new Function('require', 'module', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', outputText)((key) => {
        assert.equal(key, 'node:dgram');
        return { createSocket() { const socket = new FakeSocket; sockets.push(socket); return socket; } };
    }, module, schedule, (handle) => timers.delete(handle), schedule, (handle) => timers.delete(handle));
    return { ...module.exports, packets, sockets, timers,
        flush() {
            for (const [handle, { callback, delay }] of [...timers])
                if (delay <= 5000) {
                    timers.delete(handle);
                    callback();
                }
        },
    };
}
const udn = 'uuid:12345678-1234-4321-abcd-123456789abc';
const advertisement = (address = '192.168.1.2') => ({ address,
    location: `http://${address}:8080/~/discovery.xml`, active: false,
    accepts: (peer) => peer.startsWith('192.168.1.'),
});
const request = (st, extra = '') => Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n${extra}\r\n`);
const remote = { address: '192.168.1.90', port: 50123 };
test('SSDP announces and withdraws the root device, UUID and Basic type', async () => {
    const h = setup();
    const errors = [];
    const service = advertisement();
    const publisher = new h.SsdpAdvertiser(udn, [service], 'Test/1 UPnP/1.0 HFS/3', e => errors.push(e));
    await publisher.ready;
    assert.equal(service.active, true);
    assert.equal(h.packets.length, 3);
    for (const packet of h.packets) {
        assert.equal(packet.address, '239.255.255.250');
        assert.equal(packet.port, 1900);
        assert.match(packet.text, /NTS: ssdp:alive\r\n/);
        assert.match(packet.text, /LOCATION: http:\/\/192.168.1.2:8080\/~\/discovery.xml\r\n/);
    }
    assert.match(h.packets[1].text, new RegExp(`NT: ${udn}\\r\\nNTS: ssdp:alive\\r\\nUSN: ${udn}\\r\\n`));
    h.flush();
    await Promise.resolve();
    assert.equal(h.packets.length, 6);
    await publisher.stop();
    assert.equal(service.active, false);
    assert.equal(h.packets.length, 9);
    for (const packet of h.packets.slice(-3)) {
        assert.match(packet.text, /NTS: ssdp:byebye/);
        assert.doesNotMatch(packet.text, /LOCATION:|CACHE-CONTROL:|SERVER:/);
    }
    assert.equal(h.timers.size, 0);
    assert.ok(h.sockets.every(s => s.closed));
    assert.deepEqual(errors, []);
});
test('SSDP answers valid searches within MX, and rejects malformed or off-interface requests', async () => {
    const h = setup();
    const publisher = new h.SsdpAdvertiser(udn, [advertisement()], 'Test/1 UPnP/1.0 HFS/3', assert.fail);
    await publisher.ready;
    h.flush();
    h.packets.length = 0;
    const socket = h.sockets[0];
    for (const message of [request('unknown'), request('ssdp:all').subarray(0, -2),
        Buffer.from(request('ssdp:all').toString().replace('MX: 2', 'MX: 0')),
        Buffer.from(request('ssdp:all').toString().replace('ssdp:discover', 'other')),
        Buffer.from(request('ssdp:all').toString().replace('M-SEARCH', 'GET')), Buffer.alloc(8193)])
        socket.emit('message', message, remote);
    socket.emit('message', request('ssdp:all'), { ...remote, address: '10.0.0.90' });
    h.flush();
    assert.equal(h.packets.length, 0);
    socket.emit('message', request('upnp:rootdevice'), remote);
    assert.ok([...h.timers.values()].some(timer => timer.delay <= 2000));
    h.flush();
    assert.equal(h.packets.length, 1);
    assert.match(h.packets[0].text, /HTTP\/1.1 200 OK\r\n/);
    assert.match(h.packets[0].text, /EXT:\r\n/);
    assert.match(h.packets[0].text, /ST: upnp:rootdevice\r\n/);
    assert.equal(h.packets[0].address, remote.address);
    assert.equal(h.packets[0].port, remote.port);
    h.packets.length = 0;
    socket.emit('message', request('ssdp:all'), remote);
    h.flush();
    assert.equal(h.packets.length, 3);
    h.packets.length = 0;
    socket.emit('message', request(udn), remote);
    await publisher.stop();
    h.flush();
    assert.equal(h.packets.length, 3); // shutdown sends goodbyes, never the queued reply
    assert.ok(h.packets.every(p => p.text.includes('ssdp:byebye')));
});
test('SSDP binding failures leave other interfaces working and shutdown usable', async () => {
    const h = setup('192.168.1.2');
    const errors = [];
    const services = [advertisement(), advertisement('192.168.1.3')];
    const publisher = new h.SsdpAdvertiser(udn, services, 'Test/1 UPnP/1.0 HFS/3', e => errors.push(e));
    await publisher.ready;
    assert.equal(services[0].active, false);
    assert.equal(services[1].active, true);
    assert.match(String(errors[0]), /multicast unavailable/);
    await publisher.stop();
    assert.ok(h.sockets.every(s => s.closed));
});
