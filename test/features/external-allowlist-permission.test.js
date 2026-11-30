const {expect, initializeWithTab} = require("../common");

/*
 * External getAssignment is gated on browser.management.get(sender.id).permissions
 * containing "contextualIdentities". Firefox updates that set when an extension
 * removes an optional permission (Extension.permissions delete on
 * "remove-permissions") and does not emit management.onInstalled or
 * management.onUninstalled for that change. permissions.onRemoved is delivered
 * only to the extension whose permission changed, so this extension does not
 * observe it. These tests drive the real onMessageExternal listener and treat
 * management.get as the live permission. They must keep failing if a later
 * lookup ignores that live result, or if the permission is removed after the
 * check and before the assignment is returned.
 */

describe("External allowlist after contextualIdentities is removed", function () {
  const openUrl = "http://example.com";
  const closedUrl = "https://notopen.example/account";
  const callerId = "external-webextension";
  const otherId = "other-webextension";

  beforeEach(async function () {
    this.webExt = await initializeWithTab({
      cookieStoreId: "firefox-container-4",
      url: openUrl
    });

    await this.webExt.popup.helper.clickElementById("always-open-in");
    await this.webExt.popup.helper.clickElementByQuerySelectorAll("#picker-identities-list > .menu-item", "last");

    const {assignManager} = this.webExt.background.window;
    const openAssignment = await assignManager.storageArea.get(openUrl);
    expect(openAssignment).to.include({userContextId: "4", neverAsk: false});
    expect(openAssignment).to.have.property("identityMacAddonUUID");

    await assignManager.storageArea.set(closedUrl, {
      userContextId: openAssignment.userContextId,
      neverAsk: true
    });
    this.closedAssignment = await assignManager.storageArea.get(closedUrl);
    expect(this.closedAssignment.userContextId).to.equal("4");
    expect(this.closedAssignment.neverAsk).to.equal(true);
    this.siteKey = assignManager.storageArea.getSiteStoreKey(closedUrl);

    const tabs = await this.webExt.background.browser.tabs.query({});
    const openUrls = tabs.map(tab => tab.url);
    expect(openUrls).to.not.include(closedUrl);

    this.permissions = new Map([
      [callerId, ["contextualIdentities"]],
      [otherId, []]
    ]);
    this.webExt.background.browser.management.get.callsFake(async (id) => {
      const granted = this.permissions.get(id) || [];
      return {permissions: granted.slice()};
    });
  });

  afterEach(function () {
    this.webExt.destroy();
  });

  function requestAssignment(webExt, url, senderId) {
    const message = {method: "getAssignment", url};
    const sender = {id: senderId};
    const [promise] = webExt.background.browser.runtime.onMessageExternal.addListener.yield(message, sender);
    return promise;
  }

  async function expectAssignmentHidden(promise) {
    let answer;
    try {
      answer = await promise;
    } catch (error) {
      expect(error).to.be.an("error");
      return;
    }
    const leaked = !!answer && (
      Object.prototype.hasOwnProperty.call(answer, "userContextId") ||
      Object.prototype.hasOwnProperty.call(answer, "neverAsk") ||
      Object.prototype.hasOwnProperty.call(answer, "identityMacAddonUUID")
    );
    expect(leaked, "getAssignment returned the site-to-container assignment").to.equal(false);
  }

  function revokeCaller(test) {
    test.permissions.set(test.callerId || callerId, []);
  }

  // Drop contextualIdentities while the assignment record is being read, after
  // any earlier management.get in the same turn has already resolved.
  function revokeDuringAssignmentRead(test) {
    const browser = test.webExt.background.browser;
    const siteKey = test.siteKey;
    browser.storage.local.get.callsFake(async (key) => {
      const result = await browser.storage.local._get(key);
      let requested = [];
      if (Array.isArray(key)) {
        requested = key;
      } else if (typeof key === "string") {
        requested = [key];
      } else if (key && typeof key === "object") {
        requested = Object.keys(key);
      }
      const readsAssignment = requested.length === 0 || requested.indexOf(siteKey) !== -1;
      if (readsAssignment && result && Object.prototype.hasOwnProperty.call(result, siteKey)) {
        test.permissions.set(callerId, []);
      }
      return result;
    });
  }

  it("still hides the map from a caller that never had contextualIdentities", async function () {
    const answer = await requestAssignment(this.webExt, closedUrl, callerId);
    expect(answer.userContextId).to.equal(this.closedAssignment.userContextId);
    expect(answer.neverAsk).to.equal(true);
    expect(answer.identityMacAddonUUID).to.equal(this.closedAssignment.identityMacAddonUUID);

    await expectAssignmentHidden(requestAssignment(this.webExt, closedUrl, otherId));
  });

  it("stops returning assignments after contextualIdentities is removed without install or uninstall", async function () {
    const answer = await requestAssignment(this.webExt, closedUrl, callerId);
    expect(answer.userContextId).to.equal("4");
    expect(answer.neverAsk).to.equal(true);
    expect(answer.identityMacAddonUUID).to.equal(this.closedAssignment.identityMacAddonUUID);

    revokeCaller(this);
    const installed = this.webExt.background.browser.management.onInstalled.addListener;
    const uninstalled = this.webExt.background.browser.management.onUninstalled.addListener;
    expect(installed.callCount).to.be.at.least(1);
    expect(uninstalled.callCount).to.be.at.least(1);

    await expectAssignmentHidden(requestAssignment(this.webExt, closedUrl, callerId));
    await expectAssignmentHidden(requestAssignment(this.webExt, openUrl, callerId));
  });

  it("does not return an assignment read after contextualIdentities was removed", async function () {
    revokeDuringAssignmentRead(this);
    const response = requestAssignment(this.webExt, closedUrl, callerId);
    let answer;
    let thrown = false;
    try {
      answer = await response;
    } catch (error) {
      thrown = true;
      expect(error).to.be.an("error");
    }
    expect(this.permissions.get(callerId)).to.deep.equal([]);
    expect(this.webExt.background.browser.management.get.called).to.equal(true);
    if (!thrown) {
      await expectAssignmentHidden(Promise.resolve(answer));
    }
  });
});
