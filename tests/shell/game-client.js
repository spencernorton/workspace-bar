import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';

Gtk.init();
const window = new Gtk.Window({title: 'Workspace motion test'});
const content = new Gtk.DrawingArea();
content.set_draw_func((_area, cr, width, height) => {
    cr.setSourceRGB(0.05, 0.85, 0.15);
    cr.paint();
    cr.setSourceRGB(0.1, 0.2, 0.95);
    cr.rectangle(width / 2, 0, width / 2, height);
    cr.fill();
});
window.set_child(content);
window.fullscreen();
window.present();
new GLib.MainLoop(null, false).run();
