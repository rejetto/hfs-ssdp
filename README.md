# Windows/SSDP discovery

Experimental HFS plugin, not published to the plugin catalog yet. Requires **HFS 3.5.0-alpha1 or newer** for `api.registerPublicRoute()`.

Makes HFS appear as a device in Windows File Explorer → Network. Its “View device web page” action opens HFS in the browser. It does not mount a network drive or implement DLNA/media browsing. Requires Windows network discovery and an IPv4 LAN HTTP listener; it does not open an extra HTTP port.

## Configuration

In Plugins, click the **Options button on this plugin's row**:

- **Discovery name**: empty uses the HFS `title` (Unicode supported), then the machine hostname. mDNS replaces dots and shortens long names to fit DNS labels; SSDP preserves the display name.
- **Network interfaces**: comma-separated interface names or individual local IP addresses. Empty selects LAN adapters automatically and excludes VPN/virtual adapters. Explicit selection can include those adapters. A listener bound to one IP only advertises that IP.

Running the plugin enables its protocol. Disable the plugin to withdraw its announcements and close its sockets. Listener, title, option and adapter changes are handled without an HFS restart; adapter selection is refreshed every 30 seconds. Startup and errors appear in the plugin log/status.

Keep HFS Options → Net **Bonjour/mDNS discovery** and **Windows/SSDP discovery** disabled while comparing these plugins with the core implementation. Both plugin variants can run together, or independently. Announcements publish the name, address and port, without granting access to files. Discovery only helps clients on a reachable multicast LAN; it does not help Internet visitors or configure router forwarding.

## Installation and development

The local development installation is linked at `~/.hfs/plugins/ssdp`. Nothing has been published. Once published, normal installation should use HFS Admin → Plugins → Get more, then this plugin's Options button.

```sh
# HFS_PATH points to a matching HFS checkout with npm run build-server already run
HFS_PATH=/path/to/hfs node --test tests/*.test.cjs
ln -s /path/to/hfs-ssdp/dist ~/.hfs/plugins/ssdp
```

`dist/plugin.js` is plain JavaScript, edited directly: metadata, configuration, lifecycle and protocol integration. No TypeScript or compilation step. SSDP keeps its UDP implementation in `dist/ssdp.js`; mDNS keeps the pinned third-party library in `dist/mdns.js`. Users do not need npm to load either plugin. Tests cover names, interface selection and cleanup, plus real HFS/UDP discovery, configuration changes, withdrawal and restart. SSDP also checks XML, GET/HEAD-only routing and a persistent device UUID. Integration tests require multicast and a suitable LAN interface.

MIT License — Copyright (c) 2026 Massimo Melina. The SSDP implementation uses Node built-ins, without additional runtime packages.

Tests use Node built-ins only. The mDNS integration test additionally uses the native `dns-sd` command and is skipped when it is unavailable. No npm install or build step is needed.
