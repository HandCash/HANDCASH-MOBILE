import Foundation
import WebKit

/**
 * The synchronous channel to {@link DurableStore}.
 *
 * WKWebView has no synchronous script message, and the core's storage API is
 * synchronous; JavaScript `prompt()` blocks the page until the UI delegate
 * answers. This delegate stands in front of Capacitor's and answers only
 * store requests from the wallet page's own main frame. Every other delegate
 * call, including Capacitor's own `prompt()` traffic, is forwarded unchanged.
 */
final class DurableStorePrompt: NSObject, WKUIDelegate {
    static let requestType = "HandcashDurableStore"

    private let fallback: WKUIDelegate?
    private let store: DurableStore
    private let origin: URL

    /** Script injected at document start; it defines `window.HandcashDurableStore`. */
    static let pageScript = """
    (function () {
      if (window.HandcashDurableStore) return;
      var T = '\(requestType)';
      var held = new Map();
      function ask(msg) {
        // `type` first: native matches the request by its prefix.
        var raw = window.prompt(JSON.stringify(Object.assign({ type: T }, msg)));
        var res = raw == null ? null : JSON.parse(raw);
        if (!res || res.error) throw new Error('durable store: ' + (res && res.error || 'no answer'));
        return res;
      }
      function attempt(msg) {
        if (msg.key === 'handcash.brc100.vault.v1') {
          // Native archives the replaced vault under keys this page never wrote.
          held.forEach(function (_, k) { if (k.indexOf('handcash.brc100.vault.') === 0) held.delete(k); });
        }
        try { return ask(msg).ok === true; } catch (e) { console.warn(String(e)); return false; }
      }
      Object.defineProperty(window, 'HandcashDurableStore', {
        value: Object.freeze({
          get: function (key) {
            key = String(key);
            if (held.has(key)) return held.get(key);
            var value = ask({ op: 'get', key: key }).value;
            held.set(key, value == null ? null : value);
            return value == null ? null : value;
          },
          set: function (key, value, allowVaultIdentityReplace) {
            key = String(key);
            value = String(value);
            var ok = attempt({ op: 'set', key: key, value: value, allow: allowVaultIdentityReplace === true });
            if (ok) held.set(key, value === '' ? null : value); else held.delete(key);
            return ok;
          },
          remove: function (key) {
            key = String(key);
            var ok = attempt({ op: 'remove', key: key });
            if (ok) held.set(key, null); else held.delete(key);
            return ok;
          },
          keys: function () {
            return JSON.stringify(ask({ op: 'keys' }).keys);
          },
        }),
        writable: false,
        configurable: false,
      });
    })();
    """

    init(fallback: WKUIDelegate?, store: DurableStore, origin: URL) {
        self.fallback = fallback
        self.store = store
        self.origin = origin
    }

    /** Put the store in front of the web view's current UI delegate. */
    static func install(on webView: WKWebView, store: DurableStore, origin: URL) -> DurableStorePrompt {
        let prompt = DurableStorePrompt(fallback: webView.uiDelegate, store: store, origin: origin)
        webView.configuration.userContentController.addUserScript(
            WKUserScript(source: pageScript, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        webView.uiDelegate = prompt
        return prompt
    }

    override func responds(to aSelector: Selector!) -> Bool {
        super.responds(to: aSelector) || (fallback?.responds(to: aSelector) ?? false)
    }

    override func forwardingTarget(for aSelector: Selector!) -> Any? {
        if let fallback = fallback, fallback.responds(to: aSelector) { return fallback }
        return super.forwardingTarget(for: aSelector)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        if let reply = answer(prompt, frame: frame) {
            completionHandler(reply)
            return
        }
        guard let fallback = fallback,
              fallback.responds(to: #selector(WKUIDelegate.webView(_:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:)))
        else {
            completionHandler(nil)
            return
        }
        fallback.webView?(webView, runJavaScriptTextInputPanelWithPrompt: prompt, defaultText: defaultText, initiatedByFrame: frame, completionHandler: completionHandler)
    }

    /** The reply for a store request, or nil when the prompt is not one. */
    private func answer(_ prompt: String, frame: WKFrameInfo) -> String? {
        guard prompt.hasPrefix("{\"type\":\"\(Self.requestType)\"") else { return nil }
        guard frame.isMainFrame, trusted(frame.securityOrigin) else { return reply(["error": "untrusted frame"]) }
        guard
            let data = prompt.data(using: .utf8),
            let msg = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            msg["type"] as? String == Self.requestType,
            let op = msg["op"] as? String
        else { return reply(["error": "bad request"]) }
        let key = msg["key"] as? String ?? ""
        switch op {
        case "get":
            return reply(["value": store.get(key).map { $0 as Any } ?? NSNull()])
        case "set":
            guard let value = msg["value"] as? String else { return reply(["error": "value required"]) }
            return reply(["ok": store.set(key, value, allowVaultIdentityReplace: msg["allow"] as? Bool == true)])
        case "remove":
            return reply(["ok": store.remove(key)])
        case "keys":
            return reply(["keys": store.keys()])
        default:
            return reply(["error": "unknown op"])
        }
    }

    private func trusted(_ source: WKSecurityOrigin) -> Bool {
        source.protocol == origin.scheme && source.host == origin.host
    }

    private func reply(_ object: [String: Any]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8)
        else { return "{\"error\":\"encode failed\"}" }
        return text
    }
}
