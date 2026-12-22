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
import Mtk from 'gi://Mtk';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {MonitorGroup} from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';

import {
    accentPill,
    buildWorkspaceModel,
    cubicBezier,
    displayClock,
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
const slideCurve = cubicBezier(0.28, 0.08, 0.20, 1);
// The end of a touchpad swipe keeps GNOME's ease-out-cubic.
const swipeCurve = time => 1 - (1 - Math.min(1, time)) ** 3;
// A display can paint several frames between touchpad position updates.
const SWIPE_HOLD_MS = 22;
const SWIPE_IDLE_MS = 40;
// Broad motion hides individual video frames. Composite changing contents at
// about 30 Hz during that part of the slide, and for a workspace that is mostly
// off the display; the scroll uses every display tick.
const SOURCE_INTERVAL_US = 32_000;
const WIDE_TRAIL = 12;
// A slide that goes on for longer, such as a slow swipe, can pause.
const PAUSE_GUARD_US = 600_000;
const PAUSE_GUARD_REST_US = 250;
// Allocate one empty buffer pair per idle interval, outside switch animation.
const BUFFER_WARMUP_INTERVAL_MS = 50;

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

// At most two workspaces intersect a monitor. Their cleared color targets
// survive collections between switches and are dropped on memory pressure,
// a display configuration change, reduced motion or extension disable.
class WorkspaceFrames {
    constructor() {
        this.slots = [];
        this.pendingClear = new Set();
        this.clearId = 0;
    }

    prepare(slot, context, width, height, scale, vertical) {
        let frame = this.slots[slot];
        if (!frame || frame.width !== width || frame.height !== height ||
            frame.scale !== scale || frame.vertical !== vertical || frame.context !== context) {
            frame = allocateFrame(context, width, height, scale, vertical);
            this.slots[slot] = frame;
        }
        return frame;
    }

    acquire(context, width, height, scale, vertical) {
        if (this.retired)
            return null;
        for (let slot = 0; slot < 2; slot++) {
            if (this.slots[slot]?.busy)
                continue;
            const frame = this.prepare(slot, context, width, height, scale, vertical);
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
        this.retired = true;
        if (this.clearId) {
            GLib.Source.remove(this.clearId);
            this.clearId = 0;
        }
        this.clearReleased();
        this.slots.length = 0;
    }
}

// Shell slides an opaque copy of the workspaces over the desktop. Mutter looks
// for hidden windows only among the windows themselves, so it would also draw
// the whole desktop, with any blur behind its windows, underneath the copy.
const HiddenDesktop = GObject.registerClass(
class WorkspaceBarHiddenDesktop extends Clutter.Effect {
    setScenes(scenes) {
        this._scenes = scenes;
        const covered = new Set(scenes.map(scene => scene.index));
        this._uncovered = Main.layoutManager.monitors
            .filter(({index}) => !covered.has(index))
            .map(({x, y, width, height}) => new Mtk.Rectangle({x, y, width, height}));
    }

    vfunc_paint(node, context, _flags) {
        const clip = context.get_redraw_clip();
        // The magnifier paints a copy of the desktop in another place.
        const hidden = !this.get_actor().is_in_clone_paint() && this._scenes.every(scene => scene.mapped && scene.opacity === 255) &&
            this._uncovered.every(monitor =>
                clip?.contains_rectangle(monitor) === Mtk.RegionOverlap.OUT);
        if (!hidden)
            node.add_child(new Clutter.ActorNode(this.get_actor(), -1));
    }
});

const WorkspaceMotionBlur = GObject.registerClass(
class WorkspaceMotionBlur extends Clutter.Effect {
    setTrail(x, y, scale = this.get_actor().get_resource_scale()) {
        this._scale = scale;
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
        const scale = this._scale;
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
        // Each workspace takes its turn within the interval, so that displays
        // do not all composite their contents in the same frame.
        const turn = time => Math.floor((time + (this.phase ?? 0)) / SOURCE_INTERVAL_US);
        const capture = !this._fresh || (this._pending &&
            ((reach < WIDE_TRAIL && !this.minor) || turn(now) !== turn(this._captured)));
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

// GJS frees memory in a single pause, 60 to 110 ms long on a desktop with many
// extensions. It waits ten seconds to do so, on a low-priority timer of whole
// seconds, and GLib fires every such timer at the same point of a second. When
// that point falls within a slide, keep the main loop on more important work
// until the slide is over.
class PauseGuard {
    constructor() {
        const id = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 1, () => GLib.SOURCE_REMOVE);
        this._point = GLib.MainContext.default().find_source_by_id(id).get_ready_time();
        GLib.Source.remove(id);
        this._id = 0;
    }

    // Call for each frame of a slide.
    moved(now) {
        this._moved = now;
        if (this._id)
            return;
        const wait = 1000 - ((now - this._point) / 1000 % 1000 + 1000) % 1000;
        this._id = GLib.timeout_add(GLib.PRIORITY_LOW - 1, Math.max(0, Math.floor(wait) - 2), () => {
            const stop = GLib.get_monotonic_time() + PAUSE_GUARD_US;
            this._id = GLib.idle_add(GLib.PRIORITY_LOW - 1, () => {
                const time = GLib.get_monotonic_time();
                if (time < stop && time - this._moved < SWIPE_IDLE_MS * 1000) {
                    // Holding the loop must not also hold a processor core.
                    GLib.usleep(PAUSE_GUARD_REST_US);
                    return GLib.SOURCE_CONTINUE;
                }
                this._id = 0;
                return GLib.SOURCE_REMOVE;
            });
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        if (this._id)
            GLib.Source.remove(this._id);
        this._id = 0;
    }
}

// The frame schedule and pixel scale of a monitor's own display.
function viewOf({x, y}) {
    const layout = new Mtk.Rectangle();
    return global.stage.peek_stage_views().find(view => {
        view.get_layout(layout);
        return layout.x === x && layout.y === y;
    });
}

function trackMonitorMotion(monitor, bar, tracks, frames, pauseGuard) {
    const vertical = global.workspace_manager.layout_rows === -1;
    const axis = vertical ? 'y' : 'x';
    const size = vertical ? 'height' : 'width';
    const settings = St.Settings.get();
    const container = monitor._container;
    const {monitors} = Main.layoutManager;
    const view = monitors[monitor.index] && viewOf(monitors[monitor.index]);
    const scale = view?.get_scale();
    const toDisplayTime = displayClock(view?.get_refresh_rate() ?? 0);
    const groups = monitor._workspaceGroups.map((actor, i) => ({
        actor, effect: null,
        phase: (monitor.index + (i % 2) / 2) * SOURCE_INTERVAL_US / Math.max(1, monitors.length),
    }));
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
    let reported = 0;
    let displayTime = 0;
    let slide = null;

    // Shell's transition decides when a switch is over, on one clock for all
    // monitors. Each monitor places its own frames until then: displays refresh
    // at their own moments and rates, and a position computed for another
    // display arrives early, late or twice.
    function follow(transition, epoch, curve) {
        unfollow();
        const interval = transition.get_interval();
        slide = {
            transition, epoch, curve, fraction: null,
            duration: transition.get_duration(),
            from: interval.peek_initial_value(),
            to: interval.peek_final_value(),
        };
        // The transition has just set its own idea of the position.
        transition.connectObject('new-frame', () => {
            epoch.start ??= GLib.get_monotonic_time();
            if (transition.get_elapsed_time() < slide.duration)
                place();
        }, GObject.ConnectFlags.AFTER, monitor);
    }

    function unfollow() {
        slide?.transition.disconnectObject(monitor);
        slide = null;
    }

    function place() {
        if (slide.fraction !== null)
            monitor.progress = slide.from + (slide.to - slide.from) * slide.fraction;
    }

    timeline.connectObject('new-frame', () => {
        const now = GLib.get_monotonic_time();
        reported += timeline.get_delta();
        const frameMs = toDisplayTime(reported) - displayTime;
        displayTime += frameMs;
        const transition = monitor.get_transition('progress');
        // Whoever pauses or replaces the transition decides where the scene goes.
        const playing = transition?.is_playing();
        if (slide && (transition !== slide.transition || !playing))
            unfollow();
        if (!slide && playing && transition.get_progress_mode() === Clutter.AnimationMode.EASE_OUT_CUBIC)
            follow(transition, {start: now - transition.get_elapsed_time() * 1000}, swipeCurve);
        if (slide?.epoch.start !== undefined) {
            slide.offset ??= (now - slide.epoch.start) / 1000 - displayTime;
            slide.fraction = slide.curve((displayTime + slide.offset) / slide.duration);
            place();
        }

        const position = container[axis];
        const elapsedMs = slide ? frameMs : (now - lastMove) / 1000;
        if (position !== lastPosition) {
            pauseGuard.moved(now);
            if (elapsedMs >= SWIPE_IDLE_MS)
                moveInterval = Math.max(moveInterval, SWIPE_HOLD_MS);
            else if (elapsedMs > 0)
                moveInterval = elapsedMs;
            trail = settings.enable_animations
                ? motionBlurDistance(position - lastPosition, moveInterval) : 0;
            lastPosition = position;
            lastMove = now;
        } else if (slide) {
            trail = 0;
        } else if (!trail || elapsedMs >= SWIPE_IDLE_MS || !settings.enable_animations) {
            trail = 0;
            timeline.stop();
        }

        const hold = Math.min(1, (SWIPE_IDLE_MS - (now - lastMove) / 1000) /
            (SWIPE_IDLE_MS - SWIPE_HOLD_MS));
        const exposure = trail * Math.max(0, hold);
        // A disconnected output can lose its layout index one frame before
        // Shell destroys this scene. Its workspace groups still own their size.
        const extent = groups[0]?.actor[size] ?? 0;
        for (const group of groups) {
            const actor = group.actor;
            const offset = position + actor[axis];
            if (exposure && offset < extent && offset + actor[size] > 0) {
                if (!group.effect) {
                    group.effect = new WorkspaceMotionBlur();
                    group.effect.frames = frames;
                    group.effect.phase = group.phase;
                    actor.add_effect_with_name('workspace-bar-motion-blur', group.effect);
                }
                group.effect.minor = Math.abs(offset) > extent / 2;
                group.effect.setTrail(vertical ? 0 : exposure, vertical ? exposure : 0, scale);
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
            if (!tracks.size)
                pauseGuard.destroy();
        }, bar);
    tracks.set(monitor, {follow, stop() {
        unfollow();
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
    }});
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

function retimeSlide(monitors, saved, tracks) {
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
    const epoch = {};
    for (const monitor of monitors) {
        const transition = monitor.get_transition('progress');
        if (!transition)
            continue;
        // A fullscreen game can leave one output's clock idle. Use the
        // stage's fastest view to end the switch and keep each monitor as the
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
        tracks.get(monitor)?.follow(transition, epoch, slideCurve);
    }
}

// Shell leaves a gap between the workspaces, which slides past as a grey bar.
function closeWorkspaceGaps() {
    const prototype = MonitorGroup?.prototype;
    const original = prototype && Object.getOwnPropertyDescriptor(prototype, 'baseDistance');
    if (!original?.get || !original.configurable)
        return null;
    function get() {
        const {width, height} = this._monitor;
        return global.workspace_manager.layout_rows === -1 ? height : width;
    }
    Object.defineProperty(prototype, 'baseDistance', {...original, get});
    return () => {
        if (Object.getOwnPropertyDescriptor(prototype, 'baseDistance')?.get === get)
            Object.defineProperty(prototype, 'baseDistance', original);
    };
}

function installWorkspaceAnimationHook(bar) {
    const controller = Main.wm?._workspaceAnimation;
    if (!controller || typeof controller.animateSwitch !== 'function' ||
        typeof controller.cancelSwitchAnimation !== 'function' ||
        typeof controller._prepareWorkspaceSwitch !== 'function')
        return null;

    const tracks = new Map();
    const framePools = new Map();
    let warmupId = 0;
    function poolFor(index) {
        if (!framePools.has(index))
            framePools.set(index, new WorkspaceFrames());
        return framePools.get(index);
    }

    function discardPools() {
        if (warmupId) {
            GLib.Source.remove(warmupId);
            warmupId = 0;
        }
        for (const pool of framePools.values())
            pool.destroy();
        framePools.clear();
    }

    const pauseGuard = new PauseGuard();
    let hiddenDesktop = null;
    function showDesktop() {
        if (hiddenDesktop)
            global.window_group.remove_effect(hiddenDesktop);
        hiddenDesktop = null;
    }

    function hideDesktop(scenes) {
        showDesktop();
        // A theme can make the space between the workspaces see-through.
        if (!scenes.every(scene => scene.get_theme_node().get_background_color().alpha === 255))
            return;
        hiddenDesktop = new HiddenDesktop();
        hiddenDesktop.setScenes(scenes);
        global.window_group.add_effect_with_name('workspace-bar-hidden-desktop', hiddenDesktop);
        for (const scene of scenes)
            scene.connectObject('destroy', showDesktop, bar);
    }

    function warmDisplayBuffers() {
        discardPools();
        if (!St.Settings.get().enable_animations)
            return;
        const layout = Main.layoutManager;
        const monitors = bar._mutterSettings.get_boolean('workspaces-only-on-primary')
            ? layout.monitors.filter(m => m.index === layout.primaryIndex) : layout.monitors;
        if (!monitors.length)
            return;
        // Give each display one slot before preparing its second. A switch
        // starting during setup can still acquire either slot on demand.
        let next = 0;
        warmupId = GLib.timeout_add(GLib.PRIORITY_LOW, BUFFER_WARMUP_INTERVAL_MS, () => {
            const monitor = monitors[next % monitors.length];
            const slot = Math.floor(next / monitors.length);
            const pool = poolFor(monitor.index);
            if (!controller._switchData && !pool.slots[slot]) {
                try {
                    const context = global.stage.get_context().get_backend().get_cogl_context();
                    pool.prepare(slot, context, monitor.width, monitor.height,
                        viewOf(monitor)?.get_scale() ?? 1, global.workspace_manager.layout_rows === -1);
                } catch {
                    // A display may be going away. Normal paint can retry
                    // with the actual actor allocation and rendering context.
                }
            }
            if (++next < 2 * monitors.length)
                return GLib.SOURCE_CONTINUE;
            warmupId = 0;
            return GLib.SOURCE_REMOVE;
        });
    }

    Main.layoutManager.connectObject('monitors-changed', () => {
        showDesktop();
        warmDisplayBuffers();
    }, bar);
    global.workspace_manager.connectObject('notify::layout-rows', warmDisplayBuffers, bar);
    bar._mutterSettings.connectObject('changed::workspaces-only-on-primary', warmDisplayBuffers, bar);
    St.Settings.get().connectObject('notify::enable-animations', warmDisplayBuffers, bar);
    Gio.MemoryMonitor.dup_default().connectObject('low-memory-warning', discardPools, bar);
    warmDisplayBuffers();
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
                trackMonitorMotion(monitor, bar, tracks, poolFor(monitor.index), pauseGuard);
            }
            hideDesktop(monitors);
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
                retimeSlide(this._switchData.monitors, interrupted === saved ? saved : null, tracks);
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
        for (const {stop} of tracks.values())
            stop();
        tracks.clear();
        showDesktop();
        pauseGuard.destroy();
        discardPools();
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
        const restoreGaps = closeWorkspaceGaps();

        // The bar takes the place of the Activities button. Hide the button
        // itself, not its container: the panel shows every container again
        // on each session-mode change, such as unlocking the screen.
        const activities = Main.panel.statusArea.activities;
        const hiddenActivities = activities?.visible ? activities : null;
        this._bar.connect('destroy', () => {
            this._bar = null;
            restoreAnimationHook?.();
            restoreGaps?.();
            if (hiddenActivities && Main.panel.statusArea.activities === hiddenActivities)
                hiddenActivities.show();
        });
        hiddenActivities?.hide();
    }

    disable() {
        this._bar?.destroy();
    }
}
