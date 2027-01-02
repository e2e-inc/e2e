import CoreLocation
import XCTest

/// Turns each request into XCTest calls. The client owns every decision, such as which node, which point, and when to
/// wait, so nothing here outlives a request except the private paths found to be missing, and the elements last read.
final class Device {
  private static let springboard = "com.apple.springboard"
  /// The apps that draw a screen of theirs inside the app in front, and are never in front themselves. This one draws the
  /// browser of `SFSafariViewController` and of a sign in session.
  private static let services = ["com.apple.SafariViewService"]

  /// The private paths this Xcode still has. A request falls back to public XCTest for the rest.
  private var fast: Set<String>
  private var apps: [String: XCUIApplication] = [:]
  /// The apps a request named, the latest last: where to look for the one in front without the private call for it.
  private var named: [String] = []
  /// The elements of the app in front as they were last read, which one of them can be asked about by.
  private var kept: [XCUIElementSnapshot] = []
  private let fingers = Fingers()
  private var recorder: Recorder?

  init() {
    fast = E2EPrivate.capabilities()
    // Prove the two that can be tried without touching the device.
    if fast.contains("snapshot"), (try? E2EPrivate.snapshot(app(Self.springboard).processID(), maxDepth: 2, behindModals: false, timeout: 0)) == nil { fast.remove("snapshot") }
    if fast.contains("screenshot"), (try? E2EPrivate.screenshot("public.jpeg", quality: 0.1)) == nil { fast.remove("screenshot") }
    // What a runner that was ended while it recorded left behind.
    try? FileManager.default.removeItem(at: Recorder.file)
  }

  func handle(_ r: [String: Any]) throws -> Response {
    func n(_ key: String, _ fallback: Double = 0) -> Double { (r[key] as? NSNumber)?.doubleValue ?? fallback }
    func at(_ x: String, _ y: String) -> CGPoint { CGPoint(x: n(x), y: n(y)) }
    let done = Response(json: "null")

    switch r["op"] as? String ?? "" {
    case "ping":
      return ping()
    case "snapshot":
      return try snapshot(app: r["app"] as? String, opened: r["opened"] as? String, levels: Int(n("levels")), behind: r["behind"] as? Bool ?? false)
    case "foreground_app":
      return foregroundApp(behind: r["app"] as? String)
    case "elements_at":
      return elementsAt(r["points"] as? [NSNumber] ?? [])
    case "springboard_at":
      return springboardAt(r["points"] as? [NSNumber] ?? [])
    case "activation_point":
      let frame = CGRect(x: n("x"), y: n("y"), width: n("width"), height: n("height"))
      let types = (r["types"] as? [NSNumber] ?? []).map(\.uintValue)
      return activationPoint(types: types, frame: frame, identifier: r["identifier"] as? String ?? "", label: r["label"] as? String ?? "")
    case "screenshot":
      return Response(json: "null", blob: try screenshot(jpeg: (r["jpeg"] as? NSNumber)?.doubleValue, upright: r["upright"] as? Bool ?? true))

    case "tap", "multi_tap", "long_press":
      // Several taps go as one stream that keeps the time between them. As fingers of one ordinary event they land back
      // to back on an iPhone on iOS 27, as those of XCTest's own double tap do, and React Native then misses the second.
      // Where XCTest cannot send a stream, each tap is an event of its own: testmanagerd plays one at a time and answers
      // some 200 ms after the lift, which is too late for a double tap that waits 200 ms for its second tap.
      let stroke = E2EStroke(from: at("x", "y"), to: at("x", "y"), start: 0, hold: 0, move: 0, lift: max(n("holdMs", 30), 1) / 1000, slows: false)
      try touch([stroke], times: max(Int(n("count", 1)), 1))
      return done
    case "tap_key":
      // The client read the keyboard a moment ago, or a few keys ago. One that left or changed since has something else
      // at the point, which gets no tap. A key that shows other keys looks the same whichever are up, so the client names
      // one `among` those it read: the keyboard lowers its capitals a moment after it typed one, and a tap on shift then
      // would raise them again.
      let turn = fast.contains("touch") ? foreground().interfaceOrientation() : 0
      func isThere(_ key: [String: Any]) throws -> Bool {
        let point = CGPoint(x: (key["x"] as? NSNumber)?.doubleValue ?? 0, y: (key["y"] as? NSNumber)?.doubleValue ?? 0)
        return try isKey(at: point, turned: turn, label: key["label"] as? String ?? "", identifier: key["identifier"] as? String ?? "")
      }
      guard try [r["among"] as? [String: Any], r].compactMap({ $0 }).allSatisfy(isThere) else { return Response(json: "false") }
      // The keys of a secret spell it, so a client that does not say is taken to tap one.
      let secret = r["sensitive"] as? Bool ?? true
      try touch([E2EStroke(from: at("x", "y"), to: at("x", "y"), start: 0, hold: 0, move: 0, lift: 0.03, slows: false)], secret: secret)
      return Response(json: "true")
    case "tap_keys":
      // Nothing looks at the screen between two of these, and a recording marks a finger on each, so none is a secret's.
      guard r["sensitive"] as? Bool == false else { throw Failure("the keys of a secret are tapped one at a time", code: "INVALID_ARGUMENT") }
      let flat = (r["points"] as? [NSNumber] ?? []).map(\.doubleValue)
      let points = stride(from: 0, to: flat.count - 1, by: 2).map { CGPoint(x: flat[$0], y: flat[$0 + 1]) }
      return try stream(points, every: n("everyMs") / 1000, left: n("leftMs") / 1000, over: r)
    case "clear_field":
      // Four taps select the paragraph of the field at the point, and the delete key takes it. They spell nothing, so a field
      // that hides its text gets them as one event too, which no other key may be a part of. A recording marks no finger on
      // that field, nor for a client that does not say.
      let key = r["key"] as? [String: Any] ?? [:]
      let (label, identifier) = (key["label"] as? String ?? "", key["identifier"] as? String ?? "")
      guard identifier == "delete" || label.lowercased() == "delete" else { throw Failure("only the delete key clears a field", code: "INVALID_ARGUMENT") }
      let delete = CGPoint(x: (key["x"] as? NSNumber)?.doubleValue ?? 0, y: (key["y"] as? NSNumber)?.doubleValue ?? 0)
      let points = Array(repeating: at("x", "y"), count: 4) + [delete]
      return try stream(points, every: n("everyMs") / 1000, left: n("leftMs") / 1000, over: key, secret: r["sensitive"] as? Bool ?? true)
    case "drag":
      let hold = n("holdMs") / 1000, move = max(n("durationMs"), 1) / 1000
      // A carried element is held where it lands, so that it drops there and is not flung. A finger that slows takes
      // about as long to creep to where it lifts.
      let slows = r["slows"] as? Bool ?? false
      let rest = hold > 0 ? 0.1 : slows ? 0.12 : 0
      try touch([E2EStroke(from: at("x", "y"), to: at("toX", "toY"), start: 0, hold: hold, move: move, lift: hold + move + rest, slows: slows)])
      return done

    case "type_text":
      try type(r["text"] as? String ?? "", rate: n("rate", 60), sensitive: r["sensitive"] as? Bool ?? true)
      return done
    case "press_key":
      try pressKey(r["key"] as? String ?? "")
      return done
    case "toggle_keyboard":
      #if targetEnvironment(simulator)
        try prefer("key") { try E2EPrivate.toggleKeyboard() } else: { throw Failure("this Xcode cannot hide the keyboard", code: "UNSUPPORTED_CAPABILITY") }
        return done
      #else
        // A phone takes the key and leaves its keyboard up.
        throw Failure("a physical device has no key that hides its keyboard", code: "UNSUPPORTED_CAPABILITY")
      #endif

    case "open_url":
      guard let url = URL(string: r["url"] as? String ?? "") else { throw Failure("the url is not valid", code: "INVALID_ARGUMENT") }
      if r["app"] is String { try named(r).open(url) } else { XCUIDevice.shared.system.open(url) }
      return done

    case "home":
      try press(.home)
      return done
    case "press_button":
      try pressButton(r["button"] as? String ?? "")
      return done
    case "set_orientation":
      guard let orientation = UIDeviceOrientation(rawValue: Int(n("orientation"))), orientation.isPortrait || orientation.isLandscape else {
        throw Failure("the orientation is not valid", code: "INVALID_ARGUMENT")
      }
      XCUIDevice.shared.orientation = orientation
      return done
    case "set_appearance":
      XCUIDevice.shared.appearance = r["dark"] as? Bool == true ? .dark : .light
      return done
    case "set_location":
      XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: n("latitude"), longitude: n("longitude")))
      return done
    case "clear_location":
      XCUIDevice.shared.location = nil
      return done
    case "reset_permission":
      guard let resource = Self.resources[r["permission"] as? String ?? ""] else { throw Failure("XCTest cannot reset this permission", code: "INVALID_ARGUMENT") }
      let app = try named(r)
      app.resetAuthorizationStatus(for: resource)
      // iOS ends an app that runs, a moment later, when its answer changed. One opened before that would be ended too.
      if app.state.rawValue > XCUIApplication.State.notRunning.rawValue, n("endsMs") > 0 { _ = app.wait(for: .notRunning, timeout: n("endsMs") / 1000) }
      return done

    case "video_start":
      try startVideo(showTouches: r["showTouches"] as? Bool ?? false)
      return done
    case "video_stop":
      guard let recorder else { throw Failure("no recording runs", code: "INVALID_ARGUMENT") }
      let finished = try recorder.stop()
      return Response(json: "{\"durationMs\":\(Int(finished.seconds * 1000)),\"bytes\":\(finished.bytes)}")
    case "video_read":
      return Response(json: "null", blob: try Recorder.read(from: Int(n("offset")), most: Int(n("length"))))
    case "video_discard":
      recorder?.discard()
      recorder = nil
      return done

    case "clipboard_read":
      return try readClipboard()
    case "clipboard_write":
      UIPasteboard.general.string = r["text"] as? String ?? ""
      return done
    case let op:
      throw Failure("the runner has no operation \"\(op)\"", code: "INVALID_ARGUMENT")
    }
  }

  // MARK: Apps

  private func app(_ id: String) -> XCUIApplication {
    if let app = apps[id] { return app }
    let app = XCUIApplication(bundleIdentifier: id)
    apps[id] = app
    return app
  }

  private func named(_ r: [String: Any]) throws -> XCUIApplication {
    guard let id = r["app"] as? String, !id.isEmpty else { throw Failure("the request names no app", code: "INVALID_ARGUMENT") }
    remember(id)
    return app(id)
  }

  private func remember(_ id: String) {
    named.removeAll { $0 == id }
    named.append(id)
  }

  /// The app in front. SpringBoard is on the home screen, and while a system alert is up. An app that started a moment
  /// ago is listed before it has a process, when a read of it comes back empty, so SpringBoard is in front until then.
  private func foreground() -> XCUIApplication {
    if fast.contains("foreground") {
      let listed = E2EPrivate.foreground()
      if let first = listed.first(where: { $0.processID() != 0 }) { return first }
      if !listed.isEmpty { return app(Self.springboard) }
    }
    return named.reversed().lazy.map(app).first { $0.state == .runningForeground } ?? app(Self.springboard)
  }

  private func bundle(_ app: XCUIApplication) -> String {
    apps.first { $0.value === app }?.key ?? (fast.contains("foreground") ? app.bundleID() : "")
  }

  private func foregroundApp(behind known: String?) -> Response {
    // The client's own tools launched it, and no other request may have named it.
    if let known { remember(known) }
    let front = foreground()
    var id = bundle(front), pid = fast.contains("foreground") ? front.processID() : 0
    // An alert puts SpringBoard in front of an app that is still in the foreground.
    if id == Self.springboard, let known, known != id, app(known).state == .runningForeground {
      id = known
      pid = fast.contains("foreground") ? app(known).processID() : 0
    }
    var out = JSON()
    out.text = "{\"bundleId\":"
    out.string(id)
    out.text += ",\"pid\":\(pid)}"
    return Response(json: out.text)
  }

  private func ping() -> Response {
    #if targetEnvironment(simulator)
      // Every session starts with a ping, and Simulator.app may have plugged it in again since the last one.
      E2EPrivate.detachHardwareKeyboard()
    #endif
    return Response(json: "{\"scale\":\(UIScreen.main.scale)}")
  }

  // MARK: Input

  /// Runs a private call, or its public equivalent once this Xcode turned out not to have it.
  private func prefer<T>(_ path: String, _ call: () throws -> T, else fallback: () throws -> T) throws -> T {
    if fast.contains(path) {
      do { return try call() } catch let error as NSError where error.domain == "e2e" && error.code == E2EFailureMissing { fast.remove(path) }
    }
    return try fallback()
  }

  /// Plays the strokes as one event, `times` in a row. The touch of a `secret` leaves no trace of where it went: a
  /// recording marks no finger for it, and XCTest's own tap, which the log of the test names, is not for it.
  private func touch(_ strokes: [E2EStroke], times: Int = 1, secret: Bool = false) throws {
    let front = foreground()
    try prefer("touch") {
      let turned = strokes.map { stroke in
        var stroke = stroke
        stroke.from = Self.portrait(stroke.from, front.interfaceOrientation())
        stroke.to = Self.portrait(stroke.to, front.interfaceOrientation())
        return stroke
      }
      if times > 1, turned.count == 1, try taps(Array(repeating: turned[0], count: times), every: turned[0].lift + Self.apart, secret: secret) { return }
      for left in (0..<times).reversed() {
        if !secret { fingers.sent(turned) }
        // The confirmation names no touch, so only a single one can wait for it. One that another follows waits for
        // testmanagerd instead, which plays no two events at once.
        try E2EPrivate.touch(turned, count: turned.count, confirm: turned.count == 1 && left == 0)
      }
    } else: {
      if secret { throw Failure("this Xcode cannot tap the key of a secret without logging it", code: "UNSUPPORTED_CAPABILITY") }
      let origin = front.coordinate(withNormalizedOffset: .zero)
      func coordinate(_ point: CGPoint) -> XCUICoordinate { origin.withOffset(CGVector(dx: point.x, dy: point.y)) }
      for stroke in Array(repeating: strokes, count: times).joined() {
        let from = coordinate(stroke.from)
        if stroke.move > 0 {
          let speed = hypot(stroke.to.x - stroke.from.x, stroke.to.y - stroke.from.y) / stroke.move
          from.press(forDuration: stroke.hold, thenDragTo: coordinate(stroke.to), withVelocity: XCUIGestureVelocity(speed), thenHoldForDuration: stroke.lift - stroke.hold - stroke.move)
        } else if stroke.lift > 0.1 {
          from.press(forDuration: stroke.lift)
        } else {
          from.tap()
        }
      }
    }
  }

  /// Whether a tap at the point lands on the key that the client read there. It is asked once the event before is over,
  /// so that nothing but the question comes between the answer and the tap. Accessibility is asked where the display has
  /// the point, as a touch is, and the interface may be `turned` on it.
  private func isKey(at point: CGPoint, turned: Int, label: String, identifier: String, before: Date? = nil) throws -> Bool {
    func isIt(_ node: XCUIElementSnapshot) -> Bool {
      (node.elementType == .key || node.elementType == .button) && node.label == label && node.identifier == identifier
    }
    try E2EPrivate.finish()
    guard fast.contains("hit") else {
      // The tree says whether the key is still there, though not whether something is over it.
      func find(_ node: XCUIElementSnapshot) -> Bool { isIt(node) && node.frame.contains(point) || node.children.contains(where: find) }
      return find(try foreground().snapshot())
    }
    // What accessibility cannot name, or does not answer for in time, is not known to be the key.
    let found = E2EPrivate.elements(at: [NSValue(cgPoint: Self.portrait(point, turned))], before: before ?? Date(timeIntervalSinceNow: 5))
    return (found.first as? XCUIElementSnapshot).map(isIt) ?? false
  }

  /// How long the finger is up between two of several taps. A recognizer that waits 200 ms for the second tap of a
  /// double tap takes that, as react-native-gesture-handler's does, and so does one that wants two touches 40 ms apart.
  private static let apart = 0.09

  /// Taps the points as one stream while the keyboard still has the `key` that the client read there, and answers whether it
  /// did. Nothing stops the taps once they are out, so they go while the client still waits for them, or not at all: they
  /// are over before the `left` seconds of its call are, and one that was cancelled gets none after a second.
  private func stream(_ points: [CGPoint], every: Double, left: Double, over key: [String: Any], secret: Bool = false) throws -> Response {
    let unable = Failure("XCTest cannot play several taps as one event here", code: "UNSUPPORTED_CAPABILITY")
    guard fast.contains("taps") else { throw unable }
    let until = Date(timeIntervalSinceNow: min(left - Double(points.count) * every, 1))
    let turned = foreground().interfaceOrientation()
    let at = CGPoint(x: (key["x"] as? NSNumber)?.doubleValue ?? 0, y: (key["y"] as? NSNumber)?.doubleValue ?? 0)
    // The client names keys that it read together, and this one shows that they are still the ones that are up.
    guard try isKey(at: at, turned: turned, label: key["label"] as? String ?? "", identifier: key["identifier"] as? String ?? "", before: until),
      until.timeIntervalSinceNow > 0
    else { return Response(json: "false") }
    let strokes = points.map { point in
      let place = Self.portrait(point, turned)
      return E2EStroke(from: place, to: place, start: 0, hold: 0, move: 0, lift: 0.03, slows: false)
    }
    guard try taps(strokes, every: every, secret: secret) else { throw unable }
    return Response(json: "true")
  }

  /// Plays taps as one stream, each down for as long as the first and `every` so many seconds after the one before. False
  /// when XCTest cannot send a stream here, and nothing went out then. A recording marks no finger for a `secret` one.
  private func taps(_ strokes: [E2EStroke], every: Double, secret: Bool) throws -> Bool {
    guard fast.contains("taps"), let hold = strokes.first?.lift else { return false }
    let mark = secret ? nil : fingers.sent(strokes.enumerated().map { tap, stroke in
      var one = stroke
      one.start = Double(tap) * every
      return one
    })
    do {
      try E2EPrivate.taps(strokes.map { NSValue(cgPoint: $0.from) }, hold: hold, gap: max(every - hold, 0))
    } catch let error as NSError where error.domain == "e2e" && error.code == E2EFailureMissing {
      if let mark { fingers.drop(mark) }
      fast.remove("taps")
      return false
    }
    return true
  }

  /// A point of the interface as it is turned, on the display as it is built, which is where touches go.
  private static func portrait(_ point: CGPoint, _ orientation: Int) -> CGPoint {
    let size = UIScreen.main.fixedCoordinateSpace.bounds.size
    switch UIInterfaceOrientation(rawValue: orientation) {
    case .portraitUpsideDown: return CGPoint(x: size.width - point.x, y: size.height - point.y)
    case .landscapeLeft: return CGPoint(x: point.y, y: size.height - point.x)
    case .landscapeRight: return CGPoint(x: size.width - point.y, y: point.x)
    default: return point
    }
  }

  private func type(_ text: String, rate: Double, sensitive: Bool) throws {
    try prefer("text") { try E2EPrivate.type(text, rate: UInt(min(max(rate, 1), 1000))) } else: {
      // XCTest writes what `typeText` types to its log.
      if sensitive { throw Failure("this Xcode cannot type a secret without logging it", code: "UNSUPPORTED_CAPABILITY") }
      foreground().typeText(text)
    }
  }

  private func pressKey(_ name: String) throws {
    switch name {
    case "Tab", "Escape":
      let key = name == "Tab" ? XCUIKeyboardKey.tab : .escape
      try prefer("text") { try E2EPrivate.pressKey(key.rawValue) } else: { foreground().typeKey(key, modifierFlags: []) }
    default: throw Failure("iOS has no \(name) key that XCTest can press", code: "UNSUPPORTED_CAPABILITY")
    }
  }

  /// A touch returns once the app has handled it, and testmanagerd refuses a button while it still plays that touch.
  private func press(_ button: XCUIDevice.Button) throws {
    try E2EPrivate.finish()
    XCUIDevice.shared.press(button)
  }

  private func pressButton(_ name: String) throws {
    #if targetEnvironment(simulator)
      throw Failure("a simulator has no \(name) button that XCTest can press", code: "UNSUPPORTED_CAPABILITY")
    #else
      switch name {
      case "volume-up": try press(.volumeUp)
      case "volume-down": try press(.volumeDown)
      default: throw Failure("XCTest cannot press the \(name) button", code: "UNSUPPORTED_CAPABILITY")
      }
    #endif
  }

  /// What XCTest calls each permission that it can reset.
  private static let resources: [String: XCUIProtectedResource] = [
    "camera": .camera, "microphone": .microphone, "photos": .photos, "contacts": .contacts, "calendar": .calendar,
    "reminders": .reminders, "location": .location, "media-library": .mediaLibrary,
  ]

  // MARK: Clipboard

  /// Text another app copied makes iOS ask whether the runner may paste it, and the read blocks until someone answers.
  /// It is this runner that asks, so it lets itself in, and only for that.
  private func readClipboard() throws -> Response {
    let done = DispatchSemaphore(value: 0)
    let read = Box("")
    Thread.detachNewThread {
      read.value = UIPasteboard.general.string ?? ""
      done.signal()
    }
    if done.wait(timeout: .now() + 0.25) == .timedOut {
      let mine = Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "E2EMobileRunner"
      let alert = app(Self.springboard).alerts.matching(NSPredicate(format: "label CONTAINS %@", mine)).firstMatch
      // "Allow Paste" comes before "Don't Allow Paste" in every language.
      if alert.waitForExistence(timeout: 3) { alert.buttons.element(boundBy: 0).tap() }
      if done.wait(timeout: .now() + 3) == .timedOut { throw Failure("iOS did not let the runner read the clipboard") }
    }
    var out = JSON()
    out.string(read.value)
    return Response(json: out.text)
  }

  // MARK: Screen

  private func screenshot(jpeg quality: Double?, upright: Bool = true) throws -> Data {
    let data = try prefer("screenshot") { try E2EPrivate.screenshot(quality == nil ? "public.png" : "public.jpeg", quality: quality ?? 1) } else: {
      let image = XCUIScreen.main.screenshot().image
      return (quality.map { image.jpegData(compressionQuality: $0) } ?? image.pngData()) ?? Data()
    }
    // The pixels are portrait, with a tag that says how to turn them, which most decoders ignore.
    guard upright, let image = UIImage(data: data), image.imageOrientation != .up else { return data }
    let format = UIGraphicsImageRendererFormat()
    format.scale = image.scale
    format.opaque = true
    let renderer = UIGraphicsImageRenderer(size: image.size, format: format)
    let draw = { (_: UIGraphicsImageRendererContext) in image.draw(at: .zero) }
    return quality.map { renderer.jpegData(withCompressionQuality: $0, actions: draw) } ?? renderer.pngData(actions: draw)
  }

  /// Stops an active recording if the client vanished, while preserving finished recordings for retryable downloads.
  func discardAbandonedRecording() {
    guard let active = recorder, !active.isFinished else { return }
    active.discard()
    recorder = nil
  }

  /// Starts a recording in the place of one that nobody stopped. Its frames come from a thread of its own, so which
  /// kind of screenshot they are is settled here.
  private func startVideo(showTouches: Bool) throws {
    recorder?.discard()
    recorder = nil
    let privately = fast.contains("screenshot")
    guard let first = Self.frame(privately), let pixels = first.cgImage else { throw Failure("the screen could not be captured") }
    recorder = try Recorder(first: pixels, turned: first.imageOrientation, fingers: showTouches ? fingers : nil) { Self.frame(privately)?.cgImage }
  }

  /// What a frame of a recording is worth: its text stays sharp, and it is a fraction of a PNG to take and to decode.
  private static let frameQuality = 0.6

  /// The screen for a recording, with its pixels as the display is built and a tag that says how the user sees them.
  private static func frame(_ privately: Bool) -> UIImage? {
    if privately { return E2EPrivate.frame(frameQuality, within: 2).flatMap { UIImage(data: $0) } }
    return XCUIScreen.main.screenshot().image
  }

  /// The tree of the app in front, or of `app`. Two more come with the one in front. `opened` is the tree of the app
  /// that the session opened, while another one is in front of it. `over` is the tree of a service that draws inside
  /// the one in front. A read of what is `behind` modal views is the second read of a screen, so it comes alone, as a
  /// read of an app by its name does.
  private func snapshot(app named: String?, opened: String?, levels: Int, behind: Bool) throws -> Response {
    let front = named.map(app) ?? foreground()
    var left: String?
    // iOS stops an app some 300 ms after it left the front, and it answers nothing from then on. So it is read before
    // the app that took its place, which can take longer than that. A read that is still out when iOS stops the app
    // is never answered, so this one is not waited for long.
    if named == nil, !behind, let opened, fast.contains("snapshot"), bundle(front) != opened, Self.runs(app(opened)) {
      left = try? tree(app(opened), named: opened, levels: levels, behind: false, within: 1)
    }
    var out = try tree(front, named: named, levels: levels, behind: behind, within: 0, keeps: named == nil)
    var over: String?
    // A service is in the foreground only while it draws.
    if named == nil, !behind, let service = Self.services.first(where: { app($0).state == .runningForeground }) {
      over = try? tree(app(service), named: service, levels: levels, behind: false, within: 0)
    }
    for (key, part) in [("opened", left), ("over", over)] {
      guard let part else { continue }
      out.removeLast()
      out += ",\"\(key)\":\(part)}"
    }
    return Response(json: out)
  }

  private static func runs(_ app: XCUIApplication) -> Bool {
    app.state == .runningForeground || app.state == .runningBackground
  }

  /// The tree of an app as preorder rows `[depth, type, flags, x, y, width, height, identifier,
  /// label, value, placeholder, class, address]` with trailing empty texts left out. Flags: 1 disabled, 2 selected,
  /// 4 keyboard focus, 8 heading, 16 scroller overflows its bounds, 32 link, 64 takes text, 128 text view. A very deep
  /// tree makes accessibility fail, so the depth steps down until it answers. `behind` asks also for what a modal view
  /// hides from VoiceOver, which the private path alone can give. `within` is how many seconds an app that stops
  /// answering is waited for, or 0 for as long as XCTest waits. A tree that it `keeps` is the one that
  /// `activation_point` looks in.
  private func tree(_ front: XCUIApplication, named: String?, levels: Int, behind: Bool, within: TimeInterval, keeps: Bool = false) throws -> String {
    let deepest = levels > 0 ? levels : 56
    let steps = [deepest] + [40, 24, 12].filter { $0 < deepest }
    var limit = deepest
    let root = try prefer("snapshot") {
      for step in steps.dropLast() {
        limit = step
        do { return try E2EPrivate.snapshot(front.processID(), maxDepth: step, behindModals: behind, timeout: within) } catch let error as NSError {
          // An app that iOS stopped answers at no depth.
          if error.code == E2EFailureMissing || (within > 0 && !Self.runs(front)) { throw error }
        }
      }
      limit = steps.last ?? deepest
      return try E2EPrivate.snapshot(front.processID(), maxDepth: limit, behindModals: behind, timeout: within)
    } else: { try front.snapshot() }
    var truncated = limit < deepest
    var keyboardTruncated = false

    var captured: [Captured] = []
    captured.reserveCapacity(256)
    func visit(_ node: XCUIElementSnapshot, _ depth: Int) {
      let own = E2EPrivate.flags(of: node)
      let flags = (node.isEnabled ? 0 : 1) | (node.isSelected ? 2 : 0) | own << 2
      captured.append(Captured(node: node, depth: depth, flags: flags))
      // Accessibility cuts the tree here without saying whether there was more.
      if depth + 1 >= limit {
        truncated = true
        keyboardTruncated = keyboardTruncated || depth <= 2 || node.elementType == .window
        return
      }
      for child in node.children { visit(child, depth + 1) }
    }
    visit(root, 0)
    if keeps { kept = captured.map(\.node) }

    if fast.contains("snapshot") {
      Self.markOverflowScrollers(&captured)
    }

    var rows = JSON()
    rows.text.reserveCapacity(64 << 10)
    for item in captured {
      if !rows.text.isEmpty { rows.text += "," }
      let node = item.node, frame = node.frame
      rows.text += "[\(item.depth),\(node.elementType.rawValue),\(item.flags)"
      for value in [frame.minX, frame.minY, frame.width, frame.height] {
        rows.text += ","
        rows.number(value)
      }
      var texts = [node.identifier, node.label, node.value.map { "\($0)" } ?? "", node.placeholderValue ?? ""]
      texts += [E2EPrivate.viewClass(of: node) ?? "", E2EPrivate.address(of: node) ?? ""]
      while texts.last == "" { texts.removeLast() }
      for text in texts {
        rows.text += ","
        rows.string(text)
      }
      rows.text += "]"
    }

    var out = JSON()
    out.text = "{\"app\":"
    out.string(named ?? bundle(front))
    out.text += ",\"orientation\":\(fast.contains("touch") ? front.interfaceOrientation() : 0),\"scale\":\(UIScreen.main.scale)"
    out.text += ",\"screen\":[\(UIScreen.main.bounds.width),\(UIScreen.main.bounds.height)],\"truncated\":\(truncated),\"keyboardTruncated\":\(keyboardTruncated),\"nodes\":[\(rows.text)]}"
    return out.text
  }

  /// What accessibility finds at each point, given as `x, y` one after another: a row `[type, x, y, width, height,
  /// identifier, label]`, null where it finds nothing, or false where it did not answer in time or could not read the
  /// element that it found. All of it is null when this Xcode cannot ask. Each element is read as a snapshot is, so there
  /// is nothing to ask once that read turned out not to work.
  private func elementsAt(_ points: [NSNumber]) -> Response {
    guard fast.contains("hit"), fast.contains("snapshot") else { return Response(json: "null") }
    var rows = JSON()
    for item in E2EPrivate.elements(at: Self.pairs(points), before: Date(timeIntervalSinceNow: 2)) {
      if !rows.text.isEmpty { rows.text += "," }
      guard let node = item as? XCUIElementSnapshot else {
        rows.text += item is NSNull ? "null" : "false"
        continue
      }
      rows.text += "[\(node.elementType.rawValue)"
      for value in [node.frame.minX, node.frame.minY, node.frame.width, node.frame.height] {
        rows.text += ","
        rows.number(value)
      }
      for text in [node.identifier, node.label] {
        rows.text += ","
        rows.string(text)
      }
      rows.text += "]"
    }
    return Response(json: "[\(rows.text)]")
  }

  /// Whether SpringBoard drew what accessibility finds at each point, given as for `elements_at`, or null where it finds
  /// nothing or did not answer. All of it is null when this Xcode cannot ask.
  private func springboardAt(_ points: [NSNumber]) -> Response {
    let home = fast.contains("hit") ? app(Self.springboard).processID() : 0
    guard home > 0 else { return Response(json: "null") }
    // Its answer only saves the client a read of SpringBoard, so it is not waited for much longer than that read takes.
    let owners = E2EPrivate.owners(at: Self.pairs(points), before: Date(timeIntervalSinceNow: 0.2)).map { item -> String in
      guard let owner = (item as? NSNumber)?.int32Value, owner > 0 else { return "null" }
      return owner == home ? "true" : "false"
    }
    return Response(json: "[\(owners.joined(separator: ","))]")
  }

  /// The points of a request, which has them as `x, y` one after another.
  private static func pairs(_ flat: [NSNumber]) -> [NSValue] {
    stride(from: 0, to: flat.count - 1, by: 2).map { NSValue(cgPoint: CGPoint(x: flat[$0].doubleValue, y: flat[$0 + 1].doubleValue)) }
  }

  /// Where the app says that a tap is for the element that was last read with one of these types, this frame, and these
  /// names, as `[x, y]`, or null where it does not say. It says so for one element at a time, in some 2 ms, so a read of a
  /// screen leaves it out. SwiftUI lists a view around a button with the frame and the names of that button. The type tells
  /// the two apart, and of two views of one type the client leaves the names to the inner one, which comes last.
  private func activationPoint(types: [UInt], frame: CGRect, identifier: String, label: String) -> Response {
    // The client has the frame as it was sent, with two decimals.
    func isSame(_ a: CGFloat, _ b: CGFloat) -> Bool { abs(a - b) < 0.02 }
    let asked = kept.last { node in
      let read = node.frame
      return isSame(read.minX, frame.minX) && isSame(read.minY, frame.minY) && isSame(read.width, frame.width) && isSame(read.height, frame.height)
        && types.contains(node.elementType.rawValue) && node.identifier == identifier && node.label == label
    }
    guard let asked, let point = E2EPrivate.activationPoint(of: asked, before: Date(timeIntervalSinceNow: 0.5))?.cgPointValue,
          point.x.isFinite, point.y.isFinite else { return Response(json: "null") }
    var out = JSON()
    out.text = "["
    out.number(point.x)
    out.text += ","
    out.number(point.y)
    out.text += "]"
    return Response(json: out.text)
  }

  private struct Captured {
    let node: XCUIElementSnapshot
    let depth: Int
    var flags: Int
  }

  /// Sets flag bit 16 on the scrollers with a control that is wholly outside their frame and passes UIKit's hit test
  /// there. Text and rows that a scroller cuts at its edge are what any list has, and are not asked about.
  private static func markOverflowScrollers(_ captured: inout [Captured]) {
    var screen = CGRect.zero
    for item in captured {
      let type = item.node.elementType
      let frame = item.node.frame
      if (type == .application || type == .window), !frame.isNull, !frame.isEmpty,
         frame.width.isFinite, frame.height.isFinite, frame.width * frame.height > screen.width * screen.height
      {
        screen = frame
      }
    }
    if screen.isEmpty { return }

    var scrollers: [(at: Int, candidates: [Int])] = []
    var open: [(at: Int, slot: Int?, skip: Bool)] = []
    for (at, item) in captured.enumerated() {
      while let last = open.last, captured[last.at].depth >= item.depth { open.removeLast() }
      let type = item.node.elementType
      let frame = item.node.frame
      let finite = !frame.isNull && !frame.isEmpty && frame.minX.isFinite && frame.minY.isFinite && frame.width.isFinite && frame.height.isFinite
      let skip = (open.last?.skip ?? false) || type == .webView
      let onScreen = finite ? frame.intersection(screen) : .null
      let interactive = type == .button || type == .link || type == .textField || type == .secureTextField
        || type == .searchField || type == .textView || type == .switch || type == .toggle
        || type == .checkBox || type == .radioButton || type == .slider
      if !skip, interactive, !onScreen.isNull, !onScreen.isEmpty {
        for ancestor in open {
          guard let slot = ancestor.slot else { continue }
          if scrollers[slot].candidates.count < 3, !captured[ancestor.at].node.frame.intersects(onScreen) {
            scrollers[slot].candidates.append(at)
          }
        }
      }
      let isScroller = !skip && finite && (type == .scrollView || type == .table || type == .collectionView) && frame.intersects(screen)
      let slot: Int? = isScroller ? {
        scrollers.append((at, []))
        return scrollers.count - 1
      }() : nil
      open.append((at, slot, skip))
    }

    var remaining = 8
    let deadline = Date(timeIntervalSinceNow: 0.25)
    var points: [Int: CGPoint?] = [:]
    for entry in scrollers {
      let scrollerFrame = captured[entry.at].node.frame
      for candidate in entry.candidates {
        let point: CGPoint?
        if let probed = points[candidate] {
          point = probed
        } else {
          if remaining == 0 { continue }
          remaining -= 1
          var timedOut = ObjCBool(false)
          let probed = E2EPrivate.visiblePoint(of: captured[candidate].node, before: deadline, timedOut: &timedOut)?.cgPointValue
          if timedOut.boolValue { return }
          points[candidate] = probed
          point = probed
        }
        guard let point, point.x.isFinite, point.y.isFinite else { continue }
        if screen.contains(point), captured[candidate].node.frame.contains(point), !scrollerFrame.contains(point) {
          captured[entry.at].flags |= 16
          break
        }
      }
    }
  }
}

/// Carries a value out of a thread that a semaphore orders.
private final class Box<T>: @unchecked Sendable {
  var value: T
  init(_ value: T) { self.value = value }
}
