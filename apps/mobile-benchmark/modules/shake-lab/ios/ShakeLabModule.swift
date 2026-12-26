import ExpoModulesCore
import UIKit

private let didShake = Notification.Name("ShakeLabDidShake")
// Debug builds swap UIWindow's motionEnded for React Native's dev menu handler, which only posts this.
private let didShakeForDevMenu = Notification.Name("RCTShowDevMenuNotification")

extension UIWindow {
  open override func motionEnded(_ motion: UIEvent.EventSubtype, with event: UIEvent?) {
    super.motionEnded(motion, with: event)
    if motion == .motionShake {
      NotificationCenter.default.post(name: didShake, object: nil)
    }
  }
}

public final class ShakeLabModule: Module {
  private var observers: [NSObjectProtocol] = []

  public func definition() -> ModuleDefinition {
    Name("ShakeLab")

    Events("onShake")

    OnCreate {
      self.observers = [didShake, didShakeForDevMenu].map { name in
        NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
          self?.sendEvent("onShake")
        }
      }
    }

    OnDestroy {
      self.observers.forEach(NotificationCenter.default.removeObserver)
    }
  }
}
