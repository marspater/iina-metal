//
//  WebSocketServer.swift
//  iina
//
//  Created by Hechen Li on 8/8/23.
//  Copyright © 2023 lhc. All rights reserved.
//

import Foundation
import Network


protocol WebSocketServerDelegate: AnyObject {
  func stateUpdated(_ state: NWListener.State)
  func newConnection(_ conn: NWConnection, connID: String)
  func connection(_ conn: String, stateUpdated state: NWConnection.State)
  func connection(_ conn: String, receivedData data: Data, context: NWConnection.ContentContext)
}


/// The listener and the connections call back on `serverQueue`. Those callbacks only forward to main, which owns the
/// connection table and calls the delegate. Only this Mac can connect: messages are neither encrypted nor authenticated.
/// Web pages are refused by their `Origin` header; programs, which send none, and browser extensions can connect.
class WebSocketServer {
  let label: String
  weak var delegate: WebSocketServerDelegate?

  var listener: NWListener
  var connections: [String: NWConnection] = [:]
  var timer: Timer?

  lazy var serverQueue = DispatchQueue(label: "IINAWebSocketServer.\(self.label)")
  let subsystem: Logger.Subsystem

  init?(port: UInt16, label: String, logger: Logger.Subsystem? = nil) {
    self.label = label
    self.subsystem = logger ?? Logger.makeSubsystem("ws-server")
    // TODO: Support TLS
    let parameters = NWParameters(tls: nil)
    parameters.allowLocalEndpointReuse = true

    let wsOptions = NWProtocolWebSocket.Options()
    wsOptions.autoReplyPing = true
    wsOptions.setClientRequestHandler(.global()) { _, headers in
      // "null" is what sandboxed frames and file pages send, and any web page can make such a frame. This also refuses
      // a plugin's own file pages, which have `postMessage` instead.
      let isWebPage = headers.contains { name, value in
        let origin = value.lowercased()
        return name.lowercased() == "origin" && (origin == "null" || origin.hasPrefix("http:") || origin.hasPrefix("https:"))
      }
      return NWProtocolWebSocket.Response(status: isWebPage ? .reject : .accept, subprotocol: nil)
    }
    parameters.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)

    do {
      if let port = NWEndpoint.Port(rawValue: port) {
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: port)
        listener = try NWListener(using: parameters)
      } else {
        Logger.log("Cannot start WebSocket server on port \(port)", level: .error, subsystem: subsystem)
        return nil
      }
    } catch {
      Logger.log(error.localizedDescription, level: .error, subsystem: subsystem)
      return nil
    }
  }

  func start() {
    listener.newConnectionHandler = { [weak self] connection in
      DispatchQueue.main.async { self?.handleNewConnection(connection) }
    }
    listener.stateUpdateHandler = { [weak self] state in
      DispatchQueue.main.async { self?.handleStateUpdate(state) }
    }
    // No error will be thrown here. If the port is in use, the server will fail immediately
    listener.start(queue: serverQueue)
  }

  func stop() {
    listener.cancel()
    connections.values.forEach { $0.cancel() }
  }

  deinit {
    stop()
  }

  private func handleNewConnection(_ connection: NWConnection) {
    // Create a UUID to identify each connection
    let connID = UUID().uuidString
    Logger.log("New connection: \(connID)", level: .debug, subsystem: subsystem)
    Logger.log(connection.debugDescription, level: .debug, subsystem: subsystem)
    connections[connID] = connection
    delegate?.newConnection(connection, connID: connID)

    connection.stateUpdateHandler = { [weak self] state in
      DispatchQueue.main.async { self?.handleStateUpdate(state, of: connection, connID: connID) }
    }

    connection.start(queue: serverQueue)

    func receive() {
       connection.receiveMessage { [weak self, subsystem] (data, context, isComplete, error) in
        guard self != nil else { return }
        let opcode = (context?.protocolMetadata.first as? NWProtocolWebSocket.Metadata)?.opcode
        // A refused web page ends without a frame. Only a cancelled connection is dropped from the list.
        guard error == nil, let opcode, opcode != .close else { connection.cancel(); return }
        // An empty message has no data. Without the next receive the connection would go silent.
        let isEmptyMessage = data == nil && error == nil && (opcode == .text || opcode == .binary)
        if let data = isEmptyMessage ? Data() : data, let context {
          // handle ping frames
          if opcode == .ping {
            Logger.log("Ping (\(connID))", subsystem: subsystem)
            let pongContext = NWConnection.ContentContext(
              identifier: "pong",
              metadata: [NWProtocolWebSocket.Metadata(opcode: .pong)]
            )
            connection.send(content: data, contentContext: pongContext, completion: .idempotent)
          } else {
            // normal data
            Logger.log("Data (\(connID))", subsystem: subsystem)
            // The next message is requested once this one is handled, so a fast client cannot fill the memory.
            DispatchQueue.main.async {
              self?.delegate?.connection(connID, receivedData: data, context: context)
              receive()
            }
            return
          }
          receive()
        }
      }
    }

    receive()
  }

  private func handleStateUpdate(_ state: NWConnection.State, of connection: NWConnection, connID: String) {
    Logger.log("Connection \(state) (\(connID))", subsystem: subsystem)
    delegate?.connection(connID, stateUpdated: state)
    switch state {
    case .failed(_):
      connection.cancel()  // do we need to cancel here?
      fallthrough
    case .cancelled:
      connections[connID] = nil
    default:
      break
    }
  }

  private func handleStateUpdate(_ state: NWListener.State) {
    Logger.log("Server \(state)", subsystem: subsystem)
    delegate?.stateUpdated(state)
  }

  func send(data: Data, to connection: NWConnection, callback: ((NWError?) -> Void)?) throws {
    // do we need a separate send(text:to:) method to send text frames?
    let metadata = NWProtocolWebSocket.Metadata(opcode: .binary)
    let context = NWConnection.ContentContext(identifier: "message", metadata: [metadata])
    connection.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed({ error in
      callback?(error)
    }))
  }
}

