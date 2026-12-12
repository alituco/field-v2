import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../markets/fieldrush_city.dart';
import '../markets/fieldrush_city_repository.dart';
import '../notifications/fieldrush_push.dart';
import '../ui/field_loading.dart';
import '../ui/fieldrush_toast.dart';
import 'fieldrush_auth_theme.dart';

enum _Phase {
  introduction,
  finding,
  denied,
  unavailable,
  choose,
  outside,
  detected,
}

/// Only region codes cross the platform channel. Location samples aren't saved
/// with the account and never go to the Fieldrush API.
class FieldrushSignupCityStep extends StatefulWidget {
  const FieldrushSignupCityStep({
    super.key,
    required this.progress,
    required this.onContinue,
    required this.busy,
    this.initialCityId,
    this.repository,
    this.error,
  });

  final Widget progress;
  final ValueChanged<FieldrushCity> onContinue;
  final bool busy;
  final String? initialCityId;
  final FieldrushCityRepository? repository;
  final String? error;

  @override
  State<FieldrushSignupCityStep> createState() => _SignupCityState();
}

class _SignupCityState extends State<FieldrushSignupCityStep> {
  static const _channel = MethodChannel('fieldrush/signup_location');
  _Phase phase = _Phase.introduction;
  List<FieldrushCity>? cities;
  String? selected;
  String? detected;
  bool failed = false;
  int _lookup = 0;

  @override
  void initState() {
    super.initState();
    selected = widget.initialCityId;
    if (selected != null) phase = _Phase.choose;
    unawaited(_listCities());
  }

  @override
  void dispose() {
    if (phase == _Phase.finding) unawaited(_cancel());
    super.dispose();
  }

  Future<void> _listCities() async {
    try {
      final catalog =
          await (widget.repository ?? SupabaseFieldrushCityRepository())
              .listCities()
              .timeout(const Duration(seconds: 12));
      final active = catalog.where((city) => city.active).toList();
      if (active.isEmpty) throw StateError('No available cities');
      active.sort(
        (a, b) => a.id == b.id
            ? 0
            : a.id == 'phoenix'
            ? -1
            : b.id == 'phoenix'
            ? 1
            : a.displayName.compareTo(b.displayName),
      );
      if (!mounted) return;
      setState(() {
        failed = false;
        cities = active;
        if (chosen == null) selected = null;
      });
    } catch (_) {
      if (mounted) setState(() => failed = true);
    }
  }

  Future<void> _cancel() async {
    try {
      await _channel.invokeMethod<void>('cancel');
    } on PlatformException {
      // A late completion is also ignored by the lookup generation below.
    } on MissingPluginException {
      // Manual selection is always available.
    }
  }

  Future<void> _find() async {
    final request = ++_lookup;
    setState(() => phase = _Phase.finding);
    String? result;
    try {
      // The native timeout starts after the player answers the OS prompt.
      result = await _channel.invokeMethod<String>('detectRegion');
    } on PlatformException {
      result = null;
    } on MissingPluginException {
      result = null;
    }
    if (!mounted || request != _lookup) return;
    setState(() {
      phase = switch (result) {
        'phoenix' || 'bahrain' => _Phase.detected,
        'outside' => _Phase.outside,
        'denied' => _Phase.denied,
        _ => _Phase.unavailable,
      };
      if (phase == _Phase.detected) {
        detected = selected = result;
      }
    });
  }

  Future<void> _settings() async {
    try {
      await _channel.invokeMethod<void>('openSettings');
      if (mounted) setState(() => phase = _Phase.introduction);
    } catch (_) {
      if (mounted) setState(() => phase = _Phase.unavailable);
    }
  }

  void _manual() {
    _lookup++;
    if (phase == _Phase.finding) unawaited(_cancel());
    setState(() => phase = _Phase.choose);
  }

  FieldrushCity? get chosen =>
      cities?.where((c) => c.id == selected).firstOrNull;

  @override
  Widget build(BuildContext context) {
    final detectedCity = cities?.where((c) => c.id == detected).firstOrNull;
    final (title, subtitle) = switch (phase) {
      _Phase.introduction => (
        'Find games\nnear you',
        'Turn on location and we’ll set your city for you.',
      ),
      _Phase.finding => ('Finding\nyour city…', 'This only takes a moment.'),
      _Phase.outside => (
        'We’re not\nnear you yet',
        'Pick the city you’ll play in.',
      ),
      _Phase.denied => (
        'Location\nis off',
        'No problem. Pick your city instead. You can turn location on later in Settings.',
      ),
      _Phase.unavailable => (
        'Couldn’t\nfind you',
        'Check your connection and try again, or pick your city.',
      ),
      _Phase.detected when detectedCity != null => (
        'Playing in\n${chosen?.displayName ?? detectedCity.displayName}',
        'We found you in ${detected == 'phoenix' ? 'Arizona' : 'Bahrain'}.',
      ),
      _ => (
        'Pick your\ncity',
        'You’ll see games in this city. You can change it later in Settings.',
      ),
    };
    final picking =
        phase == _Phase.choose ||
        phase == _Phase.outside ||
        phase == _Phase.detected;
    final finding = phase == _Phase.finding;
    final denied = phase == _Phase.denied;
    final retry = phase == _Phase.unavailable;
    final choice = chosen;
    return _SignupLayout(
      progress: widget.progress,
      icon: denied ? Icons.location_off_outlined : Icons.location_on_outlined,
      title: title,
      subtitle: subtitle,
      content: [
        if (phase == _Phase.introduction) ...[
          const Divider(thickness: 2.5, color: FieldrushAuthTheme.ink),
          _benefit(
            'Games near you',
            'We set your city so you only see games in your region.',
          ),
          const Divider(color: FieldrushAuthTheme.border),
          _benefit(
            'Only roughly where you are',
            'Approximate location, and only while you’re using the app.',
          ),
        ],
        if (picking) ...[
          const Divider(thickness: 2.5, color: FieldrushAuthTheme.ink),
          if (failed) ...[
            const Text(
              'We couldn’t load the cities. Check your connection and try again.',
            ),
            TextButton(
              onPressed: () {
                setState(() => failed = false);
                unawaited(_listCities());
              },
              child: const Text('Retry'),
            ),
          ] else if (cities == null)
            const FieldLoadingContent(
              label: 'Loading cities',
              rows: 2,
              compact: true,
            )
          else ...[
            for (final city in cities!) ...[
              Semantics(
                selected: selected == city.id,
                button: true,
                child: InkWell(
                  key: Key('fieldrush-city-${city.id}'),
                  onTap: widget.busy
                      ? null
                      : () => setState(() => selected = city.id),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 14),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            city.id == 'phoenix'
                                ? 'Phoenix, Arizona'
                                : city.displayName,
                            style: TextStyle(
                              fontFamily: 'Outfit',
                              fontSize: 18,
                              fontWeight: FontWeight.w700,
                              color: selected == city.id
                                  ? FieldrushAuthTheme.forest
                                  : FieldrushAuthTheme.ink,
                            ),
                          ),
                        ),
                        Icon(
                          selected == city.id
                              ? Icons.check_circle
                              : Icons.radio_button_off,
                          color: selected == city.id
                              ? FieldrushAuthTheme.forest
                              : FieldrushAuthTheme.border,
                        ),
                      ],
                    ),
                  ),
                ),
              ),
              const Divider(height: 1, color: FieldrushAuthTheme.border),
            ],
            if (phase != _Phase.detected)
              const Padding(
                padding: EdgeInsets.only(top: 14),
                child: Text('More cities soon.', style: _caption),
              ),
          ],
          if (widget.error != null)
            Padding(
              padding: const EdgeInsets.only(top: 16),
              child: Semantics(
                liveRegion: true,
                child: Text(
                  widget.error!,
                  style: const TextStyle(color: FieldrushAuthTheme.danger),
                ),
              ),
            ),
        ],
      ],
      actions: [
        if (picking)
          FilledButton(
            key: const Key('fieldrush-continue'),
            onPressed: choice == null || widget.busy
                ? null
                : () => widget.onContinue(choice),
            child: Text(widget.busy ? 'Please wait…' : 'Continue'),
          )
        else ...[
          FilledButton(
            key: Key(
              denied ? 'fieldrush-city-manual' : 'fieldrush-city-detect',
            ),
            onPressed: finding
                ? null
                : denied
                ? _manual
                : _find,
            child: finding
                ? const Wrap(
                    crossAxisAlignment: WrapCrossAlignment.center,
                    spacing: 10,
                    children: [
                      SizedBox.square(
                        dimension: 14,
                        child: FieldLoadingIndicator(
                          label: 'Finding your city',
                        ),
                      ),
                      Text('Finding your city…'),
                    ],
                  )
                : Text(
                    denied
                        ? 'Choose my city'
                        : retry
                        ? 'Try again'
                        : 'Turn on location',
                  ),
          ),
          TextButton(
            key: Key(
              denied ? 'fieldrush-city-settings' : 'fieldrush-city-manual',
            ),
            onPressed: denied ? _settings : _manual,
            child: Text(
              denied
                  ? 'Open Settings'
                  : retry
                  ? 'Choose my city'
                  : 'Choose my city instead',
            ),
          ),
        ],
      ],
    );
  }

  Widget _benefit(String title, String detail) => Padding(
    padding: const EdgeInsets.symmetric(vertical: 10),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          title,
          style: const TextStyle(
            fontFamily: 'Outfit',
            fontSize: 17,
            fontWeight: FontWeight.w800,
          ),
        ),
        const SizedBox(height: 4),
        Text(detail, style: _caption),
      ],
    ),
  );
}

const _caption = TextStyle(
  color: FieldrushAuthTheme.muted,
  fontWeight: FontWeight.w600,
  fontSize: 12,
  height: 1.45,
);

class FieldrushSignupNotifications extends StatefulWidget {
  const FieldrushSignupNotifications({
    super.key,
    required this.cityId,
    required this.answer,
    required this.onDone,
  });

  final String cityId;
  final Future<bool> Function(bool allow, Set<SignupAlert> extras) answer;
  final VoidCallback onDone;

  @override
  State<FieldrushSignupNotifications> createState() =>
      _SignupNotificationsState();
}

class _SignupNotificationsState extends State<FieldrushSignupNotifications> {
  bool busy = false;
  final _extras = <SignupAlert>{};

  Future<void> _respond(bool allow) async {
    if (busy) return;
    setState(() => busy = true);
    try {
      final saved = await widget.answer(
        allow,
        allow ? Set.unmodifiable(_extras) : const {},
      );
      if (mounted && allow && !saved) {
        showFieldrushToast(
          context,
          'Check your notification choices in You → Notifications.',
          duration: const Duration(seconds: 5),
        );
      }
    } finally {
      if (mounted) widget.onDone();
    }
  }

  @override
  Widget build(BuildContext context) {
    final city = widget.cityId == 'bahrain' ? 'Bahrain' : 'Phoenix';
    final examples = [
      ('Check in by 8:15 PM', 'Your game starts at 8:30 PM on Pitch 2.', 'now'),
      ('You’re on White', 'Teams are set for tonight’s game.', '5:30 PM'),
      (
        'You’re #12 in $city',
        'You moved up 4 places in the Outfield rankings.',
        'Mon',
      ),
    ];
    final options = [
      (SignupAlert.openSpots, 'Open spots', 'When a spot opens up in $city.'),
      (
        SignupAlert.replaysReady,
        'Replays',
        'When your game is ready to watch.',
      ),
      (
        SignupAlert.newsAndOffers,
        'News & offers',
        'Fieldrush announcements and promotions.',
      ),
    ];
    return Theme(
      data: FieldrushAuthTheme.theme(context),
      child: Scaffold(
        body: PopScope(
          canPop: false,
          onPopInvokedWithResult: (didPop, result) {
            if (!didPop) unawaited(_respond(false));
          },
          child: _SignupLayout(
            icon: Icons.notifications_none_rounded,
            title: 'Don’t miss\na spot',
            subtitle:
                'Get reminders, team assignments, cancellation notices, party invites and rank updates.',
            content: [
              for (final example in examples)
                Container(
                  margin: const EdgeInsets.only(bottom: 8),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 12,
                    vertical: 10,
                  ),
                  decoration: BoxDecoration(
                    color: Colors.white,
                    border: Border.all(color: FieldrushAuthTheme.border),
                    borderRadius: BorderRadius.circular(16),
                  ),
                  child: Row(
                    children: [
                      const Icon(
                        Icons.sports_soccer,
                        color: FieldrushAuthTheme.forest,
                        size: 26,
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Expanded(
                                  child: Text(
                                    example.$1,
                                    style: const TextStyle(
                                      fontWeight: FontWeight.w800,
                                      fontSize: 13,
                                    ),
                                  ),
                                ),
                                Text(
                                  example.$3,
                                  style: _caption.copyWith(fontSize: 10),
                                ),
                              ],
                            ),
                            Text(example.$2, style: _caption),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              const SizedBox(height: 10),
              const Text(
                'Optional alerts',
                style: TextStyle(
                  fontFamily: 'Outfit',
                  fontWeight: FontWeight.w800,
                  fontSize: 17,
                ),
              ),
              const SizedBox(height: 8),
              Material(
                color: Colors.white,
                clipBehavior: Clip.antiAlias,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(16),
                  side: const BorderSide(color: FieldrushAuthTheme.border),
                ),
                child: Column(
                  children: [
                    for (final (alert, title, detail) in options) ...[
                      if (alert != options.first.$1)
                        const Divider(
                          height: 1,
                          color: FieldrushAuthTheme.border,
                        ),
                      SwitchListTile.adaptive(
                        key: Key('fieldrush-signup-${alert.name}'),
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 12,
                        ),
                        title: Text(
                          title,
                          style: const TextStyle(
                            fontWeight: FontWeight.w800,
                            fontSize: 14,
                          ),
                        ),
                        subtitle: Text(detail, style: _caption),
                        value: _extras.contains(alert),
                        onChanged: busy
                            ? null
                            : (value) => setState(() {
                                if (value) {
                                  _extras.add(alert);
                                } else {
                                  _extras.remove(alert);
                                }
                              }),
                      ),
                    ],
                  ],
                ),
              ),
            ],
            actions: [
              FilledButton(
                key: const Key('fieldrush-notifications-allow'),
                onPressed: busy ? null : () => _respond(true),
                child: Text(busy ? 'Please wait…' : 'Turn on notifications'),
              ),
              TextButton(
                key: const Key('fieldrush-notifications-later'),
                onPressed: busy ? null : () => _respond(false),
                child: const Text('Not now'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SignupLayout extends StatelessWidget {
  const _SignupLayout({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.content,
    required this.actions,
    this.progress,
  });
  final Widget? progress;
  final IconData icon;
  final String title, subtitle;
  final List<Widget> content, actions;

  @override
  Widget build(BuildContext context) => SafeArea(
    child: LayoutBuilder(
      builder: (context, constraints) => Stack(
        children: [
          Positioned(
            right: -38,
            top: 70,
            child: ExcludeSemantics(
              child: Icon(icon, size: 255, color: FieldrushAuthTheme.watermark),
            ),
          ),
          Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 520),
              child: SingleChildScrollView(
                child: ConstrainedBox(
                  constraints: BoxConstraints(minHeight: constraints.maxHeight),
                  child: Padding(
                    padding: const EdgeInsets.fromLTRB(20, 12, 20, 22),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            if (progress != null) progress!,
                            const SizedBox(height: 40),
                            Text(
                              title,
                              style: const TextStyle(
                                fontFamily: 'Outfit',
                                fontSize: 44,
                                height: 0.98,
                                letterSpacing: -1.76,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                            const SizedBox(height: 12),
                            Text(
                              subtitle,
                              style: _caption.copyWith(fontSize: 13),
                            ),
                            const SizedBox(height: 20),
                            ...content,
                            const SizedBox(height: 18),
                          ],
                        ),
                        Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: actions,
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    ),
  );
}
