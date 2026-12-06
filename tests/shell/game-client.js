import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

Gtk.init();
const window = new Gtk.Window({title: 'Workspace motion test'});
window.fullscreen();
window.present();
new GLib.MainLoop(null, false).run();
