// Differential driver: Dart twin of tool/engine_diff.js. Runs the same fixed
// scenario against the Dart port with an injected deterministic clock and
// in-memory storage; outputs must be byte-identical (after id normalization).
import 'dart:convert';
import 'dart:io';

import '../lib/core/timer/timer_engine.dart';

const int t0 = 1700000000000;
late int clock;
final labels = <String, String>{};
var n = 0;

dynamic norm(dynamic v) {
  if (v is List) return v.map(norm).toList();
  if (v is Map) {
    final o = <String, dynamic>{};
    v.forEach((k, val) {
      if ((k == 'id' || k == 'profileId') && val is String && val.isNotEmpty) {
        labels.putIfAbsent(val, () => 'ID${++n}');
        o[k] = labels[val];
      } else {
        o[k] = norm(val);
      }
    });
    return o;
  }
  return v;
}

void main() {
  clock = t0;
  final store = InMemoryTimerStorage();
  final eng = TimerEngine(storage: store, now: () => clock);
  final lines = <String>[];
  void snap(String name) {
    final s = eng.getState();
    final st = eng.getStats();
    lines.add(jsonEncode({
      'name': name,
      'state': {
        'state': s['state'],
        'awaitingType': s['awaiting'] != null ? (s['awaiting'] as Map)['type'] : null,
        'mode': s['mode'],
        'kind': s['kind'],
        'running': s['running'],
        'targetMs': s['targetMs'],
        'elapsedMs': s['elapsedMs'],
        'remainingMs': s['remainingMs'],
        'todoId': s['todoId'],
        'activeProfileId': s['activeProfileId'],
        'completedFocusCount': s['completedFocusCount'],
        'nextBreakKind': s['nextBreakKind'],
        'focusMinutes': (s['config'] as Map)['focusMinutes'],
      },
      'sessions': eng.getSessions().map((x) => {
            'mode': x['mode'],
            'kind': x['kind'],
            'status': x['status'],
            'startedAt': x['startedAt'],
            'endedAt': x['endedAt'],
            'elapsedMs': x['elapsedMs'],
            'targetMs': x['targetMs'],
            'todoId': x['todoId'],
            'note': x['note'],
          }).toList(),
      'stats': {
        'today': st['todayMinutes'],
        'week': st['weekMinutes'],
        'month': st['monthMinutes'],
        'streak': st['streakDays'],
        'longest': st['longestSessionMs'],
        'counts': st['counts'],
        'target': st['dailyTargetMinutes'],
      },
    }));
  }

  eng.load();
  snap('load');
  clock = t0; eng.startFocus(minutes: 50, todoId: 7); snap('start50');
  clock = t0 + 600000; eng.tick(); snap('tick10m');
  eng.pause(); snap('pause');
  clock = t0 + 900000; eng.resume(); snap('resume');
  clock = t0 + 3600000; eng.tick(); snap('complete->break');
  clock = t0 + 3660000; eng.skipBreak(); snap('skipBreak');
  eng.resolveAwaiting('next_focus'); snap('next_focus');
  clock = t0 + 3662000; eng.reset(); snap('reset->awaiting');
  eng.resolveAwaiting('continue'); snap('continue');
  clock = t0 + 3800000; eng.adjustRemaining(5); snap('adjust+5');
  eng.adjustRemaining(-100); snap('adjust-100');
  eng.startStopwatch(todoId: 9); snap('stopwatch');
  clock = t0 + 3900000; eng.finish(); snap('stopwatch-finish');
  eng.addManualEntry(minutes: 30, todoId: 7, note: 'x'); snap('manual');
  final first = eng.getSessions()[0]['id'] as String;
  eng.updateSession(first, {'elapsedMinutes': 45, 'note': 'y'}); snap('update-session');
  eng.deleteSession(first); snap('delete-session');
  final np = eng.addProfile(name: 'Night', focusMinutes: 90); snap('add-profile');
  eng.setActiveProfile(np['id'] as String); snap('switch-idle');
  clock = t0 + 4000000; eng.startFocus(); snap('focus-90');
  final res = eng.setActiveProfile('profile_default'); snap('switch-confirm:$res');
  eng.confirmProfileSwitch(true); snap('confirmed');
  eng.setConfig({'focusMinutes': 9999}); snap('config-clamp');
  eng.setShortcuts({'startPause': 'KeyP'}); snap('shortcuts');
  eng.savePreset(name: 'Custom', focusMinutes: 30, breakMinutes: 3); snap('preset-save');
  eng.deletePreset('preset_sprint'); snap('preset-del');
  // absence path: fresh engine, same storage, 3h later while focus is running
  clock = t0 + 3000000 + 3 * 3600000;
  final eng2 = TimerEngine(storage: store, now: () => clock);
  eng2.load(); snap('load-after-3h-absence');
  clock = t0 + 3000000 + 3 * 3600000 + 2 * 60000;
  eng2.tick(); snap('tick-after');
  final st2 = eng2.getStats();
  lines.add(jsonEncode({
    'name': 'final',
    'stats2': {'today': st2['todayMinutes'], 'counts': st2['counts'], 'byHour': st2['byHour'], 'streak': st2['streakDays']},
  }));
  File('/tmp/dart_diff.jsonl').writeAsStringSync(lines.join('\n') + '\n');
  stdout.writeln('dart steps: ${lines.length}');
}
