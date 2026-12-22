//
//  JustExtension.swift
//  iina
//
//  Created by lhc on 11/1/2017.
//  Copyright © 2017 lhc. All rights reserved.
//

import Foundation
import Just

/// The package's shared `Just` keeps one unlocked task table, written by whichever thread starts a
/// request and by the session's delegate queue. This one shadows it: each request gets its own table
/// and session, so a table is filled before its task starts and only its delegate queue touches it after.
/// shortcut: no connection reuse between requests; replace the package if that ever shows.
nonisolated(unsafe) let Just = JustOf<IsolatedHTTP>()

struct IsolatedHTTP: JustAdaptor {
  init(session: URLSession? = nil, defaults: JustSessionDefaults? = nil) {}

  func request(_ method: HTTPMethod, url: URLComponentsConvertible, params: [String: Any], data: [String: Any],
               json: Any?, headers: [String: String], files: [String: HTTPFile], auth: Credentials?,
               cookies: [String: String], redirects: Bool, timeout: Double?, urlQuery: String?, requestBody: Data?,
               asyncProgressHandler: TaskProgressHandler?,
               asyncCompletionHandler: ((HTTPResult) -> Void)?) -> HTTPResult {
    // The parameter list is `JustAdaptor`'s requirement, so it cannot be shortened here.
    // #lizard forgives
    let delegate = HTTPSessionDelegate()
    let session = URLSession(configuration: .default, delegate: delegate, delegateQueue: nil)
    // lets the running task finish, then releases the delegate
    defer { session.finishTasksAndInvalidate() }
    let http = HTTP(session: session)
    delegate.http = http
    return http.request(method, url: url, params: params, data: data, json: json, headers: headers, files: files,
                        auth: auth, cookies: cookies, redirects: redirects, timeout: timeout, urlQuery: urlQuery,
                        requestBody: requestBody, asyncProgressHandler: asyncProgressHandler,
                        asyncCompletionHandler: asyncCompletionHandler)
  }
}

/// `HTTP` takes its session in `init`, and a session takes its delegate in `init`; this sits between.
private final class HTTPSessionDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  var http: HTTP?  // set once, before the first task

  func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
                  completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
    http?.urlSession(session, task: task, didReceive: challenge, completionHandler: completionHandler)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
    http?.urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: request,
                     completionHandler: completionHandler)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                  totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
    http?.urlSession(session, task: task, didSendBodyData: bytesSent, totalBytesSent: totalBytesSent,
                     totalBytesExpectedToSend: totalBytesExpectedToSend)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    http?.urlSession(session, dataTask: dataTask, didReceive: data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    http?.urlSession(session, task: task, didCompleteWithError: error)
  }
}

/// Wraps a completion handler so that it runs on main. `Just` calls it on the session's own queue, where nothing may
/// show an alert or touch what main owns.
func onMain(_ handler: @escaping (HTTPResult) -> Void) -> (HTTPResult) -> Void {
  { result in DispatchQueue.main.async { handler(result) } }
}

extension Just.HTTPResult {

  var fileName: String? {
    get {
      guard let field = self.headers["Content-Disposition"] else { return nil }
      // UTF-8 bytes arrive as one Latin-1 character each; anything else is taken as it is.
      let unicodeStr = field.data(using: .isoLatin1).flatMap { String(data: $0, encoding: .utf8) } ?? field
      return Regex.httpFileName.captures(in: unicodeStr)[at: 1]
    }
  }

  var jsonIgnoringError: Any? {
    get {
      guard let content else { return nil }
      var bytes = content.map { $0 }
      bytes.append(0)
      let string = String(cString: &bytes).replacingOccurrences(of: "\u{FFFD}", with: "?")
      guard let data = string.data(using: .utf8) else { return nil }
      return try? JSONSerialization.jsonObject(with: data, options: JSONReadingOptions)
    }
  }

}

