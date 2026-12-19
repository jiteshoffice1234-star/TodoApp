import 'package:flutter/material.dart';
import 'package:flutter_animate/flutter_animate.dart';
import 'package:provider/provider.dart';
import '../../providers/pomodoro_provider.dart';
import '../../providers/todo_provider.dart';
import '../../data/models/todo.dart';

/// Focus Mode screen, upgraded in Phase 3 to drive the shared wall-clock
/// timer engine directly (the same engine the web app and the Electron
/// floating panel use): interruption/skip/missed prompts, presets and
/// custom lengths, stopwatch with mode-switch confirmation, session
/// history with edit/delete confirmations, manual entries, engine stats,
/// profiles and per-profile settings, and no mid-focus task switching.
class PomodoroScreen extends StatefulWidget {
  final Todo? todo;

  const PomodoroScreen({super.key, this.todo});

  @override
  State<PomodoroScreen> createState() => _PomodoroScreenState();
}

class _PomodoroScreenState extends State<PomodoroScreen> {
  int? _selectedTodoId;
  int _dailyFocusMinutes = 0;
  String _bottomTab = 'history';

  static const List<String> _months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];

  @override
  void initState() {
    super.initState();
    _selectedTodoId = widget.todo?.id;
    WidgetsBinding.instance.addPostFrameCallback((_) => _refreshDaily());
  }

  Future<void> _refreshDaily() async {
    final p = context.read<PomodoroProvider>();
    final mins = await p.getDailyFocusMinutes();
    if (mounted) setState(() => _dailyFocusMinutes = mins);
  }

  // ---------- small formatting helpers ----------

  String _two(int n) => n.toString().padLeft(2, '0');

  String _fmtTs(int ms) {
    final d = DateTime.fromMillisecondsSinceEpoch(ms);
    return '${_months[d.month - 1]} ${d.day}, ${_two(d.hour)}:${_two(d.minute)}';
  }

  String _phaseLabel(String? mode, String? kind) {
    if (mode == null) return 'Idle';
    if (mode == 'focus') return 'Focus';
    if (mode == 'stopwatch') return 'Stopwatch';
    return kind == 'long' ? 'Long break' : 'Short break';
  }

  String _statusLabel(String? s) {
    switch (s) {
      case 'complete':
        return 'Complete';
      case 'skipped':
        return 'Skipped';
      case 'manual':
        return 'Manual';
      default:
        return 'Interrupted';
    }
  }

  IconData _sessionIcon(Map<String, dynamic> ses) {
    final mode = ses['mode'] as String?;
    if (mode == 'focus') return Icons.psychology_alt_outlined;
    if (mode == 'stopwatch') return Icons.timer_outlined;
    if (mode == 'break') return Icons.self_improvement_outlined;
    return Icons.edit_note_outlined;
  }

  Color _statusColor(ThemeData theme, String? status) {
    switch (status) {
      case 'complete':
        return Colors.green;
      case 'skipped':
        return Colors.orange;
      case 'manual':
        return theme.colorScheme.primary;
      default:
        return theme.colorScheme.error;
    }
  }

  String _awaitingTitle(String type) {
    switch (type) {
      case 'interrupt':
        return 'Focus was interrupted. What now?';
      case 'break_skip':
        return 'Break skipped. What now?';
      case 'missed':
        return 'You were away. Reconcile the time?';
      default:
        return 'A choice is waiting';
    }
  }

  List<List<String>> _awaitingChoices(String type) {
    switch (type) {
      case 'interrupt':
        return const [
          ['Continue focus', 'continue'],
          ['Take a break', 'break'],
          ['Reset', 'reset'],
        ];
      case 'break_skip':
        return const [
          ['Start next focus', 'next_focus'],
          ['Stay paused', 'stay_paused'],
        ];
      case 'missed':
        return const [
          ['Resume focus', 'focus'],
          ['Take a break', 'break'],
          ['Dismiss', 'dismiss'],
        ];
      default:
        return const [];
    }
  }

  Map<String, dynamic>? _findProfile(
      List<Map<String, dynamic>> profiles, String? id) {
    for (final p in profiles) {
      if (p['id'] == id) return p;
    }
    return profiles.isNotEmpty ? profiles.first : null;
  }

  String? _todoTitle(TodoProvider todoProv, dynamic todoId) {
    if (todoId == null) return null;
    for (final t in todoProv.todos) {
      if (t.id == todoId) return t.title;
    }
    return null;
  }

  // ---------- confirmations ----------

  Future<bool> _confirmSwitch(String what) async {
    return await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Switch now?'),
            content: Text(
                'The current phase will be stopped and its real time recorded. '
                'Continue to $what?'),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(ctx, false),
                  child: const Text('Cancel')),
              FilledButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: const Text('Continue')),
            ],
          ),
        ) ??
        false;
  }

  Future<void> _confirmDeleteSession(PomodoroProvider p, String id) async {
    final okc = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Delete session?'),
            content:
                const Text('This removes the session from your history.'),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(ctx, false),
                  child: const Text('Cancel')),
              FilledButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: const Text('Delete')),
            ],
          ),
        ) ??
        false;
    if (okc) p.deleteSession(id);
  }

  // ---------- starts ----------

  Future<void> _startPreset(
      PomodoroProvider p, Map<String, dynamic> pr, Map<String, dynamic> s) async {
    if (s['mode'] != null && !(await _confirmSwitch('start ${pr['name']}'))) {
      return;
    }
    p.startFocus(
      minutes: (pr['focusMinutes'] as num?)?.toInt(),
      todoId: _selectedTodoId,
    );
  }

  Future<void> _startCustom(PomodoroProvider p, Map<String, dynamic> s) async {
    final ctrl = TextEditingController();
    final okc = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Custom focus length'),
            content: TextField(
              controller: ctrl,
              autofocus: true,
              keyboardType: TextInputType.number,
              decoration:
                  const InputDecoration(labelText: 'Minutes (1 to 480)'),
            ),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(ctx, false),
                  child: const Text('Cancel')),
              FilledButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: const Text('Start')),
            ],
          ),
        ) ??
        false;
    if (!okc) return;
    final n = int.tryParse(ctrl.text.trim());
    if (n == null || n < 1) return;
    if (s['mode'] != null && !(await _confirmSwitch('start a $n min focus'))) {
      return;
    }
    p.startFocus(minutes: n, todoId: _selectedTodoId);
  }

  Future<void> _startStopwatch(
      PomodoroProvider p, Map<String, dynamic> s) async {
    if (s['mode'] != null &&
        !(await _confirmSwitch('start the stopwatch'))) {
      return;
    }
    p.startStopwatch(todoId: _selectedTodoId);
  }

  // ---------- history editing ----------

  Future<void> _editSession(
      PomodoroProvider p, Map<String, dynamic> ses) async {
    final mins =
        ((ses['elapsedMs'] as num?)?.toInt() ?? 0) ~/ 60000;
    final minC = TextEditingController(text: '$mins');
    final noteC = TextEditingController(text: ses['note'] as String? ?? '');
    final okc = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Edit session'),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: minC,
                  keyboardType: TextInputType.number,
                  decoration:
                      const InputDecoration(labelText: 'Elapsed minutes'),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: noteC,
                  maxLength: 80,
                  decoration:
                      const InputDecoration(labelText: 'Note (optional)'),
                ),
              ],
            ),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(ctx, false),
                  child: const Text('Cancel')),
              FilledButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: const Text('Save')),
            ],
          ),
        ) ??
        false;
    if (!okc) return;
    final id = ses['id'] as String?;
    if (id == null) return;
    final n = int.tryParse(minC.text.trim());
    final patch = <String, dynamic>{'note': noteC.text.trim()};
    if (n != null && n >= 1) patch['elapsedMinutes'] = n;
    p.updateSession(id, patch);
  }

  Future<void> _addManualEntry(PomodoroProvider p) async {
    final minC = TextEditingController();
    final noteC = TextEditingController();
    final okc = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Manual entry'),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextField(
                  controller: minC,
                  autofocus: true,
                  keyboardType: TextInputType.number,
                  decoration: const InputDecoration(
                      labelText: 'Focused minutes (1 to 480)'),
                ),
                const SizedBox(height: 8),
                TextField(
                  controller: noteC,
                  maxLength: 80,
                  decoration: const InputDecoration(
                      labelText: 'What was it for? (optional)'),
                ),
              ],
            ),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(ctx, false),
                  child: const Text('Cancel')),
              FilledButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: const Text('Add')),
            ],
          ),
        ) ??
        false;
    if (!okc) return;
    final n = int.tryParse(minC.text.trim());
    if (n == null || n < 1) return;
    p.addManualEntry(
        minutes: n, todoId: _selectedTodoId, note: noteC.text.trim());
  }

  // ---------- settings ----------

  Future<void> _switchProfile(PomodoroProvider p,
      Map<String, dynamic> prof, Map<String, dynamic> s) async {
    final id = prof['id'] as String?;
    if (id == null || id == s['activeProfileId']) return;
    final res = p.setActiveProfile(id);
    if (res == 'confirm') {
      if (!mounted) return;
      final go = await showDialog<bool>(
            context: context,
            builder: (ctx) => AlertDialog(
              title: Text('Switch to ${prof['name']}?'),
              content: const Text(
                  'The running phase keeps its real recorded time; new phases '
                  'use the new profile.'),
              actions: [
                TextButton(
                    onPressed: () => Navigator.pop(ctx, false),
                    child: const Text('Not now')),
                FilledButton(
                    onPressed: () => Navigator.pop(ctx, true),
                    child: const Text('Switch')),
              ],
            ),
          );
      p.confirmProfileSwitch(go == true);
    }
  }

  Future<void> _editProfile(
      PomodoroProvider p, Map<String, dynamic>? prof) async {
    final isNew = prof == null;
    final nameC = TextEditingController(text: prof?['name'] as String? ?? '');
    final focusC =
        TextEditingController(text: '${prof?['focusMinutes'] ?? 50}');
    final shortC =
        TextEditingController(text: '${prof?['shortBreakMinutes'] ?? 10}');
    final longC =
        TextEditingController(text: '${prof?['longBreakMinutes'] ?? 15}');
    final everyC = TextEditingController(text: '${prof?['longBreakEvery'] ?? 4}');
    final target = ((prof?['dailyTargetMinutes'] as num?)?.toInt() ?? 720) ~/ 60;
    final targetC = TextEditingController(text: '$target');
    bool auto = prof == null || prof['autoCycle'] != false;

    final saved = await showDialog<bool>(
          context: context,
          builder: (ctx) => StatefulBuilder(
            builder: (ctx, setD) => AlertDialog(
              title: Text(isNew ? 'Add profile' : 'Edit profile'),
              content: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    TextField(
                        controller: nameC,
                        decoration:
                            const InputDecoration(labelText: 'Name')),
                    TextField(
                        controller: focusC,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                            labelText: 'Focus minutes')),
                    TextField(
                        controller: shortC,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                            labelText: 'Short break minutes')),
                    TextField(
                        controller: longC,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                            labelText: 'Long break minutes')),
                    TextField(
                        controller: everyC,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                            labelText: 'Long break every N focuses')),
                    TextField(
                        controller: targetC,
                        keyboardType: TextInputType.number,
                        decoration: const InputDecoration(
                            labelText: 'Daily target (hours)')),
                    SwitchListTile(
                      title: const Text('Auto-cycle into breaks'),
                      value: auto,
                      onChanged: (v) => setD(() => auto = v),
                    ),
                  ],
                ),
              ),
              actions: [
                TextButton(
                    onPressed: () => Navigator.pop(ctx, false),
                    child: const Text('Cancel')),
                FilledButton(
                    onPressed: () => Navigator.pop(ctx, true),
                    child: const Text('Save')),
              ],
            ),
          ),
        ) ??
        false;
    if (!saved) return;
    final patch = <String, dynamic>{
      'focusMinutes': int.tryParse(focusC.text.trim()),
      'shortBreakMinutes': int.tryParse(shortC.text.trim()),
      'longBreakMinutes': int.tryParse(longC.text.trim()),
      'longBreakEvery': int.tryParse(everyC.text.trim()),
      'dailyTargetMinutes': (int.tryParse(targetC.text.trim()) ?? 0) * 60,
      'autoCycle': auto,
    };
    final name = nameC.text.trim();
    if (name.isNotEmpty) patch['name'] = name;
    if (isNew) {
      p.addProfile(
        name: name.isNotEmpty ? name : null,
        focusMinutes: patch['focusMinutes'] as int?,
        shortBreakMinutes: patch['shortBreakMinutes'] as int?,
        longBreakMinutes: patch['longBreakMinutes'] as int?,
        longBreakEvery: patch['longBreakEvery'] as int?,
        dailyTargetMinutes: patch['dailyTargetMinutes'] as int?,
        autoCycle: auto,
      );
    } else {
      final id = prof['id'] as String?;
      if (id != null) p.updateProfile(id, patch);
    }
  }

  Future<void> _editShortcuts(
      PomodoroProvider p, Map<String, dynamic>? sc) async {
    String g(String k, String d) => (sc?[k] as String?) ?? d;
    final keys = <String, TextEditingController>{
      'startPause': TextEditingController(text: g('startPause', 'Space')),
      'reset': TextEditingController(text: g('reset', 'r')),
      'skip': TextEditingController(text: g('skip', 's')),
      'finish': TextEditingController(text: g('finish', 'f')),
      'plus': TextEditingController(text: g('plus', '+')),
      'minus': TextEditingController(text: g('minus', '-')),
      'newEntry': TextEditingController(text: g('newEntry', 'n')),
      'escape': TextEditingController(text: g('escape', 'Escape')),
    };
    final labels = <String, String>{
      'startPause': 'Start / pause',
      'reset': 'Reset',
      'skip': 'Skip',
      'finish': 'Finish phase',
      'plus': 'Add 5 min',
      'minus': 'Subtract 5 min',
      'newEntry': 'New entry',
      'escape': 'Close panel',
    };
    final okc = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Keyboard shortcuts'),
            content: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  for (final k in keys.keys)
                    TextField(
                      controller: keys[k],
                      decoration:
                          InputDecoration(labelText: labels[k]),
                    ),
                ],
              ),
            ),
            actions: [
              TextButton(
                  onPressed: () => Navigator.pop(ctx, false),
                  child: const Text('Cancel')),
              FilledButton(
                  onPressed: () => Navigator.pop(ctx, true),
                  child: const Text('Save')),
            ],
          ),
        ) ??
        false;
    if (!okc) return;
    final patch = <String, dynamic>{};
    keys.forEach((k, c) {
      final v = c.text.trim();
      if (v.isNotEmpty) patch[k] = v;
    });
    if (patch.isNotEmpty) p.setShortcuts(patch);
  }

  // ---------- bottom sections ----------

  Widget _sectionCard(ThemeData theme, Widget child) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest.withOpacity(0.5),
        borderRadius: BorderRadius.circular(16),
      ),
      child: child,
    );
  }

  Widget _historySection(
      PomodoroProvider p, TodoProvider todoProv, ThemeData theme) {
    final sessions = p.sessions(limit: 40);
    final rows = <Widget>[];
    for (final ses in sessions) {
      final mins = ((ses['elapsedMs'] as num?)?.toInt() ?? 0) ~/ 60000;
      final status = ses['status'] as String? ?? 'interrupted';
      final started = (ses['startedAt'] as num?)?.toInt() ?? 0;
      final note = ses['note'] as String?;
      final title = _todoTitle(todoProv, ses['todoId']);
      final color = _statusColor(theme, status);
      final subParts = <String>[
        if (started > 0) _fmtTs(started),
        if (title != null) title,
        if (note != null && note.isNotEmpty) note,
      ];
      final id = ses['id'] as String?;
      rows.add(Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Row(
          children: [
            Icon(_sessionIcon(ses), size: 18, color: color),
            const SizedBox(width: 8),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('${_phaseLabel(ses['mode'] as String?, ses['kind'] as String?)} · $mins min',
                      style: theme.textTheme.bodyMedium),
                  if (subParts.isNotEmpty)
                    Text(subParts.join(' · '),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.bodySmall
                            ?.copyWith(color: theme.colorScheme.onSurface.withOpacity(0.6))),
                ],
              ),
            ),
            Text(_statusLabel(status),
                style: theme.textTheme.bodySmall?.copyWith(color: color)),
            if (id != null) ...[
              IconButton(
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.edit_outlined, size: 18),
                onPressed: () => _editSession(p, ses),
              ),
              IconButton(
                visualDensity: VisualDensity.compact,
                icon: const Icon(Icons.delete_outline, size: 18),
                onPressed: () => _confirmDeleteSession(p, id),
              ),
            ],
          ],
        ),
      ));
    }
    return _sectionCard(
      theme,
      Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                  child: Text('Session history',
                      style: theme.textTheme.titleSmall)),
              TextButton.icon(
                onPressed: () => _addManualEntry(p),
                icon: const Icon(Icons.add, size: 16),
                label: const Text('Manual entry'),
              ),
            ],
          ),
          if (rows.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Text('No sessions yet. Start a focus phase to build history.',
                  style: theme.textTheme.bodySmall),
            )
          else
            ...rows,
        ],
      ),
    );
  }

  Widget _statsSection(
      PomodoroProvider p, TodoProvider todoProv, ThemeData theme) {
    final st = p.stats();
    final today = (st['todayMinutes'] as num?)?.toInt() ?? 0;
    final week = (st['weekMinutes'] as num?)?.toInt() ?? 0;
    final month = (st['monthMinutes'] as num?)?.toInt() ?? 0;
    final target = (st['dailyTargetMinutes'] as num?)?.toInt() ?? 720;
    final streak = (st['streakDays'] as num?)?.toInt() ?? 0;
    final longestMin =
        ((st['longest'] as num?)?.toInt() ?? 0) ~/ 60000;
    final counts = (st['counts'] as Map?)?.cast<String, dynamic>() ?? const {};
    int count(String k) => (counts[k] as num?)?.toInt() ?? 0;
    final pct = target > 0 ? (today / target).clamp(0.0, 1.0) : 0.0;
    final byTodo =
        (st['byTodo'] as List?)?.cast<Map<String, dynamic>>() ?? const [];
    final todoLines = <Widget>[];
    for (final e in byTodo.take(5)) {
      final title = _todoTitle(todoProv, e['todoId']) ?? 'Todo ${e['todoId']}';
      todoLines.add(Padding(
        padding: const EdgeInsets.symmetric(vertical: 2),
        child: Text(
            '$title · ${(e['minutes'] as num?)?.toInt() ?? 0} min · ${e['sessions']} sessions',
            style: theme.textTheme.bodySmall),
      ));
    }
    return _sectionCard(
      theme,
      Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('Focus stats', style: theme.textTheme.titleSmall),
          const SizedBox(height: 8),
          ClipRRect(
            borderRadius: BorderRadius.circular(8),
            child: LinearProgressIndicator(
              value: pct,
              minHeight: 8,
              backgroundColor: theme.colorScheme.surfaceContainerHighest,
              valueColor: AlwaysStoppedAnimation<Color>(
                  pct >= 1.0 ? Colors.green : theme.colorScheme.primary),
            ),
          ),
          const SizedBox(height: 8),
          Text('Today: $today / $target min',
              style: theme.textTheme.bodyMedium),
          Text('This week: $week min · Last 30 days: $month min',
              style: theme.textTheme.bodySmall
                  ?.copyWith(color: theme.colorScheme.onSurface.withOpacity(0.6))),
          Text('Streak: $streak day(s) · Longest focus: $longestMin min',
              style: theme.textTheme.bodySmall
                  ?.copyWith(color: theme.colorScheme.onSurface.withOpacity(0.6))),
          Text(
              'Complete ${count('complete')} · Interrupted ${count('interrupted')} · '
              'Skipped ${count('skipped')} · Manual ${count('manual')}',
              style: theme.textTheme.bodySmall
                  ?.copyWith(color: theme.colorScheme.onSurface.withOpacity(0.6))),
          if (todoLines.isNotEmpty) ...[
            const SizedBox(height: 8),
            Text('Where the time went', style: theme.textTheme.titleSmall),
            ...todoLines,
          ],
        ],
      ),
    );
  }

  Widget _settingsSection(
      PomodoroProvider p,
      ThemeData theme,
      List<Map<String, dynamic>> profiles,
      Map<String, dynamic>? activeProfile,
      Map<String, dynamic> s) {
    final sc = (s['shortcuts'] as Map?)?.cast<String, dynamic>();
    return _sectionCard(
      theme,
      Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('Profiles', style: theme.textTheme.titleSmall),
          const SizedBox(height: 4),
          for (final prof in profiles)
            RadioListTile<String>(
              dense: true,
              value: prof['id'] as String,
              groupValue: s['activeProfileId'] as String?,
              onChanged: (v) => _switchProfile(p, prof, s),
              title: Text(
                  '${prof['name']} · ${prof['focusMinutes']}/${prof['shortBreakMinutes']} min'),
              subtitle: Text(
                  'Long break ${prof['longBreakMinutes']} min every ${prof['longBreakEvery']} · target ${(prof['dailyTargetMinutes'] as num?)?.toInt() ?? 720} min'),
              secondary: IconButton(
                icon: const Icon(Icons.edit_outlined, size: 18),
                onPressed: () => _editProfile(p, prof),
              ),
            ),
          OutlinedButton.icon(
            onPressed: () => _editProfile(p, null),
            icon: const Icon(Icons.add, size: 16),
            label: const Text('Add profile'),
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: Text(
                  'Timer: ${activeProfile?['focusMinutes'] ?? 50} min focus, '
                  '${activeProfile?['shortBreakMinutes'] ?? 10} min short break, '
                  '${activeProfile?['longBreakMinutes'] ?? 15} min long break every '
                  '${activeProfile?['longBreakEvery'] ?? 4}, target ${((activeProfile?['dailyTargetMinutes'] as num?)?.toInt() ?? 720) ~/ 60} h',
                  style: theme.textTheme.bodySmall,
                ),
              ),
              TextButton(
                onPressed: () => _editProfile(p, activeProfile),
                child: const Text('Edit'),
              ),
            ],
          ),
          Row(
            children: [
              Expanded(
                child: Text(
                  'Shortcuts: space start/pause · r reset · s skip · f finish · '
                  '+/- 5 min · n new entry · esc close',
                  style: theme.textTheme.bodySmall,
                ),
              ),
              TextButton(
                onPressed: () => _editShortcuts(p, sc),
                child: const Text('Customize'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  // ---------- build ----------

  @override
  Widget build(BuildContext context) {
    final pomodoro = context.watch<PomodoroProvider>();
    final todoProv = context.watch<TodoProvider>();
    final theme = Theme.of(context);

    if (!pomodoro.ready) {
      return const Scaffold(body: Center(child: CircularProgressIndicator()));
    }

    final s = pomodoro.fullState();
    final awaiting = (s['awaiting'] as Map?)?.cast<String, dynamic>();
    final awType = awaiting == null ? null : awaiting['type'] as String?;
    final mode = s['mode'] as String?;
    final kind = s['kind'] as String?;
    final running = s['running'] == true;
    final activeTodoId = s['todoId'] as int?;
    final profiles =
        (s['profiles'] as List?)?.cast<Map<String, dynamic>>() ??
            const <Map<String, dynamic>>[];
    final activeProfile = _findProfile(profiles, s['activeProfileId'] as String?);
    final presets =
        (s['presets'] as List?)?.cast<Map<String, dynamic>>() ??
            const <Map<String, dynamic>>[];
    final pending = todoProv.todos.where((t) => !t.isDone).toList();
    final activeTodoTitle = _todoTitle(todoProv, activeTodoId);
    final goal = pomodoro.dailyFocusGoal;
    final focusPct =
        goal > 0 ? (_dailyFocusMinutes / goal).clamp(0.0, 1.0) : 0.0;

    Widget? awaitingCard;
    if (awType != null) {
      awaitingCard = Container(
        width: double.infinity,
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: theme.colorScheme.tertiaryContainer.withOpacity(0.6),
          borderRadius: BorderRadius.circular(12),
        ),
        child: Column(
          children: [
            Text(_awaitingTitle(awType), style: theme.textTheme.titleSmall),
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              alignment: WrapAlignment.center,
              children: [
                for (final c in _awaitingChoices(awType))
                  FilledButton.tonal(
                    onPressed: () => pomodoro.resolveAwaiting(c[1]),
                    child: Text(c[0]),
                  ),
              ],
            ),
          ],
        ),
      );
    }

    // Main button follows the engine: prompts own the choice while one is
    // waiting; idle starts a focus on the active profile; otherwise pause/resume.
    String mainLabel;
    VoidCallback mainAction;
    IconData mainIcon;
    if (awType == 'interrupt') {
      mainLabel = 'Continue';
      mainAction = () => pomodoro.resolveAwaiting('continue');
      mainIcon = Icons.play_arrow;
    } else if (awType == 'break_skip') {
      mainLabel = 'Start next focus';
      mainAction = () => pomodoro.resolveAwaiting('next_focus');
      mainIcon = Icons.play_arrow;
    } else if (awType == 'missed') {
      mainLabel = 'Resume focus';
      mainAction = () => pomodoro.resolveAwaiting('focus');
      mainIcon = Icons.play_arrow;
    } else if (mode == null) {
      mainLabel = 'Start';
      mainAction = () =>
          pomodoro.startFocus(todoId: _selectedTodoId);
      mainIcon = Icons.play_arrow;
    } else if (running) {
      mainLabel = 'Pause';
      mainAction = pomodoro.pause;
      mainIcon = Icons.pause;
    } else {
      mainLabel = 'Resume';
      mainAction = pomodoro.resume;
      mainIcon = Icons.play_arrow;
    }

    // Skip: on focus/stopwatch finish early with the real elapsed time; on a
    // break the engine records the skip and ASKS (start next focus / stay paused).
    void doSkip() {
      if (mode == 'break') {
        pomodoro.engine.skipBreak();
      } else if (mode != null) {
        pomodoro.finish();
      }
    }

    final canAdjust = mode != null && mode != 'stopwatch';

    return Scaffold(
      appBar: AppBar(
        title: const Text('Focus Mode'),
        actions: [
          if (widget.todo != null)
            IconButton(
              icon: const Icon(Icons.info_outline),
              onPressed: () => _showTodoInfo(context),
            ),
        ],
      ),
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (awaitingCard != null) awaitingCard,
              DropdownButtonFormField<int>(
                value: _selectedTodoId,
                decoration: InputDecoration(
                  labelText: 'Focus on task',
                  prefixIcon: const Icon(Icons.touch_app, size: 20),
                  helperText: mode != null
                      ? 'Finish or skip the current phase to switch task'
                      : null,
                ),
                items: [
                  const DropdownMenuItem(
                      value: null, child: Text('No specific task')),
                  ...pending.map((t) => DropdownMenuItem(
                        value: t.id,
                        child: Text(t.title, overflow: TextOverflow.ellipsis),
                      )),
                ],
                onChanged: mode != null
                    ? null
                    : (v) => setState(() => _selectedTodoId = v),
              ),
              const SizedBox(height: 24),
              SizedBox(
                width: 250,
                height: 250,
                child: Stack(
                  alignment: Alignment.center,
                  children: [
                    SizedBox(
                      width: 250,
                      height: 250,
                      child: CircularProgressIndicator(
                        value: (s['progress'] as num?)?.toDouble() ?? 0,
                        strokeWidth: 12,
                        backgroundColor:
                            theme.colorScheme.surfaceContainerHighest,
                        valueColor: AlwaysStoppedAnimation<Color>(
                          mode == 'break'
                              ? Colors.green
                              : theme.colorScheme.primary,
                        ),
                      ),
                    ),
                    Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          pomodoro.formattedTime,
                          style: theme.textTheme.displayMedium
                              ?.copyWith(fontWeight: FontWeight.bold),
                        ),
                        const SizedBox(height: 8),
                        Text(
                          _phaseLabel(mode, kind),
                          style: theme.textTheme.bodyLarge?.copyWith(
                            color:
                                theme.colorScheme.onSurface.withOpacity(0.6),
                          ),
                        ),
                        if (activeTodoTitle != null)
                          Text(
                            activeTodoTitle,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            textAlign: TextAlign.center,
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: theme.colorScheme.onSurface
                                  .withOpacity(0.6),
                            ),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 16),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  ...List.generate(4, (index) {
                    final isActive = index < pomodoro.sessionCount % 4;
                    return Animate(
                      effects: [
                        ScaleEffect(
                          begin: const Offset(0, 0),
                          end: const Offset(1, 1),
                          duration: 400.ms,
                          curve: Curves.easeOutBack,
                        ),
                        if (isActive)
                          FadeEffect(
                            begin: 0,
                            end: 1,
                            duration: 300.ms,
                          ),
                      ],
                      child: Container(
                        margin: const EdgeInsets.symmetric(horizontal: 4),
                        width: 12,
                        height: 12,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: isActive
                              ? theme.colorScheme.primary
                              : theme.colorScheme.surfaceContainerHighest,
                        ),
                      ),
                    );
                  }),
                  const SizedBox(width: 12),
                  Text('Session ${pomodoro.sessionCount + 1}',
                      style: theme.textTheme.bodySmall?.copyWith(
                          color:
                              theme.colorScheme.onSurface.withOpacity(0.6))),
                ],
              ),
              const SizedBox(height: 24),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  IconButton(
                    onPressed: pomodoro.reset,
                    icon: const Icon(Icons.replay),
                    style: IconButton.styleFrom(
                        backgroundColor:
                            theme.colorScheme.surfaceContainerHighest),
                  ),
                  const SizedBox(width: 16),
                  FilledButton.icon(
                    onPressed: mainAction,
                    icon: Icon(mainIcon),
                    label: Text(mainLabel),
                    style: FilledButton.styleFrom(
                        padding: const EdgeInsets.symmetric(
                            horizontal: 32, vertical: 16)),
                  ),
                  const SizedBox(width: 16),
                  IconButton(
                    onPressed: pomodoro.stop,
                    icon: const Icon(Icons.stop),
                    style: IconButton.styleFrom(
                      backgroundColor: theme.colorScheme.errorContainer,
                      foregroundColor: theme.colorScheme.onErrorContainer,
                    ),
                  ),
                  const SizedBox(width: 16),
                  IconButton(
                    onPressed: doSkip,
                    icon: const Icon(Icons.skip_next),
                    style: IconButton.styleFrom(
                        backgroundColor:
                            theme.colorScheme.surfaceContainerHighest),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  TextButton(
                    onPressed: canAdjust ? () => pomodoro.adjustRemaining(-5) : null,
                    child: const Text('-5 min'),
                  ),
                  TextButton(
                    onPressed: canAdjust ? () => pomodoro.adjustRemaining(5) : null,
                    child: const Text('+5 min'),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              if (awType == null)
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  alignment: WrapAlignment.center,
                  children: [
                    for (final pr in presets)
                      ActionChip(
                        label: Text('${pr['name']}'),
                        onPressed: () => _startPreset(pomodoro, pr, s),
                      ),
                    ActionChip(
                      label: const Text('+ Custom'),
                      onPressed: () => _startCustom(pomodoro, s),
                    ),
                    ActionChip(
                      label: const Text('Stopwatch'),
                      onPressed: () => _startStopwatch(pomodoro, s),
                    ),
                  ],
                ),
              const SizedBox(height: 24),
              Container(
                padding: const EdgeInsets.all(16),
                decoration: BoxDecoration(
                  color:
                      theme.colorScheme.surfaceContainerHighest.withOpacity(0.5),
                  borderRadius: BorderRadius.circular(16),
                ),
                child: Column(
                  children: [
                    Row(
                      children: [
                        const Text('🎯', style: TextStyle(fontSize: 20)),
                        const SizedBox(width: 8),
                        Text('Daily Focus Goal',
                            style: theme.textTheme.titleSmall),
                        const Spacer(),
                        Text('$_dailyFocusMinutes / $goal min',
                            style: theme.textTheme.bodySmall?.copyWith(
                                color: theme.colorScheme.onSurface
                                    .withOpacity(0.6))),
                        IconButton(
                          icon: const Icon(Icons.settings, size: 18),
                          onPressed: () => _editFocusGoal(context, pomodoro),
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    ClipRRect(
                      borderRadius: BorderRadius.circular(8),
                      child: LinearProgressIndicator(
                        value: focusPct,
                        minHeight: 8,
                        backgroundColor:
                            theme.colorScheme.surfaceContainerHighest,
                        valueColor: AlwaysStoppedAnimation<Color>(
                          focusPct >= 1.0
                              ? Colors.green
                              : theme.colorScheme.primary,
                        ),
                      ),
                    ),
                    if (focusPct >= 1.0) ...[
                      const SizedBox(height: 8),
                      Text('Goal reached!',
                          style:
                              theme.textTheme.bodySmall?.copyWith(color: Colors.green)),
                    ],
                  ],
                ),
              ),
              const SizedBox(height: 24),
              Wrap(
                spacing: 8,
                children: [
                  for (final tab in const [
                    ['history', 'History'],
                    ['stats', 'Stats'],
                    ['settings', 'Settings'],
                  ])
                    ChoiceChip(
                      label: Text(tab[1]),
                      selected: _bottomTab == tab[0],
                      onSelected: (_) => setState(() => _bottomTab = tab[0]),
                    ),
                ],
              ),
              const SizedBox(height: 12),
              if (_bottomTab == 'history')
                _historySection(pomodoro, todoProv, theme),
              if (_bottomTab == 'stats') _statsSection(pomodoro, todoProv, theme),
              if (_bottomTab == 'settings')
                _settingsSection(pomodoro, theme, profiles, activeProfile, s),
            ],
          ),
        ),
      ),
    );
  }

  void _editFocusGoal(BuildContext context, PomodoroProvider pomodoro) {
    final ctrl = TextEditingController(text: pomodoro.dailyFocusGoal.toString());
    showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Daily Focus Goal'),
        content: TextField(
          controller: ctrl,
          keyboardType: TextInputType.number,
          decoration: const InputDecoration(labelText: 'Minutes per day'),
        ),
        actions: [
          TextButton(
              onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          FilledButton(
            onPressed: () {
              final v = int.tryParse(ctrl.text);
              if (v != null && v > 0) pomodoro.setFocusGoal(v);
              Navigator.pop(ctx);
            },
            child: const Text('Save'),
          ),
        ],
      ),
    );
  }

  void _showTodoInfo(BuildContext context) {
    final pomodoro = context.read<PomodoroProvider>();
    showDialog(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Focus Stats'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('Total Sessions: ${pomodoro.sessionCount}'),
            if (widget.todo != null) ...[
              const SizedBox(height: 8),
              Text('Todo: ${widget.todo!.title}'),
            ],
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('Close'),
          ),
        ],
      ),
    );
  }
}
