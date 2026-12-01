const crypto = require("crypto");
const path = require("path");
const webExtensionsJSDOM = require("webextensions-jsdom");
const {expect, sinon} = require("../common");

const manifestPath = path.resolve(__dirname, "../../src/manifest.json");

const CONTAINER = "firefox-container-1";
const OTHER_CONTAINER = "firefox-container-2";
const PINNED_URL = "https://hidden.example/pinned";
const UNPINNED_URL = "https://hidden.example/notes";
const OTHER_URL = "https://other-container.example/secret";
const FIRST_URL = "https://attacker.example/first";
const SECOND_URL = "https://attacker.example/second";
const THIRD_URL = "https://attacker.example/third";
const ATTACKER_WINDOW = 1;
const HIDDEN_WINDOW = 2;

// Stand-in for browser.tabs.onUpdated. Firefox stores listeners by callback
// identity (ExtensionCommon.sys.mjs EventManager.addListener/removeListener)
// and delivers a status change only to listeners whose filter lists "status"
// (ext-tabs.js onUpdated + ext-tabs-base.js StatusListener).
function installStatusEvents(extensionBrowser) {
  const registered = new Map();

  function acceptsStatus(filter, changeInfo) {
    if (!changeInfo || !Object.prototype.hasOwnProperty.call(changeInfo, "status")) {
      return false;
    }
    if (!filter || !filter.properties) {
      return true;
    }
    return filter.properties.indexOf("status") !== -1;
  }

  function addListener(callback, filter) {
    if (registered.has(callback)) {
      return;
    }
    registered.set(callback, filter || null);
  }

  addListener.yield = function () {
    const args = Array.from(arguments);
    const results = [];
    const callbacks = Array.from(registered.keys());
    for (let i = 0; i < callbacks.length; i++) {
      const callback = callbacks[i];
      if (!registered.has(callback)) {
        continue;
      }
      if (!acceptsStatus(registered.get(callback), args[1])) {
        continue;
      }
      results.push(Reflect.apply(callback, null, args));
    }
    return results;
  };

  Object.defineProperty(addListener, "callCount", {
    get() {
      return registered.size > 0 ? 1 : 0;
    }
  });

  extensionBrowser.tabs.onUpdated = {
    addListener,
    removeListener(callback) {
      registered.delete(callback);
    },
    hasListener(callback) {
      return registered.has(callback);
    }
  };
}

async function flush() {
  for (let i = 0; i < 30; i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

async function loadExtension() {
  const webExtension = await webExtensionsJSDOM.fromManifest(manifestPath, {
    apiFake: true,
    wiring: false,
    sinon,
    popup: false,
    pageActionPopup: false,
    sidebar: false,
    background: {
      jsdom: {
        beforeParse(window) {
          installStatusEvents(window.browser);
          window.matchMedia = () => ({
            matches: false,
            addListener() {},
            removeListener() {}
          });
          window.browser.permissions.getAll.resolves({permissions: ["bookmarks"]});
          window.crypto = {
            getRandomValues: arr => crypto.randomBytes(arr.length)
          };
          window.browser.contextMenus.remove.resolves();
        }
      }
    }
  });
  return webExtension.background;
}

async function openTab(extensionBrowser, properties, deferComplete) {
  const fake = {};
  if (deferComplete) {
    fake.options = {webRequestDontYield: ["onUpdated"]};
  }
  return extensionBrowser.tabs._create(properties, fake);
}

async function finishLoad(extensionBrowser, tab) {
  tab.status = "loading";
  const loading = extensionBrowser.tabs.onUpdated.addListener.yield(
    tab.id,
    {status: "loading"},
    tab
  );
  if (Array.isArray(loading)) {
    await Promise.all(loading);
  }
  tab.status = "complete";
  const complete = extensionBrowser.tabs.onUpdated.addListener.yield(
    tab.id,
    {status: "complete"},
    tab
  );
  if (Array.isArray(complete)) {
    await Promise.all(complete);
  }
  await flush();
}

function createdTabs(extensionBrowser) {
  return extensionBrowser.tabs.create.getCalls().map(call => call.args[0]);
}

async function hideFromPopup(extensionBrowser, cookieStoreId, windowId) {
  const results = extensionBrowser.runtime.onMessage.addListener.yield({
    method: "hideTabs",
    cookieStoreId,
    windowId
  });
  await Promise.all((results || []).map(result => Promise.resolve(result)));
  await flush();
}

async function hideFromContextMenu(extensionBrowser, cookieStoreId, windowId) {
  const results = extensionBrowser.contextMenus.onClicked.addListener.yield({
    menuItemId: "hide-container"
  }, {
    cookieStoreId,
    windowId,
    url: FIRST_URL
  });
  await Promise.all((results || []).map(result => Promise.resolve(result)));
  await flush();
}

async function openHiddenTabs(extensionBrowser) {
  const pinned = await openTab(extensionBrowser, {
    cookieStoreId: CONTAINER,
    url: PINNED_URL,
    windowId: HIDDEN_WINDOW,
    pinned: true
  });
  await flush();
  const unpinned = await openTab(extensionBrowser, {
    cookieStoreId: CONTAINER,
    url: UNPINNED_URL,
    windowId: HIDDEN_WINDOW,
    pinned: false
  });
  await flush();
  const other = await openTab(extensionBrowser, {
    cookieStoreId: OTHER_CONTAINER,
    url: OTHER_URL,
    windowId: HIDDEN_WINDOW
  });
  await flush();
  return {pinned, unpinned, other};
}

describe("leaked container tab listener", function () {
  this.timeout(20000);

  let background;

  beforeEach(async function () {
    background = await loadExtension();
  });

  afterEach(async function () {
    await background.destroy();
  });

  async function openOverlapping(urls) {
    const tabs = [];
    for (let i = 0; i < urls.length; i++) {
      tabs.push(await openTab(background.browser, {
        cookieStoreId: CONTAINER,
        url: urls[i],
        windowId: ATTACKER_WINDOW
      }, true));
    }
    return tabs;
  }

  it("does not reopen hidden tabs when an earlier overlapped tab loads again", async function () {
    await openHiddenTabs(background.browser);
    const [first, second] = await openOverlapping([FIRST_URL, SECOND_URL]);

    await finishLoad(background.browser, first);
    await finishLoad(background.browser, second);
    await hideFromPopup(background.browser, CONTAINER, HIDDEN_WINDOW);
    await hideFromPopup(background.browser, OTHER_CONTAINER, HIDDEN_WINDOW);

    const attackerStillOpen = await background.browser.tabs.query({
      cookieStoreId: CONTAINER,
      windowId: ATTACKER_WINDOW
    });
    expect(attackerStillOpen.map(tab => tab.url)).to.include.members([
      FIRST_URL,
      SECOND_URL
    ]);
    const hiddenWindowLeft = await background.browser.tabs.query({
      windowId: HIDDEN_WINDOW
    });
    expect(hiddenWindowLeft).to.deep.equal([]);

    background.browser.tabs.create.resetHistory();
    await finishLoad(background.browser, first);

    const urls = createdTabs(background.browser).map(props => props && props.url);
    expect(urls).to.not.include(PINNED_URL);
    expect(urls).to.not.include(UNPINNED_URL);
    expect(urls).to.not.include(OTHER_URL);
  });

  it("does not reopen hidden tabs when the earlier tab finishes after the newer one", async function () {
    await openHiddenTabs(background.browser);
    const [first, second] = await openOverlapping([FIRST_URL, SECOND_URL]);

    await finishLoad(background.browser, second);
    await finishLoad(background.browser, first);
    await hideFromPopup(background.browser, CONTAINER, HIDDEN_WINDOW);

    background.browser.tabs.create.resetHistory();
    await finishLoad(background.browser, first);

    const urls = createdTabs(background.browser).map(props => props && props.url);
    expect(urls).to.not.include(PINNED_URL);
    expect(urls).to.not.include(UNPINNED_URL);
  });

  it("does not reopen hidden tabs when a middle overlapped tab loads again", async function () {
    await openHiddenTabs(background.browser);
    const [first, middle, last] = await openOverlapping([
      FIRST_URL,
      SECOND_URL,
      THIRD_URL
    ]);

    await finishLoad(background.browser, first);
    await finishLoad(background.browser, middle);
    await finishLoad(background.browser, last);
    await hideFromContextMenu(background.browser, CONTAINER, HIDDEN_WINDOW);

    background.browser.tabs.create.resetHistory();
    await finishLoad(background.browser, middle);

    const urls = createdTabs(background.browser).map(props => props && props.url);
    expect(urls).to.not.include(PINNED_URL);
    expect(urls).to.not.include(UNPINNED_URL);
  });

  it("still reopens hidden tabs when the newer overlapped tab finishes loading", async function () {
    await openHiddenTabs(background.browser);
    const [first, second] = await openOverlapping([FIRST_URL, SECOND_URL]);

    await finishLoad(background.browser, first);
    await hideFromContextMenu(background.browser, CONTAINER, HIDDEN_WINDOW);

    const attackerStillOpen = await background.browser.tabs.query({
      id: first.id
    });
    expect(attackerStillOpen).to.have.lengthOf(1);

    background.browser.tabs.create.resetHistory();
    await finishLoad(background.browser, second);

    const opened = createdTabs(background.browser);
    const pinned = opened.find(props => props && props.url === PINNED_URL);
    const unpinned = opened.find(props => props && props.url === UNPINNED_URL);
    expect(pinned, "pinned hidden tab is opened again").to.exist;
    expect(unpinned, "unpinned hidden tab is opened again").to.exist;
    expect(pinned).to.include({
      url: PINNED_URL,
      cookieStoreId: CONTAINER,
      pinned: true,
      discarded: false
    });
    expect(unpinned).to.include({
      url: UNPINNED_URL,
      cookieStoreId: CONTAINER,
      discarded: true
    });
  });
});
