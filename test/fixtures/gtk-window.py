# Test window for the real elements run: a button that counts its presses into a label,
# a text field and a password field. Prints each change on stdout so the test can see it.
import sys
import gi
gi.require_version('Gtk', '3.0')
from gi.repository import Gtk

win = Gtk.Window(title='Pilot elements test')
win.set_default_size(420, 200)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=8)
label = Gtk.Label(label='Pressed 0')
button = Gtk.Button(label='Press me')
entry = Gtk.Entry()
entry.set_placeholder_text('Name')
secret = Gtk.Entry()
secret.set_visibility(False)
secret.set_text(sys.argv[1] if len(sys.argv) > 1 else 'hunter2-secret')
count = [0]


def pressed(_):
    count[0] += 1
    label.set_text(f'Pressed {count[0]}')
    print(f'pressed {count[0]}', flush=True)


button.connect('clicked', pressed)
entry.connect('changed', lambda e: print(f'text {e.get_text()}', flush=True))
for w in (label, button, entry, secret):
    box.pack_start(w, False, False, 0)
win.add(box)
win.connect('destroy', Gtk.main_quit)
win.show_all()
print('ready', flush=True)
Gtk.main()
