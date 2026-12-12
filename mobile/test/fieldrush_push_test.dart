import 'dart:async';
import 'dart:convert';

import 'package:field/src/notifications/fieldrush_push.dart';
import 'package:field/src/notifications/firebase_staging_options.dart';
import 'package:field/src/home/activity_revision.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const config = FieldrushPushConfiguration(
    enabled: true,
    environment: 'staging',
    apiKey: 'AIza-public-client-fixture',
    projectId: 'fieldrush-fixture',
    senderId: '123456789',
    iosAppId: '1:123456789:ios:abcdef',
    androidAppId: '1:123456789:android:abcdef',
  );
  test(
    'phone push defaults off and rejects unsupported platforms and implicit production identity',
    () {
      expect(FieldrushPushConfiguration.fromEnvironment().enabled, isFalse);
      expect(config.isValidFor(TargetPlatform.android), isTrue);
      expect(config.isValidFor(TargetPlatform.iOS), isTrue);
      expect(config.isValidFor(TargetPlatform.macOS), isFalse);
      const production = FieldrushPushConfiguration(
        enabled: true,
        environment: 'production',
        apiKey: 'AIza-public-client-fixture',
        projectId: 'fieldrush-fixture',
        senderId: '123456789',
        iosAppId: '1:123456789:ios:abcdef',
        androidAppId: '1:123456789:android:abcdef',
      );
      expect(production.isValidFor(TargetPlatform.android), isFalse);
      expect(production.isValidFor(TargetPlatform.iOS), isFalse);
    },
  );

  FieldrushPushConfiguration productionConfig({
    bool enabled = true,
    String environment = 'production',
    String apiKey = 'AIza-public-client-fixture',
    String senderId = '123456789',
    String iosAppId = '1:123456789:ios:abcdef',
    String androidAppId = '1:123456789:android:fedcba',
    String iosBundleId = 'com.alialtaraif.field',
    String androidPackageId = 'gg.fieldrush.app',
  }) => FieldrushPushConfiguration(
    enabled: enabled,
    environment: environment,
    apiKey: apiKey,
    projectId: 'fieldrush-fixture',
    senderId: senderId,
    iosAppId: iosAppId,
    androidAppId: androidAppId,
    iosBundleId: iosBundleId,
    androidPackageId: androidPackageId,
  );

  test(
    'production push requires explicit matching Firebase platform identity',
    () {
      final production = productionConfig();
      expect(production.isValidFor(TargetPlatform.iOS), isTrue);
      expect(production.isValidFor(TargetPlatform.android), isTrue);
      final options = production.options(TargetPlatform.iOS);
      expect(options.iosBundleId, 'com.alialtaraif.field');
      expect(options.appId, '1:123456789:ios:abcdef');
      expect(
        productionConfig(androidAppId: '').isValidFor(TargetPlatform.iOS),
        isTrue,
      );
      expect(
        productionConfig(iosAppId: '').isValidFor(TargetPlatform.android),
        isTrue,
      );
      for (final invalid in [
        productionConfig(enabled: false),
        productionConfig(environment: 'unknown'),
        productionConfig(environment: 'staging'),
        productionConfig(iosBundleId: ''),
        productionConfig(iosBundleId: 'com.alialtaraif.field.staging'),
        productionConfig(iosBundleId: 'com.alialtaraif.field.evil'),
        productionConfig(iosAppId: '1:987654321:ios:abcdef'),
        productionConfig(iosAppId: '1:123456789:android:abcdef'),
        productionConfig(apiKey: 'not-a-firebase-api-key'),
      ]) {
        expect(invalid.isValidFor(TargetPlatform.iOS), isFalse);
      }
      for (final invalid in [
        productionConfig(androidPackageId: ''),
        productionConfig(androidPackageId: 'com.field.field'),
        productionConfig(androidPackageId: 'com.field.field.staging'),
        productionConfig(androidAppId: '1:987654321:android:abcdef'),
        productionConfig(androidAppId: '1:123456789:ios:abcdef'),
      ]) {
        expect(invalid.isValidFor(TargetPlatform.android), isFalse);
      }
    },
  );

  test('production builds cannot reuse either known staging Firebase app', () {
    expect(
      productionConfig(
        senderId: fieldrushStagingFirebaseSenderId,
        iosAppId: fieldrushStagingFirebaseIosAppId,
      ).isValidFor(TargetPlatform.iOS),
      isFalse,
    );
    expect(
      productionConfig(
        senderId: fieldrushStagingFirebaseSenderId,
        androidAppId: fieldrushStagingFirebaseAndroidAppId,
      ).isValidFor(TargetPlatform.android),
      isFalse,
    );
  });

  test(
    'an initialized Firebase app must match this platform, not only its project',
    () {
      final production = productionConfig();
      expect(
        production.matchesInitializedOptions(
          production.options(TargetPlatform.iOS),
          TargetPlatform.iOS,
        ),
        isTrue,
      );
      for (final wrong in [
        const FirebaseOptions(
          apiKey: 'AIza-public-client-fixture',
          appId: '1:123456789:ios:123abc',
          messagingSenderId: '123456789',
          projectId: 'fieldrush-fixture',
          iosBundleId: 'com.alialtaraif.field',
        ),
        const FirebaseOptions(
          apiKey: 'AIza-public-client-fixture',
          appId: '1:123456789:ios:abcdef',
          messagingSenderId: '123456789',
          projectId: 'another-fixture',
          iosBundleId: 'com.alialtaraif.field',
        ),
        const FirebaseOptions(
          apiKey: 'AIza-public-client-fixture',
          appId: '1:123456789:ios:abcdef',
          messagingSenderId: '987654321',
          projectId: 'fieldrush-fixture',
          iosBundleId: 'com.alialtaraif.field',
        ),
        const FirebaseOptions(
          apiKey: 'AIza-public-client-fixture',
          appId: '1:123456789:ios:abcdef',
          messagingSenderId: '123456789',
          projectId: 'fieldrush-fixture',
          iosBundleId: 'com.alialtaraif.field.staging',
        ),
      ]) {
        expect(
          production.matchesInitializedOptions(wrong, TargetPlatform.iOS),
          isFalse,
        );
      }
    },
  );

  test(
    'persistent binding clock is monotonic even for concurrent lifecycle work',
    () async {
      SharedPreferences.setMockInitialValues({
        'push.binding.version': 9000000000000000,
      });
      final clock = PushBindingClock(await SharedPreferences.getInstance());
      expect(await Future.wait([clock.next(), clock.next(), clock.next()]), [
        9000000000000001,
        9000000000000002,
        9000000000000003,
      ]);
    },
  );

  late SupabaseClient client;
  late SharedPreferences storage;
  late _Messaging messaging;
  late List<http.Request> requests;
  late List<MethodCall> nativeDeletions;
  Object? nativeDeletionError;
  const messagingChannel = MethodChannel('fieldrush/push_cleanup');
  Future<http.Response> Function(http.Request)? respond;
  FieldrushPush? push;
  setUp(() async {
    clearFieldrushActivityOpenRequest();
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    SharedPreferences.setMockInitialValues({
      'push.opted_in': true,
      'push.opted_in.user_id': 'user-a',
    });
    storage = await SharedPreferences.getInstance();
    messaging = _Messaging();
    nativeDeletions = [];
    nativeDeletionError = null;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(messagingChannel, (call) async {
          if (call.method != 'deleteRegistrations') {
            throw StateError('Unexpected native messaging method');
          }
          nativeDeletions.add(call);
          if (nativeDeletionError != null) throw nativeDeletionError!;
          return null;
        });
    requests = [];
    respond = null;
    client = SupabaseClient(
      'https://test.supabase.co',
      'public-test-key',
      authOptions: const AuthClientOptions(autoRefreshToken: false),
      httpClient: MockClient((request) async {
        requests.add(request);
        final response =
            await (respond?.call(request) ??
                Future.value(
                  http.Response(
                    'null',
                    200,
                    headers: {'content-type': 'application/json'},
                  ),
                ));
        return http.Response.bytes(
          response.bodyBytes,
          response.statusCode,
          headers: response.headers,
          request: request,
        );
      }),
    );
    await client.auth.setInitialSession(jsonEncode(_session('user-a')));
  });
  tearDown(() async {
    clearFieldrushActivityOpenRequest();
    push?.dispose();
    push = null;
    await client.dispose();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(messagingChannel, null);
    debugDefaultTargetPlatformOverride = null;
  });
  FieldrushPush create({bool listenToAuth = false}) =>
      push = FieldrushPush.testing(
        client: client,
        messaging: messaging,
        storage: storage,
        installationId: '20000000-0000-4000-8000-000000000001',
        projectId: 'fieldrush-fixture',
        listenToAuth: listenToAuth,
      );
  Future<void> settle() async {
    for (var i = 0; i < 8; i++) {
      await Future<void>.delayed(Duration.zero);
    }
  }

  List<http.Request> registrations() => requests
      .where((r) => r.url.path.endsWith('register_my_push_device'))
      .toList();

  List<http.Request> optIns() => requests
      .where((r) => r.url.path.endsWith('opt_in_signup_notifications'))
      .toList();

  int lastVersion() =>
      jsonDecode(registrations().last.body)['binding_version_to_use'] as int;

  for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
    test(
      'cold $platform restart keeps the same opted-in owner’s queued pushes valid',
      () async {
        debugDefaultTargetPlatformOverride = platform;
        final first = create();
        await first.synchronizeForTesting();
        final version = lastVersion();
        final deletions = nativeDeletions.length + messaging.deletions;
        first.dispose();
        final restarted = create();
        await restarted.synchronizeForTesting();
        expect(restarted.phoneEnabled, isTrue);
        expect(lastVersion(), version);
        expect(nativeDeletions.length + messaging.deletions, deletions);
        expect(registrations(), hasLength(2));
        expect(messaging.permissionRequests, 0);
        expect(
          storage.getString('push.binding.active'),
          isNot(contains('fixture-token')),
        );
      },
    );
  }

  test(
    'cold restart with revoked OS permission revokes the active version',
    () async {
      final first = create();
      await first.synchronizeForTesting();
      final registered = lastVersion();
      first.dispose();
      messaging.permission = AuthorizationStatus.denied;
      final restarted = create();
      await restarted.synchronizeForTesting();
      expect(restarted.phoneEnabled, isFalse);
      final revoked = requests.lastWhere(
        (r) => r.url.path.endsWith('revoke_my_push_device'),
      );
      final tombstone =
          jsonDecode(revoked.body)['binding_version_to_use'] as int;
      expect(tombstone, greaterThan(registered));
      restarted.dispose();
      messaging.permission = AuthorizationStatus.authorized;
      await create().synchronizeForTesting();
      expect(lastVersion(), greaterThan(tombstone));
    },
  );

  test(
    'cold restart never restores another account’s binding or consent',
    () async {
      final first = create();
      await first.synchronizeForTesting();
      final registered = lastVersion();
      first.dispose();
      await client.auth.setInitialSession(jsonEncode(_session('user-b')));
      final different = create();
      await different.synchronizeForTesting();
      expect(different.phoneEnabled, isFalse);
      expect(storage.getString('push.binding.active'), isNull);
      expect(registrations(), hasLength(1));
      await different.enableOnThisPhone();
      expect(lastVersion(), greaterThan(registered));
    },
  );

  test('rejected old server version is rotated on the next retry', () async {
    final first = create();
    await first.synchronizeForTesting();
    final registered = lastVersion();
    first.dispose();
    respond = (r) async => http.Response(
      '{"message":"stale","code":"40001"}',
      400,
      headers: {'content-type': 'application/json'},
    );
    final restarted = create();
    await expectLater(
      restarted.synchronizeForTesting(),
      throwsA(isA<PostgrestException>()),
    );
    expect(storage.getString('push.binding.active'), isNull);
    respond = null;
    await restarted.synchronizeForTesting();
    expect(lastVersion(), greaterThan(registered));
  });

  for (final marketing in [false, true]) {
    test(
      'signup sends only chosen optional alerts, marketing $marketing',
      () async {
        await storage.remove('push.opted_in');
        await storage.remove('push.opted_in.user_id');
        respond = (request) async => http.Response(
          request.url.path.endsWith('opt_in_signup_notifications')
              ? jsonEncode({'notifications': jsonDecode(request.body)})
              : 'null',
          200,
          headers: {'content-type': 'application/json'},
        );
        final controller = create();
        final saved = await controller.answerSignupOffer(
          'user-a',
          allow: true,
          extras: {
            SignupAlert.openSpots,
            SignupAlert.replaysReady,
            if (marketing) SignupAlert.newsAndOffers,
          },
        );
        expect(saved, isTrue);
        expect(jsonDecode(optIns().single.body), {
          'owner_id': 'user-a',
          'open_spots': true,
          'replays_ready': true,
          'news_and_offers': marketing,
        });
        expect(
          requests.where(
            (r) => r.url.path.endsWith('update_my_notification_preferences'),
          ),
          isEmpty,
        );
      },
    );
  }

  test(
    'existing preferences take priority over a delayed signup offer',
    () async {
      await storage.remove('push.opted_in');
      await storage.remove('push.opted_in.user_id');
      respond = (request) async => http.Response(
        request.url.path.endsWith('opt_in_signup_notifications')
            ? '{"notifications":{"news_and_offers":false}}'
            : 'null',
        200,
        headers: {'content-type': 'application/json'},
      );
      final saved = await create().answerSignupOffer(
        'user-a',
        allow: true,
        extras: {SignupAlert.newsAndOffers},
      );
      expect(saved, isFalse);
      expect(optIns(), hasLength(1));
      expect(
        requests.where(
          (r) => r.url.path.endsWith('update_my_notification_preferences'),
        ),
        isEmpty,
      );
    },
  );

  test(
    'device permission alone does not opt into any optional category',
    () async {
      await storage.remove('push.opted_in');
      await storage.remove('push.opted_in.user_id');
      expect(await create().answerSignupOffer('user-a', allow: true), isTrue);
      expect(optIns(), isEmpty);
    },
  );

  test(
    'denied, skipped or wrong-owner signup cannot enroll in promotions',
    () async {
      await storage.remove('push.opted_in');
      await storage.remove('push.opted_in.user_id');
      messaging.permission = AuthorizationStatus.denied;
      final controller = create();
      const extras = {SignupAlert.newsAndOffers};
      await controller.answerSignupOffer('user-b', allow: true, extras: extras);
      await controller.answerSignupOffer(
        'user-a',
        allow: false,
        extras: extras,
      );
      await storage.remove('push.booking_prompt.user-a');
      await controller.answerSignupOffer('user-a', allow: true, extras: extras);
      expect(messaging.permissionRequests, 1);
      expect(optIns(), isEmpty);
    },
  );

  test(
    'account change during signup permission cannot save optional choices',
    () async {
      await storage.remove('push.opted_in');
      await storage.remove('push.opted_in.user_id');
      final permission = Completer<NotificationSettings>();
      messaging.permissionHold = permission;
      final controller = create();
      final choice = controller.answerSignupOffer(
        'user-a',
        allow: true,
        extras: {SignupAlert.newsAndOffers},
      );
      await settle();
      await client.auth.setInitialSession(jsonEncode(_session('user-b')));
      permission.complete(_Permission(AuthorizationStatus.authorized));
      expect(await choice, isFalse);
      expect(optIns(), isEmpty);
      expect(registrations(), isEmpty);
    },
  );

  test(
    'optional choices failure does not undo granted phone permission',
    () async {
      await storage.remove('push.opted_in');
      await storage.remove('push.opted_in.user_id');
      respond = (r) async => r.url.path.endsWith('opt_in_signup_notifications')
          ? http.Response(
              '{"message":"unavailable"}',
              400,
              headers: {'content-type': 'application/json'},
            )
          : http.Response(
              'null',
              200,
              headers: {'content-type': 'application/json'},
            );
      final controller = create();
      expect(
        await controller.answerSignupOffer(
          'user-a',
          allow: true,
          extras: {SignupAlert.openSpots},
        ),
        isFalse,
      );
      expect(controller.phoneEnabled, isTrue);
      expect(optIns(), hasLength(1));
    },
  );

  test('phone tap accepts only receipt ID and binds it to current account', () {
    const id = '20000000-0000-4000-8000-000000000099';
    create().openMessageForTesting(
      const RemoteMessage(
        data: {
          'notification_id': id,
          'game_id': 'untrusted-game',
          'route': '/private-payment',
        },
      ),
    );
    expect(fieldrushNotificationOpenRequest?.notificationId, id);
    expect(fieldrushNotificationOpenRequest?.userId, 'user-a');
    expect(fieldrushActivityOpenRequested.value, isTrue);
  });

  test('malformed phone receipt opens Activity without a destination', () {
    create().openMessageForTesting(
      const RemoteMessage(
        data: {'notification_id': 'not-a-receipt', 'game_id': 'untrusted-game'},
      ),
    );
    expect(fieldrushNotificationOpenRequest, isNull);
    expect(fieldrushActivityOpenRequested.value, isTrue);
  });

  test('account switching clears an old pending phone tap', () async {
    final controller = create(listenToAuth: true);
    controller.openMessageForTesting(
      const RemoteMessage(
        data: {'notification_id': '20000000-0000-4000-8000-000000000099'},
      ),
    );
    await client.auth.setInitialSession(jsonEncode(_session('user-b')));
    await settle();
    expect(fieldrushNotificationOpenRequest, isNull);
    expect(fieldrushActivityOpenRequested.value, isFalse);
  });

  test(
    'signed-out phone tap waits for owner-checked lookup after sign-in',
    () async {
      final controller = create(listenToAuth: true);
      await client.auth.signOut(scope: SignOutScope.local);
      await settle();
      controller.openMessageForTesting(
        const RemoteMessage(
          data: {
            'notification_id': '20000000-0000-4000-8000-000000000099',
            'route': '/untrusted',
          },
        ),
      );
      expect(fieldrushActivityOpenRequested.value, isFalse);
      await client.auth.setInitialSession(jsonEncode(_session('user-b')));
      await settle();
      expect(
        fieldrushNotificationOpenRequest?.notificationId,
        '20000000-0000-4000-8000-000000000099',
      );
      // The opaque ID is looked up as the new signed-in user. The owner RPC,
      // rather than the old phone payload, determines whether it can be opened.
      expect(fieldrushNotificationOpenRequest?.userId, 'user-b');
      expect(fieldrushActivityOpenRequested.value, isTrue);
    },
  );

  for (final allow in [true, false]) {
    test('signup choice $allow suppresses another prompt on booking', () async {
      await storage.remove('push.opted_in');
      await storage.remove('push.opted_in.user_id');
      messaging.permission = AuthorizationStatus.denied;
      final controller = create();
      expect(controller.canOfferSignup('user-a'), isTrue);
      expect(controller.canOfferSignup('user-b'), isFalse);
      await controller.answerSignupOffer('user-a', allow: allow);
      expect(controller.canOfferSignup('user-a'), isFalse);
      await controller.offerAfterBooking();
      expect(messaging.permissionRequests, allow ? 1 : 0);
      expect(registrations(), isEmpty);
    });
  }

  test(
    'booking permission request is contextual and never repeats denial',
    () async {
      await storage.remove('push.opted_in');
      await storage.remove('push.opted_in.user_id');
      messaging.permission = AuthorizationStatus.denied;
      final controller = create();
      expect(messaging.permissionRequests, 0);
      await controller.offerAfterBooking();
      await controller.offerAfterBooking();
      expect(messaging.permissionRequests, 1);
      expect(controller.phoneEnabled, isFalse);
      expect(registrations(), isEmpty);
    },
  );

  test(
    'background booking and explicit opt-out do not prompt permission',
    () async {
      await storage.remove('push.opted_in');
      await storage.remove('push.opted_in.user_id');
      final controller = create();
      controller.didChangeAppLifecycleState(AppLifecycleState.paused);
      await controller.offerAfterBooking();
      expect(messaging.permissionRequests, 0);
      controller.didChangeAppLifecycleState(AppLifecycleState.resumed);
      await settle();
      await controller.disableOnThisPhone();
      await controller.offerAfterBooking();
      expect(messaging.permissionRequests, 0);
    },
  );

  test(
    'logout invalidates an in-flight register and persists a newer server tombstone',
    () async {
      final controller = create();
      await controller.synchronizeForTesting();
      expect(controller.phoneEnabled, isTrue);
      final hold = Completer<http.Response>();
      respond = (request) async =>
          request.url.path.endsWith('register_my_push_device')
          ? hold.future
          : http.Response(
              'null',
              200,
              headers: {'content-type': 'application/json'},
            );
      final pending = controller.synchronizeForTesting();
      await settle();
      await controller.prepareForSignOut();
      final oldVersion =
          jsonDecode(registrations().last.body)['binding_version_to_use']
              as int;
      final revocation = requests.lastWhere(
        (r) => r.url.path.endsWith('revoke_my_push_device'),
      );
      expect(
        jsonDecode(revocation.body)['binding_version_to_use'],
        greaterThan(oldVersion),
      );
      hold.complete(
        http.Response(
          'null',
          200,
          headers: {'content-type': 'application/json'},
        ),
      );
      await pending;
      expect(controller.phoneEnabled, isFalse);
      expect(storage.getBool('push.opted_in'), isFalse);
      expect(messaging.deletions, greaterThanOrEqualTo(2));
    },
  );

  test(
    'token refresh cannot undo logout suppression while server revocation is pending',
    () async {
      final controller = create(listenToAuth: true);
      await settle();
      await controller.synchronizeForTesting();
      final count = registrations().length;
      final hold = Completer<http.Response>();
      respond = (request) async =>
          request.url.path.endsWith('revoke_my_push_device')
          ? hold.future
          : http.Response(
              request.url.path.endsWith('/token')
                  ? jsonEncode(_session('user-a'))
                  : 'null',
              200,
              headers: {'content-type': 'application/json'},
            );
      final logout = controller.prepareForSignOut();
      await settle();
      await client.auth.refreshSession();
      await settle();
      expect(registrations().length, count);
      hold.complete(
        http.Response(
          'null',
          200,
          headers: {'content-type': 'application/json'},
        ),
      );
      await logout;
      await settle();
      expect(controller.phoneEnabled, isFalse);
    },
  );

  test(
    'new account waits for prior token deletion and needs explicit phone opt-in',
    () async {
      final controller = create(listenToAuth: true);
      await settle();
      await controller.synchronizeForTesting();
      final count = registrations().length;
      final deletion = Completer<void>();
      messaging.deleteHold = deletion;
      final logout = controller.prepareForSignOut();
      await settle();
      await client.auth.setInitialSession(jsonEncode(_session('user-b')));
      await settle();
      expect(registrations().length, count);
      deletion.complete();
      await logout;
      await settle();
      expect(controller.phoneEnabled, isFalse);
      expect(registrations().length, count);
      messaging.deleteHold = null;
      await controller.enableOnThisPhone();
      expect(controller.phoneEnabled, isTrue);
      expect(registrations().length, greaterThan(count));
    },
  );

  test(
    'denied OS permission never registers a device or claims phone delivery',
    () async {
      messaging.permission = AuthorizationStatus.denied;
      final controller = create();
      await controller.synchronizeForTesting();
      expect(controller.phoneEnabled, isFalse);
      expect(registrations(), isEmpty);
      expect(controller.status, contains('off'));
    },
  );

  test(
    'offline opt-out persists cleanup and retries server and provider when online',
    () async {
      final controller = create();
      await controller.synchronizeForTesting();
      final registrationsBeforeDisable = registrations().length;
      messaging.deleteError = StateError('Fixture provider is offline');
      respond = (request) async => http.Response(
        request.url.path.endsWith('revoke_my_push_device')
            ? '{"message":"Fixture network is offline"}'
            : 'null',
        request.url.path.endsWith('revoke_my_push_device') ? 503 : 200,
        headers: {'content-type': 'application/json'},
      );
      await controller.disableOnThisPhone();
      expect(controller.phoneEnabled, isFalse);
      expect(controller.status, contains('pending'));
      expect(storage.getBool('push.opted_in'), isFalse);
      expect(storage.getBool('push.cleanup.pending'), isTrue);
      expect(storage.getString('push.cleanup.user_id'), 'user-a');
      final deletionAttempts = messaging.deletions;
      final revokeAttempts = requests
          .where((r) => r.url.path.endsWith('revoke_my_push_device'))
          .length;

      messaging.deleteError = null;
      respond = null;
      await controller.synchronizeForTesting();
      expect(messaging.deletions, greaterThan(deletionAttempts));
      expect(
        requests
            .where((r) => r.url.path.endsWith('revoke_my_push_device'))
            .length,
        greaterThan(revokeAttempts),
      );
      expect(storage.getBool('push.cleanup.pending'), isFalse);
      expect(controller.status, contains('off'));
      expect(registrations().length, registrationsBeforeDisable);
    },
  );

  test(
    'persisted cleanup survives restart and blocks a new owner until provider deletion succeeds',
    () async {
      await storage.setBool('push.opted_in', false);
      await storage.remove('push.opted_in.user_id');
      await storage.setBool('push.cleanup.pending', true);
      await storage.setString('push.cleanup.user_id', 'user-a');
      await client.auth.setInitialSession(jsonEncode(_session('user-b')));
      final controller = create();
      messaging.deleteError = StateError('Fixture provider is offline');
      await controller.enableOnThisPhone();
      expect(registrations(), isEmpty);
      expect(storage.getBool('push.opted_in'), isFalse);
      expect(storage.getBool('push.cleanup.pending'), isTrue);
      expect(controller.status, contains('pending'));
      expect(
        requests.where((r) => r.url.path.endsWith('revoke_my_push_device')),
        isEmpty,
      );

      messaging.deleteError = null;
      await controller.synchronizeForTesting();
      expect(storage.getBool('push.cleanup.pending'), isFalse);
      expect(registrations(), isEmpty);
      await controller.enableOnThisPhone();
      expect(controller.phoneEnabled, isTrue);
      expect(storage.getString('push.opted_in.user_id'), 'user-b');
      expect(registrations(), hasLength(1));
    },
  );

  testWidgets(
    'pending opt-out automatically retries after 30 foreground seconds',
    (tester) async {
      try {
        final controller = create();
        await controller.synchronizeForTesting();
        final registrationsBeforeDisable = registrations().length;
        messaging.deleteError = StateError('Fixture provider is offline');
        respond = (request) async => http.Response(
          '{"message":"Fixture network is offline"}',
          503,
          headers: {'content-type': 'application/json'},
        );
        await controller.disableOnThisPhone();
        final deletionAttempts = messaging.deletions;
        expect(storage.getBool('push.cleanup.pending'), isTrue);

        messaging.deleteError = null;
        respond = null;
        await tester.pump(const Duration(seconds: 29));
        expect(messaging.deletions, deletionAttempts);
        await tester.pump(const Duration(seconds: 1));
        await tester.pump();
        expect(messaging.deletions, greaterThan(deletionAttempts));
        expect(storage.getBool('push.cleanup.pending'), isFalse);
        expect(controller.phoneEnabled, isFalse);
        expect(registrations().length, registrationsBeforeDisable);
      } finally {
        // Widget-test invariants run before the enclosing ordinary tearDown.
        debugDefaultTargetPlatformOverride = null;
      }
    },
  );

  test(
    'a different account cannot inherit another user phone opt-in',
    () async {
      final controller = create();
      await controller.synchronizeForTesting();
      final count = registrations().length;
      await client.auth.setInitialSession(jsonEncode(_session('user-b')));
      await controller.synchronizeForTesting();
      expect(controller.phoneEnabled, isFalse);
      expect(registrations().length, count);
      await controller.enableOnThisPhone();
      expect(controller.phoneEnabled, isTrue);
      expect(storage.getString('push.opted_in.user_id'), 'user-b');
    },
  );

  test(
    'account change during permission dialog cannot reuse former consent',
    () async {
      final controller = create();
      final permission = Completer<NotificationSettings>();
      messaging.permissionHold = permission;
      final enabling = controller.enableOnThisPhone();
      await settle();
      await client.auth.setInitialSession(jsonEncode(_session('user-b')));
      permission.complete(_Permission(AuthorizationStatus.authorized));
      await enabling;
      expect(controller.phoneEnabled, isFalse);
      expect(registrations(), isEmpty);
      expect(storage.getString('push.opted_in.user_id'), 'user-a');
    },
  );
  test(
    'same-user resume during permission dialog does not discard granted consent',
    () async {
      final controller = create();
      await storage.setBool('push.opted_in', false);
      await storage.remove('push.opted_in.user_id');
      final permission = Completer<NotificationSettings>();
      messaging.permissionHold = permission;
      final enabling = controller.enableOnThisPhone();
      await settle();
      // Foreground/resume performs an ordinary generation-changing refresh.
      await controller.synchronizeForTesting();
      permission.complete(_Permission(AuthorizationStatus.authorized));
      await enabling;
      expect(controller.phoneEnabled, isTrue);
      expect(registrations(), hasLength(1));
      expect(storage.getString('push.opted_in.user_id'), 'user-a');
    },
  );
  test(
    'restoring OS permission uses a binding newer than its revocation',
    () async {
      final controller = create();
      await controller.synchronizeForTesting();
      messaging.permission = AuthorizationStatus.denied;
      await controller.synchronizeForTesting();
      final revocation = requests.lastWhere(
        (r) => r.url.path.endsWith('revoke_my_push_device'),
      );
      final revokedVersion =
          jsonDecode(revocation.body)['binding_version_to_use'] as int;
      messaging.permission = AuthorizationStatus.authorized;
      await controller.synchronizeForTesting();
      final renewed =
          jsonDecode(registrations().last.body)['binding_version_to_use']
              as int;
      expect(renewed, greaterThan(revokedVersion));
      expect(controller.phoneEnabled, isTrue);
    },
  );
  test(
    'first iOS opt-in deletes safely before APNs exists and waits for Apple registration',
    () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      await storage.setBool('push.opted_in', false);
      await storage.remove('push.opted_in.user_id');
      messaging.apnsDelayChecks = 2;
      final controller = create();
      await controller.synchronizeForTesting();
      expect(messaging.autoInitChanges, isEmpty);
      expect(nativeDeletions, isEmpty);
      await controller.enableOnThisPhone();
      expect(controller.phoneEnabled, isTrue);
      expect(messaging.permissionRequests, 1);
      expect(nativeDeletions.single.arguments, isNull);
      expect(messaging.autoInitChanges, [false, true]);
      expect(messaging.apnsToken, isNotNull);
      expect(registrations(), hasLength(1));
    },
  );
  test(
    'cold iOS opt-out cleanup succeeds without APNs or enabling auto-init',
    () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      await storage.setBool('push.opted_in', false);
      await storage.setBool('push.cleanup.pending', true);
      await storage.setString('push.cleanup.user_id', 'user-a');
      final controller = create();
      await controller.synchronizeForTesting();
      expect(storage.getBool('push.cleanup.pending'), isFalse);
      expect(nativeDeletions, hasLength(1));
      expect(messaging.autoInitChanges, everyElement(isFalse));
      expect(messaging.apnsToken, isNull);
      expect(messaging.permissionRequests, 0);
      expect(registrations(), isEmpty);
      expect(controller.phoneEnabled, isFalse);
    },
  );
  testWidgets(
    'iOS registration wait is bounded and a late Apple response cannot register',
    (tester) async {
      try {
        debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
        messaging.apnsHold = Completer<String?>();
        final controller = create();
        final pending = controller.synchronizeForTesting();
        for (var i = 0; i < 10; i++) {
          await tester.pump();
        }
        await tester.pump(const Duration(seconds: 6));
        await pending;
        expect(controller.phoneEnabled, isFalse);
        expect(controller.status, contains('waiting for Apple'));
        expect(registrations(), isEmpty);

        messaging.apnsHold!.complete('late-apns-token');
        await tester.pump();
        expect(registrations(), isEmpty);
        messaging.apnsHold = null;
        await controller.synchronizeForTesting();
        expect(controller.phoneEnabled, isTrue);
        expect(registrations(), hasLength(1));
      } finally {
        debugDefaultTargetPlatformOverride = null;
      }
    },
  );
  test(
    'failed native iOS cleanup still blocks a new account until deletion succeeds',
    () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      await storage.setBool('push.opted_in', false);
      await storage.setBool('push.cleanup.pending', true);
      await storage.setString('push.cleanup.user_id', 'user-a');
      await client.auth.setInitialSession(jsonEncode(_session('user-b')));
      nativeDeletionError = PlatformException(code: 'unavailable');
      final controller = create();
      await controller.enableOnThisPhone();
      expect(storage.getBool('push.cleanup.pending'), isTrue);
      expect(registrations(), isEmpty);
      expect(messaging.autoInitChanges, everyElement(isFalse));
      expect(messaging.permissionRequests, 0);

      nativeDeletionError = null;
      await controller.synchronizeForTesting();
      expect(storage.getBool('push.cleanup.pending'), isFalse);
      expect(registrations(), isEmpty);
      await controller.enableOnThisPhone();
      expect(controller.phoneEnabled, isTrue);
      expect(registrations(), hasLength(1));
      expect(storage.getString('push.opted_in.user_id'), 'user-b');
    },
  );
  test(
    'iOS starts APNs registration only after explicit opt-in and permission',
    () async {
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      final controller = create();
      await controller.synchronizeForTesting();
      expect(controller.phoneEnabled, isTrue);
      expect(jsonDecode(registrations().single.body)['platform_to_use'], 'ios');
      expect(messaging.autoInit, isTrue);
    },
  );
}

Map<String, Object?> _session(String id) => {
  'access_token': 'fixture-jwt-$id',
  'refresh_token': 'fixture-refresh-$id',
  'token_type': 'bearer',
  'expires_in': 3600,
  'expires_at': DateTime.now().millisecondsSinceEpoch ~/ 1000 + 3600,
  'user': {
    'id': id,
    'app_metadata': <String, Object?>{},
    'user_metadata': <String, Object?>{},
    'aud': 'authenticated',
    'created_at': '2026-01-01T00:00:00Z',
  },
};

class _Permission extends Fake implements NotificationSettings {
  _Permission(this.authorizationStatus);
  @override
  final AuthorizationStatus authorizationStatus;
}

class _Messaging extends Fake implements FirebaseMessaging {
  int deletions = 0;
  int permissionRequests = 0;
  bool autoInit = false;
  final List<bool> autoInitChanges = [];
  String? apnsToken;
  int apnsDelayChecks = 0;
  Completer<String?>? apnsHold;
  AuthorizationStatus permission = AuthorizationStatus.authorized;
  Completer<void>? deleteHold;
  Object? deleteError;
  Completer<NotificationSettings>? permissionHold;
  @override
  Future<NotificationSettings> getNotificationSettings() async =>
      _Permission(permission);
  @override
  Future<NotificationSettings> requestPermission({
    bool alert = true,
    bool announcement = false,
    bool badge = true,
    bool carPlay = false,
    bool criticalAlert = false,
    bool provisional = false,
    bool sound = true,
    bool providesAppNotificationSettings = false,
  }) async {
    permissionRequests++;
    return permissionHold == null
        ? _Permission(permission)
        : await permissionHold!.future;
  }

  @override
  Future<void> setAutoInitEnabled(bool enabled) async {
    autoInitChanges.add(enabled);
    autoInit = enabled;
  }

  @override
  Future<String?> getAPNSToken() async {
    if (autoInit && apnsHold != null) return await apnsHold!.future;
    if (autoInit && apnsToken == null) {
      if (apnsDelayChecks > 0) {
        apnsDelayChecks--;
      } else {
        apnsToken = 'fixture-apns-token';
      }
    }
    return apnsToken;
  }

  @override
  Future<void> deleteToken() async {
    deletions++;
    await deleteHold?.future;
    if (deleteError != null) throw deleteError!;
    if (defaultTargetPlatform == TargetPlatform.iOS && apnsToken == null) {
      throw FirebaseException(
        plugin: 'firebase_messaging',
        code: 'apns-token-not-set',
      );
    }
  }

  @override
  Future<String?> getToken({
    String? vapidKey,
    String? serviceWorkerScriptPath,
  }) async => 'fixture-device-token-not-a-real-registration';
}
