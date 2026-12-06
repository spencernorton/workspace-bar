// Runs the real extension.js and workspacesMenu.js against stub GNOME Shell
// modules: enable, clicks, the panel-wide scroll wiring, the sync guard, a
// rename through the menu, accent and setting changes, and disable. It checks
// the bookkeeping, not St rendering; a change is still tried in GNOME Shell.
//   node --test tests/*.test.mjs
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

// ---- Stub GNOME Shell -------------------------------------------------------

const emitters = new Set();
const problems = [];

// Signals, with GNOME Shell's signal tracker: in connectObject() the last
// argument owns the handlers, and destroying an owning actor drops them.
class Emitter {
    constructor() { this.handlers = []; emitters.add(this); }
    connect(signal, fn) { this.handlers.push({signal, fn, owner: null}); }
    connectObject(...args) {
        const owner = args.pop();
        for (let i = 0; i < args.length; i += 2)
            this.handlers.push({signal: args[i], fn: args[i + 1], owner});
    }
    disconnectObject(owner) { this.handlers = this.handlers.filter(h => h.owner !== owner); }
    emit(signal, ...args) {
        let result;
        for (const h of this.handlers.filter(h => h.signal === signal))
            result = h.fn(this, ...args);
        return result;
    }
}

class Actor extends Emitter {
    constructor(...args) {
        super();
        Object.assign(this, {children: [], parent: null, opacity: 255, style: null, _visible: true});
        this._init(...args);
    }
    _init({style_class: _styleClass, child, ...params} = {}) {
        if (child)
            this.add_child(child);
        Object.assign(this, params);
    }
    // Like Clutter: a visibility change must not start while another one on
    // the same actor is under way, and hiding the key focus moves it away.
    get visible() { return this._visible; }
    set visible(visible) {
        if (this._changing)
            problems.push(`${this.constructor.name} visibility changed while it was changing`);
        this._changing = true;
        this._visible = visible;
        if (!visible && this.contains(stage.key_focus))
            stage.grabFocus(null);
        this._changing = false;
    }
    get child() { return this.children[0] ?? null; }
    set(params) { Object.assign(this, params); }
    add_style_class_name() {}
    add_child(child) { this.children.push(child); child.parent = this; }
    insert_child_below(child, sibling) {
        assert.equal(child.parent, null);
        const index = this.children.indexOf(sibling);
        assert.notEqual(index, -1);
        this.children.splice(index, 0, child);
        child.parent = this;
    }
    remove_child(child) { this.children = this.children.filter(c => c !== child); child.parent = null; }
    add_effect_with_name(_name, effect) { this.effect = effect; effect.vfunc_set_actor(this); }
    remove_effect(effect) { assert.equal(this.effect, effect); effect.vfunc_set_actor(null); this.effect = null; }
    get_resource_scale() { return this.resourceScale ?? 1; }
    get_children() { return [...this.children]; }
    get_n_children() { return this.children.length; }
    [Symbol.iterator]() { return this.get_children()[Symbol.iterator](); }
    contains(actor) {
        for (let a = actor; a; a = a.parent) {
            if (a === this)
                return true;
        }
        return false;
    }
    destroy_all_children() { this.get_children().forEach(child => child.destroy()); }
    destroy() {
        if (this.destroyed)
            return;
        this.destroyed = true;
        this.emit('destroy');
        this.destroy_all_children();
        this.parent?.remove_child(this);
        emitters.forEach(emitter => emitter.disconnectObject(this));
    }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    is_mapped() { return this.visible; }
    set_pivot_point(x, y) { this.pivot = [x, y]; }
    set_scale(x, y) { this.scale = [x, y]; }
    set_size(w, h) { this.width = w; this.height = h; }
    remove_all_transitions() {}
    ease({onComplete, duration: _d, mode: _m, ...values}) { Object.assign(this, values); onComplete?.(); }
    grab_key_focus() { stage.grabFocus(this); }
    navigate_focus() { return false; }
    get_accessible() { return null; }
    // The top bar's text colour, as St would report it for a label.
    get_theme_node() { return {get_foreground_color: () => ({red: 238, green: 238, blue: 238})}; }
}

// How St colours text. An St.Label takes its colour from its parents
// whenever it is drawn. St.Button's own `label` is a bare text that St
// colours only when the button first appears or its style changes, not when
// the text is made: made on a button already on the stage, it stays black.
function inheritedColour(actor) {
    for (let a = actor.parent; a; a = a.parent) {
        const colour = a.style?.match(/(?:^|\s)color: (rgb\([^)]*\))/)?.[1];
        if (colour)
            return colour;
        if (a === panel)
            return 'top bar';
    }
    return null;
}

class BareText extends Actor {
    get colour() { return this.fixedColour ?? inheritedColour(this); }
}

class Label extends Actor {
    get colour() { return inheritedColour(this); }
    _init(params) { this._text = ''; this.bindings = []; super._init(params); }
    get text() { return this._text; }
    set text(text) { this._text = text; this.bindings.forEach(([target, property]) => (target[property] = text)); }
    bind_property(_source, target, property) { this.bindings.push([target, property]); }
}

class Entry extends Actor {
    _init(params) {
        this.clutter_text = Object.assign(new Actor(), {set_selection() {}});
        this.add_child(this.clutter_text);
        this.text = '';
        super._init(params);
    }
}

class Button extends Actor {
    get checked() { return Boolean(this._checked); }
    set checked(checked) {
        if (checked !== this.checked) {
            this._checked = checked;
            this.emit('notify::checked');
        }
    }
    get label() { return this._text?.text; }
    set label(text) {
        if (!this._text) {
            this._text = new BareText();
            this.add_child(this._text);
            if (inheritedColour(this._text))
                this._text.fixedColour = 'black';
        }
        this._text.text = text;
    }
    get style() { return this._style; }
    set style(style) {
        if (style !== this._style && this._text)
            delete this._text.fixedColour;
        this._style = style;
    }
}

class PanelButton extends Actor {
    _init(_alignment, name) {
        super._init({reactive: true, can_focus: true, track_hover: true, accessible_name: name});
        this.accessible_role = 'menu';
        this.menu = null;
        this.container = new Actor();
        this.container.add_child(this);
    }
    setMenu(menu) { this.menu = menu; }
    destroy() { this.menu?.destroy(); super.destroy(); this.container.destroy(); }
}

class PopupMenu extends Emitter {
    constructor(sourceActor) {
        super();
        Object.assign(this, {sourceActor, actor: new Actor(), box: new Actor(), isOpen: false});
        this.actor.add_child(this.box);
    }
    addMenuItem(item) { this.box.add_child(item.actor ?? item); }
    open() {
        if (!this.isOpen) {
            this.isOpen = true;
            this.emit('open-state-changed', true);
        }
    }
    close() {
        if (this.isOpen) {
            this.isOpen = false;
            this.emit('open-state-changed', false);
        }
    }
    toggle() {
        if (this.isOpen)
            this.close();
        else
            this.open();
    }
    destroy() { this.destroyed = true; this.actor.destroy(); }
}

class PopupMenuSection {
    constructor() { this.box = this.actor = new Actor(); }
    addMenuItem(item) { this.box.add_child(item); }
}

class PopupBaseMenuItem extends Actor {
    setOrnament(ornament) { this.ornament = ornament; }
}

// Every Settings object of a schema sees every change, as with dconf.
const dconf = new Map();
class Settings extends Emitter {
    static instances = [];
    constructor({schema_id: schema}) { super(); this.schema = schema; Settings.instances.push(this); }
    get(key) { return dconf.get(`${this.schema} ${key}`); }
    set(key, value) {
        dconf.set(`${this.schema} ${key}`, value);
        Settings.instances.filter(s => s.schema === this.schema).forEach(s => s.emit(`changed::${key}`, key));
    }
    get_strv(key) { return [...this.get(key) ?? []]; }
    set_strv(key, value) { this.set(key, [...value]); }
    get_boolean(key) { return Boolean(this.get(key)); }
    set_boolean(key, value) { this.set(key, value); }
}

const window = (options = {}) => ({skip_taskbar: false, is_on_all_workspaces: () => false, ...options});

class Workspace extends Emitter {
    constructor(manager, windows) { super(); Object.assign(this, {manager, windows}); }
    index() { return this.manager.workspaces.indexOf(this); }
    list_windows() { return this.windows; }
    activate(time) {
        this.activatedAt = time;
        this.manager.active = this.manager.workspaces.indexOf(this);
        this.manager.emit('workspace-switched');
    }
}

class WorkspaceManager extends Emitter {
    constructor() { super(); Object.assign(this, {active: 0, workspaces: [], n_workspaces: 0}); }
    get nWorkspaces() { return this.n_workspaces; }
    setWorkspaces(windowsPerWorkspace) {
        this.workspaces = windowsPerWorkspace.map(windows => new Workspace(this, windows));
        this.n_workspaces = this.workspaces.length;
    }
    get_workspace_by_index(index) { return index < this.n_workspaces ? this.workspaces[index] : null; }
    get_active_workspace_index() { return this.active; }
}

class Stage extends Actor {
    get keyFocus() { return this.key_focus; }
    grabFocus(actor) { this.key_focus = actor; this.emit('notify::key-focus'); }
}
const stage = new Stage({key_focus: null});
const gpuContext = {get_latest_sync_fd: () => -1};
stage.context = {get_backend: () => ({get_cogl_context: () => gpuContext})};

const themeContext = Object.assign(new Emitter(), {
    accent: {red: 119, green: 100, blue: 216, alpha: 255},
    get_accent_color() { return [this.accent, {red: 255, green: 255, blue: 255, alpha: 255}]; },
});

const manager = new WorkspaceManager();
manager.setWorkspaces([[window()], [window(), window()], [window({skip_taskbar: true})], []]);
const display = new Emitter();
globalThis.global = {stage, display, workspace_manager: manager, workspaceManager: manager, get_current_time: () => 1234};
global.get_window_actors = () => [];

const panel = new Actor();
panel._leftBox = new Actor();
panel.add_child(panel._leftBox);
panel.statusArea = {activities: new PanelButton(0, 'Activities')};
panel._leftBox.add_child(panel.statusArea.activities.container);
panel.addToStatusArea = (role, indicator, position, box) => {
    assert.equal(box, 'left');
    panel._leftBox.children.splice(position, 0, indicator.container);
    indicator.container.parent = panel._leftBox;
    panel.statusArea[role] = indicator;
    indicator.connect('destroy', () => delete panel.statusArea[role]);
};
const origAnimateSwitch = function (_from, _to, _direction, onComplete) {
    this._prepareWorkspaceSwitch();
    const monitor = this._switchData.monitors[0];
    monitor.ease_property('progress', 1, {
        onComplete: () => {
            this._finishWorkspaceSwitch(this._switchData);
            onComplete?.();
        },
    });
};
const origSwitchBegin = function () {
    this._prepareWorkspaceSwitch();
    this._switchData.baseMonitorGroup = this._switchData.monitors[0];
};
const origFinishSwitch = function () {
    this._switchData.monitors.forEach(m => m.destroy());
    this._switchData = null;
};
const wm = {
    scrolled: [],
    handleWorkspaceScroll(event) { this.scrolled.push(event); return 'scroll handled'; },
    _workspaceAnimation: Object.assign(Object.create({
        cancelSwitchAnimation() { this._finishWorkspaceSwitch(this._switchData); },
        animateSwitch: origAnimateSwitch,
        _switchWorkspaceBegin: origSwitchBegin,
        _finishWorkspaceSwitch: origFinishSwitch,
        _prepareWorkspaceSwitch() {
            const monitorGroup = Object.assign(new Actor(), {
                index: 0,
                progress: 0,
                _container: new Actor({x: 0}),
                ease_property(prop, target, params) {
                    this[prop] = 0.5;
                    this.emit(`notify::${prop}`);
                    this[prop] = target;
                    this.emit(`notify::${prop}`);
                    params.onComplete?.();
                },
                get_transition() {
                    assert.ok(!this.destroyed, 'read transition on a disposed monitor group');
                    return {
                        set_duration() {},
                        set_progress_mode() {},
                        set_cubic_bezier_progress() {},
                    };
                },
            });
            monitorGroup.add_child(monitorGroup._container);
            monitorGroup.add_child(new Actor()); // Shell's sticky windows sit above the slide.
            this._switchData = {monitors: [monitorGroup], inProgress: false};
        },
    }), {_swipeTracker: {enabled: true}, _switchData: null}),
};
const origPrepareSwitch = wm._workspaceAnimation._prepareWorkspaceSwitch;
const layoutManager = {primaryIndex: 0, monitors: [{width: 1920, height: 1080}]};
const shellExtension = {enabled: true};

class Timeline extends Emitter {
    constructor({actor}) { super(); actor.timeline = this; }
    is_playing() { return this.playing; }
    start() { this.playing = true; }
    stop() { this.playing = false; }
}

class GLSLEffect {
    constructor() { this._init(); }
    _init() { this.uploads = []; this.repaints = 0; }
    get_uniform_location() { return 0; }
    vfunc_set_actor(actor) { this.actor = actor; }
    get_actor() { return this.actor; }
    set_uniform_float(_location, _size, values) { this.uploads.push(values); }
    queue_repaint() { this.repaints++; }
}

globalThis.__stubs = {
    Atk: {Role: {PUSH_BUTTON: 'push button', TOOL_BAR: 'tool bar'}},
    Cogl: {SnippetHook: {FRAGMENT: 0}},
    GLib: {
        get_monotonic_time: () => performance.now() * 1000,
        PollFD: class { constructor(params) { Object.assign(this, params); } },
        IOCondition: {IN: 1},
        poll: () => 1,
        close() {},
    },
    Clutter: {
        Actor,
        ActorAlign: {FILL: 0, START: 1, END: 2, CENTER: 3},
        AnimationMode: {EASE_OUT_QUAD: 1, EASE_OUT_CUBIC: 2, CUBIC_BEZIER: 3},
        BinLayout: class {},
        Timeline,
        TextDirection: {RTL: 2},
        get_default_text_direction: () => 1,
        BUTTON_PRIMARY: 1,
        BUTTON_SECONDARY: 3,
        EVENT_PROPAGATE: false,
        EVENT_STOP: true,
        KEY_e: 101,
    },
    Gio: {Settings},
    GObject: {registerClass: (klass, maybeKlass) => maybeKlass ?? klass, signals: Symbol('signals'), BindingFlags: {DEFAULT: 0}},
    Graphene: {Point: class { constructor(params = {}) { Object.assign(this, params); } }},
    Meta: {
        MotionDirection: {UP: 0, DOWN: 1, LEFT: 2, RIGHT: 3, UP_LEFT: 4, UP_RIGHT: 5, DOWN_LEFT: 6, DOWN_RIGHT: 7},
        WindowType: {NORMAL: 0, DESKTOP: 1},
        WindowClientType: {WAYLAND: 0, X11: 1},
    },
    Shell: {Stack: Actor, GLSLEffect, WindowTracker: {get_default: () => ({get_window_app: () => null})}},
    St: {
        Settings: {get: () => ({enable_animations: true, slow_down_factor: 1})},
        Bin: Actor, BoxLayout: Actor, Button, Entry, Label, ScrollView: Actor, Widget: Actor,
        ButtonMask: {ONE: 1}, DirectionType: {TAB_FORWARD: 0}, Side: {TOP: 0},
        ThemeContext: {get_for_stage: () => themeContext},
    },
    'ui/main.js': {layoutManager, panel, wm, extensionManager: {lookup: () => shellExtension}},
    'ui/panelMenu.js': {Button: PanelButton},
    'ui/popupMenu.js': {Ornament: {NONE: 0, CHECK: 2}, PopupBaseMenuItem, PopupMenu, PopupMenuSection},
    'misc/animationUtils.js': {ensureActorVisibleInScrollView: () => {}},
    'extensions/extension.js': {Extension: class { constructor(metadata) { this.uuid = metadata.uuid; } }},
};

// ---- Load the real modules against the stubs --------------------------------

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'workspace-bar-'));
writeFileSync(join(dir, 'package.json'), '{"type": "module"}\n');
for (const [name, exports] of Object.entries(globalThis.__stubs)) {
    const path = name.endsWith('.js') ? join(dir, 'shell', name) : join(dir, 'gi', `${name}.js`);
    mkdirSync(dirname(path), {recursive: true});
    writeFileSync(path, name.endsWith('.js')
        ? `export const {${Object.keys(exports).join(', ')}} = globalThis.__stubs['${name}'];\n`
        : `export default globalThis.__stubs.${name};\n`);
}
for (const file of ['extension.js', 'workspacesMenu.js', 'model.js']) {
    writeFileSync(join(dir, file), readFileSync(join(root, file), 'utf8')
        .replace(/'gi:\/\/(\w+)'/g, "'./gi/$1.js'")
        .replace(/'resource:\/\/\/org\/gnome\/shell\/([\w/.]+)'/g, "'./shell/$1'"));
}
const {default: WorkspaceBarExtension} = await import(pathToFileURL(join(dir, 'extension.js')).href);

// ---- The tests ---------------------------------------------------------------

const uuid = 'workspace-bar@spencercnorton.github.io';
const extension = new WorkspaceBarExtension({uuid});
const wmSettings = new Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
const mutterSettings = new Settings({schema_id: 'org.gnome.mutter'});
const bar = () => panel.statusArea[uuid];
const buttons = () => bar().get_children()[0].get_children();
const menuItems = () => [...bar().menu.box.children[0].children[0]];
const PURPLE_PILL = 'background-color: rgb(21,18,39);';
const pills = () => buttons().map(b => b.child);
const labels = () => pills().map(pill => pill.child);
const names = () => labels().map(label => label.text);
const colours = () => labels().map(label =>
    label.style?.match(/color: (rgb\([^)]*\))/)?.[1] ?? label.colour);

wmSettings.set_strv('workspace-names', ['Home', 'Code', 'Media']);

test('enable puts one button per workspace first in the top bar', () => {
    extension.enable();

    assert.ok(bar());
    assert.equal(panel._leftBox.children[0], bar().container);
    assert.deepEqual(names(), ['Home', 'Code', 'Media', 'Workspace 4']);
    assert.deepEqual(colours(), ['rgb(173,162,232)', 'top bar', 'top bar', 'top bar']);
    assert.deepEqual(buttons().map(b => b.accessible_name), [
        'Workspace 1: Home, active, occupied',
        'Workspace 2: Code, inactive, occupied',
        'Workspace 3: Media, inactive, empty',
        'Workspace 4: Workspace 4, inactive, empty',
    ]);
    assert.deepEqual(pills().map(p => p.style), [PURPLE_PILL, null, null, null]);
    assert.deepEqual(buttons().map(b => b.style), [null, null, null, null]);
    assert.deepEqual(labels().map(l => l.opacity), [255, 255, 166, 166]);
    assert.deepEqual(pills().map(p => p.opacity), [255, 255, 255, 255]);
    assert.deepEqual(buttons().map(b => b.opacity), [255, 255, 255, 255]);
    // The menu stays empty until opened the first time (lazy population).
    assert.equal(menuItems().length, 0);
    bar().menu.open();
    assert.deepEqual(menuItems().map(item => item.label.text), ['Home', 'Code', 'Media', 'Workspace 4']);
    assert.deepEqual(menuItems().map(item => item.ornament), [2, 0, 0, 0]);
    bar().menu.close();
});

test('the container takes no input and is not announced as a menu', () => {
    assert.equal(bar().reactive, false);
    assert.equal(bar().can_focus, false);
    assert.equal(bar().track_hover, false);
    assert.equal(bar().accessible_role, 'tool bar');
});

test('the Activities button is hidden, not its container', () => {
    assert.equal(panel.statusArea.activities.visible, false);
    assert.equal(panel.statusArea.activities.container.visible, true);
});

test('a click switches workspace and the pill follows', () => {
    buttons()[2].emit('clicked');
    assert.equal(manager.active, 2);
    assert.equal(manager.workspaces[2].activatedAt, 1234);
    assert.deepEqual(pills().map(p => p.style), [null, null, PURPLE_PILL, null]);
    assert.deepEqual(labels().map(l => l.opacity), [255, 255, 255, 166]);
});

test('a secondary click or the menu key opens the menu; a primary click on the gaps does not', () => {
    const box = bar().get_children()[0];
    assert.equal(box.reactive, true);
    assert.equal(box.emit('button-press-event', {get_button: () => 1}), false);
    assert.equal(bar().menu.isOpen, false);
    assert.equal(box.emit('button-press-event', {get_button: () => 3}), true);
    assert.equal(bar().menu.isOpen, true);
    bar().menu.close();
    buttons()[0].emit('popup-menu');
    assert.equal(bar().menu.isOpen, true);
    bar().menu.close();
});

test('scrolling anywhere on the panel goes to GNOME\'s workspace scroll', () => {
    const event = {type: 'scroll'};
    assert.equal(panel.handlers.filter(h => h.signal === 'scroll-event').length, 1);
    assert.equal(panel.emit('scroll-event', event), 'scroll handled');
    assert.deepEqual(wm.scrolled, [event]);
});

test('a sync while a workspace is being removed waits for the rebuild', () => {
    const before = buttons();
    manager.n_workspaces = 3;
    assert.doesNotThrow(() => display.emit('restacked'));
    assert.doesNotThrow(() => manager.emit('workspace-switched'));
    assert.deepEqual(buttons(), before);

    manager.setWorkspaces([[window()], [window()], []]);
    manager.active = 0;
    manager.emit('notify::n-workspaces');
    assert.deepEqual(names(), ['Home', 'Code', 'Media']);
    assert.equal(menuItems().length, 3);
    assert.ok(before.every(b => b.destroyed));
});

test('names keep the top bar colour when the workspace count changes', () => {
    for (const count of [5, 4]) {
        manager.setWorkspaces([[window()], ...Array.from({length: count - 1}, () => [])]);
        manager.emit('notify::n-workspaces');
        assert.deepEqual(colours(), ['rgb(173,162,232)', ...Array(count - 1).fill('top bar')]);
    }
});

test('a rename in the menu writes only that workspace to workspace-names', () => {
    manager.setWorkspaces([[window()], [], [], []]);
    manager.emit('notify::n-workspaces');
    wmSettings.set_strv('workspace-names', ['Home']);

    const item = menuItems()[2];
    item._editButton.checked = true;
    assert.equal(stage.key_focus, item._entry.clutter_text);
    item._entry.text = '  Media ';
    item._entry.clutter_text.emit('activate');

    assert.deepEqual(wmSettings.get_strv('workspace-names'), ['Home', '', 'Media']);
    assert.equal(item.label.text, 'Media');
    assert.equal(item._editButton.checked, false);
    assert.equal(item._entry.visible, false);
    assert.deepEqual(names(), ['Home', 'Workspace 2', 'Media', 'Workspace 4']);
    // Hiding the focused entry, and unchecking the edit button, must not
    // re-enter the end of editing.
    assert.deepEqual(problems, []);
});

test('a menu item switches to its workspace', () => {
    menuItems()[3].emit('activate', {get_time: () => 99});
    assert.equal(manager.active, 3);
    assert.deepEqual(menuItems().map(item => item.ornament), [0, 0, 0, 2]);
});

test('the pill follows an accent colour change', () => {
    themeContext.accent = {red: 48, green: 130, blue: 128, alpha: 255};
    themeContext.emit('changed');
    assert.equal(pills()[3].style, 'background-color: rgb(9,23,23);');
    assert.equal(colours()[3], 'rgb(131,180,179)');
});

test('with dynamic workspaces the trailing empty workspace gets no button', () => {
    manager.workspaces[0].activate(1);
    mutterSettings.set_boolean('dynamic-workspaces', true);
    assert.deepEqual(buttons().map(b => b.visible), [true, true, true, false]);
    mutterSettings.set_boolean('dynamic-workspaces', false);
    assert.deepEqual(buttons().map(b => b.visible), [true, true, true, true]);
});

test('workspace switch animation hooks animateSwitch and restores on disable', () => {
    assert.notEqual(wm._workspaceAnimation.animateSwitch, origAnimateSwitch);
    assert.notEqual(wm._workspaceAnimation._prepareWorkspaceSwitch, origPrepareSwitch);
    let completed = false;
    wm._workspaceAnimation.animateSwitch(0, 1, 3, () => { completed = true; });
    assert.equal(completed, true);
    assert.equal(wm._workspaceAnimation._switchData, null);
    assert.equal(wm._workspaceAnimation._swipeTracker.enabled, true);
});

test('interleaved switch progress, cancellations and direct jumps only select the active name', () => {
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    const assertSelection = () => {
        assert.deepEqual(pills().map(pill => Boolean(pill.style)),
            buttons().map((_, i) => i === manager.active));
        assert.deepEqual(labels().map(label => Boolean(label.style)),
            buttons().map((_, i) => i === manager.active));
    };
    for (const index of [0, 3, 1, 3, 2, 0]) {
        buttons()[index].emit('clicked');
        for (const progress of [0.8, 0.5, 0.1]) {
            monitor.progress = progress;
            monitor.emit('notify::progress');
            assertSelection();
        }
    }
    controller._finishWorkspaceSwitch(controller._switchData);
    assertSelection();
});

test('a 240 Hz display holds a 60 Hz swipe between samples, reverses and goes idle', t => {
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    const viewport = monitor._container.parent;
    assert.equal(viewport, monitor.get_children()[0]);
    assert.equal(viewport.clip_to_allocation, true);
    assert.deepEqual([viewport.width, viewport.height], [1920, 1080]);
    let time = 0;
    t.mock.method(globalThis.__stubs.GLib, 'get_monotonic_time', () => time);
    const paint = (frame, x) => {
        time = frame * 4167; // one 240 Hz frame in microseconds, rounded
        if (x !== undefined) {
            monitor._container.x = x;
            monitor.emit('notify::progress');
        }
        if (monitor.timeline.is_playing())
            monitor.timeline.emit('new-frame');
    };
    try {
        paint(0, 0);
        for (let frame = 1; frame < 4; frame++)
            paint(frame);
        paint(4, -16);
        const effect = viewport.effect;
        const expectedReach = 8 * 16 / 16.668;
        assert.deepEqual(effect.uploads, [[-1 / viewport.width, 0, expectedReach]]);
        for (let frame = 5; frame < 12; frame++) {
            paint(frame, frame === 8 ? -32 : undefined);
            assert.equal(viewport.effect, effect);
        }
        assert.equal(effect.uploads.length, 1);
        assert.equal(effect.repaints, 1);
        paint(12, -16);
        assert.deepEqual(effect.uploads[1], [1 / viewport.width, 0, expectedReach]);
        for (let frame = 13; frame <= 19; frame++)
            paint(frame);
        assert.ok(effect.uploads.at(-1)[2] > 0 && effect.uploads.at(-1)[2] < expectedReach);
        for (let frame = 20; frame <= 24; frame++)
            paint(frame);
        assert.equal(viewport.effect, null);
        assert.equal(monitor.timeline.is_playing(), false);
    } finally {
        controller._finishWorkspaceSwitch(controller._switchData);
    }
});

test('a late GPU submission sheds blur for one switch and closes each fence', t => {
    const {GLib} = globalThis.__stubs;
    const controller = wm._workspaceAnimation;
    let time = 0;
    let nextFd = 10;
    let ready = true;
    const closed = [];
    t.mock.method(GLib, 'get_monotonic_time', () => time);
    t.mock.method(gpuContext, 'get_latest_sync_fd', () => nextFd++);
    t.mock.method(GLib, 'close', fd => closed.push(fd));
    t.mock.method(GLib, 'poll', (fence, count, timeout) => {
        assert.equal(count, 1);
        assert.equal(timeout, 0);
        fence.revents = ready ? GLib.IOCondition.IN : 0;
        return ready ? 1 : 0;
    });
    const paint = (monitor, x) => {
        monitor._container.x = x;
        monitor.emit('notify::progress');
        monitor.timeline.emit('new-frame');
        time += 8500;
        return monitor._container.parent.effect;
    };
    controller._switchWorkspaceBegin({}, 0);
    const first = controller._switchData.monitors[0];
    paint(first, 0);
    assert.ok(paint(first, -30));
    ready = false;
    assert.equal(paint(first, -60), null);
    ready = true;
    assert.equal(paint(first, -90), null);
    controller._finishWorkspaceSwitch(controller._switchData);
    assert.deepEqual(closed, [10, 11]);

    controller._switchWorkspaceBegin({}, 0);
    const second = controller._switchData.monitors[0];
    paint(second, 0);
    assert.ok(paint(second, -30));
    controller._finishWorkspaceSwitch(controller._switchData);
    assert.deepEqual(closed, [10, 11, 12, 13]);
});

test('a ready fence reveals a held trail and a flick after a pause uses the input interval', t => {
    const {GLib} = globalThis.__stubs;
    let now = 0;
    t.mock.method(GLib, 'get_monotonic_time', () => now);
    t.mock.method(gpuContext, 'get_latest_sync_fd', () => 12);
    t.mock.method(GLib, 'poll', fence => { fence.revents = GLib.IOCondition.IN; return 1; });
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    const paint = (time, position) => {
        now = time;
        if (position !== undefined) {
            monitor._container.x = position;
            monitor.emit('notify::progress');
        }
        if (monitor.timeline.is_playing())
            monitor.timeline.emit('new-frame');
        return monitor._container.parent.effect;
    };
    try {
        paint(0, 0);
        assert.ok(!paint(4167, -4));
        assert.ok(paint(8334)); // The GPU became ready between input events.
        paint(16668, -12);
        assert.equal(paint(62000), null);
        assert.ok(paint(516668, -8).uploads.at(-1)[0] > 0); // First movement after the hold.
        paint(520835, -6);
        assert.equal(paint(600000), null);
        assert.equal(paint(1000000, -4), null); // A two-pixel nudge after a pause stays sharp.
        assert.ok(paint(1016668, -20).uploads.at(-1)[0] < 0);
    } finally {
        controller._finishWorkspaceSwitch(controller._switchData);
    }
});

test('disable restores Activities and leaves no handler or actor behind', () => {
    const menuActor = bar().menu.actor;
    extension.disable();

    assert.equal(bar(), undefined);
    assert.equal(wm._workspaceAnimation.animateSwitch, origAnimateSwitch);
    assert.equal(wm._workspaceAnimation._prepareWorkspaceSwitch, origPrepareSwitch);
    assert.equal(wm._workspaceAnimation._switchWorkspaceBegin, origSwitchBegin);
    assert.equal(wm._workspaceAnimation._finishWorkspaceSwitch, origFinishSwitch);
    assert.equal(panel.statusArea.activities.visible, true);
    assert.deepEqual(panel._leftBox.children, [panel.statusArea.activities.container]);
    assert.ok(menuActor.destroyed);
    // Destroyed actors may keep their own handlers; nothing else may keep any.
    for (const emitter of emitters) {
        if (!emitter.destroyed) {
            assert.deepEqual(emitter.handlers.map(h => h.signal), [],
                `handlers left on a ${emitter.constructor.name}`);
        }
    }
    assert.equal(panel.emit('scroll-event', {}), undefined);
    assert.deepEqual(problems, []);
});

test('enable and disable again, with Activities already hidden by someone else', () => {
    panel.statusArea.activities.hide();
    extension.enable();
    assert.equal(buttons().length, 4);
    extension.disable();
    assert.equal(panel.statusArea.activities.visible, false);
    panel.statusArea.activities.show();
});

test('repeated lifecycle calls own one bar and restore only the Activities actor they hid', () => {
    const activities = panel.statusArea.activities;
    extension.disable();
    extension.enable();
    const first = bar();
    extension.enable();
    assert.equal(bar(), first);
    extension.disable();
    activities.hide();
    extension.disable();
    assert.equal(activities.visible, false);

    shellExtension.enabled = false;
    extension.enable();
    assert.equal(bar(), undefined);
    shellExtension.enabled = true;
    delete panel.statusArea.activities;
    extension.enable();
    extension.disable();
    panel.statusArea.activities = activities;
    activities.show();
    extension.enable();
    const replacement = new PanelButton(0, 'Replacement Activities');
    replacement.hide();
    panel.statusArea.activities = replacement;
    extension.disable();
    assert.equal(activities.visible, false);
    assert.equal(replacement.visible, false);
    panel.statusArea.activities = activities;
    activities.show();
    replacement.destroy();
});

test('disabling mid-gesture releases the GPU fence and restores the original stacking order', t => {
    const closed = [];
    t.mock.method(gpuContext, 'get_latest_sync_fd', () => 20);
    t.mock.method(globalThis.__stubs.GLib, 'close', fd => closed.push(fd));
    extension.enable();
    wm._workspaceAnimation._switchWorkspaceBegin({}, 0);
    const monitor = wm._workspaceAnimation._switchData.monitors[0];
    const [viewport, sticky] = monitor.get_children();
    monitor.emit('notify::progress');
    monitor.timeline.emit('new-frame');
    extension.disable();
    assert.ok(!monitor.handlers.some(h => h.signal === 'notify::progress'));
    assert.deepEqual(monitor.get_children(), [monitor._container, sticky]);
    assert.ok(viewport.destroyed);
    assert.ok(!monitor._container.destroyed);
    wm._workspaceAnimation._finishWorkspaceSwitch(wm._workspaceAnimation._switchData);
    assert.deepEqual(closed, [20]);
});

test('a later prototype hook is called while enabled and remains visible after disable', t => {
    const controller = wm._workspaceAnimation;
    extension.enable();
    let calls = 0;
    t.mock.method(Object.getPrototypeOf(controller), '_prepareWorkspaceSwitch', function (...args) {
        calls++;
        return origPrepareSwitch.apply(this, args);
    });
    controller.animateSwitch(0, 1, 0);
    extension.disable();
    assert.equal(Object.hasOwn(controller, '_prepareWorkspaceSwitch'), false);
    controller.animateSwitch(1, 0, 0);
    assert.equal(calls, 2);
});

test('external bar destruction restores the scene even when closing its fence fails', t => {
    const controller = wm._workspaceAnimation;
    t.mock.method(gpuContext, 'get_latest_sync_fd', () => 21);
    const close = t.mock.method(globalThis.__stubs.GLib, 'close', () => { throw Error('close failed'); });
    const warning = t.mock.method(console, 'warn', () => {});
    extension.enable();
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    monitor.emit('notify::progress');
    monitor.timeline.emit('new-frame');
    bar().destroy();
    assert.equal(panel.statusArea.activities.visible, true);
    assert.equal(monitor._container.parent, monitor);
    assert.equal(controller._prepareWorkspaceSwitch, origPrepareSwitch);
    controller._finishWorkspaceSwitch(controller._switchData);
    extension.disable();
    assert.equal(close.mock.callCount(), 1);
    assert.equal(warning.mock.callCount(), 1);
});

test('games on any workspace avoid blur capture, including for direct gestures', t => {
    const controller = wm._workspaceAnimation;
    const window = {
        skip_taskbar: false,
        is_fullscreen: () => false,
        get_window_type: () => globalThis.__stubs.Meta.WindowType.NORMAL,
        get_client_type: () => globalThis.__stubs.Meta.WindowClientType.X11,
        is_override_redirect: () => false,
        get_monitor: () => 0,
        get_frame_rect: () => ({width: 640, height: 480}),
        get_wm_class: () => null,
        get_wm_class_instance: () => null,
    };
    let info;
    let surface;
    t.mock.method(global, 'get_window_actors', () => [{meta_window: surface}]);
    t.mock.method(globalThis.__stubs.Shell.WindowTracker, 'get_default', () => ({
        get_window_app: () => ({get_app_info: () => info}),
    }));
    extension.enable();
    try {
        for (const [changes, categories, light] of [
            [{}, 'Graphics;Game;', true],
            [{is_fullscreen: () => true}, 'Video;', true],
            [{get_wm_class: () => 'steam_app_123'}, null, true],
            [{get_wm_class_instance: () => 'render.EXE'}, null, true],
            [{get_frame_rect: () => ({width: 1280, height: 720})}, null, true],
            [{get_window_type: () => globalThis.__stubs.Meta.WindowType.DESKTOP, is_fullscreen: () => true}, null, false],
            [{get_client_type: () => globalThis.__stubs.Meta.WindowClientType.WAYLAND,
                get_frame_rect: () => ({width: 1920, height: 1080})}, null, false],
            [{}, null, false],
            [{get_wm_class: () => 'editor.exe'}, 'Office;', false],
            [{skip_taskbar: true}, 'Game;', false],
        ]) {
            surface = {...window, ...changes};
            info = categories && {get_categories: () => categories};
            controller._switchWorkspaceBegin({}, 0);
            const monitor = controller._switchData.monitors[0];
            assert.equal(monitor._container.parent === monitor, light);
            controller._finishWorkspaceSwitch(controller._switchData);
        }
    } finally {
        extension.disable();
    }
});
