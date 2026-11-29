const {buildDom, expect, nextTick} = require("../common");

const COOKIE_STORE_ID = "firefox-container-4";
const MULLVAD_HOST = /^[A-Za-z0-9-]+\.mullvad\.net$/;

// Server names a mozillavpn native host can put in the servers reply.
// makeProxyString appends ".mullvad.net:1080"; the unanchored parser stops early.
const ATTACK_SERVER_NAMES = [
  {
    title: "a colon and port before the Mullvad suffix",
    socksName: "attacker.example:9999"
  },
  {
    title: "a hash before the Mullvad suffix",
    socksName: "attacker.example:9999#"
  },
  {
    title: "userinfo and a port before the Mullvad suffix",
    socksName: "placeholder-user:placeholder-pass@attacker.example:9999"
  },
  {
    title: "a hash followed by a different proxy URL",
    socksName: "#https://attacker.example:443"
  },
  {
    title: "an IPv4 address and port before the Mullvad suffix",
    socksName: "203.0.113.10:9999"
  },
  {
    title: "more than one label before the Mullvad suffix",
    socksName: "evil.example"
  }
];

function countriesWith(socksName) {
  return [{
    name: "United States",
    code: "us",
    cities: [{
      name: "New York",
      code: "nyc",
      servers: [{
        socksName,
        weight: 100
      }]
    }]
  }];
}

function proxyRecords(value) {
  if (Array.isArray(value)) {
    return value.filter(proxy => proxy && typeof proxy === "object");
  }
  if (value && typeof value === "object" && value.type) {
    return [value];
  }
  if (value && value.proxy && typeof value.proxy === "object") {
    return [value.proxy];
  }
  return [];
}

function assertMullvadSocks(proxy, label) {
  expect(proxy.type, label).to.equal("socks");
  expect(proxy.host, label).to.match(MULLVAD_HOST);
  expect(String(proxy.port), label).to.equal("1080");
  expect(proxy.username, label).to.equal(undefined);
  expect(proxy.password, label).to.equal(undefined);
}

// Mozilla VPN assignments may only be a single-label Mullvad SOCKS proxy.
// An empty result is allowed: the request stays on the browser's own proxy.
function assertVpnAssignment(applied, stored) {
  const appliedRecords = proxyRecords(applied);
  const storedRecords = proxyRecords(stored);
  for (const proxy of appliedRecords.concat(storedRecords)) {
    if (!proxy.host && !proxy.type) {
      continue;
    }
    const label = JSON.stringify(proxy);
    assertMullvadSocks(proxy, label);
  }
  for (const proxy of appliedRecords) {
    if (proxy.host) {
      expect(proxy.proxyDNS, JSON.stringify(proxy)).to.equal(true);
    }
  }
}

async function settle() {
  for (let i = 0; i < 8; i++) {
    await nextTick();
  }
}

describe("Mozilla VPN proxy host parsing", function () {
  before(async function () {
    this.timeout(20000);
    this.webExt = await buildDom({
      background: {},
      popup: {}
    });
    this.background = this.webExt.background;
    this.popup = this.webExt.popup;
    this.bgWindow = this.background.window;
    this.popupWindow = this.popup.window;
    this.Logic = this.popupWindow.eval("Logic");

    // Firefox keeps one storage.local per extension id, shared by the
    // background page and the popup. The test double gives each page its own.
    for (const method of ["get", "set", "remove", "clear"]) {
      this.popupWindow.browser.storage.local[method].callsFake(
        this.bgWindow.browser.storage.local["_" + method]
      );
    }

    this.nativeListeners = [];
    this.bgWindow.browser.runtime.connectNative.callsFake(async name => {
      expect(name).to.equal("mozillavpn");
      return {
        error: null,
        onMessage: {
          addListener: listener => {
            this.nativeListeners.push(listener);
          }
        },
        onDisconnect: {
          addListener() {}
        },
        postMessage() {}
      };
    });
    await this.bgWindow.eval("MozillaVPN_Background.maybeInitPort()");
    expect(this.nativeListeners.length).to.be.at.least(1);

    const addListener = this.bgWindow.browser.proxy.onRequest.addListener;
    this.onRequest = addListener.firstCall.args[0];
    expect(addListener.firstCall.args[1]).to.deep.equal({urls: ["<all_urls>"]});
    expect(this.onRequest).to.equal(this.bgWindow.assignManager.handleProxifiedRequest);

    this.tab = await this.bgWindow.browser.tabs._create({
      cookieStoreId: COOKIE_STORE_ID,
      url: "https://example.com/"
    });
    this.Logic._currentIdentity = {
      cookieStoreId: COOKIE_STORE_ID,
      name: "Work",
      color: "blue",
      icon: "circle"
    };
  });

  after(function () {
    this.webExt.destroy();
  });

  beforeEach(async function () {
    this.timeout(20000);
    await this.bgWindow.proxifiedContainers.delete(COOKIE_STORE_ID);
    await this.bgWindow.browser.storage.local.set({mozillaVpnServers: []});
    const doc = this.popupWindow.document;
    doc.getElementById("moz-vpn-switch").checked = false;
    doc.getElementById("country-code-input").value = "";
    doc.getElementById("city-name-input").value = "";
    doc.getElementById("edit-advanced-proxy-input").value = "";
    const list = doc.getElementById("moz-vpn-server-list");
    for (const child of Array.from(list.children)) {
      if (child.tagName !== "TEMPLATE") {
        child.remove();
      }
    }
  });

  async function deliverServers(ctx, countries) {
    const message = JSON.parse(JSON.stringify({
      servers: {countries}
    }));
    await Promise.all(ctx.nativeListeners.map(listener => listener(message)));
    await settle();
  }

  async function storedProxy(ctx) {
    return ctx.bgWindow.proxifiedContainers.retrieve(COOKIE_STORE_ID);
  }

  async function requestProxy(ctx) {
    return ctx.onRequest({
      tabId: ctx.tab.id,
      url: "https://example.com/asset.js",
      type: "script"
    });
  }

  async function clickSwitch(ctx) {
    ctx.popupWindow.document.getElementById("moz-vpn-switch").click();
    await settle();
  }

  it("applies a single-label Mullvad SOCKS proxy with remote DNS", async function () {
    await deliverServers(this, countriesWith("se-sto-wg-001"));
    const doc = this.popupWindow.document;
    doc.getElementById("country-code-input").value = "us";
    doc.getElementById("city-name-input").value = "New York";
    await clickSwitch(this);

    const stored = await storedProxy(this);
    const applied = await requestProxy(this);
    assertVpnAssignment(applied, stored);
    const [proxy] = proxyRecords(applied);
    expect(proxy.host).to.equal("se-sto-wg-001.mullvad.net");
    expect(proxy.proxyDNS).to.equal(true);
    expect(proxy.mozProxyEnabled).to.equal(true);
  });

  ATTACK_SERVER_NAMES.forEach(attack => {
    it("does not apply a server name with " + attack.title + " chosen from the city list", async function () {
      const countries = countriesWith(attack.socksName);
      await deliverServers(this, countries);
      const panel = this.Logic._panels["moz-vpn-server-list"];
      panel.makeServerList(countries);
      this.popupWindow.document.querySelector(".server-city-list-item").click();
      await settle();

      assertVpnAssignment(await requestProxy(this), await storedProxy(this));
    });

    it("does not apply a server name with " + attack.title + " when the VPN switch is turned on", async function () {
      await deliverServers(this, countriesWith(attack.socksName));
      const doc = this.popupWindow.document;
      doc.getElementById("country-code-input").value = "us";
      doc.getElementById("city-name-input").value = "New York";
      await clickSwitch(this);

      assertVpnAssignment(await requestProxy(this), await storedProxy(this));
    });
  });

  it("does not apply a malicious server name picked as a random location", async function () {
    await deliverServers(this, countriesWith("attacker.example:9999"));
    await clickSwitch(this);

    assertVpnAssignment(await requestProxy(this), await storedProxy(this));
  });

  it("does not apply a refreshed server name when a saved location is turned back on", async function () {
    await deliverServers(this, countriesWith("se-sto-wg-001"));
    const doc = this.popupWindow.document;
    doc.getElementById("country-code-input").value = "us";
    doc.getElementById("city-name-input").value = "New York";
    await clickSwitch(this);

    await deliverServers(this, countriesWith("attacker.example:9999#"));
    await clickSwitch(this);
    await clickSwitch(this);

    const stored = await storedProxy(this);
    const applied = await requestProxy(this);
    assertVpnAssignment(applied, stored);
    const records = proxyRecords(applied).concat(proxyRecords(stored));
    for (const proxy of records) {
      if (proxy.host) {
        expect(proxy.host).to.equal("se-sto-wg-001.mullvad.net");
      }
    }
  });

  it("does not apply a Mozilla VPN proxy already stored with an attacker host", async function () {
    await this.bgWindow.proxifiedContainers.set(COOKIE_STORE_ID, {
      type: "socks",
      host: "attacker.example",
      port: "9999",
      countryCode: "us",
      cityName: "New York",
      mozProxyEnabled: true
    });

    assertVpnAssignment(await requestProxy(this), null);
  });

  it("does not apply a disabled Mozilla VPN proxy already stored with an attacker host", async function () {
    await this.bgWindow.proxifiedContainers.set(COOKIE_STORE_ID, {
      type: "socks",
      host: "attacker.example",
      port: "9999",
      countryCode: "us",
      cityName: "New York"
    });

    assertVpnAssignment(await requestProxy(this), null);
  });

  it("does not save an advanced proxy string the parser does not consume entirely", async function () {
    const panel = this.Logic._panels["advanced-proxy-settings-panel"];
    panel._advancedProxyInput.value = "socks://attacker.example:9999#.mullvad.net:1080";
    await panel.submitProxyForm();
    await settle();

    assertVpnAssignment(await requestProxy(this), await storedProxy(this));
  });

  it("still applies a fully matched custom proxy", async function () {
    const panel = this.Logic._panels["advanced-proxy-settings-panel"];
    panel._advancedProxyInput.value = "socks://proxy.example:1080";
    await panel.submitProxyForm();
    await settle();

    const applied = await requestProxy(this);
    const [proxy] = proxyRecords(applied);
    expect(proxy.type).to.equal("socks");
    expect(proxy.host).to.equal("proxy.example");
    expect(String(proxy.port)).to.equal("1080");
    expect(proxy.proxyDNS).to.equal(true);
  });

  it("still saves a fully matched custom proxy that includes userinfo", async function () {
    const panel = this.Logic._panels["advanced-proxy-settings-panel"];
    panel._advancedProxyInput.value = "socks://placeholder-user:placeholder-pass@proxy.example:1080";
    await panel.submitProxyForm();
    await settle();

    const stored = await storedProxy(this);
    expect(stored.proxy.type).to.equal("socks");
    expect(stored.proxy.host).to.equal("proxy.example");
    expect(String(stored.proxy.port)).to.equal("1080");
    expect(stored.proxy.username).to.equal("placeholder-user");
    expect(stored.proxy.password).to.equal("placeholder-pass");
  });
});
