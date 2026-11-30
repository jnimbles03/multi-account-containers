const {expect, initializeWithTab} = require("../common");

/**
 * Spec for scheme-aware site assignment.
 *
 * These tests fail while a pin for one scheme is applied to a navigation of
 * another scheme. They pass once the scheme is part of the assignment key and
 * a default port is stripped only for that scheme.
 *
 * Paths not given their own case, and why:
 * - src/js/pageAction.js calls Utils.alwaysOpenInContainer, the same function
 *   the popup case awaits.
 * - src/js/background/assignManager.js _onClickedHandler calls
 *   _setOrRemoveAssignment, the same function the setOrRemoveAssignment
 *   message case awaits.
 * - src/js/background/messageHandler.js getAssignment for another extension
 *   calls storageArea.get, the same lookup onBeforeRequest uses. Reaching it
 *   needs an external extension with the contextualIdentities permission.
 * - src/js/background/sync.js copies stored keys and does not parse a URL.
 * - removeExempted is the same key helper as remove, which has a case below.
 */

const PINNED = "firefox-container-4";
const OTHER = "firefox-container-2";
const ATTACKER = "firefox-container-1";
const HTTPS = "https://intranet.example/";
const HTTPS_443 = "https://intranet.example:443/";
const HTTPS_80 = "https://intranet.example:80/";
const HTTP = "http://intranet.example/";
const HTTP_443 = "http://intranet.example:443/";
const HTTP_80 = "http://intranet.example:80/";
const HTTPS_ALT_PORT = "https://intranet.example:8443/docs";
const HTTP_ALT_PORT = "http://intranet.example:8443/docs";
const ATTACKER_PAGE = "https://attacker.example/";
const LEGACY_KEY = "siteContainerMap@@_intranet.example";

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createdTabs(browser) {
  return browser.tabs.create.getCalls().map((call) => call.args[0]);
}

function confirmTarget(createProps) {
  if (!createProps || !createProps.url) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(createProps.url);
  } catch {
    return null;
  }
  if (!parsed.pathname.endsWith("/confirm-page.html")) {
    return null;
  }
  return {
    url: parsed.searchParams.get("url"),
    cookieStoreId: parsed.searchParams.get("cookieStoreId"),
  };
}

function opensInContainer(creates, pageUrl, cookieStoreId) {
  return creates.filter((props) => {
    if (!props || !props.url) {
      return false;
    }
    if (props.url === pageUrl && props.cookieStoreId === cookieStoreId) {
      return true;
    }
    const confirm = confirmTarget(props);
    return !!confirm && confirm.url === pageUrl && confirm.cookieStoreId === cookieStoreId;
  });
}

async function loadExtension(tab) {
  const webExt = await initializeWithTab(tab);
  webExt.browser = webExt.background.browser;
  return webExt;
}

async function send(webExt, message) {
  const [done] = webExt.browser.runtime.onMessage.addListener.yield(message);
  return done;
}

async function waitForAssignment(webExt, pageUrl, predicate) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const stored = await webExt.background.window.assignManager.storageArea.get(pageUrl);
    if (stored && (!predicate || predicate(stored))) {
      return stored;
    }
    await delay(20);
  }
  throw new Error("assignment was not stored for " + pageUrl);
}

async function pinThroughPopup(webExt, cookieStoreId) {
  await webExt.popup.window.Utils.alwaysOpenInContainer({
    cookieStoreId,
  });
  const tab = await webExt.popup.window.Utils.currentTab();
  return waitForAssignment(webExt, tab.url);
}

async function assign(webExt, pageUrl, userContextId) {
  await send(webExt, {
    method: "setOrRemoveAssignment",
    tabId: false,
    url: pageUrl,
    userContextId,
    value: false,
  });
  return waitForAssignment(webExt, pageUrl);
}

async function unassign(webExt, pageUrl, userContextId) {
  await send(webExt, {
    method: "setOrRemoveAssignment",
    tabId: false,
    url: pageUrl,
    userContextId,
    value: true,
  });
}

async function remember(webExt, pageUrl, cookieStoreId) {
  await send(webExt, {
    method: "neverAsk",
    neverAsk: true,
    cookieStoreId,
    pageUrl,
  });
  return waitForAssignment(webExt, pageUrl, (stored) => stored.neverAsk === true);
}

async function exempt(webExt, pageUrl, tabId) {
  await send(webExt, {
    method: "exemptContainerAssignment",
    tabId,
    pageUrl,
  });
}

async function followNavigation(webExt, tabId, url) {
  webExt.browser.tabs.create.resetHistory();
  const responses = {};
  await webExt.browser.tabs._update(tabId, {url}, {
    responses,
    options: {webRequestError: true},
  });
  const decisions = await Promise.all(responses.webRequest.onBeforeRequest || []);
  return {
    decisions,
    creates: createdTabs(webExt.browser),
  };
}

async function openAttackerThenGo(webExt, url) {
  const attacker = await webExt.browser.tabs._create({
    cookieStoreId: ATTACKER,
    url: ATTACKER_PAGE,
  });
  return followNavigation(webExt, attacker.id, url);
}

function expectStays(result, pageUrl, pinnedCookieStoreId) {
  const moved = opensInContainer(result.creates, pageUrl, pinnedCookieStoreId);
  expect(moved, "opened " + pageUrl + " in " + pinnedCookieStoreId + " via " + JSON.stringify(result.creates)).to.deep.equal([]);
  result.decisions.forEach((decision) => {
    expect(decision).to.deep.equal({});
  });
}

function expectMoves(result, pageUrl, pinnedCookieStoreId) {
  const moved = opensInContainer(result.creates, pageUrl, pinnedCookieStoreId);
  expect(moved, JSON.stringify(result.creates)).to.have.lengthOf(1);
  expect(result.decisions.some((decision) => decision && decision.cancel === true)).to.equal(true);
}

describe("scheme-blind host assignment", function () {
  this.timeout(20000);

  describe("popup pin of an https site, then remember", function () {
    beforeEach(async function () {
      this.webExt = await loadExtension({
        cookieStoreId: "firefox-default",
        url: HTTPS,
      });
      await pinThroughPopup(this.webExt, PINNED);
      await remember(this.webExt, HTTPS, PINNED);
    });

    afterEach(function () {
      this.webExt.destroy();
    });

    it("keeps loading the https site in the pinned container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTPS);
      expectMoves(result, HTTPS, PINNED);
    });

    it("treats an explicit https default port as the same pin", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTPS_443);
      expectMoves(result, HTTPS_443, PINNED);
    });

    it("does not load an http navigation in the https container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP);
      expectStays(result, HTTP, PINNED);
    });

    it("does not load http on port 443 in the https container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP_443);
      expectStays(result, HTTP_443, PINNED);
    });

    it("does not load http on port 80 in the https container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP_80);
      expectStays(result, HTTP_80, PINNED);
    });

    it("does not treat port 80 as the default port for https", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTPS_80);
      expectStays(result, HTTPS_80, PINNED);
    });

    it("does not follow an attacker redirect to the cleartext host", async function () {
      this.webExt.browser.tabs.create.resetHistory();
      const responses = {};
      await this.webExt.browser.tabs._create({
        cookieStoreId: ATTACKER,
        url: ATTACKER_PAGE,
      }, {
        responses,
        options: {
          webRequestRedirects: [HTTP_443],
          webRequestError: true,
        },
      });
      const decisions = await Promise.all(responses.webRequest.onBeforeRequest || []);
      const creates = createdTabs(this.webExt.browser);
      expect(decisions[0]).to.deep.equal({});
      const cleartextDecision = decisions[decisions.length - 1];
      expect(cleartextDecision).to.deep.equal({});
      expect(opensInContainer(creates, HTTP_443, PINNED)).to.deep.equal([]);
    });

    it("does not report the https pin for an http tab", async function () {
      const tab = await this.webExt.browser.tabs._create({
        cookieStoreId: ATTACKER,
        url: HTTP,
      }, {
        options: {webRequestError: true},
      });
      const assignment = await this.webExt.background.window.assignManager._getAssignment(tab);
      expect(assignment).to.equal(null);
    });
  });

  describe("https pin without remember", function () {
    beforeEach(async function () {
      this.webExt = await loadExtension({
        cookieStoreId: "firefox-default",
        url: HTTPS,
      });
      await pinThroughPopup(this.webExt, PINNED);
    });

    afterEach(function () {
      this.webExt.destroy();
    });

    it("does not ask to open the cleartext url in the https container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP);
      expectStays(result, HTTP, PINNED);
    });

    it("does not ask to open http on port 443 in the https container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP_443);
      expectStays(result, HTTP_443, PINNED);
    });
  });

  describe("http pin and https pin are different sites", function () {
    beforeEach(async function () {
      this.webExt = await loadExtension({
        cookieStoreId: ATTACKER,
        url: ATTACKER_PAGE,
      });
      await assign(this.webExt, HTTPS, "4");
      await remember(this.webExt, HTTPS, PINNED);
      await assign(this.webExt, HTTP, "2");
      await remember(this.webExt, HTTP, OTHER);
    });

    afterEach(function () {
      this.webExt.destroy();
    });

    it("still opens https in the https container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTPS);
      expectMoves(result, HTTPS, PINNED);
    });

    it("opens http in the http container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP);
      expectMoves(result, HTTP, OTHER);
    });

    it("opens http on port 80 in the http container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP_80);
      expectMoves(result, HTTP_80, OTHER);
    });

    it("does not open https in the http container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTPS);
      const movedToHttpContainer = opensInContainer(result.creates, HTTPS, OTHER);
      expect(movedToHttpContainer).to.deep.equal([]);
      expectMoves(result, HTTPS, PINNED);
    });

    it("does not open http on port 443 in either container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP_443);
      expectStays(result, HTTP_443, PINNED);
      expect(opensInContainer(result.creates, HTTP_443, OTHER)).to.deep.equal([]);
    });

    it("does not let a same-port http origin take the https pin", async function () {
      await assign(this.webExt, HTTPS_ALT_PORT, "4");
      await remember(this.webExt, HTTPS_ALT_PORT, PINNED);
      const result = await openAttackerThenGo(this.webExt, HTTP_ALT_PORT);
      expectStays(result, HTTP_ALT_PORT, PINNED);
    });
  });

  describe("assignment stored before the scheme was recorded", function () {
    beforeEach(async function () {
      this.webExt = await loadExtension({
        cookieStoreId: ATTACKER,
        url: ATTACKER_PAGE,
      });
      await this.webExt.browser.storage.local.set({
        [LEGACY_KEY]: {
          userContextId: "4",
          neverAsk: true,
        },
      });
    });

    afterEach(function () {
      this.webExt.destroy();
    });

    it("still opens an https navigation in that container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTPS);
      expectMoves(result, HTTPS, PINNED);
    });

    it("still opens https on port 443 in that container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTPS_443);
      expectMoves(result, HTTPS_443, PINNED);
    });

    it("does not open an http navigation in that container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP);
      expectStays(result, HTTP, PINNED);
    });

    it("does not open http on port 443 in that container", async function () {
      const result = await openAttackerThenGo(this.webExt, HTTP_443);
      expectStays(result, HTTP_443, PINNED);
    });
  });

  describe("exemption and removal use the same key", function () {
    beforeEach(async function () {
      this.webExt = await loadExtension({
        cookieStoreId: ATTACKER,
        url: HTTP,
      });
      await assign(this.webExt, HTTPS, "4");
      await remember(this.webExt, HTTPS, PINNED);
    });

    afterEach(function () {
      this.webExt.destroy();
    });

    it("does not exempt an https navigation because an http tab was open", async function () {
      const result = await followNavigation(this.webExt, this.webExt.tab.id, HTTPS);
      expectMoves(result, HTTPS, PINNED);
    });

    it("does not exempt https when the exemption was recorded for http", async function () {
      const tab = await this.webExt.browser.tabs._create({
        cookieStoreId: ATTACKER,
        url: ATTACKER_PAGE,
      });
      await exempt(this.webExt, HTTP, tab.id);
      const result = await followNavigation(this.webExt, tab.id, HTTPS);
      expectMoves(result, HTTPS, PINNED);
    });

    it("does not delete the https pin when the http origin is unassigned", async function () {
      await unassign(this.webExt, HTTP, "4");
      const result = await openAttackerThenGo(this.webExt, HTTPS);
      expectMoves(result, HTTPS, PINNED);
    });

    it("does not delete the https pin when https on port 80 is unassigned", async function () {
      await unassign(this.webExt, HTTPS_80, "4");
      const result = await openAttackerThenGo(this.webExt, HTTPS);
      expectMoves(result, HTTPS, PINNED);
    });
  });
});
