const { createSocket } = require('node:dgram');
const GROUP = '239.255.255.250';
const PORT = 1900;
const MAX_AGE = 1800;
const SSDP_DEVICE_TYPE = 'urn:schemas-upnp-org:device:Basic:1';
class SsdpAdvertiser {
    udn;
    server;
    onError;
    ready;
    sockets = new Map();
    timers = new Set();
    closed = false;
    interval;
    constructor(udn, advertisements, server, onError) {
        this.udn = udn;
        this.server = server;
        this.onError = onError;
        this.ready = Promise.all(advertisements.map(async (advertisement) => {
            let socket;
            try {
                socket = createSocket({ type: 'udp4', reuseAddr: true });
                this.sockets.set(socket, advertisement);
                socket.on('message', (message, remote) => this.search(socket, advertisement, message, remote));
                await new Promise((resolve, reject) => {
                    socket.once('error', reject);
                    socket.bind(PORT, () => {
                        socket.removeListener('error', reject);
                        try {
                            socket.addMembership(GROUP, advertisement.address);
                            socket.setMulticastInterface(advertisement.address);
                            socket.setMulticastTTL(2);
                            advertisement.active = true;
                            resolve();
                        }
                        catch (error) {
                            reject(error);
                        }
                    });
                });
                socket.on('error', onError);
                if (!this.closed) {
                    await this.notify(socket, advertisement, 'ssdp:alive');
                    // UDP announcements are repeated so one lost datagram does not hide the device
                    this.later(() => this.notify(socket, advertisement, 'ssdp:alive'), 250);
                }
            }
            catch (error) {
                onError(error);
                advertisement.active = false;
                if (socket) {
                    this.sockets.delete(socket);
                    socket.close();
                }
            }
        }));
        this.interval = setInterval(() => {
            for (const [socket, advertisement] of this.sockets)
                void this.notify(socket, advertisement, 'ssdp:alive');
        }, MAX_AGE * 500).unref();
    }
    async stop() {
        this.closed = true;
        clearInterval(this.interval);
        for (const timer of this.timers)
            clearTimeout(timer);
        this.timers.clear();
        await this.ready;
        await Promise.all([...this.sockets].map(async ([socket, advertisement]) => {
            await this.notify(socket, advertisement, 'ssdp:byebye');
            advertisement.active = false;
            await new Promise(resolve => socket.close(() => resolve()));
        }));
        this.sockets.clear();
    }
    types() {
        return ['upnp:rootdevice', this.udn, SSDP_DEVICE_TYPE];
    }
    usn(type) {
        return type === this.udn ? this.udn : this.udn + '::' + type;
    }
    async notify(socket, advertisement, subtype) {
        await Promise.all(this.types().map(type => this.send(socket, [
            'NOTIFY * HTTP/1.1', `HOST: ${GROUP}:${PORT}`, `NT: ${type}`, `NTS: ${subtype}`, `USN: ${this.usn(type)}`,
            ...subtype === 'ssdp:alive' ? [
                `CACHE-CONTROL: max-age=${MAX_AGE}`, `LOCATION: ${advertisement.location}`, `SERVER: ${this.server}`,
            ] : [],
        ], PORT, GROUP)));
    }
    search(socket, advertisement, message, remote) {
        if (this.closed || !advertisement.active || remote.port < 1 || !advertisement.accepts(remote.address)
            || message.length > 8192 || !message.toString().endsWith('\r\n\r\n'))
            return;
        const [start, ...lines] = message.toString().split('\r\n');
        if (start !== 'M-SEARCH * HTTP/1.1')
            return;
        const headers = Object.fromEntries(lines.filter(line => line.includes(':')).map(line => {
            const colon = line.indexOf(':');
            return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
        }));
        const mx = Number(headers.mx);
        if (headers.man !== '"ssdp:discover"' || !Number.isInteger(mx) || mx < 1)
            return;
        for (const type of this.types().filter(type => headers.st === 'ssdp:all' || headers.st === type))
            // random delays spread replies from multiple LAN devices within the client's MX window
            this.later(() => this.send(socket, [
                'HTTP/1.1 200 OK', `CACHE-CONTROL: max-age=${MAX_AGE}`, `DATE: ${new Date().toUTCString()}`, 'EXT:',
                `LOCATION: ${advertisement.location}`, `SERVER: ${this.server}`, `ST: ${type}`, `USN: ${this.usn(type)}`,
            ], remote.port, remote.address), Math.random() * Math.min(mx, 5) * 1000);
    }
    later(callback, ms) {
        const timer = setTimeout(() => {
            this.timers.delete(timer);
            if (!this.closed)
                void callback();
        }, ms).unref();
        this.timers.add(timer);
    }
    send(socket, headers, port, address) {
        return new Promise(resolve => {
            socket.send(Buffer.from(headers.join('\r\n') + '\r\n\r\n'), port, address, error => {
                if (error)
                    this.onError(error);
                resolve();
            });
        });
    }
}
module.exports = { SsdpAdvertiser, SSDP_DEVICE_TYPE };
