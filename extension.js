// SPDX-FileCopyrightText: 2011 Erick Pérez Castellanos <erick.red@gmail.com>
// SPDX-FileCopyrightText: 2011 Giovanni Campagna <gcampagna@src.gnome.org>
// SPDX-FileCopyrightText: 2017 Florian Müllner <fmuellner@gnome.org>
// SPDX-FileCopyrightText: 2026 Spencer Norton
//
// SPDX-License-Identifier: GPL-2.0-or-later AND GPL-3.0-or-later

import Atk from 'gi://Atk';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {
    accentPill,
    buildWorkspaceModel,
    motionBlurDistance,
    workspaceAccessibleName,
} from './model.js';
import {WorkspacesMenu} from './workspacesMenu.js';

// The names of empty workspaces other than the active one are drawn at 65%
// opacity. Only the name: the focus ring and the hover stay at full strength.
const EMPTY_OPACITY = 166;

// Keep GNOME's slide and give it a short acceleration before it eases to rest.
const WORKSPACE_ANIMATION_DURATION = 360;
const WORKSPACE_BEZIER_P1 = new Graphene.Point({x: 0.28, y: 0.08});
const WORKSPACE_BEZIER_P2 = new Graphene.Point({x: 0.20, y: 1});
// A display can paint several frames between touchpad position updates.
const SWIPE_HOLD_MS = 22;
const SWIPE_IDLE_MS = 40;
// Broad motion hides individual video frames. Composite changing contents at
// about 30 Hz during that part of the slide; the scroll uses every display tick.
const SOURCE_INTERVAL_US = 32_000;
const WIDE_TRAIL = 12;
// Retain empty buffers across a burst of switches, including a GC between them.
const FRAME_REUSE_MS = 1200;

class WorkspaceButton extends St.Button {
    static {
        GObject.registerClass(this);
    }

    constructor() {
        const label = new St.Label();
        super({
            style_class: 'workspace-bar-button',
            accessible_role: Atk.Role.PUSH_BUTTON,
            can_focus: true,
            track_hover: true,
            child: new St.Bin({
                style_class: 'workspace-bar-pill',
                y_align: Clutter.ActorAlign.CENTER,
                child: label,
            }),
        });
        this._label = label;
    }

    sync(state, pillBgStyle, pillFgStyle) {
        if (this._label.text !== state.label)
            this._label.text = state.label;
        this.accessible_name = workspaceAccessibleName(state);
        this.visible = state.visible;

        // Selection belongs to the workspace manager. Neither a passing
        // workspace nor a cancelled animation can repaint another name.
        const background = state.active ? pillBgStyle : null;
        const foreground = state.active ? pillFgStyle : null;
        if (this.child.style !== background)
            this.child.style = background;
        if (this._label.style !== foreground)
            this._label.style = foreground;
        this._label.opacity = state.empty && !state.active ? EMPTY_OPACITY : 255;
    }
}

class WorkspaceBar extends PanelMenu.Button {
    static {
        GObject.registerClass(this);
    }

    constructor() {
        super(0.5, 'Workspace Bar', true);

        // Clicks, hover and keyboard focus belong to the workspace buttons.
        // Keeping this container non-reactive also keeps PanelMenu.Button's
        // primary-click menu gesture from taking their clicks: the menu opens
        // on a secondary click, or the menu key on a focused button.
        this.set({
            reactive: false,
            can_focus: false,
            track_hover: false,
            accessible_role: Atk.Role.TOOL_BAR,
        });
        this._wmSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.wm.preferences'});
        this._mutterSettings = new Gio.Settings({schema_id: 'org.gnome.mutter'});
        this.add_style_class_name('workspace-bar');
        this.setMenu(new WorkspacesMenu(this, this._wmSettings));

        this._box = new St.BoxLayout({reactive: true});
        this._box.connect('button-press-event', (_actor, event) => {
            if (event.get_button() !== Clutter.BUTTON_SECONDARY)
                return Clutter.EVENT_PROPAGATE;
            this.menu.toggle();
            return Clutter.EVENT_STOP;
        });
        this.add_child(this._box);

        this._wmSettings.connectObject(
            'changed::workspace-names', () => this._sync(), this);
        this._mutterSettings.connectObject(
            'changed::dynamic-workspaces', () => this._sync(), this);
        global.workspace_manager.connectObject(
            'notify::n-workspaces', () => this._rebuild(),
            'workspace-switched', () => this._sync(),
            'workspaces-reordered', () => this._sync(),
            this);
        St.ThemeContext.get_for_stage(global.stage).connectObject(
            'changed', () => this._sync(), this);

        // Scrolling anywhere on the top bar switches workspace.
        Main.panel.connectObject('scroll-event',
            (_actor, event) => Main.wm.handleWorkspaceScroll(event), this);

        this._rebuild();
    }

    _rebuild() {
        this._box.destroy_all_children();

        const manager = global.workspace_manager;
        for (let index = 0; index < manager.n_workspaces; index++) {
            const button = new WorkspaceButton();
            button.connect('clicked', () => manager.get_workspace_by_index(index)
                ?.activate(global.get_current_time()));
            button.connect('popup-menu', () => this.menu.open());
            manager.get_workspace_by_index(index).connectObject(
                'window-added', () => this._sync(),
                'window-removed', () => this._sync(),
                button);
            this._box.add_child(button);
        }
        this._sync();
    }

    _sync() {
        const manager = global.workspace_manager;
        const buttons = this._box.get_children();
        // Part-way through adding or removing a workspace the counts differ;
        // the rebuild on notify::n-workspaces follows.
        if (buttons.length !== manager.n_workspaces)
            return;

        const activeIndex = manager.get_active_workspace_index();

        const model = buildWorkspaceModel({
            count: buttons.length,
            activeIndex,
            names: this._wmSettings.get_strv('workspace-names'),
            occupied: buttons.map((_, index) => manager.get_workspace_by_index(index)
                .list_windows()
                .some(window => !window.skip_taskbar && !window.is_on_all_workspaces())),
            dynamic: this._mutterSettings.get_boolean('dynamic-workspaces'),
        });

        const [accent] = St.ThemeContext.get_for_stage(global.stage).get_accent_color();
        const {background, foreground} = accentPill(accent);
        const pillBgStyle = `background-color: rgb(${background});`;
        const pillFgStyle = `color: rgb(${foreground});`;

        buttons.forEach((button, index) =>
            button.sync(model[index], pillBgStyle, pillFgStyle));
    }
}

// Cache only the soft tail at reduced resolution. The leading four texels
// stay native, so a one-pixel line survives at every subpixel phase.
const TRAIL_KERNEL = `
    uniform float stepX, stepY, reach;
    vec4 integrateTrail(vec2 uv, float start, float stop) {
        float head = reach + 1.0;
        float count = ceil(head);
        float total = count * (head - 0.5 * (count - 1.0));
        vec4 sum = vec4(0.0);
        for (float i = start; i < stop; i += 2.0) {
            float a = head - i;
            float b = max(0.0, a - 1.0);
            float pair = a + b;
            sum += pair * texture2D(cogl_sampler0, uv + (i + b / pair) * vec2(stepX, stepY));
        }
        return sum / total;
    }`;

const shaderSnippets = new Map();

function makePass(context, source, code) {
    let snippet = shaderSnippets.get(code);
    if (!snippet) {
        snippet = Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, TRAIL_KERNEL, null);
        snippet.set_replace(code);
        shaderSnippets.set(code, snippet);
    }
    const pipeline = Cogl.Pipeline.new(context);
    pipeline.add_snippet(snippet);
    pipeline.set_layer_texture(0, source);
    pipeline.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
    pipeline.set_layer_wrap_mode(0, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
    return {pipeline, x: pipeline.get_uniform_location('stepX'),
        y: pipeline.get_uniform_location('stepY'), reach: pipeline.get_uniform_location('reach')};
}

function renderTarget(context, width, height, logicalWidth, logicalHeight) {
    const texture = Cogl.Texture2D.new_with_size(context, width, height);
    const framebuffer = Cogl.Offscreen.new_with_texture(texture);
    framebuffer.allocate();
    framebuffer.set_viewport(0, 0, width, height);
    framebuffer.orthographic(0, 0, logicalWidth, logicalHeight, -1, 1);
    return {texture, framebuffer};
}

function allocateFrame(context, width, height, scale, vertical) {
    const w = Math.ceil(width * scale);
    const h = Math.ceil(height * scale);
    const source = renderTarget(context, w, h, width, height);
    const tail = renderTarget(context, vertical ? w : Math.ceil(w / 4),
        vertical ? Math.ceil(h / 4) : h, width, height);
    const filter = makePass(context, source.texture, `
        // Bilinear pairing integrates adjacent source texels exactly
        // when the first tap is on a source texel center. A reduced
        // target can otherwise miss every other one-pixel line.
        vec2 uv = cogl_tex_coord_in[0].st;
        vec2 stepSize = abs(vec2(stepX, stepY));
        float texel = max(stepSize.x, stepSize.y);
        vec2 axis = stepSize / texel;
        float position = dot(uv, axis) / texel;
        uv += (floor(position + 0.0001) + 0.5 - position) * stepSize;
        cogl_color_out = integrateTrail(uv, 4.0, reach + 1.0);`);
    filter.pipeline.set_blend('RGBA = ADD (SRC_COLOR, 0)');
    const draw = makePass(context, source.texture, `
        vec2 uv = cogl_tex_coord_in[0].st;
        if (reach >= ${WIDE_TRAIL}.0)
            cogl_color_out = cogl_color_in * (integrateTrail(uv, 0.0, 4.0) + texture2D(cogl_sampler1, uv));
        else
            cogl_color_out = cogl_color_in * integrateTrail(uv, 0.0, reach + 1.0);`);
    draw.pipeline.set_layer_texture(1, tail.texture);
    draw.pipeline.set_layer_filters(1, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
    draw.pipeline.set_layer_wrap_mode(1, Cogl.PipelineWrapMode.CLAMP_TO_EDGE);
    return {
        context, width, height, scale, vertical, w, h, source, tail, filter, draw,
        redirect: Cogl.Pipeline.new(context),
        opacity: 255,
        color: new Cogl.Color(),
        box: new Clutter.ActorBox({x1: 0, y1: 0, x2: width, y2: height}),
    };
}

// At most two workspaces intersect each monitor. Recycle both render targets
// across rapid reversals. Idle slots hold cleared pixels and can be collected.
class WorkspaceFrames {
    constructor() {
        this.slots = [];
        this.warm = [];
        this.coolId = 0;
        this.pendingClear = new Set();
        this.clearId = 0;
    }

    acquire(context, width, height, scale, vertical) {
        for (let i = 0; i < 2; i++) {
            let frame = this.warm[i] ?? this.slots[i]?.deref();
            if (frame?.busy)
                continue;
            if (!frame || frame.width !== width || frame.height !== height ||
                frame.scale !== scale || frame.vertical !== vertical || frame.context !== context) {
                frame = allocateFrame(context, width, height, scale, vertical);
                this.slots[i] = new WeakRef(frame);
            }
            if (this.coolId) {
                GLib.Source.remove(this.coolId);
                this.coolId = 0;
            }
            this.warm[i] = frame;
            frame.busy = true;
            this.pendingClear.delete(frame);
            return frame;
        }
        return null;
    }

    release(frame) {
        frame.busy = false;
        this.pendingClear.add(frame);
        if (!this.clearId) {
            this.clearId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this.clearId = 0;
                this.clearReleased();
                if (!this.coolId && this.warm.every(slot => !slot.busy)) {
                    this.coolId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_REUSE_MS, () => {
                        this.coolId = 0;
                        this.warm.length = 0;
                        return GLib.SOURCE_REMOVE;
                    });
                }
                return GLib.SOURCE_REMOVE;
            });
        }
    }

    clearReleased() {
        for (const {source, tail} of this.pendingClear) {
            source.framebuffer.clear4f(Cogl.BufferBit.COLOR, 0, 0, 0, 0);
            tail.framebuffer.clear4f(Cogl.BufferBit.COLOR, 0, 0, 0, 0);
        }
        this.pendingClear.clear();
    }

    destroy() {
        if (this.clearId)
            GLib.Source.remove(this.clearId);
        if (this.coolId)
            GLib.Source.remove(this.coolId);
        this.clearReleased();
        this.warm.length = 0;
        this.slots.length = 0;
    }
}

const WorkspaceMotionBlur = GObject.registerClass(
class WorkspaceMotionBlur extends Clutter.Effect {
    setTrail(x, y) {
        const scale = this.get_actor().get_resource_scale();
        x = Math.sign(x) * Math.round(Math.abs(x) * scale);
        y = Math.sign(y) * Math.round(Math.abs(y) * scale);
        if (this._x === x && this._y === y)
            return;
        this._x = x;
        this._y = y;
        this.queue_repaint();
    }

    invalidateSource() {
        this._fresh = false;
        this.queue_repaint();
    }

    release() {
        if (this._frame) {
            this.frames.release(this._frame);
            this._frame = null;
        }
        this._fresh = false;
    }

    vfunc_paint(node, context, flags) {
        const actor = this.get_actor();
        const x = this._x || 0;
        const y = this._y || 0;
        if ((!x && !y) || (flags & Clutter.EffectPaintFlags.BYPASS_EFFECT) || this._failed) {
            this._fresh = false;
            node.add_child(new Clutter.ActorNode(actor, -1));
            return;
        }
        const {width, height} = actor;
        const scale = actor.get_resource_scale();
        const vertical = y !== 0;
        let f = this._frame;
        if (!f || f.width !== width || f.height !== height || f.scale !== scale || f.vertical !== vertical) {
            this.release();
            if (width > 0 && height > 0) {
                this.frames ??= new WorkspaceFrames();
                try {
                    f = this.frames.acquire(context.get_framebuffer().get_context(), width, height, scale, vertical);
                } catch {
                    this._failed = true;
                    f = null;
                }
            } else {
                f = null;
            }
            if (!f) {
                node.add_child(new Clutter.ActorNode(actor, -1));
                return;
            }
            this._frame = f;
        }
        const signed = x || y;
        const reach = Math.abs(signed);
        const changed = !this._fresh || signed !== this._signed;
        this._signed = signed;
        if (changed) {
            for (const pass of [f.draw, f.filter]) {
                pass.pipeline.set_uniform_1f(pass.x, Math.sign(x) / f.w);
                pass.pipeline.set_uniform_1f(pass.y, Math.sign(y) / f.h);
                pass.pipeline.set_uniform_1f(pass.reach, reach);
            }
        }
        this._pending ||= !!(flags & Clutter.EffectPaintFlags.ACTOR_DIRTY);
        const now = GLib.get_monotonic_time();
        const capture = !this._fresh || (this._pending &&
            (reach < WIDE_TRAIL || now - this._captured >= SOURCE_INTERVAL_US));
        if (capture) {
            const source = Clutter.LayerNode.new_to_framebuffer(f.source.framebuffer, f.redirect);
            source.add_child(new Clutter.ActorNode(actor, 255));
            node.add_child(source);
            this._captured = now;
            this._pending = false;
            this._fresh = true;
        }
        if (reach >= WIDE_TRAIL && (capture || changed)) {
            const layer = Clutter.LayerNode.new_to_framebuffer(f.tail.framebuffer, f.redirect);
            const filter = Clutter.PipelineNode.new(f.filter.pipeline);
            filter.add_rectangle(f.box);
            layer.add_child(filter);
            node.add_child(layer);
        }
        const opacity = actor.get_paint_opacity();
        if (f.opacity !== opacity) {
            const value = opacity / 255;
            f.color.init_from_4f(value, value, value, value);
            f.draw.pipeline.set_color(f.color);
            f.opacity = opacity;
        }
        const output = Clutter.PipelineNode.new(f.draw.pipeline);
        output.add_rectangle(f.box);
        node.add_child(output);
    }
});

function trackMonitorMotion(monitor, bar, tracks, frames) {
    const vertical = global.workspace_manager.layout_rows === -1;
    const axis = vertical ? 'y' : 'x';
    const size = vertical ? 'height' : 'width';
    const settings = St.Settings.get();
    const container = monitor._container;
    const groups = monitor._workspaceGroups.map(actor => ({actor, effect: null}));
    for (const group of groups) {
        const invalidate = () => group.effect?.invalidateSource();
        group.actor.connectObject('child-added', invalidate, 'child-removed', invalidate,
            'notify::width', invalidate, 'notify::height', invalidate,
            'resource-scale-changed', invalidate, 'notify::color-state', invalidate, bar);
    }
    const timeline = new Clutter.Timeline({actor: monitor, duration: 1000, repeat_count: -1});
    let lastPosition = container[axis];
    let lastMove = GLib.get_monotonic_time();
    let moveInterval = 1000 / 60;
    let trail = 0;

    timeline.connectObject('new-frame', () => {
        const position = container[axis];
        const now = GLib.get_monotonic_time();
        const elapsedMs = (now - lastMove) / 1000;
        if (position !== lastPosition) {
            if (elapsedMs >= SWIPE_IDLE_MS)
                moveInterval = Math.max(moveInterval, SWIPE_HOLD_MS);
            else if (elapsedMs > 0)
                moveInterval = elapsedMs;
            trail = settings.enable_animations
                ? motionBlurDistance(position - lastPosition, moveInterval) : 0;
            lastPosition = position;
            lastMove = now;
        } else if (!trail || elapsedMs >= SWIPE_IDLE_MS || !settings.enable_animations) {
            trail = 0;
            timeline.stop();
        }

        const hold = Math.min(1, (SWIPE_IDLE_MS - (now - lastMove) / 1000) /
            (SWIPE_IDLE_MS - SWIPE_HOLD_MS));
        const exposure = trail * Math.max(0, hold);
        const extent = Main.layoutManager.monitors[monitor.index][size];
        for (const group of groups) {
            const actor = group.actor;
            const offset = position + actor[axis];
            if (exposure && offset < extent && offset + actor[size] > 0) {
                if (!group.effect) {
                    group.effect = new WorkspaceMotionBlur();
                    group.effect.frames = frames;
                    actor.add_effect_with_name('workspace-bar-motion-blur', group.effect);
                }
                group.effect.setTrail(vertical ? 0 : exposure, vertical ? exposure : 0);
            } else if (group.effect) {
                group.effect.release();
                actor.remove_effect(group.effect);
                group.effect = null;
            }
        }
    }, monitor);

    monitor.connectObject(
        'notify::progress', () => {
            if (!timeline.is_playing())
                timeline.start();
        },
        'destroy', () => {
            timeline.stop();
            for (const group of groups)
                group.effect?.release();
            tracks.delete(monitor);
        }, bar);
    tracks.set(monitor, () => {
        monitor.disconnectObject(bar);
        timeline.disconnectObject(monitor);
        timeline.stop();
        for (const {actor, effect} of groups) {
            actor.disconnectObject(bar);
            if (effect) {
                effect.release();
                actor.remove_effect(effect);
            }
        }
    });
}

// The Shell owns the controller instance. Extensions can also change the
// methods on its prototype while this instance is in use.
function wrapMethod(controller, name, wrap) {
    const own = Object.hasOwn(controller, name);
    const original = controller[name];
    const prototype = Object.getPrototypeOf(controller);
    function next(...args) {
        return (own ? original : prototype[name]).apply(this, args);
    }
    let invoke = wrap(next);
    function dispatch(...args) {
        return invoke.apply(this, args);
    }
    controller[name] = dispatch;
    return () => {
        // A later instance wrapper can still have a reference to dispatch.
        invoke = next;
        if (controller[name] !== dispatch)
            return;
        if (own)
            controller[name] = original;
        else
            delete controller[name];
    };
}

// A peer can redirect a switch or change the layout. Check the native scene
// before carrying over its progress.
function matchesInterruption(monitors, saved) {
    return saved && monitors.every(monitor => {
        const groups = monitor._workspaceGroups;
        return groups?.length === 2 && saved.fractions.has(monitor.index) &&
            groups[0].workspace === saved.first && groups[1].workspace === saved.second &&
            Math.sign(groups[1].x - groups[0].x) === saved.dx &&
            Math.sign(groups[1].y - groups[0].y) === saved.dy;
    });
}

function retimeSlide(monitors, saved) {
    const resume = matchesInterruption(monitors, saved);
    let duration = WORKSPACE_ANIMATION_DURATION * St.Settings.get().slow_down_factor;
    if (resume) {
        const primary = monitors.find(m => m.index === Main.layoutManager.primaryIndex);
        const transition = primary?.get_transition('progress');
        if (transition) {
            const [a, b] = primary.getSnapPoints();
            if (a !== b) {
                const target = transition.get_interval().peek_final_value();
                const remaining = Math.abs((target - a) / (b - a) - saved.fractions.get(primary.index));
                duration *= Math.sqrt(Math.min(1, remaining));
            }
        }
    }
    const shareClock = monitors.length > 1 &&
        monitors.every(m => m.get_transition('progress')?.get_actor() === m);
    for (const monitor of monitors) {
        const transition = monitor.get_transition('progress');
        if (!transition)
            continue;
        // A fullscreen game can leave one output's clock idle. Use the
        // stage's fastest view for timing and keep each monitor as the
        // transition's animatable target.
        if (shareClock)
            transition.set_actor(global.stage);
        if (resume) {
            const [a, b] = monitor.getSnapPoints();
            const position = a + (b - a) * saved.fractions.get(monitor.index);
            monitor.progress = position;
            transition.set_from(position);
        }
        transition.set_duration(Math.max(1, Math.round(duration)));
        transition.set_cubic_bezier_progress(WORKSPACE_BEZIER_P1, WORKSPACE_BEZIER_P2);
    }
}

function installWorkspaceAnimationHook(bar) {
    const controller = Main.wm?._workspaceAnimation;
    if (!controller || typeof controller.animateSwitch !== 'function' ||
        typeof controller.cancelSwitchAnimation !== 'function' ||
        typeof controller._prepareWorkspaceSwitch !== 'function')
        return null;

    const tracks = new Map();
    const framePools = new Map();
    let interrupted = null;
    let paintId = 0;
    function clearInterrupted() {
        interrupted = null;
        if (paintId) {
            global.stage.disconnect(paintId);
            paintId = 0;
        }
    }
    // Keyboard, click, wheel and the already-bound swipe tracker all call
    // this method once the Shell knows which monitors will actually move.
    const undoPrepare = wrapMethod(controller, '_prepareWorkspaceSwitch', prepare => function (...args) {
        const previous = this._switchData;
        const result = prepare.apply(this, args);
        const monitors = this._switchData?.monitors;
        if (previous || !monitors)
            return result;

        // The primary group's completion destroys every monitor. Start it
        // last so even a zero-duration switch can finish synchronously.
        const primary = monitors.findIndex(group => group.index === Main.layoutManager.primaryIndex);
        if (primary >= 0 && primary < monitors.length - 1)
            monitors.push(monitors.splice(primary, 1)[0]);

        if (St.Settings.get().enable_animations) {
            for (const monitor of monitors) {
                if (!framePools.has(monitor.index))
                    framePools.set(monitor.index, new WorkspaceFrames());
                trackMonitorMotion(monitor, bar, tracks, framePools.get(monitor.index));
            }
        }
        return result;
    });

    // A second activation cancels and destroys the old scene before Shell
    // builds the new one. Keep only the two visible workspaces and their
    // positions, and only until the next paint.
    const undoCancel = wrapMethod(controller, 'cancelSwitchAnimation', cancel => function (...args) {
        const data = this._switchData;
        if (!data)
            return cancel.apply(this, args);
        clearInterrupted();
        const groups = data.monitors[0]?._workspaceGroups;
        if (data.inProgress && !data.gestureActivated && groups?.length === 2) {
            const fractions = new Map();
            for (const monitor of data.monitors) {
                const [a, b] = monitor.getSnapPoints();
                if (a !== b) {
                    const fraction = (monitor.progress - a) / (b - a);
                    fractions.set(monitor.index, Math.max(0, Math.min(1, fraction)));
                }
            }
            const [first, second] = groups;
            interrupted = {
                first: first.workspace, second: second.workspace, fractions,
                dx: Math.sign(second.x - first.x), dy: Math.sign(second.y - first.y),
            };
            paintId = global.stage.connect('after-paint', clearInterrupted);
        }
        return cancel.apply(this, args);
    });

    const undoAnimate = wrapMethod(controller, 'animateSwitch', animate => function (...args) {
        const saved = interrupted;
        try {
            const result = animate.apply(this, args);
            // A synchronous switch has already destroyed the monitor groups.
            if (this._switchData)
                retimeSlide(this._switchData.monitors, interrupted === saved ? saved : null);
            return result;
        } finally {
            if (interrupted === saved)
                clearInterrupted();
        }
    });

    return () => {
        clearInterrupted();
        undoAnimate();
        undoCancel();
        undoPrepare();
        for (const stop of tracks.values())
            stop();
        tracks.clear();
        for (const pool of framePools.values())
            pool.destroy();
        framePools.clear();
    };
}

export default class WorkspaceBarExtension extends Extension {
    enable() {
        // A pending extension-order reload can resume after the user opted out.
        if (this._bar || Main.extensionManager.lookup(this.uuid)?.enabled === false)
            return;
        this._bar = new WorkspaceBar();
        Main.panel.addToStatusArea(this.uuid, this._bar, 0, 'left');

        const restoreAnimationHook = installWorkspaceAnimationHook(this._bar);

        // The bar takes the place of the Activities button. Hide the button
        // itself, not its container: the panel shows every container again
        // on each session-mode change, such as unlocking the screen.
        const activities = Main.panel.statusArea.activities;
        const hiddenActivities = activities?.visible ? activities : null;
        this._bar.connect('destroy', () => {
            this._bar = null;
            restoreAnimationHook?.();
            if (hiddenActivities && Main.panel.statusArea.activities === hiddenActivities)
                hiddenActivities.show();
        });
        hiddenActivities?.hide();
    }

    disable() {
        this._bar?.destroy();
    }
}
