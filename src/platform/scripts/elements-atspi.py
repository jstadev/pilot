# Pilot elements, Linux: list and act on the UI elements of one app window through AT-SPI.
# Run by src/elements.js as: python3 -I elements-atspi.py <op> <json args>. Prints one JSON object.
# Ops: probe | list {pid, max} | act {pid, path, role, name, action, text}.
# Password fields: listed, never their value. Coordinates: relative to the window (Wayland has no global ones).
import json
import sys
import warnings

# get_action_name has no replacement in the GObject bindings yet; its warning would only fill stderr.
warnings.filterwarnings('ignore', category=DeprecationWarning)

MAX_NODES = 4000
MAX_DEPTH = 60
TEXT_CAP = 400


def out(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()


try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi, Gio
except Exception as e:  # reported to the caller, which explains what to install
    out({'ok': False, 'code': 'missing', 'error': f'AT-SPI for Python is not available: {e.__class__.__name__}'})
    sys.exit(0)

S = Atspi.StateType


def bus_ok():
    """libatspi aborts the process when the accessibility bus is missing, so ask for it first."""
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        bus.call_sync('org.a11y.Bus', '/org/a11y/bus', 'org.a11y.Bus', 'GetAddress', None, None,
                      Gio.DBusCallFlags.NONE, 2000, None)
        return True
    except Exception:
        return False


def state(acc):
    try:
        return acc.get_state_set()
    except Exception:
        return None


def is_password(acc):
    try:
        return acc.get_role() == Atspi.Role.PASSWORD_TEXT
    except Exception:
        return False


def interfaces(acc):
    try:
        return set(acc.get_interfaces())
    except Exception:
        return set()


def action_names(acc):
    if 'Action' not in interfaces(acc):
        return []
    return [Atspi.Action.get_action_name(acc, i) for i in range(Atspi.Action.get_n_actions(acc))]


def text_of(acc):
    """The text value of an element: editable or text content, else a numeric value. None when it has none."""
    ifaces = interfaces(acc)
    try:
        if 'Text' in ifaces:
            n = Atspi.Text.get_character_count(acc)
            if n > 0:
                return Atspi.Text.get_text(acc, 0, min(n, TEXT_CAP))
        if 'Value' in ifaces:
            return str(Atspi.Value.get_current_value(acc))
    except Exception:
        pass
    return None


def describe(acc, path, ss):
    role = acc.get_role_name() or ''
    name = acc.get_name() or ''
    if not name:
        try:
            name = acc.get_description() or ''
        except Exception:
            name = ''
    el = {'path': path, 'role': role, 'name': name[:TEXT_CAP],
          'enabled': bool(ss.contains(S.ENABLED) or ss.contains(S.SENSITIVE)),
          'focused': bool(ss.contains(S.FOCUSED))}
    if is_password(acc):
        el['password'] = True
    else:
        v = text_of(acc)
        if v is not None and v != name:
            el['value'] = v
    try:
        r = acc.get_extents(Atspi.CoordType.WINDOW)
        el['x'], el['y'], el['w'], el['h'] = r.x, r.y, r.width, r.height
    except Exception:
        pass
    try:
        el['actions'] = action_names(acc)
    except Exception:
        el['actions'] = []
    el['editable'] = bool(ss.contains(S.EDITABLE))
    return el


def find_window(pid):
    """The active window of the app with this pid, else its first showing window."""
    desk = Atspi.get_desktop(0)
    for i in range(desk.get_child_count()):
        app = desk.get_child_at_index(i)
        try:
            if app is None or app.get_process_id() != pid:
                continue
        except Exception:
            continue
        wins = [app.get_child_at_index(j) for j in range(app.get_child_count())]
        wins = [w for w in wins if w is not None]
        for w in wins:
            ss = state(w)
            if ss and ss.contains(S.ACTIVE):
                return app, w
        for w in wins:
            ss = state(w)
            if ss and ss.contains(S.SHOWING):
                return app, w
    return None, None


def walk(win, limit):
    els, seen, truncated = [], 0, False
    stack = [(win, '')]
    while stack:
        acc, path = stack.pop()
        seen += 1
        if seen > MAX_NODES or len(els) >= limit:
            truncated = True
            break
        ss = state(acc)
        if ss is None or not ss.contains(S.SHOWING):
            continue
        if path:
            els.append(describe(acc, path, ss))
        if is_password(acc) or path.count('.') >= MAX_DEPTH:
            continue
        n = acc.get_child_count()
        for i in reversed(range(min(n, 500))):
            c = acc.get_child_at_index(i)
            if c is not None:
                stack.append((c, f'{path}.{i}' if path else str(i)))
    return els, truncated


def resolve(win, path):
    acc = win
    for part in path.split('.'):
        i = int(part)
        if i >= acc.get_child_count():
            return None
        acc = acc.get_child_at_index(i)
        if acc is None:
            return None
    return acc


PRESS = ('click', 'press', 'activate', 'toggle', 'jump', 'select')


def act(acc, action, text):
    ifaces = interfaces(acc)
    if action == 'press':
        names = action_names(acc)
        if not names:
            return 'This element has no press action.'
        i = next((names.index(n) for n in PRESS if n in names), 0)
        return None if Atspi.Action.do_action(acc, i) else 'The app refused the press.'
    if action == 'focus':
        return None if 'Component' in ifaces and Atspi.Component.grab_focus(acc) else 'The app refused the focus.'
    if action == 'set_text':
        if 'EditableText' not in ifaces:
            return 'This element does not take text.'
        return None if Atspi.EditableText.set_text_contents(acc, text) else 'The app refused the text.'
    return 'Unknown action.'


def main():
    op = sys.argv[1] if len(sys.argv) > 1 else ''
    args = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    if not bus_ok():
        return out({'ok': False, 'code': 'nobus', 'error': 'The accessibility bus (at-spi-bus-launcher) is not running.'})
    if op == 'probe':
        return out({'ok': True})
    pid = args.get('pid')
    if type(pid) is not int or pid <= 0:
        return out({'ok': False, 'code': 'bad', 'error': 'Bad pid.'})
    app, win = find_window(pid)
    if win is None:
        return out({'ok': False, 'code': 'nowin', 'error': 'The focused app shows no accessible window.'})
    title = win.get_name() or ''
    if op == 'list':
        limit = args.get('max')
        els, truncated = walk(win, limit if type(limit) is int and 0 < limit <= 1000 else 400)
        return out({'ok': True, 'app': app.get_name() or '', 'title': title, 'elements': els, 'truncated': truncated})
    if op == 'act':
        acc = resolve(win, str(args.get('path', '')))
        if acc is None or (acc.get_role_name() or '') != args.get('role') or (acc.get_name() or acc.get_description() or '') != args.get('name'):
            return out({'ok': False, 'code': 'stale', 'error': 'The element changed. List the elements again.'})
        err = act(acc, args.get('action'), args.get('text') or '')
        return out({'ok': err is None, **({'code': 'refused', 'error': err} if err else {})})
    out({'ok': False, 'code': 'bad', 'error': 'Unknown op.'})


try:
    main()
except Exception as e:
    out({'ok': False, 'code': 'failed', 'error': f'{e.__class__.__name__}: {str(e)[:200]}'})
