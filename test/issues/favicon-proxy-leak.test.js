/*
 * Spec for the container-panel favicon leak.
 *
 * These tests fail while the extension points an extension-page image at an
 * https URL chosen by a site. They pass when that request is not made, or when
 * the request is loaded in the proxied container (that container's proxy and
 * that container's cookie jar).
 *
 * The stand-in for Firefox is the code read at mozilla-firefox/firefox main:
 * - browser/components/extensions/parent/ext-browser.js getBrowserData
 *   (popup browsers are not tabs, so tabId is -1)
 * - browser/components/extensions/ExtensionPopups.sys.mjs createBrowser
 *   (no usercontextid attribute; the document stays in user context 0)
 * - toolkit/components/extensions/ProxyChannelFilter.sys.mjs applyFilter
 *   (a listener result of {} is not a proxy descriptor and is not applied)
 * - netwerk/cookie/CookieCommons.cpp IsSameSiteForeign
 *   (an extension-triggered load the extension may make is not foreign)
 * - netwerk/cookie/CookieService.cpp GetCookiesForURI
 * - netwerk/protocol/http/HttpBaseChannel.cpp AddCookiesToRequest
 * - browser/actors/LinkHandlerParent.sys.mjs setIconFromLink
 *   (http(s) favicons are stored as data: URLs before tabs.Tab.favIconUrl)
 */

const fs = require("fs");
const path = require("path");
const {buildDom, expect} = require("../common");

const ATTACKER_PAGE = "https://attacker.example/landing";
const ATTACKER_HOST = "attacker.example";
const CONTAINER_COOKIE_STORE = "firefox-container-4";
const CONTAINER_USER_CONTEXT = "4";
// What Firefox records on the tab after decoding a remote favicon.
const STORED_FAVICON = "data:image/png;base64,iVBORw0KGgo=";
const CONTAINER_PROXY = {
  type: "socks",
  host: "proxy.example",
  port: 1080,
};

const PROXY_TYPES = ["direct", "https", "http", "socks", "socks4", "masque"];

function hookImageSrc(window, requested) {
  const proto = window.HTMLImageElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "src");
  Object.defineProperty(proto, "src", {
    configurable: true,
    enumerable: desc.enumerable,
    get() {
      return desc.get.call(this);
    },
    set(value) {
      requested.push(String(value));
      desc.set.call(this, value);
    },
  });
}

function attackerUrls(requested) {
  return requested.filter((value) => {
    try {
      return new URL(value, "moz-extension://fake/").host === ATTACKER_HOST;
    } catch {
      return false;
    }
  });
}

// ProxyChannelFilter.sys.mjs applyFilter: only a valid proxy descriptor is
// installed. {} has no type, validation throws, and the default (direct)
// proxy is left in place.
function usesContainerProxy(listenerResult) {
  if (listenerResult === null || listenerResult === undefined || typeof listenerResult !== "object") {
    return false;
  }
  const list = Array.isArray(listenerResult) ? listenerResult : [listenerResult];
  for (const info of list) {
    if (info === null || info === undefined || typeof info.type !== "string") {
      return false;
    }
    if (!PROXY_TYPES.includes(info.type.toLowerCase())) {
      return false;
    }
    if (info.type.toLowerCase() === "direct") {
      return false;
    }
    const port = Number.parseInt(info.port, 10);
    if (typeof info.host !== "string" || info.host !== CONTAINER_PROXY.host) {
      return false;
    }
    if (!Number.isInteger(port) || port !== CONTAINER_PROXY.port) {
      return false;
    }
  }
  return list.length > 0;
}

// CookieService::GetCookiesForURI + CookieCommons::IsSameSiteForeign.
// Extension image loads this addon is allowed to make are not same-site
// foreign, so SameSite does not drop default-container cookies. Cookies are
// still keyed by userContextId, which is 0 for a browser-action popup.
function cookiesOnExtensionImage(cookies, requestUserContextId) {
  const extensionMayLoad = true;
  const isSameSiteForeign = !extensionMayLoad;
  return cookies.filter((cookie) => {
    if (cookie.userContextId !== requestUserContextId) {
      return false;
    }
    if (cookie.host !== ATTACKER_HOST) {
      return false;
    }
    if (!isSameSiteForeign) {
      return true;
    }
    return cookie.sameSite === "none";
  });
}

const STORED_COOKIES = [
  {
    name: "default-lax",
    value: "from-the-default-container",
    host: ATTACKER_HOST,
    userContextId: 0,
    sameSite: "lax",
  },
  {
    name: "container-lax",
    value: "from-the-proxied-container",
    host: ATTACKER_HOST,
    userContextId: 4,
    sameSite: "lax",
  },
];

async function leakForRequest(assignManager, requestInfo, userContextId) {
  const listenerResult = await assignManager.handleProxifiedRequest(requestInfo);
  const attached = cookiesOnExtensionImage(STORED_COOKIES, userContextId);
  return {
    url: requestInfo.url,
    proxied: usesContainerProxy(listenerResult),
    defaultContainerCookies: attached
      .filter((cookie) => cookie.userContextId === 0)
      .map((cookie) => cookie.name),
  };
}

function userContextIdForCookieStore(cookieStoreId) {
  if (!cookieStoreId || cookieStoreId === "firefox-default") {
    return 0;
  }
  const parsed = Number(cookieStoreId.replace("firefox-container-", ""));
  return Number.isInteger(parsed) ? parsed : 0;
}

function expectNoRealIpOrDefaultCookies(leaks) {
  const exposed = leaks.filter((leak) => {
    return !leak.proxied || leak.defaultContainerCookies.length > 0;
  });
  expect(
    exposed,
    "favicon request left the proxied container or carried default-container cookies"
  ).to.deep.equal([]);
}

async function openExtension() {
  const requested = [];
  const webExtension = await buildDom({
    background: {
      async afterBuild(background) {
        if (!background.browser.history.deleteUrl) {
          background.browser.history.deleteUrl = () => Promise.resolve();
        }
        await background.browser.storage.local.set({
          "siteContainerMap@@_attacker.example": {
            userContextId: CONTAINER_USER_CONTEXT,
            neverAsk: false,
          },
          proxifiedContainersKey: [{
            cookieStoreId: CONTAINER_COOKIE_STORE,
            proxy: CONTAINER_PROXY,
          }],
        });
        await background.browser.tabs._create({
          cookieStoreId: CONTAINER_COOKIE_STORE,
          url: ATTACKER_PAGE,
          title: "Attacker",
          favIconUrl: STORED_FAVICON,
        });
      },
    },
    popup: {
      jsdom: {
        beforeParse(window) {
          hookImageSrc(window, requested);
          window.browser.storage.local.set({
            "browserActionBadgesClicked": [],
            "onboarding-stage": 8,
            "achievements": [],
            "syncEnabled": false,
            "replaceTabEnabled": false,
            "mozillaVpnInstalled": false,
          });
          window.browser.storage.local.set.resetHistory();
        },
      },
    },
  });
  return {webExtension, requested};
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate) {
  for (let i = 0; i < 50; i++) {
    if (predicate()) {
      return;
    }
    await sleep(20);
  }
  throw new Error("timed out waiting for the panel");
}

describe("favicon loads outside a proxied container", function () {
  beforeEach(async function () {
    const opened = await openExtension();
    this.webExt = opened.webExtension;
    this.requested = opened.requested;
    this.background = this.webExt.background.window;
  });

  afterEach(function () {
    this.webExt.destroy();
  });

  it("does not request the page-chosen favicon when the tab list is opened", async function () {
    const doc = this.webExt.popup.window.document;
    const arrow = doc.querySelector(
      `tr[data-cookie-store-id="${CONTAINER_COOKIE_STORE}"] .menu-right-float`
    );
    expect(arrow).to.not.equal(null);
    arrow.click();
    await waitFor(() => {
      const panel = doc.getElementById("container-info-panel");
      return panel && !panel.classList.contains("hide");
    });

    // Firefox's LinkHandlerParent stores a data: URL on the tab, and that is
    // the favIconUrl this popup received. The page-chosen https URL must not
    // be requested from the extension page.
    expect(attackerUrls(this.requested)).to.deep.equal([]);
  });

  it("leaks the real IP and default-container cookies from the assigned-site list", async function () {
    const doc = this.webExt.popup.window.document;
    doc.querySelector(
      `tr[data-cookie-store-id="${CONTAINER_COOKIE_STORE}"] .menu-right-float`
    ).click();
    await waitFor(() => {
      const panel = doc.getElementById("container-info-panel");
      return panel && !panel.classList.contains("hide");
    });
    doc.getElementById("manage-container-link").click();
    await waitFor(() => {
      const panel = doc.getElementById("edit-container-panel");
      return panel && !panel.classList.contains("hide");
    });
    doc.getElementById("manage-assigned-sites-list").click();
    await waitFor(() => {
      const label = doc.querySelector("#edit-sites-assigned .menu-text");
      return label && label.textContent === ATTACKER_HOST;
    });

    const leaks = [];
    for (const url of attackerUrls(this.requested)) {
      // Browser-action popup: ExtensionPopups creates a XUL browser that is
      // not a tab, so proxy.onRequest reports tabId -1 and user context 0.
      leaks.push(await leakForRequest(
        this.background.assignManager,
        {tabId: -1, url, type: "image"},
        0
      ));
    }
    expect(attackerUrls(this.requested)).to.not.deep.equal([]);
    expectNoRealIpOrDefaultCookies(leaks);
  });

  it("leaks the real IP and default-container cookies from the confirm page", async function () {
    const background = this.background;
    const assignManager = background.assignManager;
    // Navigation from the default container to a site assigned to the proxied
    // container. currentUserContextId is false for firefox-default.
    await assignManager.reloadPageInContainer(
      ATTACKER_PAGE,
      false,
      CONTAINER_USER_CONTEXT,
      1,
      true,
      false
    );
    const created = background.browser.tabs.create.lastCall.args[0];
    expect(created.url).to.include("confirm-page.html");
    const confirmTab = await background.browser.tabs._create({
      url: created.url,
      cookieStoreId: created.cookieStoreId || "firefox-default",
    });

    const requested = [];
    const {JSDOM} = require("jsdom");
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <div id="redirect-url"></div>
        <button id="deny"></button>
        <button id="deny-no-container"></button>
        <button id="confirm"></button>
        <input id="never-ask" type="checkbox">
      </body></html>`,
      {url: created.url, runScripts: "dangerously"}
    );
    dom.window.browser = background.browser;
    hookImageSrc(dom.window, requested);
    const utils = fs.readFileSync(
      path.join(__dirname, "../../src/js/utils.js"),
      "utf8"
    );
    const confirm = fs.readFileSync(
      path.join(__dirname, "../../src/js/confirm-page.js"),
      "utf8"
    );
    const script = dom.window.document.createElement("script");
    script.textContent = `${utils}\n${confirm}`;
    dom.window.document.body.appendChild(script);

    const leaks = [];
    for (const url of attackerUrls(requested)) {
      leaks.push(await leakForRequest(
        assignManager,
        {tabId: confirmTab.id, url, type: "image"},
        userContextIdForCookieStore(confirmTab.cookieStoreId)
      ));
    }
    expect(attackerUrls(requested)).to.not.deep.equal([]);
    expectNoRealIpOrDefaultCookies(leaks);
  });
});
