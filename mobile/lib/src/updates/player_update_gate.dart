import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:url_launcher/url_launcher.dart';

import '../auth/fieldrush_auth_theme.dart';
import '../config/app_config.dart';
import '../payments/checkout_activity.dart';
import '../ui/field_loading.dart';
import 'player_update_policy.dart';

/// Covers the full navigator, including a resumed screen or incoming deep link.
/// A missing build identity (such as a local run) must never lock someone out.
Widget withPlayerUpdates({
  required AppEnvironment? environment,
  required Widget child,
}) {
  if (kIsWeb ||
      (environment != AppEnvironment.production &&
          environment != AppEnvironment.staging)) {
    return child;
  }
  final platform = switch (defaultTargetPlatform) {
    TargetPlatform.iOS => 'ios',
    TargetPlatform.android => 'android',
    _ => null,
  };
  final installed = PlayerVersion.installed(
    const String.fromEnvironment('APP_RELEASE_VERSION'),
  );
  if (platform == null || installed == null) return child;
  return PlayerUpdateGate(
    platform: platform,
    staging: environment == AppEnvironment.staging,
    installed: installed,
    readPolicy: () => Supabase.instance.client.rpc(
      'get_player_update_policy',
      params: {'p_platform': platform},
    ),
    child: child,
  );
}

class PlayerUpdateGate extends StatefulWidget {
  const PlayerUpdateGate({
    super.key,
    required this.platform,
    required this.staging,
    required this.installed,
    required this.readPolicy,
    this.openLink = _launch,
    required this.child,
  });

  final String platform;
  final bool staging;
  final PlayerVersion installed;
  final Future<Object?> Function() readPolicy;
  final Future<bool> Function(Uri) openLink;
  final Widget child;

  static Future<bool> _launch(Uri url) =>
      launchUrl(url, mode: LaunchMode.externalApplication);

  /// Keep the policy observer above MaterialApp so it can intercept Back.
  /// Paint the prompt inside its builder for locale, theme and safe areas.
  static Widget cover(BuildContext context, Widget child) {
    final layer = context.dependOnInheritedWidgetOfExactType<_UpdateLayer>();
    if (layer == null) return child;
    final blocked = layer.notice != null;
    return Stack(
      fit: StackFit.expand,
      children: [
        if (layer.started)
          ExcludeFocus(
            excluding: blocked,
            child: Offstage(offstage: blocked, child: child),
          ),
        if (layer.notice case final notice?) notice,
      ],
    );
  }

  @override
  State<PlayerUpdateGate> createState() => _PlayerUpdateGateState();
}

class _UpdateLayer extends InheritedWidget {
  const _UpdateLayer({
    required this.started,
    required this.notice,
    required super.child,
  });

  final bool started;
  final Widget? notice;

  @override
  bool updateShouldNotify(_UpdateLayer oldWidget) =>
      started != oldWidget.started || notice != oldWidget.notice;
}

class _PlayerUpdateGateState extends State<PlayerUpdateGate>
    with WidgetsBindingObserver {
  int _request = 0;
  int _revision = 0;
  int? _later;
  PlayerUpdatePolicy? _prompt;
  bool _checking = false;
  bool _checkFailed = false;
  bool _started = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(_check());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(_check());
  }

  @override
  Future<bool> didPopRoute() async => _prompt != null;

  @override
  Future<bool> didPushRouteInformation(
    RouteInformation routeInformation,
  ) async => _prompt?.mandatory == true;

  Future<void> _check() async {
    final request = ++_request;
    if (_prompt != null) {
      setState(() {
        _checking = true;
        _checkFailed = false;
      });
    }
    // A bank redirect can return while the native sheet or a booking
    // confirmation is still active. Read fresh policy after the checkout.
    while (_prompt == null) {
      final idle = CheckoutActivity.untilIdle;
      if (idle == null) break;
      await idle;
      if (!mounted || request != _request) return;
    }

    PlayerUpdatePolicy? policy;
    try {
      policy = PlayerUpdatePolicy.parse(
        await widget.readPolicy().timeout(const Duration(seconds: 3)),
        widget.platform,
      );
    } catch (_) {
      // A cold start may proceed during an outage. Never dismiss a confirmed
      // mandatory notice just because a store return or retry failed.
    }
    if (!mounted || request != _request) return;
    if (_prompt == null && CheckoutActivity.untilIdle != null) return _check();
    setState(() {
      _checking = false;
      if (policy == null || policy.revision < _revision) {
        _checkFailed = _prompt?.mandatory == true;
        if (_prompt == null) _started = true;
        return;
      }
      _revision = policy.revision;
      final show =
          policy.appliesTo(widget.installed) &&
          (policy.mandatory || _later != policy.revision);
      if (show && _prompt == null) {
        FocusManager.instance.primaryFocus?.unfocus();
      }
      _prompt = show ? policy : null;
      if (!show) _started = true;
    });
  }

  @override
  Widget build(BuildContext context) {
    final prompt = _prompt;
    Widget? notice;
    if (prompt != null) {
      notice = _UpdateNotice(
        key: ValueKey(prompt.revision),
        staging: widget.staging,
        platform: widget.platform,
        openLink: widget.openLink,
        retry: _checking ? null : _check,
        checkFailed: _checkFailed,
        later: prompt.mandatory
            ? null
            : () => setState(() {
                _later = prompt.revision;
                _prompt = null;
                _started = true;
              }),
      );
    } else if (!_started) {
      notice = const ColoredBox(
        color: FieldrushAuthTheme.cream,
        child: Center(
          child: FieldLoadingIndicator(color: FieldrushAuthTheme.forest),
        ),
      );
    }
    return _UpdateLayer(started: _started, notice: notice, child: widget.child);
  }
}

class _UpdateNotice extends StatefulWidget {
  const _UpdateNotice({
    super.key,
    required this.platform,
    required this.staging,
    required this.openLink,
    required this.later,
    required this.retry,
    required this.checkFailed,
  });

  final String platform;
  final bool staging;
  final Future<bool> Function(Uri) openLink;
  final VoidCallback? later;
  final VoidCallback? retry;
  final bool checkFailed;

  @override
  State<_UpdateNotice> createState() => _UpdateNoticeState();
}

class _UpdateNoticeState extends State<_UpdateNotice> {
  String? _error;
  bool _opening = false;

  // Only local constants can open external destinations. Staging builds must
  // never direct testers to the production app.
  Uri? get _store => switch ((widget.staging, widget.platform)) {
    (false, 'ios') => Uri.https('apps.apple.com', '/app/id6827873998'),
    (false, 'android') => Uri.https('play.google.com', '/store/apps/details', {
      'id': 'gg.fieldrush.app',
    }),
    (true, 'ios') => Uri.parse(
      'itms-beta://beta.itunes.apple.com/v1/app/6792591766',
    ),
    _ => null,
  };

  Future<void> _open(Uri url, String fallback) async {
    if (_opening) return;
    setState(() {
      _opening = true;
      _error = null;
    });
    var opened = false;
    try {
      opened = await widget.openLink(url).timeout(const Duration(seconds: 8));
    } catch (_) {
      // Keep retry and support available when the native launcher is absent.
    }
    if (!mounted) return;
    setState(() {
      _opening = false;
      if (!opened) _error = fallback;
    });
  }

  @override
  Widget build(BuildContext context) {
    final mandatory = widget.later == null;
    final store = _store;
    final description = widget.staging
        ? store == null
              ? 'Ask the Fieldrush team for the latest Android staging build.'
              : 'Open TestFlight and update Field Staging.'
        : mandatory
        ? 'Install the latest version to keep using Fieldrush.'
        : 'Get the latest improvements or keep playing and update later.';
    return Theme(
      data: FieldrushAuthTheme.theme(context),
      child: Material(
        color: FieldrushAuthTheme.cream,
        child: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.all(28),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 380),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const Icon(
                      Icons.system_update_rounded,
                      size: 42,
                      color: FieldrushAuthTheme.forest,
                    ),
                    const SizedBox(height: 24),
                    Semantics(
                      header: true,
                      child: Text(
                        mandatory ? 'Update required' : 'Update available',
                        textAlign: TextAlign.center,
                        style: const TextStyle(
                          fontFamily: 'Outfit',
                          fontWeight: FontWeight.w800,
                          fontSize: 30,
                        ),
                      ),
                    ),
                    const SizedBox(height: 10),
                    Text(
                      description,
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                        height: 1.5,
                        fontWeight: FontWeight.w600,
                        color: FieldrushAuthTheme.muted,
                      ),
                    ),
                    const SizedBox(height: 24),
                    if (store != null)
                      FilledButton(
                        onPressed: _opening
                            ? null
                            : () => _open(
                                store,
                                widget.staging
                                    ? 'Open TestFlight manually to update Field Staging.'
                                    : 'Open ${widget.platform == 'ios' ? 'the App Store' : 'Google Play'} and search for Fieldrush.',
                              ),
                        child: Text(
                          widget.staging ? 'Open TestFlight' : 'Update now',
                        ),
                      ),
                    if (_error != null || widget.checkFailed)
                      Semantics(
                        liveRegion: true,
                        child: Padding(
                          padding: const EdgeInsets.only(top: 16),
                          child: Text(
                            _error ??
                                'Could not check for updates. Check your connection and try again.',
                            textAlign: TextAlign.center,
                            style: const TextStyle(
                              color: FieldrushAuthTheme.danger,
                            ),
                          ),
                        ),
                      ),
                    if (mandatory)
                      TextButton(
                        onPressed: widget.retry,
                        child: Text(
                          widget.retry == null ? 'Checking…' : 'Check again',
                        ),
                      )
                    else
                      TextButton(
                        onPressed: widget.later,
                        child: const Text('Later'),
                      ),
                    if (mandatory || store == null)
                      TextButton(
                        onPressed: _opening
                            ? null
                            : () => _open(
                                Uri.https('www.fieldrush.gg', '/about'),
                                'Visit www.fieldrush.gg/about to contact support.',
                              ),
                        child: const Text('Contact support'),
                      ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
