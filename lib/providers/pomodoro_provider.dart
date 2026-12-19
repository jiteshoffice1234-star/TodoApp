import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/database/database_helper.dart';
import '../core/timer/timer_engine.dart';

/// SharedPreferences-backed storage for the timer engine's state blob.
class _PrefsTimerStorage implements TimerStorage {
  final SharedPreferences prefs;
  _PrefsTimerStorage(this.prefs);

  @override
  dynamic get(String key) {
    final raw = prefs.getString(key);
    if (raw == null) return null;
    try {
      return jsonDecode(raw);
    } catch (_) {
      return null;
    }
  }

  @override
  void set(String key, Map<String, dynamic> value) {
    prefs.setString(key, jsonEncode(value));
  }
}

/// PomodoroProvider now drives the same wall-clock engine the web app and the
/// Electron floating panel use (docs/app/timer-engine.js, ported 1:1 to Dart in
/// lib/core/timer/timer_engine.dart). All progress is timestamp-derived, so a
/// refresh, sleep or restart resumes the exact elapsed time.
///
/// The screen-facing API that existed before Phase 3 is preserved unchanged;
/// the engine's full surface is additionally exposed for the upgraded screen.
class PomodoroProvider extends ChangeNotifier {
  TimerEngine? _engine;
  Map<String, dynamic> _state = const {};
  Timer? _tickTimer;
  bool _ready = false;
  int _dailyFocusGoal = 60;
  bool _legacyImportDone = false;

  PomodoroProvider() {
    unawaited(_init());
  }

  bool get ready => _ready;
  TimerEngine get engine => _engine!;

  // ---------- lifecycle ----------
  Future<void> _init() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      _dailyFocusGoal = prefs.getInt('focusGoalMinutes') ?? 60;
      final storage = _PrefsTimerStorage(prefs);
      final engine = TimerEngine(
        storage: storage,
        now: () => DateTime.now().millisecondsSinceEpoch,
        change: _onEngineChange,
      );
      _engine = engine;
      _state = engine.load();
      _ready = true;
      await _mirrorSessionsToDb();
      await _importLegacyOnce(prefs);
      _startTicking();
      notifyListeners();
    } catch (e) {
      debugPrint('PomodoroProvider init failed: $e');
    }
  }

  void _onEngineChange(Map<String, dynamic> state) {
    _state = state;
    notifyListeners();
    unawaited(_mirrorSessionsToDb());
  }

  void _startTicking() {
    _tickTimer?.cancel();
    _tickTimer = Timer.periodic(const Duration(seconds: 1), (_) {
      // The engine derives progress from timestamps, so missed ticks lose
      // nothing; tick only decides whether a running phase has finished.
      try {
        _engine?.tick();
      } catch (_) {}
    });
  }

  /// Mirrors the engine's session list into timer_sessions (SQLite is the
  /// durable copy the todo stats and history read from).
  Future<void> _mirrorSessionsToDb() async {
    final engine = _engine;
    if (engine == null) return;
    try {
      final db = DatabaseHelper.instance;
      final rows = await db.getAllTimerSessions();
      final known = <String>{for (final r in rows) (r['engineId'] ?? '') as String};
      for (final s in engine.getSessions()) {
        final id = s['id'] as String;
        if (!known.contains(id)) {
          await db.upsertTimerSession(s);
        }
      }
      final engineIds = <String>{for (final s in engine.getSessions()) s['id'] as String};
      for (final r in rows) {
        final eid = (r['engineId'] ?? '') as String;
        if (eid.isNotEmpty && !engineIds.contains(eid)) {
          await db.deleteTimerSessionByEngineId(eid);
        }
      }
    } catch (e) {
      debugPrint('timer session mirror failed: $e');
    }
  }

  /// One-time import of pre-existing timer_sessions rows (including legacy
  /// pomodoro_sessions rows the DB v5 migration copied across) so old history
  /// shows in the new engine.
  Future<void> _importLegacyOnce(SharedPreferences prefs) async {
    if (_legacyImportDone || prefs.getBool('timer_legacy_imported_v1') == true) {
      _legacyImportDone = true;
      return;
    }
    _legacyImportDone = true;
    try {
      final rows = await DatabaseHelper.instance.getAllTimerSessions();
      final imported = rows.map((r) {
        return {
          'id': (r['engineId'] ?? 'legacy_${r['id']}') as String,
          'mode': (r['mode'] ?? 'focus') as String,
          'kind': r['kind'] as String?,
          'todoId': r['todoId'],
          'profileId': r['profileId'] as String?,
          'note': r['note'] as String?,
          'startedAt': (r['startedAt'] ?? 0) as int,
          'endedAt': (r['endedAt'] ?? 0) as int,
          'elapsedMs': (r['elapsedMs'] ?? 0) as int,
          'targetMs': (r['targetMs'] ?? 0) as int,
          'status': (r['status'] ?? 'interrupted') as String,
        };
      }).toList();
      _engine?.importSessions(imported);
      await prefs.setBool('timer_legacy_imported_v1', true);
      await _mirrorSessionsToDb();
    } catch (e) {
      debugPrint('legacy timer import failed: $e');
    }
  }

  // ---------- screen-facing state (pre-Phase-3 API, unchanged) ----------
  static const int workDuration = 25;
  static const int shortBreakDuration = 5;
  static const int longBreakDuration = 15;

  Map<String, dynamic> get state => _state;

  int get _remainingMsCompat {
    final a = _state['mode'];
    if (a == null) {
      // Idle: show the profile's focus length like the old provider did.
      final profiles = (_state['profiles'] as List?)?.cast<Map<String, dynamic>>() ?? const [];
      final focus = profiles.isNotEmpty ? (profiles.first['focusMinutes'] as int? ?? workDuration) : workDuration;
      return focus * 60000;
    }
    return (_state['remainingMs'] as int?) ?? 0;
  }

  int get remainingSeconds => _remainingMsCompat ~/ 1000;

  int get totalSeconds {
    if (_state['mode'] == null) {
      final profiles = (_state['profiles'] as List?)?.cast<Map<String, dynamic>>() ?? const [];
      final focus = profiles.isNotEmpty ? (profiles.first['focusMinutes'] as int? ?? workDuration) : workDuration;
      return focus * 60;
    }
    return ((_state['targetMs'] as int?) ?? 0) ~/ 1000;
  }

  bool get isRunning => _state['running'] == true;
  bool get isBreak => _state['mode'] == 'break';
  bool get isStopped => _state['mode'] == null;

  int get sessionCount => (_state['completedFocusCount'] as int?) ?? 0;
  int? get currentTodoId => _state['todoId'] as int?;
  int get dailyFocusGoal => _dailyFocusGoal;

  double get progress {
    if (_state['mode'] == null) return 0;
    return ((_state['progress'] as num?) ?? 0).toDouble();
  }

  String get formattedTime {
    final minutes = remainingSeconds ~/ 60;
    final seconds = remainingSeconds % 60;
    return '${minutes.toString().padLeft(2, '0')}:${seconds.toString().padLeft(2, '0')}';
  }

  // ---------- focus goal (kept on the old prefs key) ----------
  Future<void> loadFocusGoal() async {
    final prefs = await SharedPreferences.getInstance();
    _dailyFocusGoal = prefs.getInt('focusGoalMinutes') ?? 60;
    notifyListeners();
  }

  Future<void> setFocusGoal(int minutes) async {
    _dailyFocusGoal = minutes;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setInt('focusGoalMinutes', minutes);
    notifyListeners();
  }

  // ---------- controls (compat wrappers over the engine) ----------
  void startWork({int? todoId, int? durationMinutes}) {
    _engine?.startFocus(minutes: durationMinutes, todoId: todoId);
  }

  void startShortBreak() => _engine?.startBreak('short');

  void startLongBreak() => _engine?.startBreak('long');

  void startStopwatch({int? todoId}) => _engine?.startStopwatch(todoId: todoId);

  void pause() => _engine?.pause();

  void resume() => _engine?.resume();

  /// Old semantics: reset immediately clears. The engine records the
  /// interrupted time and asks; we answer "reset" so the old screen behaves
  /// as before. The upgraded screen can call the engine directly to get the
  /// continue/break/reset prompt.
  void reset() {
    _engine?.reset();
    if (_state['awaiting'] != null) _engine?.resolveAwaiting('reset');
  }

  void stop() => reset();

  /// Old semantics: skip completes the current phase. On focus that is an
  /// early finish with the real elapsed time; on break it skips and rests.
  void skip() {
    final engine = _engine;
    if (engine == null) return;
    final mode = _state['mode'];
    if (mode == 'break') {
      engine.skipBreak();
      if (engine.getState()['awaiting'] != null) engine.resolveAwaiting('stay_paused');
    } else if (mode != null) {
      engine.finish();
    }
  }

  // ---------- per-todo stats (DB-backed, unchanged signatures) ----------
  Future<int> getTodoPomodoroCount(int todoId) async {
    return await DatabaseHelper.instance.getPomodoroCount(todoId);
  }

  Future<int> getTodoPomodoroMinutes(int todoId) async {
    return await DatabaseHelper.instance.getPomodoroMinutes(todoId);
  }

  Future<int> getDailyFocusMinutes() async {
    final now = DateTime.now();
    final startOfDay = DateTime(now.year, now.month, now.day);
    return await DatabaseHelper.instance.getPomodoroMinutesSince(startOfDay.millisecondsSinceEpoch);
  }

  // ---------- full engine surface for the upgraded screen ----------
  Map<String, dynamic> fullState() => _engine?.getState() ?? _state;

  List<Map<String, dynamic>> sessions({int? limit}) => _engine?.getSessions(limit: limit) ?? const [];

  Map<String, dynamic> stats() => _engine?.getStats() ?? const {};

  void startFocus({int? minutes, int? todoId, String? profileId}) =>
      _engine?.startFocus(minutes: minutes, todoId: todoId, profileId: profileId);

  void startPauseToggle() => _engine?.startPauseToggle();

  void finish() => _engine?.finish();

  void adjustRemaining(int deltaMinutes) => _engine?.adjustRemaining(deltaMinutes);

  void resolveAwaiting(String choice) => _engine?.resolveAwaiting(choice);

  Map<String, dynamic>? addManualEntry({required int minutes, int? todoId, String? note, int? at}) =>
      _engine?.addManualEntry(minutes: minutes, todoId: todoId, note: note, at: at);

  bool updateSession(String id, Map<String, dynamic> patch) => _engine?.updateSession(id, patch) ?? false;

  bool deleteSession(String id) => _engine?.deleteSession(id) ?? false;

  void setConfig(Map<String, dynamic> patch) => _engine?.setConfig(patch);

  void setShortcuts(Map<String, dynamic> patch) => _engine?.setShortcuts(patch);

  dynamic addProfile({String? name, int? focusMinutes, int? shortBreakMinutes, int? longBreakMinutes, int? longBreakEvery, int? dailyTargetMinutes, bool? autoCycle}) =>
      _engine?.addProfile(
        name: name,
        focusMinutes: focusMinutes,
        shortBreakMinutes: shortBreakMinutes,
        longBreakMinutes: longBreakMinutes,
        longBreakEvery: longBreakEvery,
        dailyTargetMinutes: dailyTargetMinutes,
        autoCycle: autoCycle,
      );

  dynamic setActiveProfile(String id) => _engine?.setActiveProfile(id);

  void confirmProfileSwitch(bool ok) => _engine?.confirmProfileSwitch(ok);

  bool updateProfile(String id, Map<String, dynamic> patch) => _engine?.updateProfile(id, patch) ?? false;

  Map<String, dynamic>? savePreset({String? id, String? name, required int focusMinutes, required int breakMinutes}) =>
      _engine?.savePreset(id: id, name: name, focusMinutes: focusMinutes, breakMinutes: breakMinutes);

  bool deletePreset(String id) => _engine?.deletePreset(id) ?? false;

  @override
  void dispose() {
    _tickTimer?.cancel();
    super.dispose();
  }
}
