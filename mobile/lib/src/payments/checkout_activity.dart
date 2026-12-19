import 'dart:async';

import 'package:flutter/foundation.dart';

/// A checkout can outlive a native payment screen while the server confirms
/// the result. Hold off non-payment prompts until both are finished.
abstract final class CheckoutActivity {
  static int _active = 0;
  static Completer<void>? _idle;
  static Future<void>? get untilIdle => _idle?.future;

  static VoidCallback begin() {
    _idle ??= Completer<void>();
    _active++;
    var released = false;
    return () {
      if (released) return;
      released = true;
      if (--_active == 0) {
        _idle!.complete();
        _idle = null;
      }
    };
  }
}
