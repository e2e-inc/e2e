import ExpoModulesCore
import UIKit

private let didShake = Notification.Name("ShakeLabDidShake")

extension UIWindow {
  open override func motionEnded(_ motion: UIEvent.EventSubtype, with event: UIEvent?) {
    super.motionEnded(motion, with: event)
    if motion == .motionShake {
      NotificationCenter.default.post(name: didShake, object: nil)
    }
  }
}

public final class ShakeLabModule: Module {
  private var observer: NSObjectProtocol?

  public func definition() -> ModuleDefinition {
    Name("ShakeLab")

    Events("onShake")

    OnStartObserving {
      self.observer = NotificationCenter.default.addObserver(forName: didShake, object: nil, queue: .main) { [weak self] _ in
        self?.sendEvent("onShake")
      }
    }

    OnStopObserving {
      self.observer.map(NotificationCenter.default.removeObserver)
      self.observer = nil
    }
  }
}
