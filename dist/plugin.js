exports.description = "Show HFS in Windows Network using SSDP";
exports.version = 1.1;
exports.versionRequired = "3.5.0-alpha1";
exports.changelog = [
    { "version": 1.1, "message": "Successful requests for description.xml are now excluded from logs by default. You can turn this off in the plugin options." }
];
exports.config = {
    name: { label: "Discovery name", helperText: "Empty uses the HFS title." },
    interfaces: { label: "Network interfaces", helperText: "Comma-separated interface names or IP addresses. Empty selects LAN adapters automatically, excluding VPN and virtual adapters." },
    excludeFromLogs: { type: 'boolean', label: "Exclude discovery requests from logs", defaultValue: true,
        helperText: "Skip successful requests for description.xml in the access log and debug console." },
};
exports.init = async (api) => {
    const servers = new Set();
    let closed = false;
    const unsuitable = /^(lo\d*|loopback.*|docker.*|bridge.*|br-.*|veth.*|virbr.*|vbox.*|vmnet.*|vnic.*|utun.*|tun\d*|tap\d*|wg\d*|tailscale.*|zt.*|awdl.*|llw.*|anpi.*)$|vpn|virtual|hyper-v|wsl|hamachi|zerotier/i;
    const { SsdpAdvertiser, SSDP_DEVICE_TYPE } = require('./ssdp');
    const { randomUUID } = require('node:crypto');
    const { type, release, networkInterfaces } = require('node:os');
    const { debounceAsync } = api.misc;
    const VERSION = api.Const.VERSION;
    const UUID_KEY = 'device-uuid';
    const DESCRIPTION_PATH = api.Const.PLUGINS_PUB_URI + api.id + '/description.xml';
    const db = await api.openDb('identity');
    let advertiser;
    let services = [];
    let error = '';
    let currentPlan = '';
    let udn = '';
    function ssdpDeviceDescription(name, udn, url) {
        return `<?xml version="1.0" encoding="utf-8"?>
    <root xmlns="urn:schemas-upnp-org:device-1-0">
    <specVersion><major>1</major><minor>0</minor></specVersion>
    <device><deviceType>${SSDP_DEVICE_TYPE}</deviceType><friendlyName>${api._.escape(name)}</friendlyName>
    <manufacturer>rejetto</manufacturer><manufacturerURL>https://rejetto.com/</manufacturerURL>
    <modelDescription>HTTP File Server</modelDescription><modelName>HFS</modelName><modelNumber>${api._.escape(VERSION)}</modelNumber>
    <UDN>${api._.escape(udn)}</UDN><presentationURL>${api._.escape(url)}</presentationURL></device></root>`;
    }
    const refresh = debounceAsync(async () => {
        try {
            const http = !closed && getListeningServices().find(service => service.protocol === 'http');
            const interfaces = networkInterfaces();
            const plan = http ? discoveryAddresses(http.host, interfaces)
                .filter(({ address }) => !address.includes(':')).map(({ address, name }) => {
                const url = `http://${address}:${http.port}/`;
                const cidr = interfaces[name]?.find(net => net.address === address)?.cidr || address;
                return { name: getDiscoveryName(), address, cidr, port: http.port,
                    location: url.slice(0, -1) + DESCRIPTION_PATH, url, active: false };
            }) : [];
            const nextPlan = JSON.stringify(plan);
            if (nextPlan === currentPlan && !error)
                return;
            // goodbye must finish before a changed port or name is advertised with the same persistent device ID
            await stop();
            currentPlan = nextPlan;
            if (!closed)
                api.log(plan.length ? 'Announcing ' + plan.map(x => x.name + ': ' + x.url).join(', ') : 'SSDP requires an HTTP listener on a suitable IPv4 LAN interface');
            error = !closed && !plan.length ? "SSDP requires an HTTP listener on a suitable IPv4 LAN interface" : '';
            api.setError(error);
            if (!plan.length || closed)
                return;
            if (!udn) {
                let uuid = await db.get(UUID_KEY);
                if (!uuid) {
                    uuid = randomUUID();
                    await db.put(UUID_KEY, uuid);
                }
                udn = 'uuid:' + uuid;
            }
            services = plan;
            const owner = services;
            advertiser = new SsdpAdvertiser(udn, plan.map(service => Object.assign(service, {
                accepts: api.misc.makeNetMatcher(service.cidr),
            })), `${type()}/${release()} UPnP/1.0 HFS/${VERSION}`, e => {
                if (services === owner) {
                    error = String(e);
                    api.setError(error);
                    api.log(error);
                }
            });
            await advertiser.ready;
        }
        catch (e) {
            error = String(e);
            api.setError(error);
            api.log(error);
            await stop();
            currentPlan = '';
        }
    }, { wait: 100 });
    async function stop() {
        services = [];
        const old = advertiser;
        advertiser = undefined;
        await old?.stop();
    }
    api.registerPublicRoute('description.xml', ctx => {
        const service = services.find(s => s.active && s.address === api.misc.normalizeIp(ctx.socket.localAddress || '') && s.port === ctx.socket.localPort);
        if (!service) {
            ctx.status = 404;
            return;
        }
        ctx.type = 'text/xml; charset=utf-8';
        ctx.set('Cache-Control', 'no-cache');
        ctx.body = ssdpDeviceDescription(service.name, udn, service.url);
        if (api.getConfig('excludeFromLogs'))
            ctx.state.dontLog = true;
    });
    await api.onServer(server => {
        if (servers.has(server))
            return;
        servers.add(server);
        server.on('close', onClose);
        void refresh();
        return () => { server.removeListener('close', onClose); servers.delete(server); };
        function onClose() { servers.delete(server); void refresh(); }
    });
    api.events.on('config.title', refresh);
    api.subscribeConfig(['name', 'interfaces'], refresh);
    api.setInterval(refresh, 30_000);
    await refresh();
    return async () => {
        closed = true;
        await refresh();
        await stop();
    };
    function getListeningServices() {
        return [...servers].flatMap(server => {
            const address = server.listening && server.address();
            return address && typeof address !== 'string'
                ? [{ protocol: server.name, host: address.address, port: address.port }] : [];
        });
    }
    function getDiscoveryName() {
        const name = api.getConfig('name')?.trim() || api.getHfsConfig('title').trim() || hostname();
        // display names must not contain DNS-SD controls or characters forbidden in XML 1.0
        return name.normalize('NFC').replace(/[\x00-\x1f\x7f-\x9f\ufffe\uffff]/g, ' ').trim() || hostname();
    }
    // exact addresses keep a listener bound to one IP from advertising other addresses on the same interface
    function discoveryAddresses(host, interfaces = networkInterfaces()) {
        const selected = api.getConfig('interfaces')?.split(',').map(x => x.trim()).filter(Boolean) ?? [];
        // bound link-local IPv6 addresses include a zone identifying the reachable adapter
        const [address, scope] = host.split('%');
        return Object.entries(interfaces).flatMap(([name, nets]) => {
            const explicit = selected.includes(name);
            return (nets || []).filter(net => !net.internal
                && (selected.length ? explicit || selected.includes(net.address) : !unsuitable.test(name))
                && (!scope || scope === name || Number(scope) === net.scopeid)
                && (address === '::' || address === '0.0.0.0' && net.family === 'IPv4' || address === net.address))
                .map(net => ({ name, address: net.address }));
        });
    }
};
