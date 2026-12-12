import CoreLocation
import Flutter
import FirebaseCore
import FirebaseMessaging
import UIKit

@main
@objc class AppDelegate: FlutterAppDelegate, FlutterImplicitEngineDelegate {
  override func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?
  ) -> Bool {
    return super.application(application, didFinishLaunchingWithOptions: launchOptions)
  }

  func didInitializeImplicitFlutterEngine(_ engineBridge: FlutterImplicitEngineBridge) {
    GeneratedPluginRegistrant.register(with: engineBridge.pluginRegistry)
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "FieldrushSignupLocation") {
      let channel = FlutterMethodChannel(
        name: "fieldrush/signup_location", binaryMessenger: registrar.messenger()
      )
      let signupLocation = FieldrushSignupLocation()
      channel.setMethodCallHandler { call, result in
        switch call.method {
        case "detectRegion":
          signupLocation.find(result)
        case "cancel":
          signupLocation.cancel()
          result(nil)
        case "openSettings":
          guard let url = URL(string: UIApplication.openSettingsURLString) else {
            result(FlutterError(code: "unavailable", message: nil, details: nil))
            return
          }
          UIApplication.shared.open(url) { _ in result(nil) }
        default:
          result(FlutterMethodNotImplemented)
        }
      }
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "FieldrushPushCleanup") {
      let channel = FlutterMethodChannel(
        name: "fieldrush/push_cleanup", binaryMessenger: registrar.messenger()
      )
      channel.setMethodCallHandler { call, result in
        guard call.method == "deleteRegistrations" else {
          result(FlutterMethodNotImplemented)
          return
        }
        guard FirebaseApp.app() != nil else {
          result(FlutterError(code: "not-initialized", message: "Firebase is not initialized.", details: nil))
          return
        }
        // The single-token API requires existing checkin credentials. This
        // public SDK operation also handles fresh installs with none to revoke.
        let messaging = Messaging.messaging()
        messaging.isAutoInitEnabled = false
        messaging.deleteData { error in
          DispatchQueue.main.async {
            if let error = error as NSError? {
              result(FlutterError(
                code: "provider-cleanup-failed", message: error.localizedDescription,
                details: ["domain": error.domain, "code": error.code]
              ))
            } else {
              result(nil)
            }
          }
        }
      }
    }
    if let registrar = engineBridge.pluginRegistry.registrar(forPlugin: "FieldrushLiquidGlassPlugin") {
      FieldrushLiquidGlassPlugin.register(with: registrar)
    }
  }
}

// One foreground location request per explicit tap. The platform geocoder
// resolves the country and state. Flutter only receives a supported region.
private final class FieldrushSignupLocation: NSObject, CLLocationManagerDelegate {
  private var manager: CLLocationManager?
  private var geocoder: CLGeocoder?
  private var result: FlutterResult?
  private var timeout: Timer?

  func find(_ callback: @escaping FlutterResult) {
    cancel()
    result = callback
    let request = CLLocationManager()
    manager = request
    request.delegate = self
    request.desiredAccuracy = kCLLocationAccuracyReduced
    if request.authorizationStatus == .notDetermined {
      request.requestWhenInUseAuthorization()
    } else {
      locationManagerDidChangeAuthorization(request)
    }
  }

  func locationManagerDidChangeAuthorization(_ request: CLLocationManager) {
    guard request === manager else { return }
    switch request.authorizationStatus {
    case .authorizedAlways, .authorizedWhenInUse:
      guard timeout == nil else { return }
      timeout = Timer.scheduledTimer(withTimeInterval: 10, repeats: false) { [weak self] _ in
        self?.cancel()
      }
      request.requestLocation()
    case .denied, .restricted:
      finish("denied")
    case .notDetermined:
      break
    @unknown default:
      cancel()
    }
  }

  func locationManager(_ request: CLLocationManager, didFailWithError error: Error) {
    guard request === manager else { return }
    finish((error as? CLError)?.code == .denied ? "denied" : "failed")
  }

  func locationManager(_ request: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    guard request === manager, geocoder == nil else { return }
    guard let location = locations.last, location.horizontalAccuracy >= 0,
      abs(location.timestamp.timeIntervalSinceNow) < 300 else {
      cancel()
      return
    }
    let lookup = CLGeocoder()
    geocoder = lookup
    lookup.reverseGeocodeLocation(location, preferredLocale: Locale(identifier: "en_US")) {
      [weak self, weak request] placemarks, _ in
      guard let self = self, let request = request, request === self.manager else { return }
      guard let place = placemarks?.first, let country = place.isoCountryCode else {
        self.cancel()
        return
      }
      switch (country, place.administrativeArea) {
      case ("BH", _): self.finish("bahrain")
      case ("US", "AZ"), ("US", "Arizona"): self.finish("phoenix")
      case ("US", nil): self.cancel()
      default: self.finish("outside")
      }
    }
  }

  func cancel() {
    finish("failed")
  }

  private func finish(_ region: String) {
    timeout?.invalidate()
    timeout = nil
    manager?.delegate = nil
    manager?.stopUpdatingLocation()
    manager = nil
    geocoder?.cancelGeocode()
    geocoder = nil
    let reply = result
    result = nil
    reply?(region)
  }
}
