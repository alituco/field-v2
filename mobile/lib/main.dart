import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'src/app.dart';
import 'src/auth/fieldrush_account.dart';
import 'src/auth/staging_account_switch.dart';
import 'src/config/app_config.dart';
import 'src/notifications/fieldrush_push.dart';
import 'src/payments/checkout_load_delivery.dart';

Future<void> main() => runFieldApp();

/// Integration tests can inject a fixture transport without shipping any
/// fixed-code authentication path in the Fieldrush account repository.
Future<void> runFieldApp({
  FieldrushAccountRepository? accountRepository,
}) async {
  WidgetsFlutterBinding.ensureInitialized();

  final config = AppConfig.fromEnvironment();
  final configurationError = config.validationError(nativeFlavor: appFlavor);
  if (configurationError == null) {
    await Supabase.initialize(
      url: config.supabaseUrl,
      publishableKey: config.supabasePublishableKey,
      // These describe client display capabilities, never authorization.
      headers: {
        'x-fieldrush-refund-terms': 'regional-v1',
        'x-fieldrush-platform': defaultTargetPlatform.name.toLowerCase(),
        'x-fieldrush-version': const String.fromEnvironment(
          'APP_RELEASE_VERSION',
          defaultValue: 'unknown',
        ),
      },
      authOptions: FlutterAuthClientOptions(
        localStorage: config.environment == AppEnvironment.staging
            ? StagingSessionStorage()
            : null,
      ),
    );
    CheckoutLoadDelivery.instance.initialize(
      Supabase.instance.client,
      config.supabaseUrl,
    );
    Supabase.instance.client.auth.onAuthStateChange.listen((event) {
      if (event.event == AuthChangeEvent.signedOut) {
        StagingAccountSwitch.clear();
      }
    });
    unawaited(
      FieldrushPush.instance.initialize(
        Supabase.instance.client,
        FieldrushPushConfiguration.fromEnvironment(),
      ),
    );
  }

  runApp(
    FieldApp(
      accountRepository: accountRepository,
      hasSupabaseConfig: configurationError == null,
      updateEnvironment: configurationError == null && !config.isDev
          ? config.environment
          : null,
      isDev: config.isDev,
      profileSwitcherEnabled: config.canSwitchProfiles,
      configurationError: configurationError,
      environmentLabel: config.environment == AppEnvironment.production
          ? null
          : config.environment.label,
    ),
  );
}
