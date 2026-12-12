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
      return FieldrushModal(
        title: 'Change city',
        description:
            'Your game list will change. Your skill rating and global rank stay the same. Your local rank follows where you play most this season.',
        headerAction: IconButton(
          key: const ValueKey('city-picker-close'),
          onPressed: _saving == null ? () => Navigator.pop(context) : null,
          icon: const Icon(Icons.close),
          tooltip: 'Close',
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Builder(
              builder: (context) {
                if (snapshot.hasError) {
                  return TextButton(
                    onPressed: () {
                      final next = _load();
                      setState(() {
                        _future = next;
                      });
                    },
                    child: const Text('Could not load cities. Try again'),
                  );
                }
                if (!snapshot.hasData) {
                  return const FieldLoadingContent(
                    label: 'Loading cities',
                    rows: 2,
                  );
                }
                final cities = snapshot.data!.where((c) => c.active).toList();
                if (cities.isEmpty) {
                  return const Text('No cities are available yet.');
                }
                final current = cities
                    .where((item) => item.id == widget.currentCityId)
                    .firstOrNull;
                final selected = _selection;
                return Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    for (final city in cities)
                      ListTile(
                        key: ValueKey('city-option-${city.id}'),
                        contentPadding: EdgeInsets.zero,
                        title: Text(
                          city.label,
                          style: const TextStyle(
                            fontFamily: 'PlusJakartaSans',
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                        trailing: Icon(
                          city.id == (selected?.id ?? widget.currentCityId)
                              ? Icons.radio_button_checked
                              : Icons.radio_button_off,
                          color: FieldrushAuthTheme.forest,
                        ),
                        onTap: _saving != null
                            ? null
                            : () => setState(() {
                                _selection = city;
                                _error = null;
                              }),
                      ),
                    const SizedBox(height: 12),
                    FilledButton(
                      key: const ValueKey('city-confirm'),
                      onPressed:
                          _saving != null ||
                              selected == null ||
                              selected.id == widget.currentCityId
                          ? null
                          : () => _choose(selected),
                      child: Text(
                        _saving != null
                            ? 'Saving…'
                            : selected == null ||
                                  selected.id == widget.currentCityId
                            ? 'Choose a different city'
                            : 'Switch to ${selected.displayName}',
                      ),
                    ),
                    const SizedBox(height: 8),
                    OutlinedButton(
                      onPressed: _saving == null
                          ? () => Navigator.pop(context)
                          : null,
                      child: Text(
                        current == null
                            ? 'Cancel'
                            : 'Keep ${current.displayName}',
                      ),
                    ),
                  ],
                );
              },
            ),
            if (_error != null)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Text(
                  _error!,
                  style: const TextStyle(color: FieldrushAuthTheme.danger),
                ),
              ),
          ],
        ),
      );
    },
  );
}
