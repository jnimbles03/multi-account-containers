// This object allows other scripts to access the list mapping containers to their proxies
proxifiedContainers = {

  async retrieveAll() {
    const result = await browser.storage.local.get("proxifiedContainersKey");
    if(!result || !result["proxifiedContainersKey"]) {
      return null;
    }

    return result["proxifiedContainersKey"];
  },

  async retrieve(cookieStoreId) {
    const result = await this.retrieveAll();
    if(!result) {
      return null;
    }

    return result.find(o => o.cookieStoreId === cookieStoreId);
  },

  async set(cookieStoreId, proxy) {
    // Assumes proxy is a properly formatted object
    let proxifiedContainersStore = await proxifiedContainers.retrieveAll();
    if (!proxifiedContainersStore) proxifiedContainersStore = [];

    const index = proxifiedContainersStore.findIndex(i => i.cookieStoreId === cookieStoreId);
    if (index === -1) {
      proxifiedContainersStore.push({
        cookieStoreId: cookieStoreId,
        proxy: proxy
      });
    } else {
      proxifiedContainersStore[index] = {
        cookieStoreId: cookieStoreId,
        proxy: proxy
      };
    }

    await browser.storage.local.set({
      proxifiedContainersKey: proxifiedContainersStore
    });
  },

  MOZILLA_VPN_PROXY_PORT: "1080",

  // Server names come from the Mozilla VPN native host. Only a single DNS label is accepted,
  // so the name cannot add a port, credentials, a fragment or another host to the proxy.
  isValidMozillaVpnServerName(socksName) {
    return typeof socksName === "string" &&
      /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(socksName);
  },

  isMozillaVpnProxy(proxy) {
    return proxy.mozProxyEnabled !== undefined || proxy.countryCode !== undefined;
  },

  isValidMozillaVpnProxy(proxy) {
    if (proxy.type !== "socks" || typeof proxy.host !== "string" ||
        String(proxy.port) !== this.MOZILLA_VPN_PROXY_PORT ||
        proxy.username || proxy.password) {
      return false;
    }
    const suffix = ".mullvad.net";
    return proxy.host.endsWith(suffix) &&
      this.isValidMozillaVpnServerName(proxy.host.slice(0, -suffix.length));
  },

  makeMozillaVpnProxy(socksName, countryCode, cityName, mozProxyEnabled) {
    if (!this.isValidMozillaVpnServerName(socksName)) {
      return false;
    }
    return {
      type: mozProxyEnabled === undefined ? null : "socks",
      username: undefined,
      password: undefined,
      host: `${socksName}.mullvad.net`,
      port: this.MOZILLA_VPN_PROXY_PORT,
      countryCode,
      cityName,
      mozProxyEnabled
    };
  },

  // Parses a proxy description string of the format type://host[:port] or type://username:password@host[:port] (port is optional)
  parseProxy(proxy_str, mozillaVpnData = null) {
    const proxyRegexp = /^(?<type>https?|socks4?):\/\/(?:(?<username>[\w-]+):(?<password>[\w-]+)@)?(?<host>[\w.-]+)(?::(?<port>\d+))?$/;
    const matches = proxyRegexp.exec(String(proxy_str).trim());
    if (!matches) {
      return false;
    }

    if (mozillaVpnData && mozillaVpnData.mozProxyEnabled === undefined) {
      matches.groups.type = null;
    }

    if (!mozillaVpnData) {
      mozillaVpnData = MozillaVPN.getMozillaProxyInfoObj();
    }

    return {...matches.groups,...mozillaVpnData};
  },

  // Deletes the proxy information object for a specified cookieStoreId [useful for cleaning]
  async delete(cookieStoreId) {
    // Assumes proxy is a properly formatted object
    const proxifiedContainersStore = await proxifiedContainers.retrieveAll();
    if(!proxifiedContainersStore) {
      return null;
    }

    const index = proxifiedContainersStore.findIndex(i => i.cookieStoreId === cookieStoreId);
    if (index !== -1) {
      proxifiedContainersStore.splice(index, 1);
    }
    await browser.storage.local.set({
      proxifiedContainersKey: proxifiedContainersStore
    });
  }
};
