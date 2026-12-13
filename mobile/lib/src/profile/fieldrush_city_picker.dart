import 'package:flutter/material.dart';
import 'package:supabase_flutter/supabase_flutter.dart' show PostgrestException;
import '../auth/fieldrush_auth_theme.dart';
import '../open_queue/fieldrush_game_detail_screen.dart';
import '../open_queue/open_queue_repository.dart';
import 'fieldrush_payment_history_screen.dart';
import '../core/user_facing_error.dart';
import '../markets/fieldrush_city.dart';
import '../markets/fieldrush_city_repository.dart';
import '../ui/field_loading.dart';
import '../ui/fieldrush_modal.dart';

class FieldrushCityPicker extends StatefulWidget {
  const FieldrushCityPicker({
    super.key,
    required this.repository,
    this.currentCityId,
  });
  final FieldrushCityRepository repository;
  final String? currentCityId;
  @override
  State<FieldrushCityPicker> createState() => _FieldrushCityPickerState();
}

class _FieldrushCityPickerState extends State<FieldrushCityPicker> {
  late Future<List<FieldrushCity>> _future = _load();
  FieldrushCity? _selection;
  CityChangeLock? _lock;

  Future<List<FieldrushCity>> _load() async {
    final repo = widget.repository;
    if (repo is CityChangeGuard) {
      _lock = await (repo as CityChangeGuard).loadChangeLock();
      if (_lock != null) return const [];
    }
    return repo.listCities();
  }

  Widget _blocked(BuildContext context, CityChangeLock lock) {
    final payment = lock.payment;
    return FieldrushModal(
      title: payment
          ? 'Wait for your payment to finish'
          : 'Finish your game first',
      description: payment
          ? 'You can change city once your payment is resolved.'
          : 'You can change city after this game is played, or if you leave it.',
      actions: [
        if (payment || lock.gameId != null)
          FilledButton(
            onPressed: () {
              final navigator = Navigator.of(context);
              navigator.pop();
              navigator.push(
                MaterialPageRoute<void>(
                  builder: (_) => payment
                      ? const FieldrushPaymentHistoryScreen()
                      : FieldrushGameDetailScreen(
                          repository: SupabaseOpenQueueRepository(),
                          gameId: lock.gameId!,
                        ),
                ),
              );
            },
            child: Text(payment ? 'View payments' : 'View booking'),
          ),
        OutlinedButton(
          onPressed: () => Navigator.pop(context),
          child: const Text('Close'),
        ),
      ],
    );
  }

  String? _saving;
  String? _error;

  Future<void> _choose(FieldrushCity city) async {
    if (_saving != null) return;
    setState(() {
      _saving = city.id;
      _error = null;
    });
    try {
      final result = await widget.repository.setPreferredCity(city.id);
      if (mounted) Navigator.of(context).pop(result);
    } catch (error) {
      if (mounted) {
        if (error is PostgrestException &&
            (error.code == 'FR002' || error.code == 'FR003')) {
          setState(() {
            _lock = CityChangeLock(payment: error.code == 'FR003');
            _future = _load();
          });
          return;
        }
        setState(
          () => _error = userFacingError(
            error,
            fallback: 'Could not change city. Try again.',
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _saving = null);
    }
  }

  @override
  Widget build(BuildContext context) => FutureBuilder<List<FieldrushCity>>(
    future: _future,
    builder: (context, snapshot) {
      if (_lock case final lock?) return _blocked(context, lock);
      final cities = snapshot.data?.where((city) => city.active).toList() ?? [];
      final phoenix = cities.indexWhere((city) => city.id == 'phoenix');
      if (phoenix > 0) cities.insert(0, cities.removeAt(phoenix));
      final current = cities
          .where((city) => city.id == widget.currentCityId)
          .firstOrNull;
      // With two cities the sheet offers the only other destination. Only
      // pressing Switch commits the change.
      final selected =
          _selection ??
          (cities.length == 2 && current != null
              ? cities.firstWhere((city) => city.id != current.id)
              : current);
      final canSwitch = selected != null && selected.id != widget.currentCityId;
      return PopScope(
        canPop: _saving == null,
        child: DecoratedBox(
          decoration: const BoxDecoration(
            borderRadius: BorderRadius.vertical(top: Radius.circular(28)),
            boxShadow: [
              BoxShadow(
                color: Color(0x80172415),
                offset: Offset(0, -20),
                blurRadius: 44,
                spreadRadius: -20,
              ),
            ],
          ),
          child: FieldrushModal(
            title: 'Change city',
            compactHeader: true,
            description:
                'You’ll see games in your new city. Your skill rating and global rank stay the same.',
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (snapshot.hasError)
                  TextButton(
                    onPressed: () {
                      final next = _load();
                      setState(() {
                        _future = next;
                      });
                    },
                    child: const Text('Could not load cities. Try again'),
                  )
                else if (!snapshot.hasData)
                  const FieldLoadingContent(label: 'Loading cities', rows: 2)
                else if (cities.isEmpty)
                  const Text('No cities are available yet.')
                else
                  _cityList(cities, selected),
                if (_error != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 12),
                    child: Semantics(
                      liveRegion: true,
                      child: Text(
                        _error!,
                        style: const TextStyle(
                          color: FieldrushAuthTheme.danger,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
            actions: [
              if (cities.isNotEmpty)
                FilledButton(
                  key: const ValueKey('city-confirm'),
                  style: FilledButton.styleFrom(
                    textStyle: FieldrushModal.bodyStyle.copyWith(
                      fontSize: 13.5,
                      height: 1,
                      fontWeight: FontWeight.w800,
                    ),
                  ),
                  onPressed: _saving == null && canSwitch
                      ? () => _choose(selected)
                      : null,
                  child: Text(
                    _saving != null
                        ? 'Saving…'
                        : canSwitch
                        ? 'Switch to ${selected.displayName}'
                        : 'Choose a different city',
                  ),
                ),
              OutlinedButton(
                key: const ValueKey('city-picker-close'),
                style: OutlinedButton.styleFrom(
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  textStyle: FieldrushModal.bodyStyle.copyWith(
                    fontSize: 12.5,
                    height: 1,
                    fontWeight: FontWeight.w800,
                  ),
                ),
                onPressed: _saving == null
                    ? () => Navigator.pop(context)
                    : null,
                child: Text(
                  current == null ? 'Cancel' : 'Keep ${current.displayName}',
                ),
              ),
            ],
          ),
        ),
      );
    },
  );

  Widget _cityList(List<FieldrushCity> cities, FieldrushCity? selected) =>
      Material(
        color: Colors.white,
        shape: RoundedRectangleBorder(
          side: const BorderSide(color: FieldrushAuthTheme.border),
          borderRadius: BorderRadius.circular(16),
        ),
        clipBehavior: Clip.antiAlias,
        child: Padding(
          padding: const EdgeInsets.all(1),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              for (final city in cities) ...[
                if (city != cities.first)
                  const Divider(
                    height: 1,
                    thickness: 1,
                    color: Color(0xFFF0ECE0),
                  ),
                _option(city, selected?.id == city.id),
              ],
            ],
          ),
        ),
      );

  Widget _option(FieldrushCity city, bool selected) => Semantics(
    selected: selected,
    button: true,
    inMutuallyExclusiveGroup: true,
    child: InkWell(
      key: ValueKey('city-option-${city.id}'),
      onTap: _saving != null
          ? null
          : () => setState(() {
              _selection = city;
              _error = null;
            }),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 15),
        child: Row(
          children: [
            Expanded(
              child: Text(
                city.id == 'phoenix' ? 'Phoenix, Arizona' : city.label,
                style: const TextStyle(
                  fontFamily: 'Outfit',
                  fontWeight: FontWeight.w700,
                  fontSize: 17,
                  height: 1.15,
                  letterSpacing: -.17,
                  color: FieldrushAuthTheme.ink,
                ),
              ),
            ),
            const SizedBox(width: 12),
            Container(
              width: 24,
              height: 24,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: selected ? FieldrushAuthTheme.forest : null,
                border: selected
                    ? null
                    : Border.all(color: const Color(0xFFCFC8B4), width: 2),
              ),
              child: selected
                  ? const Icon(
                      Icons.check_rounded,
                      size: 14,
                      color: Colors.white,
                    )
                  : null,
            ),
          ],
        ),
      ),
    ),
  );
}
