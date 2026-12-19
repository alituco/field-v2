import 'dart:async';

import 'package:field/src/config/app_config.dart';
import 'package:field/src/payments/checkout_activity.dart';
import 'package:field/src/payments/payment_service.dart';
import 'package:field/src/updates/player_update_gate.dart';
import 'package:field/src/updates/player_update_policy.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, Object?> policy(
  String mode, {
  String platform = 'ios',
  int revision = 1,
}) => {
  'platform': platform,
  'mode': mode,
  'target_version': mode == 'normal' ? null : '1.0.6',
  'target_build': null,
  'revision': revision,
};

Widget app(
  Future<Object?> Function() read, {
  String platform = 'ios',
  bool staging = false,
  Future<bool> Function(Uri)? openLink,
}) => PlayerUpdateGate(
  installed: PlayerVersion.installed('1.0.5+601')!,
  platform: platform,
  staging: staging,
  readPolicy: read,
  openLink: openLink ?? (_) async => true,
  child: MaterialApp(
    builder: (context, child) => PlayerUpdateGate.cover(context, child!),
    home: Scaffold(
      body: Builder(
        builder: (context) => TextButton(
          onPressed: () => Navigator.of(context).push(
            MaterialPageRoute<void>(
              builder: (_) => const Scaffold(
                body: Column(children: [Text('Game'), TextField()]),
              ),
            ),
          ),
          child: const Text('Home'),
        ),
      ),
    ),
  ),
);

void resume(WidgetTester tester) {
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
  tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
}

void main() {
  test('numeric versions compare by component, builds only break ties', () {
    bool prompts(String installed, {int? targetBuild}) =>
        PlayerUpdatePolicy.parse({
          ...policy('mandatory'),
          'target_version': '1.10.3',
          'target_build': targetBuild,
        }, 'ios')!.appliesTo(PlayerVersion.installed(installed)!);
    expect(prompts('1.9.99+777'), isTrue);
    expect(prompts('1.10.3+601'), isFalse);
    expect(prompts('1.10.3+600', targetBuild: 601), isTrue);
    expect(prompts('1.10.3+601', targetBuild: 601), isFalse);
    expect(prompts('1.10.3+602', targetBuild: 601), isFalse);
    expect(prompts('1.10.4+1', targetBuild: 601), isFalse);
    expect(prompts('2.0.0+1', targetBuild: 601), isFalse);
  });

  test('bad versions and malformed or mismatched policy cannot block', () {
    for (final value in [
      '',
      'unknown',
      '01.2.3+1',
      '1.2.3',
      '1.0.5+0',
      '1.0.5+2147483648',
      '1.0.5+1+1',
    ]) {
      expect(PlayerVersion.installed(value), isNull, reason: value);
    }
    for (final value in [
      null,
      <Object?>[],
      policy('optional'),
      policy('mandatory', platform: 'android'),
      policy('mandatory', revision: 0),
      {...policy('mandatory'), 'target_version': '1.5'},
      {...policy('mandatory'), 'target_build': -1},
      {...policy('mandatory'), 'target_build': '12'},
    ]) {
      expect(PlayerUpdatePolicy.parse(value, 'ios'), isNull);
    }
    const child = SizedBox();
    expect(
      withPlayerUpdates(environment: AppEnvironment.local, child: child),
      same(child),
    );
  });

  testWidgets(
    'normal is transparent and a network outage fails open within three seconds',
    (tester) async {
      final delayed = Completer<Object?>();
      var first = true;
      await tester.pumpWidget(
        app(() async => first ? delayed.future : throw StateError('offline')),
      );
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(find.text('Home'), findsOneWidget);
      first = false;
      resume(tester);
      delayed.complete(policy('mandatory'));
      await tester.pumpAndSettle();
      expect(find.text('Home'), findsOneWidget);
    },
  );

  testWidgets('recommended can be postponed until a new revision arrives', (
    tester,
  ) async {
    var current = policy('recommended');
    await tester.pumpWidget(app(() async => current));
    await tester.pumpAndSettle();
    expect(find.text('Update available'), findsOneWidget);
    await tester.tap(find.text('Later'));
    await tester.pumpAndSettle();
    resume(tester);
    await tester.pumpAndSettle();
    expect(find.text('Home'), findsOneWidget);
    current = policy('recommended', revision: 2);
    resume(tester);
    await tester.pumpAndSettle();
    expect(find.text('Update available'), findsOneWidget);
    current = policy('mandatory', revision: 3);
    resume(tester);
    await tester.pumpAndSettle();
    expect(find.text('Later'), findsNothing);
    expect(find.text('Update required'), findsOneWidget);
  });

  testWidgets(
    'mandatory protects the navigator on resume and retry restores the same page',
    (tester) async {
      var current = policy('normal');
      await tester.pumpWidget(app(() async => current));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Home'));
      await tester.pumpAndSettle();
      expect(find.text('Game'), findsOneWidget);
      await tester.showKeyboard(find.byType(TextField));
      expect(tester.testTextInput.isVisible, isTrue);
      current = policy('mandatory', revision: 2);
      resume(tester);
      await tester.pumpAndSettle();
      expect(find.text('Game'), findsNothing);
      expect(find.text('Update required'), findsOneWidget);
      expect(find.text('Later'), findsNothing);
      expect(tester.testTextInput.isVisible, isFalse);
      await tester.binding.handlePopRoute();
      await tester.pumpAndSettle();
      expect(find.text('Update required'), findsOneWidget);
      current = policy('normal', revision: 3);
      await tester.tap(find.text('Check again'));
      await tester.pumpAndSettle();
      expect(find.text('Game'), findsOneWidget);
    },
  );

  testWidgets(
    'a superseded request or stale revision cannot replace a newer decision',
    (tester) async {
      final late = Completer<Object?>();
      var readCount = 0;
      await tester.pumpWidget(
        app(() async {
          readCount++;
          if (readCount == 1) return late.future;
          if (readCount == 2) return policy('mandatory', revision: 3);
          return policy('normal', revision: 2);
        }),
      );
      resume(tester);
      await tester.pumpAndSettle();
      late.complete(policy('normal', revision: 4));
      await tester.pumpAndSettle();
      resume(tester);
      await tester.pumpAndSettle();
      expect(find.text('Update required'), findsOneWidget);
      expect(readCount, 3);
    },
  );

  testWidgets(
    'failed store return, malformed policy and retry cannot unlock an existing block',
    (tester) async {
      var readCount = 0;
      await tester.pumpWidget(
        app(() async {
          switch (++readCount) {
            case 1:
              return policy('mandatory');
            case 2:
              throw StateError('offline');
            case 3:
              return {'mode': 'mandatory'};
            default:
              return policy('normal', revision: 2);
          }
        }),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Update now'));
      resume(tester);
      await tester.pumpAndSettle();
      expect(find.text('Update required'), findsOneWidget);
      expect(
        find.textContaining('Could not check for updates'),
        findsOneWidget,
      );
      expect(find.text('Home'), findsNothing);
      await tester.tap(find.text('Check again'));
      await tester.pumpAndSettle();
      expect(find.text('Update required'), findsOneWidget);
      await tester.tap(find.text('Check again'));
      await tester.pumpAndSettle();
      expect(find.text('Home'), findsOneWidget);
    },
  );

  for (final (platform, staging, expected) in [
    ('ios', false, 'https://apps.apple.com/app/id6827873998'),
    (
      'android',
      false,
      'https://play.google.com/store/apps/details?id=gg.fieldrush.app',
    ),
    ('ios', true, 'itms-beta://beta.itunes.apple.com/v1/app/6792591766'),
    ('android', true, null),
  ]) {
    testWidgets('trusted store and support for $platform staging=$staging', (
      tester,
    ) async {
      final opened = <Uri>[];
      await tester.pumpWidget(
        app(
          () async => {
            ...policy('mandatory', platform: platform),
            'store_url': 'https://other.example',
          },
          platform: platform,
          staging: staging,
          openLink: (url) async {
            opened.add(url);
            return false;
          },
        ),
      );
      await tester.pumpAndSettle();
      if (expected == null) {
        expect(find.text('Update now'), findsNothing);
        expect(find.text('Open TestFlight'), findsNothing);
        expect(find.textContaining('Android staging build'), findsOneWidget);
      } else {
        await tester.tap(find.text(staging ? 'Open TestFlight' : 'Update now'));
        await tester.pumpAndSettle();
        expect(opened.single.toString(), expected);
        expect(
          find.textContaining(staging ? 'manually' : 'search for Fieldrush'),
          findsOneWidget,
        );
      }
      await tester.tap(find.text('Contact support'));
      await tester.pumpAndSettle();
      expect(opened.last.toString(), 'https://www.fieldrush.gg/about');
      expect(find.textContaining('www.fieldrush.gg/about'), findsOneWidget);
      expect(find.text('Home'), findsNothing);
    });
  }

  testWidgets(
    'bank return defers until the server and checkout UI finish, then rechecks',
    (tester) async {
      var reads = 0;
      await tester.pumpWidget(
        app(() async {
          reads++;
          return policy(reads == 1 ? 'normal' : 'mandatory', revision: reads);
        }),
      );
      await tester.pumpAndSettle();
      final releaseSheet = CheckoutActivity.begin();
      addTearDown(releaseSheet);
      final capture = Completer<Map<String, dynamic>>();
      final service = PaymentService(functionInvoker: (_) => capture.future);
      final payment = service.pay(
        purpose: PaymentPurpose.soloBooking,
        payload: const {'role': 'GK', 'game_id': 'game'},
      );
      resume(tester);
      await tester.pumpAndSettle();
      expect(reads, 1);
      expect(find.text('Home'), findsOneWidget);
      releaseSheet();
      await tester.pumpAndSettle();
      expect(reads, 1);
      capture.complete({
        'intent_id': 'attempt-1',
        'status': 'FINALIZED',
        'resource_type': 'OPEN_QUEUE_BOOKING',
        'resource_id': 'booking-1',
        'payment_method': 'CARD',
      });
      await payment;
      await tester.pumpAndSettle();
      expect(reads, 2);
      expect(find.text('Update required'), findsOneWidget);
    },
  );

  testWidgets(
    'a policy response arriving during checkout is revalidated after it closes',
    (tester) async {
      final delayed = Completer<Object?>();
      var reads = 0;
      await tester.pumpWidget(
        app(() async {
          reads++;
          if (reads == 2) return delayed.future;
          return policy('normal', revision: reads);
        }),
      );
      await tester.pumpAndSettle();
      resume(tester);
      final done = CheckoutActivity.begin();
      addTearDown(done);
      delayed.complete(policy('mandatory', revision: 2));
      await tester.pumpAndSettle();
      expect(find.text('Home'), findsOneWidget);
      done();
      await tester.pumpAndSettle();
      expect(reads, 3);
      expect(find.text('Home'), findsOneWidget);
    },
  );
}
