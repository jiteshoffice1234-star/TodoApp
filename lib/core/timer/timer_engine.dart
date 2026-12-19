// Smart Productivity Timer — unified engine (Flutter Phase 3).
// Faithful Dart port of docs/app/timer-engine.js (web Phase 1): one wall-clock
// state machine, timestamp-derived progress, injected storage and clock.
// Spec: docs/timer-domain.md. No Flutter imports: this file runs on the plain
// Dart VM so the port can be differential-tested against the JS original.
import 'dart:convert';
import 'dart:math' as math;

const String kTimerStorageKey = 'todoapp-timer-v1';
const int kTimerSchemaVersion = 1;
const int kAbsenceMs = 2 * 60 * 60 * 1000; // 2h unattended -> reconcile + prompt
const int kSessionBudgetBytes = 512 * 1024;
const int kTrimKeepMs = 90 * 24 * 60 * 60 * 1000; // newest 90 days never trimmed
const int kMaxChain = 48;

const Map<String, dynamic> kDefaultConfig = {
  'focusMinutes': 50,
  'shortBreakMinutes': 10,
  'longBreakMinutes': 15,
  'longBreakEvery': 4,
  'dailyTargetMinutes': 720, // 12h initial default, user-configurable
  'autoCycle': true,
};

const Map<String, String> kDefaultShortcuts = {
  'startPause': 'Space',
  'reset': 'r',
  'skip': 's',
  'finish': 'f',
  'plus': '+',
  'minus': '-',
  'newEntry': 'n',
  'escape': 'Escape',
};

const List<Map<String, dynamic>> kDefaultPresets = [
  {'id': 'preset_classic', 'name': 'Classic 25/5', 'focusMinutes': 25, 'breakMinutes': 5},
  {'id': 'preset_deep', 'name': 'Deep Work 50/10', 'focusMinutes': 50, 'breakMinutes': 10},
  {'id': 'preset_sprint', 'name': 'Sprint 15/5', 'focusMinutes': 15, 'breakMinutes': 5},
];

String _uid(String prefix) {
  final ms = DateTime.now().millisecondsSinceEpoch.toRadixString(36);
  final rnd = math.Random().nextInt(1000000000).toRadixString(36);
  return '${prefix}_${ms}_$rnd';
}

int _intOr(dynamic v, int lo, int hi, int fallback) {
  int n;
  if (v is int) {
    n = v;
  } else if (v is num) {
    n = v.toInt();
  } else if (v is String) {
    n = int.tryParse(v) ?? fallback;
  } else {
    n = fallback;
  }
  if (n < lo) n = lo;
  if (n > hi) n = hi;
  return n;
}

int _dayStartMs(int t) {
  final d = DateTime.fromMillisecondsSinceEpoch(t);
  return DateTime(d.year, d.month, d.day).millisecondsSinceEpoch;
}

String _dayKeyOf(int t) {
  final d = DateTime.fromMillisecondsSinceEpoch(t);
  return '${d.year}-${d.month}-${d.day}';
}

/// Storage adapter the host injects (SharedPreferences-backed in the app,
/// in-memory in tests). Values are the engine's own state map.
abstract class TimerStorage {
  dynamic get(String key);
  void set(String key, Map<String, dynamic> value);
}

class InMemoryTimerStorage implements TimerStorage {
  final Map<String, Map<String, dynamic>> _m = {};
  @override
  dynamic get(String key) => _m[key];
  @override
  void set(String key, Map<String, dynamic> value) => _m[key] = jsonDecode(jsonEncode(value)) as Map<String, dynamic>;
}

class TimerEngine {
  final TimerStorage storage;
  final int Function() nowFn;
  final void Function(Map<String, dynamic> state) onChange;
  Map<String, dynamic>? _data;
  bool _notifying = false;

  TimerEngine({required this.storage, int Function()? now, void Function(Map<String, dynamic>)? change})
      : nowFn = now ?? (() => DateTime.now().millisecondsSinceEpoch),
        onChange = change ?? ((_) {});

  // ---------- change notification ----------
  void _notify() {
    if (_notifying) return; // never re-enter from an onChange that mutates
    _notifying = true;
    try {
      onChange(getState());
    } catch (_) {}
    _notifying = false;
  }

  // ---------- persistence ----------
  void _save() {
    _trimSessions();
    try {
      storage.set(kTimerStorageKey, Map<String, dynamic>.from(_data!));
    } catch (_) {/* keep running in memory */}
  }

  void _trimSessions() {
    final cutoff = nowFn() - kTrimKeepMs;
    final kept = <Map<String, dynamic>>[];
    var dropped = 0;
    for (final s in _sessions) {
      if ((s['startedAt'] as int) >= cutoff || kept.length < 200) {
        kept.add(s);
      } else {
        dropped++;
      }
    }
    _data!['sessions'] = kept;
    if (dropped > 0) return;
    // Still over budget? Drop oldest beyond the 90-day window until it fits.
    try {
      while (jsonEncode(_data).length > kSessionBudgetBytes && _sessions.length > 200) {
        _sessions.removeAt(0);
      }
    } catch (_) {}
  }

  List<Map<String, dynamic>> get _sessions => (_data!['sessions'] as List).cast<Map<String, dynamic>>();

  Map<String, dynamic> _migrate(dynamic rawIn) {
    Map<String, dynamic> raw =
        (rawIn is Map<String, dynamic>) ? rawIn : (rawIn is Map ? Map<String, dynamic>.from(rawIn) : {});
    final d = <String, dynamic>{
      'schemaVersion': kTimerSchemaVersion,
      'config': <String, dynamic>{},
      'shortcuts': <String, dynamic>{},
      'profiles': <dynamic>[],
      'presets': <dynamic>[],
      'activeProfileId': null,
      'completedFocusCount': 0,
      'active': null,
      'awaiting': null,
      'sessions': <dynamic>[],
      'extra': <String, dynamic>{},
      'lastTodoId': null,
      'pendingProfileSwitch': null,
      'lastTransition': null,
    };
    // Unknown top-level keys survive migration untouched.
    raw.forEach((k, v) {
      if (!d.containsKey(k)) d['extra'][k] = v;
    });
    final c = (raw['config'] is Map) ? Map<String, dynamic>.from(raw['config']) : <String, dynamic>{};
    kDefaultConfig.forEach((ck, dv) {
      d['config'][ck] = c.containsKey(ck) ? c[ck] : dv;
    });
    d['config']['focusMinutes'] = _intOr(d['config']['focusMinutes'], 1, 8 * 60, 50);
    d['config']['shortBreakMinutes'] = _intOr(d['config']['shortBreakMinutes'], 1, 4 * 60, 10);
    d['config']['longBreakMinutes'] = _intOr(d['config']['longBreakMinutes'], 1, 8 * 60, 15);
    d['config']['longBreakEvery'] = _intOr(d['config']['longBreakEvery'], 1, 24, 4);
    d['config']['dailyTargetMinutes'] = _intOr(d['config']['dailyTargetMinutes'], 0, 24 * 60, 720);
    d['config']['autoCycle'] = d['config']['autoCycle'] != false;
    final sc = (raw['shortcuts'] is Map)
        ? Map<String, dynamic>.from(raw['shortcuts'])
        : ((raw['config'] is Map && (raw['config'] as Map)['shortcuts'] is Map)
            ? Map<String, dynamic>.from((raw['config'] as Map)['shortcuts'])
            : <String, dynamic>{});
    kDefaultShortcuts.forEach((sk, dv) {
      d['shortcuts'][sk] = (sc[sk] is String) ? sc[sk] : dv;
    });
    List<Map<String, dynamic>> profilesIn =
        (raw['profiles'] is List && (raw['profiles'] as List).isNotEmpty)
            ? (raw['profiles'] as List).map((e) => Map<String, dynamic>.from(e as Map)).toList()
            : [];
    if (profilesIn.isEmpty) profilesIn = [_defaultProfile()];
    for (final p in profilesIn) {
      p['id'] = p['id'] ?? _uid('profile');
      p['focusMinutes'] = _intOr(p['focusMinutes'], 1, 8 * 60, d['config']['focusMinutes']);
      p['shortBreakMinutes'] = _intOr(p['shortBreakMinutes'], 1, 4 * 60, d['config']['shortBreakMinutes']);
      p['longBreakMinutes'] = _intOr(p['longBreakMinutes'], 1, 8 * 60, d['config']['longBreakMinutes']);
      p['longBreakEvery'] = _intOr(p['longBreakEvery'], 1, 24, d['config']['longBreakEvery']);
      p['dailyTargetMinutes'] = _intOr(p['dailyTargetMinutes'], 0, 24 * 60, d['config']['dailyTargetMinutes']);
      p['autoCycle'] = p['autoCycle'] != false;
    }
    d['profiles'] = profilesIn;
    final rawActiveId = raw['activeProfileId'];
    d['activeProfileId'] = profilesIn.any((p) => p['id'] == rawActiveId)
        ? rawActiveId
        : (profilesIn.first['id'] as String);
    List<Map<String, dynamic>> presetsIn = (raw['presets'] is List && (raw['presets'] as List).isNotEmpty)
        ? (raw['presets'] as List).map((e) => Map<String, dynamic>.from(e as Map)).toList()
        : List<Map<String, dynamic>>.from(kDefaultPresets.map((p) => Map<String, dynamic>.from(p)));
    d['presets'] = presetsIn;
    d['completedFocusCount'] = _intOr(raw['completedFocusCount'], 0, 1000000000, 0);
    final ra = raw['active'];
    if (ra is Map && ra['mode'] != null && ra['startedAt'] != null) {
      final mode = (ra['mode'] == 'break' || ra['mode'] == 'stopwatch') ? ra['mode'] : 'focus';
      d['active'] = {
        'mode': mode,
        'kind': ra['kind'] == 'long' ? 'long' : (mode == 'break' ? 'short' : null),
        'running': ra['running'] == true,
        'startedAt': ra['startedAt'],
        'lastResumeAt': ra['lastResumeAt'] ?? 0,
        'accumulatedMs': ra['accumulatedMs'] ?? 0,
        'targetMs': (ra['targetMs'] is int && (ra['targetMs'] as int) > 0)
            ? ra['targetMs']
            : (mode == 'stopwatch' ? 0 : d['config']['focusMinutes'] * 60000),
        'profileId': ra['profileId'] ?? d['activeProfileId'],
        'todoId': ra['todoId'],
      };
    }
    final rawAwaiting = raw['awaiting'];
    if (rawAwaiting is Map &&
        (rawAwaiting['type'] == 'interrupt' || rawAwaiting['type'] == 'missed' || rawAwaiting['type'] == 'break_skip')) {
      d['awaiting'] = Map<String, dynamic>.from(rawAwaiting);
    }
    d['sessions'] = (raw['sessions'] is List)
        ? (raw['sessions'] as List)
            .where((s) => s is Map && s['startedAt'] != null && s['mode'] != null)
            .map((e) => Map<String, dynamic>.from(e as Map))
            .toList()
        : <dynamic>[];
    d['lastTodoId'] = raw['lastTodoId'];
    return d;
  }

  Map<String, dynamic> _defaultProfile() {
    return {
      'id': 'profile_default',
      'name': 'Default',
      'focusMinutes': kDefaultConfig['focusMinutes'],
      'shortBreakMinutes': kDefaultConfig['shortBreakMinutes'],
      'longBreakMinutes': kDefaultConfig['longBreakMinutes'],
      'longBreakEvery': kDefaultConfig['longBreakEvery'],
      'dailyTargetMinutes': kDefaultConfig['dailyTargetMinutes'],
      'autoCycle': kDefaultConfig['autoCycle'],
    };
  }

  Map<String, dynamic> load() {
    dynamic raw;
    try {
      raw = storage.get(kTimerStorageKey);
    } catch (_) {}
    _data = _migrate(raw);
    _reconcileOnLoad();
    return getState();
  }

  // ---------- derived ----------
  Map<String, dynamic> get _profile {
    final profiles = (_data!['profiles'] as List).cast<Map<String, dynamic>>();
    for (final p in profiles) {
      if (p['id'] == _data!['activeProfileId']) return p;
    }
    return profiles.first;
  }

  int _elapsedOf(Map<String, dynamic> a, int t) {
    return ((a['accumulatedMs'] as int?) ?? 0) + ((a['running'] == true) ? math.max(0, t - (a['lastResumeAt'] as int)) : 0);
  }

  String _stateName() {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (_data!['awaiting'] != null) return 'awaiting';
    if (a == null) return 'idle';
    if (a['mode'] == 'focus') return a['running'] == true ? 'focus_running' : 'focus_paused';
    if (a['mode'] == 'break') return a['running'] == true ? 'break_running' : 'break_paused';
    return a['running'] == true ? 'stopwatch_running' : 'stopwatch_paused';
  }

  // ---------- session records ----------
  Map<String, dynamic>? _recordSession(Map<String, dynamic> a, int t, String status, {Map<String, dynamic>? opts}) {
    final el = (opts?['elapsedMs'] != null) ? (opts!['elapsedMs'] as int) : _elapsedOf(a, t);
    // Skipped sessions are recorded even at zero elapsed: the skip itself is
    // the record the history and prompts are built from.
    if (el < 1000 && status != 'manual' && status != 'skipped') return null;
    final s = {
      'id': _uid('s'),
      'mode': a['mode'],
      'kind': a['kind'],
      'todoId': a['todoId'],
      'profileId': a['profileId'],
      'note': opts?['note'],
      'startedAt': opts?['startedAt'] ?? a['startedAt'],
      'endedAt': opts?['endedAt'] ?? t,
      'elapsedMs': el,
      'targetMs': (a['targetMs'] as int?) ?? 0,
      'status': status,
    };
    _sessions.add(s);
    return s;
  }

  // ---------- phase transitions ----------
  void _clearActive() => _data!['active'] = null;

  void _beginPhase(String mode, String? kind, int targetMs, dynamic todoId, {int? backdateMs}) {
    final t = nowFn();
    final start = (backdateMs != null && backdateMs > 0) ? t - backdateMs : t;
    _data!['active'] = {
      'mode': mode,
      'kind': kind,
      'running': true,
      'startedAt': start,
      'lastResumeAt': start,
      'accumulatedMs': 0,
      'targetMs': targetMs,
      'profileId': _data!['activeProfileId'],
      'todoId': todoId,
    };
    _data!['awaiting'] = null;
    _save();
    _notify();
  }

  void _stopActiveForSwitch(int t) {
    // A mode switch or new start while a session exists records it first with
    // its real status; never silently discards time.
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null) return;
    final el = _elapsedOf(a, t);
    if (el >= 1000) {
      _recordSession(a, t, a['mode'] == 'break' ? 'skipped' : 'interrupted');
    }
    _clearActive();
    _data!['awaiting'] = null;
  }

  void startFocus({int? minutes, dynamic todoId, String? profileId, int? backdateMs}) {
    if (_data!['active'] != null) _stopActiveForSwitch(nowFn());
    Map<String, dynamic> p = _profile;
    if (profileId != null) {
      final profiles = (_data!['profiles'] as List).cast<Map<String, dynamic>>();
      final found = profiles.where((x) => x['id'] == profileId).toList();
      p = found.isNotEmpty ? found.first : _profile;
      if (p['id'] != _data!['activeProfileId']) _data!['activeProfileId'] = p['id'];
    }
    final mins = (minutes != null) ? _intOr(minutes, 1, 8 * 60, p['focusMinutes'] as int) : (p['focusMinutes'] as int);
    _beginPhase('focus', null, mins * 60000, todoId, backdateMs: backdateMs);
  }

  void startBreak(String kind) {
    if (_data!['active'] != null) _stopActiveForSwitch(nowFn());
    final p = _profile;
    final mins = kind == 'long' ? (p['longBreakMinutes'] as int) : (p['shortBreakMinutes'] as int);
    _beginPhase('break', kind == 'long' ? 'long' : 'short', mins * 60000, null);
  }

  void startStopwatch({dynamic todoId}) {
    if (_data!['active'] != null) _stopActiveForSwitch(nowFn());
    _beginPhase('stopwatch', null, 0, todoId);
  }

  void pause() {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null || a['running'] != true) return;
    final t = nowFn();
    a['accumulatedMs'] = (a['accumulatedMs'] as int) + math.max(0, t - (a['lastResumeAt'] as int));
    a['running'] = false;
    a['lastResumeAt'] = 0;
    _save();
    _notify();
  }

  void resume() {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null || a['running'] == true) return;
    a['running'] = true;
    a['lastResumeAt'] = nowFn();
    _save();
    _notify();
  }

  void startPauseToggle() {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null) {
      startFocus();
      return;
    }
    if (a['running'] == true) {
      pause();
    } else {
      resume();
    }
  }

  void adjustRemaining(int deltaMinutes) {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null || a['mode'] == 'stopwatch') return;
    final t = nowFn();
    final el = _elapsedOf(a, t);
    final target = math.max(60000, (a['targetMs'] as int) + deltaMinutes * 60000);
    // Keep elapsed frozen at what it is; move the target line only.
    a['targetMs'] = target;
    if (a['running'] == true) {
      a['accumulatedMs'] = el;
      a['lastResumeAt'] = t;
    }
    if (el >= target) {
      _completePhase();
      return;
    }
    _save();
    _notify();
  }

  Map<String, dynamic>? _completeCurrent(String status, {Map<String, dynamic>? opts}) {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null) return null;
    final t = nowFn();
    final s = _recordSession(a, t, status, opts: opts);
    final wasFocus = a['mode'] == 'focus';
    _clearActive();
    _data!['awaiting'] = null;
    if (wasFocus && (status == 'complete' || status == 'manual')) _data!['completedFocusCount'] = (_data!['completedFocusCount'] as int) + 1;
    _save();
    return {'session': s, 'wasFocus': wasFocus};
  }

  void _advanceAfterFocus() {
    final p = _profile;
    if (p['autoCycle'] == true) {
      final long = (_data!['completedFocusCount'] as int) % (p['longBreakEvery'] as int) == 0;
      final mins = long ? (p['longBreakMinutes'] as int) : (p['shortBreakMinutes'] as int);
      _beginPhase('break', long ? 'long' : 'short', mins * 60000, null);
    } else {
      _data!['lastTransition'] = {'from': 'focus', 'to': p['autoCycle'] == true ? null : 'break'};
      _save();
      _notify();
    }
  }

  void _advanceAfterBreak() {
    final p = _profile;
    if (p['autoCycle'] == true) {
      _beginPhase('focus', null, (p['focusMinutes'] as int) * 60000, _data!['lastTodoId']);
    } else {
      _data!['lastTransition'] = {'from': 'break', 'to': 'focus'};
      _save();
      _notify();
    }
  }

  void _completePhase() {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null) return;
    final mode = a['mode'] as String;
    final res = _completeCurrent('complete');
    if (res == null) return;
    if (mode == 'focus') {
      _advanceAfterFocus();
    } else if (mode == 'break') {
      _advanceAfterBreak();
    } else {
      // Stopwatch: the time is recorded and the timer rests. No auto-cycle.
      _save();
      _notify();
    }
  }

  /// Explicit "f": complete early, real elapsed recorded.
  void finish() => _completePhase();

  void skipBreak() {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null || a['mode'] != 'break') return;
    final t = nowFn();
    _recordSession(a, t, 'skipped');
    _clearActive();
    _data!['awaiting'] = {'type': 'break_skip'};
    _save();
    _notify();
  }

  void reset() {
    final t = nowFn();
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a != null) {
      if (a['mode'] == 'focus' || a['mode'] == 'stopwatch') {
        final el = _elapsedOf(a, t);
        final snapshot = {
          'mode': a['mode'],
          'remainingMs': ((a['targetMs'] as int) > 0) ? math.max(0, (a['targetMs'] as int) - el) : 0,
          'elapsedMs': el,
          'todoId': a['todoId'],
        };
        _recordSession(a, t, 'interrupted');
        _clearActive();
        _data!['awaiting'] = {'type': 'interrupt', 'snapshot': snapshot};
      } else {
        _recordSession(a, t, 'skipped');
        _clearActive();
      }
    }
    _save();
    _notify();
  }

  /// Window close / unload / forced interruption mid-phase.
  void interrupt([String reason = 'close']) {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null) {
      _save();
      return;
    }
    final t = nowFn();
    if (a['mode'] == 'focus' || a['mode'] == 'stopwatch') {
      final el = _elapsedOf(a, t);
      final snapshot = {
        'mode': a['mode'],
        'kind': a['kind'],
        'remainingMs': ((a['targetMs'] as int) > 0) ? math.max(0, (a['targetMs'] as int) - el) : 0,
        'todoId': a['todoId'],
        'elapsedMs': el,
        'reason': reason,
      };
      _recordSession(a, t, 'interrupted', opts: {'endedAt': t});
      _clearActive();
      _data!['awaiting'] = {'type': 'interrupt', 'snapshot': snapshot};
    } else {
      _recordSession(a, t, 'skipped');
      _clearActive();
    }
    _save();
    _notify();
  }

  void resolveAwaiting(String choice) {
    final aw = _data!['awaiting'] as Map<String, dynamic>?;
    if (aw == null) return;
    if (aw['type'] == 'interrupt') {
      if (choice == 'continue') {
        final snap = aw['snapshot'] as Map<String, dynamic>?;
        if (snap != null && snap['mode'] == 'stopwatch') {
          _beginPhase('stopwatch', null, 0, snap['todoId'], backdateMs: (snap['elapsedMs'] as int?) ?? 0);
        } else {
          final target = (snap != null && ((snap['remainingMs'] as int?) ?? 0) > 0)
              ? snap['remainingMs'] as int
              : (_profile['focusMinutes'] as int) * 60000;
          _beginPhase('focus', null, target, snap?['todoId']);
        }
      } else if (choice == 'break') {
        _data!['awaiting'] = null;
        startBreak('short');
      } else {
        // reset
        _data!['awaiting'] = null;
        _save();
        _notify();
      }
    } else if (aw['type'] == 'break_skip') {
      if (choice == 'next_focus') {
        _data!['awaiting'] = null;
        startFocus();
      } else {
        _data!['awaiting'] = null; // stay paused (idle)
        _save();
        _notify();
      }
    } else if (aw['type'] == 'missed') {
      if (choice == 'break') {
        _data!['awaiting'] = null;
        startBreak('short');
      } else if (choice == 'focus') {
        _data!['awaiting'] = null;
        startFocus();
      } else {
        _data!['awaiting'] = null;
        _save();
        _notify();
      }
    }
  }

  // ---------- reconciliation on load / wake ----------
  void _reconcileOnLoad() {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null) return; // a persisted awaiting prompt survives reload untouched
    final t = nowFn();
    final away = a['running'] == true ? math.max(0, t - (a['lastResumeAt'] as int)) : 0;
    final el = _elapsedOf(a, t);
    if (a['running'] == true && away >= kAbsenceMs) {
      _reconcileMissed(a, t, el);
      return;
    }
    if (a['running'] == true && (a['targetMs'] as int) > 0 && el >= (a['targetMs'] as int)) {
      // short absence that still crossed the finish: reconcile silently
      _completePhase();
    }
  }

  void _reconcileMissed(Map<String, dynamic> a, int t, int el) {
    if ((a['targetMs'] as int) > 0 && el >= (a['targetMs'] as int)) {
      // Phase finished while away: record complete at the true end time, then
      // advance exactly as an attended completion would, backdated, chaining
      // while phases completed during the gap.
      var chains = 0;
      int cursorEnd = (a['lastResumeAt'] as int) + math.max(0, (a['targetMs'] as int) - (a['accumulatedMs'] as int));
      _recordSession(a, cursorEnd, 'complete', opts: {'endedAt': cursorEnd, 'elapsedMs': (a['targetMs'] as int) - (a['accumulatedMs'] as int)});
      if (a['mode'] == 'focus') _data!['completedFocusCount'] = (_data!['completedFocusCount'] as int) + 1;
      var nextMode = a['mode'] == 'focus' ? 'break' : 'focus';
      while (chains++ < kMaxChain) {
        final p = _profile;
        if (nextMode == 'break') {
          if (p['autoCycle'] != true) break;
          final long = (_data!['completedFocusCount'] as int) % (p['longBreakEvery'] as int) == 0;
          final mins = long ? (p['longBreakMinutes'] as int) : (p['shortBreakMinutes'] as int);
          final target = mins * 60000;
          final gap = t - cursorEnd;
          if (gap >= target) {
            final fakeA = {
              'mode': 'break',
              'kind': long ? 'long' : 'short',
              'targetMs': target,
              'accumulatedMs': 0,
              'running': false,
              'startedAt': cursorEnd,
              'todoId': null,
              'profileId': _data!['activeProfileId'],
            };
            _recordSession(fakeA, cursorEnd + target, 'complete', opts: {'endedAt': cursorEnd + target, 'elapsedMs': target});
            cursorEnd += target;
            nextMode = 'focus';
          } else {
            _beginPhase('break', long ? 'long' : 'short', target, null, backdateMs: t - cursorEnd);
            _data!['awaiting'] = {'type': 'missed', 'snapshot': {'resumed': true}};
            return;
          }
        } else {
          if (p['autoCycle'] != true) break;
          final ftarget = (p['focusMinutes'] as int) * 60000;
          final fgap = t - cursorEnd;
          if (fgap >= ftarget) {
            final fakeF = {
              'mode': 'focus',
              'kind': null,
              'targetMs': ftarget,
              'accumulatedMs': 0,
              'running': false,
              'startedAt': cursorEnd,
              'todoId': null,
              'profileId': _data!['activeProfileId'],
            };
            _recordSession(fakeF, cursorEnd + ftarget, 'complete', opts: {'endedAt': cursorEnd + ftarget, 'elapsedMs': ftarget});
            _data!['completedFocusCount'] = (_data!['completedFocusCount'] as int) + 1;
            cursorEnd += ftarget;
            nextMode = 'break';
          } else {
            _beginPhase('focus', null, ftarget, null, backdateMs: t - cursorEnd);
            _data!['awaiting'] = {'type': 'missed', 'snapshot': {'resumed': true}};
            return;
          }
        }
      }
      _clearActive();
      _data!['awaiting'] = {'type': 'missed', 'snapshot': {'drained': true}};
      _save();
      _notify();
      return;
    }
    // Incomplete phase after 2h away: record what happened and ask.
    final snapshot = {
      'mode': a['mode'],
      'todoId': a['todoId'],
      'elapsedMs': el,
      'remainingMs': ((a['targetMs'] as int) > 0) ? math.max(0, (a['targetMs'] as int) - el) : 0,
    };
    _recordSession(a, t, 'interrupted');
    _clearActive();
    _data!['awaiting'] = {'type': 'missed', 'snapshot': snapshot};
    _save();
    _notify();
  }

  // ---------- manual entries / session editing ----------
  Map<String, dynamic>? addManualEntry({required int minutes, dynamic todoId, String? note, int? at}) {
    final mins = _intOr(minutes, 1, 24 * 60, 0);
    if (mins <= 0) return null;
    final t = nowFn();
    final atMs = at ?? t;
    final s = {
      'id': _uid('s'),
      'mode': 'manual',
      'kind': null,
      'todoId': todoId,
      'profileId': _data!['activeProfileId'],
      'note': note,
      'startedAt': atMs - mins * 60000,
      'endedAt': atMs,
      'elapsedMs': mins * 60000,
      'targetMs': 0,
      'status': 'manual',
    };
    _sessions.add(s);
    _save();
    _notify();
    return s;
  }

  List<Map<String, dynamic>> getSessions({int? limit}) {
    final out = _sessions.toList()
      ..sort((x, y) => ((y['startedAt'] as int) - (x['startedAt'] as int)));
    return (limit != null && limit > 0) ? out.take(limit).toList() : out;
  }

  bool updateSession(String id, Map<String, dynamic> patch) {
    Map<String, dynamic>? s;
    for (final cand in _sessions) {
      if (cand['id'] == id) {
        s = cand;
        break;
      }
    }
    if (s == null) return false;
    if (patch['elapsedMinutes'] != null) {
      s['elapsedMs'] = math.max(60000, ((patch['elapsedMinutes'] as num) * 60000).round());
    }
    if (patch.containsKey('todoId')) s['todoId'] = patch['todoId'];
    if (patch.containsKey('note')) s['note'] = patch['note'];
    if (patch['startedAt'] != null) s['startedAt'] = patch['startedAt'];
    if (patch.containsKey('status') && ['complete', 'interrupted', 'skipped', 'manual'].contains(patch['status'])) {
      s['status'] = patch['status'];
    }
    _save();
    _notify();
    return true;
  }

  bool deleteSession(String id) {
    final before = _sessions.length;
    _data!['sessions'] = _sessions.where((s) => s['id'] != id).toList();
    final changed = _sessions.length != before;
    if (changed) {
      _save();
      _notify();
    }
    return changed;
  }

  // ---------- config, profiles, presets ----------
  void setConfig(Map<String, dynamic> patch) {
    final cfg = _data!['config'] as Map<String, dynamic>;
    patch.forEach((k, v) {
      if (cfg.containsKey(k)) cfg[k] = v;
    });
    cfg['focusMinutes'] = _intOr(cfg['focusMinutes'], 1, 8 * 60, 50);
    cfg['shortBreakMinutes'] = _intOr(cfg['shortBreakMinutes'], 1, 4 * 60, 10);
    cfg['longBreakMinutes'] = _intOr(cfg['longBreakMinutes'], 1, 8 * 60, 15);
    cfg['longBreakEvery'] = _intOr(cfg['longBreakEvery'], 1, 24, 4);
    cfg['dailyTargetMinutes'] = _intOr(cfg['dailyTargetMinutes'], 0, 24 * 60, 720);
    _save();
    _notify();
  }

  void setShortcuts(Map<String, dynamic> patch) {
    final sc = _data!['shortcuts'] as Map<String, dynamic>;
    patch.forEach((k, v) {
      if (sc.containsKey(k) && v is String) sc[k] = v;
    });
    _save();
    _notify();
  }

  Map<String, dynamic> addProfile({String? name, int? focusMinutes, int? shortBreakMinutes, int? longBreakMinutes, int? longBreakEvery, int? dailyTargetMinutes, bool? autoCycle}) {
    final cfg = _data!['config'] as Map<String, dynamic>;
    final np = {
      'id': _uid('profile'),
      'name': name ?? 'Profile ${(_data!['profiles'] as List).length + 1}',
      'focusMinutes': _intOr(focusMinutes, 1, 8 * 60, cfg['focusMinutes'] as int),
      'shortBreakMinutes': _intOr(shortBreakMinutes, 1, 4 * 60, cfg['shortBreakMinutes'] as int),
      'longBreakMinutes': _intOr(longBreakMinutes, 1, 8 * 60, cfg['longBreakMinutes'] as int),
      'longBreakEvery': _intOr(longBreakEvery, 1, 24, cfg['longBreakEvery'] as int),
      'dailyTargetMinutes': _intOr(dailyTargetMinutes, 0, 24 * 60, cfg['dailyTargetMinutes'] as int),
      'autoCycle': autoCycle != false,
    };
    (_data!['profiles'] as List).add(np);
    _save();
    _notify();
    return np;
  }

  dynamic setActiveProfile(String id) {
    final profiles = (_data!['profiles'] as List).cast<Map<String, dynamic>>();
    if (!profiles.any((p) => p['id'] == id)) return false;
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a != null && a['profileId'] != id && (a['running'] == true || ((a['accumulatedMs'] as int?) ?? 0) > 0)) {
      // The confirmation is the UI's job; remember the request.
      _data!['pendingProfileSwitch'] = id;
      _save();
      _notify();
      return 'confirm';
    }
    _data!['activeProfileId'] = id;
    _data!['pendingProfileSwitch'] = null;
    _save();
    _notify();
    return true;
  }

  void confirmProfileSwitch(bool ok) {
    if (_data!['pendingProfileSwitch'] == null) return;
    if (ok) {
      if (_data!['active'] != null) _stopActiveForSwitch(nowFn());
      _data!['activeProfileId'] = _data!['pendingProfileSwitch'];
    }
    _data!['pendingProfileSwitch'] = null;
    _save();
    _notify();
  }

  bool updateProfile(String id, Map<String, dynamic> patch) {
    for (final p in (_data!['profiles'] as List).cast<Map<String, dynamic>>()) {
      if (p['id'] != id) continue;
      final name = patch['name'];
      if (name is String && name.isNotEmpty) p['name'] = name.substring(0, math.min(40, name.length));
      if (patch['focusMinutes'] != null) p['focusMinutes'] = _intOr(patch['focusMinutes'], 1, 8 * 60, p['focusMinutes'] as int);
      if (patch['shortBreakMinutes'] != null) p['shortBreakMinutes'] = _intOr(patch['shortBreakMinutes'], 1, 4 * 60, p['shortBreakMinutes'] as int);
      if (patch['longBreakMinutes'] != null) p['longBreakMinutes'] = _intOr(patch['longBreakMinutes'], 1, 8 * 60, p['longBreakMinutes'] as int);
      if (patch['longBreakEvery'] != null) p['longBreakEvery'] = _intOr(patch['longBreakEvery'], 1, 24, p['longBreakEvery'] as int);
      if (patch['dailyTargetMinutes'] != null) p['dailyTargetMinutes'] = _intOr(patch['dailyTargetMinutes'], 0, 24 * 60, p['dailyTargetMinutes'] as int);
      if (patch.containsKey('autoCycle')) p['autoCycle'] = patch['autoCycle'] != false;
      _save();
      _notify();
      return true;
    }
    return false;
  }

  Map<String, dynamic> savePreset({String? id, String? name, required int focusMinutes, required int breakMinutes}) {
    final pr = {
      'id': id ?? _uid('preset'),
      'name': name ?? 'Preset',
      'focusMinutes': _intOr(focusMinutes, 1, 8 * 60, 50),
      'breakMinutes': _intOr(breakMinutes, 1, 4 * 60, 10),
    };
    final presets = (_data!['presets'] as List).cast<Map<String, dynamic>>();
    var found = false;
    for (var i = 0; i < presets.length; i++) {
      if (presets[i]['id'] == pr['id']) {
        presets[i] = pr;
        found = true;
      }
    }
    if (!found) presets.add(pr);
    _save();
    _notify();
    return pr;
  }

  bool deletePreset(String id) {
    final before = (_data!['presets'] as List).length;
    _data!['presets'] = (_data!['presets'] as List).where((p) => (p as Map)['id'] != id).toList();
    if ((_data!['presets'] as List).length != before) {
      _save();
      _notify();
      return true;
    }
    return false;
  }

  // ---------- stats (always derived from the session records) ----------
  double _focusMinutesOf(Map<String, dynamic> s) {
    // Only genuinely completed focus time and explicitly entered manual time
    // count toward productivity stats; interrupted and skipped never do.
    if (s['mode'] == 'focus' && s['status'] == 'complete') return (s['elapsedMs'] as int) / 60000;
    if (s['mode'] == 'manual') return (s['elapsedMs'] as int) / 60000;
    return 0;
  }

  Map<String, dynamic> getStats({int? now}) {
    final t = now ?? nowFn();
    final d0 = _dayStartMs(t);
    final w0 = d0 - 6 * 86400000; // last 7 days incl. today
    final m0 = d0 - 29 * 86400000; // last 30 days
    final perDay = <String, double>{};
    final byHour = List<double>.filled(24, 0);
    final byTodo = <dynamic, Map<String, dynamic>>{};
    final counts = <String, int>{'complete': 0, 'interrupted': 0, 'skipped': 0, 'manual': 0};
    var longest = 0;
    var todayMinutes = 0.0, weekMinutes = 0.0, monthMinutes = 0.0;
    for (final s in _sessions) {
      final status = s['status'] as String?;
      if (status != null && counts.containsKey(status)) counts[status] = counts[status]! + 1;
      final mins = _focusMinutesOf(s);
      final el = s['elapsedMs'] as int;
      if (el > longest && (s['mode'] == 'focus' || s['mode'] == 'stopwatch') && s['status'] == 'complete') longest = el;
      if (mins <= 0) continue;
      final started = s['startedAt'] as int;
      final day = _dayKeyOf(started);
      perDay[day] = (perDay[day] ?? 0) + mins;
      if (started >= d0) {
        todayMinutes += mins;
        byHour[DateTime.fromMillisecondsSinceEpoch(started).hour] += mins;
      }
      if (started >= w0) weekMinutes += mins;
      if (started >= m0) monthMinutes += mins;
      if (s['todoId'] != null) {
        final tid = s['todoId'];
        final entry = byTodo.putIfAbsent(tid, () => {'todoId': tid, 'minutes': 0.0, 'sessions': 0});
        entry['minutes'] = (entry['minutes'] as double) + mins;
        entry['sessions'] = (entry['sessions'] as int) + 1;
      }
    }
    // Streak: consecutive days with focus time, ending today (or yesterday if today is still empty).
    var streak = 0;
    var cursor = d0;
    if (!((perDay[_dayKeyOf(d0)] ?? 0) > 0)) cursor = d0 - 86400000;
    while ((perDay[_dayKeyOf(cursor)] ?? 0) > 0 && streak < 3650) {
      streak++;
      cursor -= 86400000;
    }
    final byHourOut = <Map<String, dynamic>>[];
    for (var i = 0; i < 24; i++) {
      if (byHour[i] > 0) byHourOut.add({'hour': i, 'minutes': byHour[i].round()});
    }
    final byTodoOut = byTodo.values.map((e) => {'todoId': e['todoId'], 'minutes': (e['minutes'] as double).round(), 'sessions': e['sessions']}).toList()
      ..sort((a, b) => (b['minutes'] as int).compareTo(a['minutes'] as int));
    return {
      'todayMinutes': todayMinutes.round(),
      'weekMinutes': weekMinutes.round(),
      'monthMinutes': monthMinutes.round(),
      'dailyTargetMinutes': _profile['dailyTargetMinutes'],
      'counts': counts,
      'longestSessionMs': longest,
      'streakDays': streak,
      'byHour': byHourOut,
      'byTodo': byTodoOut,
      'perDay': perDay,
    };
  }

  // ---------- external surface ----------
  Map<String, dynamic> getState() {
    final a = _data!['active'] as Map<String, dynamic>?;
    final t = nowFn();
    final el = a != null ? _elapsedOf(a, t) : 0;
    final p = _profile;
    final long = (_data!['completedFocusCount'] as int) % (p['longBreakEvery'] as int) == 0;
    return {
      'state': _stateName(),
      'awaiting': _data!['awaiting'],
      'mode': a?['mode'],
      'kind': a?['kind'],
      'running': a != null && a['running'] == true,
      'startedAt': a?['startedAt'],
      'elapsedMs': el,
      'targetMs': a?['targetMs'] ?? 0,
      'remainingMs': (a != null && ((a['targetMs'] as int) > 0)) ? math.max(0, (a['targetMs'] as int) - el) : 0,
      'progress': (a != null && ((a['targetMs'] as int) > 0)) ? math.min(1.0, el / (a['targetMs'] as int)) : 0.0,
      'todoId': a?['todoId'],
      'activeProfileId': _data!['activeProfileId'],
      'profiles': _data!['profiles'],
      'presets': _data!['presets'],
      'config': _data!['config'],
      'shortcuts': _data!['shortcuts'],
      'completedFocusCount': _data!['completedFocusCount'],
      'nextBreakKind': long ? 'long' : 'short',
      'pendingProfileSwitch': _data!['pendingProfileSwitch'],
      'lastTransition': _data!['lastTransition'],
      'storageKey': kTimerStorageKey,
      'schemaVersion': kTimerSchemaVersion,
    };
  }

  /// Flutter-side addition to the port: one-time import of pre-existing
  /// session rows (legacy pomodoro_sessions copied into timer_sessions) so old
  /// history shows in the engine. Duplicate ids are skipped.
  void importSessions(List<Map<String, dynamic>> rows) {
    final existing = <String>{for (final s in _sessions) (s['id'] ?? '') as String};
    var added = 0;
    for (final r in rows) {
      final id = (r['id'] ?? '') as String;
      if (id.isEmpty || existing.contains(id)) continue;
      if (r['startedAt'] == null || r['mode'] == null) continue;
      _sessions.add(Map<String, dynamic>.from(r));
      existing.add(id);
      added++;
    }
    if (added > 0) {
      _save();
      _notify();
    }
  }

  bool tick([int? now]) {
    final a = _data!['active'] as Map<String, dynamic>?;
    if (a == null || a['running'] != true) return false;
    final el = _elapsedOf(a, now ?? nowFn());
    if ((a['targetMs'] as int) > 0 && el >= (a['targetMs'] as int)) {
      _completePhase();
      return true;
    }
    return false;
  }
}
