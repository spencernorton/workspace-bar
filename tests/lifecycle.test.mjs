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
        while (args.length) {
            const [signal, fn] = args.splice(0, 2);
            if (typeof args[0] === 'number')
                args.shift(); // Connect flags.
            this.handlers.push({signal, fn, owner});
        }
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
    get_paint_opacity() { return this.opacity; }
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
    is_in_clone_paint() { return Boolean(this.cloned); }
    set_pivot_point(x, y) { this.pivot = [x, y]; }
    set_scale(x, y) { this.scale = [x, y]; }
    set_size(w, h) { this.width = w; this.height = h; }
    remove_all_transitions() {}
    ease({onComplete, duration: _d, mode: _m, ...values}) { Object.assign(this, values); onComplete?.(); }
    grab_key_focus() { stage.grabFocus(this); }
    navigate_focus() { return false; }
    get_accessible() { return null; }
    // The top bar's text colour, as St would report it for a label.
    get_theme_node() {
        return {
            get_foreground_color: () => ({red: 238, green: 238, blue: 238}),
            get_background_color: () => ({alpha: this.backgroundAlpha ?? 255}),
        };
    }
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
// One view per monitor, at 120 Hz.
stage.peek_stage_views = () => layoutManager.monitors.map(({x, y, geometry_scale: scale}) => ({
    get_layout: rect => Object.assign(rect, {x, y}),
    get_refresh_rate: () => 120,
    get_scale: () => scale,
}));
const windowGroup = new Actor();

const themeContext = Object.assign(new Emitter(), {
    accent: {red: 119, green: 100, blue: 216, alpha: 255},
    get_accent_color() { return [this.accent, {red: 255, green: 255, blue: 255, alpha: 255}]; },
});

const manager = new WorkspaceManager();
manager.setWorkspaces([[window()], [window(), window()], [window({skip_taskbar: true})], []]);
const display = new Emitter();
globalThis.global = {stage, display, window_group: windowGroup, workspace_manager: manager, workspaceManager: manager, get_current_time: () => 1234};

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
// Set to leave a switch running, for a test to tick by hand.
let heldSwitch = false;
class Transition extends Emitter {
    constructor(from, to) { super(); Object.assign(this, {from, to, elapsed: 0, playing: true, mode: 3}); }
    get_interval() { return {peek_initial_value: () => this.from, peek_final_value: () => this.to}; }
    get_actor() { return null; }
    get_duration() { return this.duration; }
    set_duration(duration) { this.duration = duration; }
    set_cubic_bezier_progress() {}
    get_elapsed_time() { return this.elapsed; }
    get_progress_mode() { return this.mode; }
    is_playing() { return this.playing; }
}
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
                    if (heldSwitch) {
                        this.transition = new Transition(this[prop], target);
                        return;
                    }
                    this[prop] = 0.5;
                    this.emit(`notify::${prop}`);
                    this[prop] = target;
                    this.emit(`notify::${prop}`);
                    params.onComplete?.();
                },
                get_transition() {
                    assert.ok(!this.destroyed, 'read transition on a disposed monitor group');
                    return this.transition ?? null;
                },
            });
            monitorGroup._workspaceGroups = [0, 2020, 4040].map(x =>
                new Actor({x, y: 0, width: 1920, height: 1080}));
            for (const group of monitorGroup._workspaceGroups)
                monitorGroup._container.add_child(group);
            monitorGroup.add_child(monitorGroup._container);
            monitorGroup.add_child(new Actor()); // Shell's sticky windows sit above the slide.
            this._switchData = {monitors: [monitorGroup], inProgress: false};
        },
    }), {_swipeTracker: {enabled: true}, _switchData: null}),
};
const origPrepareSwitch = wm._workspaceAnimation._prepareWorkspaceSwitch;
const layoutManager = Object.assign(new Emitter(), {
    primaryIndex: 0, monitors: [{index: 0, x: 0, y: 0, width: 1920, height: 1080, geometry_scale: 1}],
});
const motionSettings = Object.assign(new Emitter(), {enable_animations: true, slow_down_factor: 1});
const memoryMonitor = new Emitter();
const shellExtension = {enabled: true};

class Timeline extends Emitter {
    constructor({actor}) { super(); actor.timeline = this; }
    is_playing() { return this.playing; }
    start() { this.playing = true; }
    stop() { this.playing = false; }
    get_delta() { return this.delta ?? 0; }
}

class Effect {
    repaints = 0;
    vfunc_set_actor(actor) { this.actor = actor; }
    get_actor() { return this.actor; }
    queue_repaint() { this.repaints++; }
}

class PaintNode {
    constructor(target) { this.target = target; this.children = []; }
    add_child(child) { this.children.push(child); }
    add_rectangle() {}
}

globalThis.__stubs = {
    Atk: {Role: {PUSH_BUTTON: 'push button', TOOL_BAR: 'tool bar'}},
    Cogl: {BufferBit: {COLOR: 1}, SnippetHook: {FRAGMENT: 0}},
    GLib: {
        usleep() {},
        get_monotonic_time: () => performance.now() * 1000,
        PRIORITY_LOW: 300, SOURCE_REMOVE: false, SOURCE_CONTINUE: true,
        idle_add() {}, timeout_add() {}, Source: {remove() {}},
        // Timers of whole seconds fire at 250 ms past each one.
        timeout_add_seconds: () => 1,
        MainContext: {default: () => ({find_source_by_id: () => ({get_ready_time: () => 7_250_000})})},
    },
    Clutter: {
        Effect,
        EffectPaintFlags: {ACTOR_DIRTY: 1, BYPASS_EFFECT: 2},
        ActorNode: PaintNode,
        LayerNode: {new_to_framebuffer: target => new PaintNode(target)},
        PipelineNode: {new: pipeline => new PaintNode(pipeline)},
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
    Gio: {Settings, MemoryMonitor: {dup_default: () => memoryMonitor}},
    GObject: {registerClass: (klass, maybeKlass) => maybeKlass ?? klass, signals: Symbol('signals'), BindingFlags: {DEFAULT: 0}, ConnectFlags: {AFTER: 1}},
    Graphene: {Point: class { constructor(params = {}) { Object.assign(this, params); } }},
    Meta: {
        MotionDirection: {UP: 0, DOWN: 1, LEFT: 2, RIGHT: 3, UP_LEFT: 4, UP_RIGHT: 5, DOWN_LEFT: 6, DOWN_RIGHT: 7},
    },
    Mtk: {Rectangle: class { constructor(params = {}) { Object.assign(this, params); } }, RegionOverlap: {OUT: 0, IN: 1, PART: 2}},
    Shell: {Stack: Actor},
    St: {
        Settings: {get: () => motionSettings},
        Bin: Actor, BoxLayout: Actor, Button, Entry, Label, ScrollView: Actor, Widget: Actor,
        ButtonMask: {ONE: 1}, DirectionType: {TAB_FORWARD: 0}, Side: {TOP: 0},
        ThemeContext: {get_for_stage: () => themeContext},
    },
    'ui/main.js': {layoutManager, panel, wm, extensionManager: {lookup: () => shellExtension}},
    'ui/panelMenu.js': {Button: PanelButton},
    'ui/workspaceAnimation.js': {MonitorGroup: class {
        get baseDistance() {
            return this._monitor.width + 100;
        }
    }},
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
const {cubicBezier} = await import(pathToFileURL(join(root, 'model.js')).href);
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

test('a 240 Hz display holds sparse input, blurs visible workspaces, reverses and becomes sharp', t => {
    let time = 0;
    t.mock.method(globalThis.__stubs.GLib, 'get_monotonic_time', () => time);
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    const [outgoing, incoming, outside] = monitor._workspaceGroups;
    function paint(frame, x) {
        time = frame * 4167;
        if (x !== undefined) {
            monitor._container.x = x;
            monitor.emit('notify::progress');
        }
        if (monitor.timeline.is_playing())
            monitor.timeline.emit('new-frame');
    }
    try {
        paint(0, 0);
        paint(4, -16);
        const effect = outgoing.effect;
        assert.equal(effect._x, -8);
        assert.ok(!incoming.effect && !outside.effect);
        for (let i = 5; i <= 11; i++)
            paint(i, i === 8 ? -32 : undefined);
        assert.equal(outgoing.effect, effect);
        assert.equal(effect.repaints, 1);
        paint(12, -16);
        assert.equal(effect._x, 8);
        paint(19);
        assert.ok(effect._x > 0 && effect._x < 8);
        paint(24);
        assert.ok(!outgoing.effect && !monitor.timeline.is_playing());
        paint(28, -400);
        assert.equal(outgoing.effect._x, -28);
        assert.ok(incoming.effect && !outside.effect);
        const displays = layoutManager.monitors;
        try {
            layoutManager.monitors = [];
            paint(32, -500); // The old scene may tick once after output removal.
            assert.ok(outgoing.effect && incoming.effect && !outside.effect);
        } finally {
            layoutManager.monitors = displays;
        }
    } finally {
        controller._finishWorkspaceSwitch(controller._switchData);
    }
});

test('changing content is sampled during fast travel and refreshed on a scene change', t => {
    let time = 100000;
    t.mock.method(globalThis.__stubs.GLib, 'get_monotonic_time', () => time);
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    const actor = monitor._workspaceGroups[0];
    const {ACTOR_DIRTY, BYPASS_EFFECT} = globalThis.__stubs.Clutter.EffectPaintFlags;
    try {
        time += 8300;
        monitor._container.x = -600;
        monitor.emit('notify::progress');
        monitor.timeline.emit('new-frame');
        const effect = actor.effect;
        assert.equal(effect.phase, 0);
        const pipeline = {set_uniform_1f() {}, set_color() {}};
        const draw = {pipeline};
        const frame = {
            width: actor.width, height: actor.height, scale: 1, vertical: false,
            w: actor.width, h: actor.height, draw, filter: {pipeline},
            source: {framebuffer: 'source'}, tail: {framebuffer: 'tail'},
            color: {init_from_4f() {}},
        };
        effect.frames = {acquire: () => frame, release() {}};
        function paint(flags) {
            const node = new PaintNode();
            effect.vfunc_paint(node, {get_framebuffer: () => ({get_context() {}})}, flags);
            return node.children.map(child => child.target);
        }
        assert.deepEqual(paint(ACTOR_DIRTY), ['source', 'tail', pipeline]);
        time += 8000;
        assert.deepEqual(paint(ACTOR_DIRTY), [pipeline]);
        effect.setTrail(-20, 0);
        assert.deepEqual(paint(0), ['tail', pipeline], 'new exposure reuses the same source');
        time += 25000;
        assert.deepEqual(paint(0), ['source', 'tail', pipeline], 'deferred damage survives a clean frame');
        time += 1000;
        actor.emit('child-removed');
        assert.deepEqual(paint(0), ['source', 'tail', pipeline]);
        assert.deepEqual(paint(BYPASS_EFFECT), [actor]);
        assert.deepEqual(paint(0), ['source', 'tail', pipeline]);
        effect.setTrail(2, 0);
        assert.deepEqual(paint(ACTOR_DIRTY), ['source', pipeline]);
        time += 8000;
        effect.minor = true;
        assert.deepEqual(paint(ACTOR_DIRTY), [pipeline], 'a mostly hidden workspace can wait its turn');
        effect.phase = 32000 - time % 32000;
        assert.deepEqual(paint(0), ['source', pipeline], 'another workspace has its turn at another time');
        effect.setTrail(0, 0);
        assert.deepEqual(paint(0), [actor]);
    } finally {
        controller._finishWorkspaceSwitch(controller._switchData);
    }
});

test('the desktop is not drawn underneath an opaque slide', () => {
    const controller = wm._workspaceAnimation;
    const displays = layoutManager.monitors;
    const draws = clip => {
        const node = new PaintNode();
        windowGroup.effect.vfunc_paint(node, {get_redraw_clip: () => clip}, 0);
        return node.children.length > 0;
    };
    const begin = () => {
        controller._switchWorkspaceBegin({}, 0);
        return Object.assign(controller._switchData.monitors[0], {mapped: true});
    };
    try {
        let scene = begin();
        assert.equal(draws(null), false);
        scene.opacity = 254;
        assert.equal(draws(null), true, 'something shows through a scene that fades');
        scene.opacity = 255;
        windowGroup.cloned = true;
        assert.equal(draws(null), true, 'the magnifier shows the desktop elsewhere');
        windowGroup.cloned = false;
        scene.mapped = false;
        assert.equal(draws(null), true);
        controller._finishWorkspaceSwitch(controller._switchData);
        assert.ok(!windowGroup.effect);

        // With workspaces only on the primary display, the others stay live.
        layoutManager.monitors = [...displays, {index: 1, x: 1920, y: 0, width: 1920, height: 1080, geometry_scale: 1}];
        begin();
        const clip = overlap => ({contains_rectangle: ({x}) => (assert.equal(x, 1920), overlap)});
        assert.equal(draws(clip(0)), false);
        assert.equal(draws(clip(2)), true);
        assert.equal(draws(null), true);
        layoutManager.emit('monitors-changed');
        assert.ok(!windowGroup.effect);
        controller._finishWorkspaceSwitch(controller._switchData);
        layoutManager.monitors = displays;

        // A theme decides how the space between two workspaces looks.
        {
            const node = Actor.prototype.get_theme_node;
            Actor.prototype.get_theme_node = () => ({get_background_color: () => ({alpha: 200})});
            try {
                begin();
                assert.ok(!windowGroup.effect);
            } finally {
                Actor.prototype.get_theme_node = node;
            }
        }
    } finally {
        layoutManager.monitors = displays;
        if (controller._switchData)
            controller._finishWorkspaceSwitch(controller._switchData);
    }
});

test('a monitor paces the slide by its own refreshes', t => {
    let time = 1000000;
    t.mock.method(globalThis.__stubs.GLib, 'get_monotonic_time', () => time);
    const controller = wm._workspaceAnimation;
    heldSwitch = true;
    try {
        controller.animateSwitch(0, 1, 3, () => {});
        const monitor = controller._switchData.monitors[0];
        const {transition, timeline} = monitor;
        assert.equal(transition.duration, 360);
        // Shell's transition, with the steps Clutter gives it at 120 Hz.
        const shellTick = elapsed => {
            transition.elapsed = elapsed;
            monitor.progress = 0.5;
            transition.emit('new-frame');
        };
        const tick = delta => {
            time += 8333;
            Object.assign(timeline, {delta});
            timeline.emit('new-frame');
        };
        monitor.emit('notify::progress');
        shellTick(0);
        assert.equal(monitor.progress, 0.5, 'Shell places the scene until the display has ticked');
        time += 2000;
        const curve = cubicBezier(0.28, 0.08, 0.20, 1);
        const starts = [0, 8, 8, 9, 8, 8, 9, 8, 8, 9];
        starts.forEach((delta, frame) => {
            tick(delta);
            const expected = curve((10.333 + frame * 1000 / 120) / 360);
            assert.ok(Math.abs(monitor.progress - expected) < 1e-4,
                `frame ${frame} is at ${monitor.progress}, not ${expected}`);
            const placed = monitor.progress;
            shellTick(10 * frame);
            assert.equal(monitor.progress, placed, 'the shared clock does not move this display');
        });
        shellTick(360);
        assert.equal(monitor.progress, 0.5, 'Shell ends the switch');

        transition.playing = false;
        monitor.progress = 0.25;
        tick(8);
        shellTick(100);
        assert.equal(monitor.progress, 0.5, 'a paused transition is left alone');
        assert.deepEqual(transition.handlers, []);
    } finally {
        heldSwitch = false;
        controller._finishWorkspaceSwitch(controller._switchData);
    }
});

test('the memory clean-up waits for a slide that it would interrupt', t => {
    const {GLib} = globalThis.__stubs;
    let time = 20_100_000; // 150 ms before the point at which its timer fires.
    let timer, busy;
    t.mock.method(GLib, 'get_monotonic_time', () => time);
    t.mock.method(GLib, 'timeout_add', (priority, ms, cb) => {
        assert.equal(priority, GLib.PRIORITY_LOW - 1);
        timer = {ms, cb};
        return 7;
    });
    t.mock.method(GLib, 'idle_add', (priority, cb) => {
        if (priority === GLib.PRIORITY_LOW - 1)
            busy = cb;
        return 8;
    });
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    const move = () => {
        monitor._container.x -= 100;
        monitor.emit('notify::progress');
        monitor.timeline.emit('new-frame');
    };
    try {
        move();
        assert.equal(timer.ms, 148);
        time += 148_000;
        move();
        assert.equal(timer.cb(), GLib.SOURCE_REMOVE);
        assert.equal(busy(), GLib.SOURCE_CONTINUE);
        time += 30_000;
        move();
        time += 30_000;
        assert.equal(busy(), GLib.SOURCE_CONTINUE);
        time += 11_000;
        assert.equal(busy(), GLib.SOURCE_REMOVE, 'the slide is over');
        move();
        assert.equal(timer.ms, 929, 'the next slide watches the next second');
        time += 929_000;
        timer.cb();
        time += 590_000;
        move();
        assert.equal(busy(), GLib.SOURCE_CONTINUE);
        time += 20_000;
        move();
        assert.equal(busy(), GLib.SOURCE_REMOVE, 'a slow swipe gives way');
    } finally {
        controller._finishWorkspaceSwitch(controller._switchData);
    }
});

test('the memory clean-up stops waiting as soon as a slide ends', t => {
    const {GLib} = globalThis.__stubs;
    const pending = new Set();
    let id = 70;
    t.mock.method(GLib, 'timeout_add', () => {
        pending.add(++id);
        return id;
    });
    t.mock.method(GLib.Source, 'remove', source => pending.delete(source));

    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const [monitor] = controller._switchData.monitors;
    monitor._container.x -= 100;
    monitor.emit('notify::progress');
    monitor.timeline.emit('new-frame');
    assert.equal(pending.size, 1);
    controller._finishWorkspaceSwitch(controller._switchData);
    assert.equal(pending.size, 0);
});

test('a released swipe eases out on its own display', t => {
    let time = 5000000;
    t.mock.method(globalThis.__stubs.GLib, 'get_monotonic_time', () => time);
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    try {
        monitor.emit('notify::progress');
        monitor.transition = Object.assign(new Transition(0.4, 1), {duration: 200, elapsed: 8, mode: 2});
        time += 8333;
        monitor.timeline.emit('new-frame');
        assert.ok(Math.abs(monitor.progress - (0.4 + 0.6 * (1 - 0.96 ** 3))) < 1e-9);
    } finally {
        controller._finishWorkspaceSwitch(controller._switchData);
    }
});

test('two cleared render targets survive idle and are retired on memory pressure', t => {
    const {GLib} = globalThis.__stubs;
    const callbacks = new Map();
    let nextId = 0;
    const schedule = cb => {
        callbacks.set(++nextId, cb);
        return nextId;
    };
    t.mock.method(GLib, 'idle_add', (_priority, cb) => schedule(cb));
    t.mock.method(GLib, 'timeout_add', (priority, _ms, cb) =>
        priority === GLib.PRIORITY_LOW - 1 ? 0 : schedule(cb)); // Not the pause guard's.
    t.mock.method(GLib.Source, 'remove', id => callbacks.delete(id));
    const run = id => {
        const cb = callbacks.get(id);
        callbacks.delete(id);
        cb();
    };
    let clears = 0;
    const framebuffer = {clear4f() { clears++; }};
    const context = {};
    const create = () => ({
        context, width: 1920, height: 1080, scale: 1, vertical: false,
        source: {framebuffer}, tail: {framebuffer},
    });
    const frames = [create(), create()];
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    try {
        monitor._container.x = -400;
        monitor.emit('notify::progress');
        monitor.timeline.emit('new-frame');
        const pool = monitor._workspaceGroups[0].effect.frames;
        pool.slots = [...frames];
        const take = () => pool.acquire(context, 1920, 1080, 1, false);
        assert.equal(take(), frames[0]);
        assert.equal(take(), frames[1]);
        assert.equal(take(), null);
        pool.release(frames[0]);
        assert.equal(take(), frames[0]);
        run(pool.clearId);
        assert.equal(clears, 0, 'reacquiring a slot must cancel its pending clear');
        frames.forEach(frame => pool.release(frame));
        run(pool.clearId);
        assert.equal(clears, 4);
        assert.deepEqual(pool.slots, frames);
        assert.equal(take(), frames[0]);
        assert.equal(take(), frames[1]);
        pool.release(frames[0]);
        memoryMonitor.emit('low-memory-warning', 100);
        assert.equal(pool.slots.length, 0);
        assert.equal(take(), null, 'a retiring monitor must not allocate on a pressure signal');
        pool.release(frames[1]);
        run(pool.clearId);
        assert.equal(clears, 8, 'the last active frame must also clear when released');
        assert.equal(callbacks.size, 0);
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

test('disabling during a swipe removes each effect and leaves the native scene intact', t => {
    let now = 1000;
    t.mock.method(globalThis.__stubs.GLib, 'get_monotonic_time', () => now);
    extension.enable();
    const controller = wm._workspaceAnimation;
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    const scene = [...monitor.children];
    now += 8300;
    monitor._container.x = -500;
    monitor.emit('notify::progress');
    monitor.timeline.emit('new-frame');
    assert.ok(monitor._workspaceGroups[0].effect);
    assert.ok(windowGroup.effect);
    extension.disable();
    assert.ok(!windowGroup.effect, 'the desktop must come back');
    assert.ok(monitor._workspaceGroups.every(g => !g.effect));
    assert.deepEqual(monitor.children, scene);
    assert.ok(!monitor.timeline.is_playing());
    controller._finishWorkspaceSwitch(controller._switchData);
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

test('workspaces slide edge to edge only while enabled', () => {
    const {MonitorGroup} = globalThis.__stubs['ui/workspaceAnimation.js'];
    const distance = () => Object.assign(new MonitorGroup(), {_monitor: {width: 1920, height: 1080}}).baseDistance;
    extension.enable();
    assert.equal(distance(), 1920);
    extension.disable();
    assert.equal(distance(), 2020);

    // Another extension that changes the distance later keeps its change.
    extension.enable();
    const theirs = {configurable: true, get: () => 7};
    Object.defineProperty(MonitorGroup.prototype, 'baseDistance', theirs);
    extension.disable();
    assert.equal(distance(), 7);
});

test('external bar destruction restores Shell while a workspace scene exists', () => {
    const controller = wm._workspaceAnimation;
    extension.enable();
    controller._switchWorkspaceBegin({}, 0);
    const monitor = controller._switchData.monitors[0];
    bar().destroy();
    assert.equal(panel.statusArea.activities.visible, true);
    assert.equal(monitor._container.parent, monitor);
    assert.equal(controller._prepareWorkspaceSwitch, origPrepareSwitch);
    controller._finishWorkspaceSwitch(controller._switchData);
    extension.disable();
});
