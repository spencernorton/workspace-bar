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
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import {
    accentPill,
    buildWorkspaceModel,
    MAX_TRAIL,
    motionBlurDistance,
    workspaceAccessibleName,
} from './model.js';
import {WorkspacesMenu} from './workspacesMenu.js';

// The names of empty workspaces other than the active one are drawn at 65%
// opacity. Only the name: the focus ring and the hover stay at full strength.
const EMPTY_OPACITY = 166;

// Keep GNOME's slide and give it a short acceleration before it eases to rest.
const WORKSPACE_ANIMATION_DURATION = 340;
const GAME_REVEAL_DURATION = 240;
const WORKSPACE_BEZIER_P1 = new Graphene.Point({x: 0.30, y: 0});
const WORKSPACE_BEZIER_P2 = new Graphene.Point({x: 0.40, y: 1});
// A display can paint several frames between touchpad position updates.
const SWIPE_HOLD_MS = 22;
const SWIPE_IDLE_MS = 40;
// Sample GPU completion at most once every 8 ms across all moving monitors.
const GPU_SAMPLE_US = 8000;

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

const WorkspaceMotionBlur = GObject.registerClass(
class WorkspaceMotionBlur extends Shell.GLSLEffect {
    _init() {
        super._init();
        this._exposure = this.get_uniform_location('exposure');
    }

    vfunc_build_pipeline() {
        this.add_glsl_snippet(Cogl.SnippetHook.FRAGMENT, 'uniform vec3 exposure;', `
            vec2 uv = cogl_tex_coord_in[0].st;
            // Adjacent texels keep a thin line continuous with either nearest
            // or linear filtering. The fractional tail fades in its last tap.
            float head = exposure.z + 1.0;
            vec2 edge = 0.5 * abs(exposure.xy);
            float total = head;
            vec4 colour = head * texture2D(cogl_sampler0, uv);
            for (int i = 1; i <= ${MAX_TRAIL}; i++) {
                float weight = head - float(i);
                if (weight <= 0.0)
                    break;
                vec2 tap = clamp(uv + float(i) * exposure.xy, edge, 1.0 - edge);
                colour += weight * texture2D(cogl_sampler0, tap);
                total += weight;
            }
            cogl_color_out = cogl_color_in * colour / total;
        `, true);
    }

    setTrail(x, y) {
        const viewport = this.get_actor();
        const scale = viewport.get_resource_scale();
        const stepX = Math.sign(x) / (viewport.width * scale);
        const stepY = Math.sign(y) / (viewport.height * scale);
        const reach = Math.min(MAX_TRAIL, (Math.abs(x) + Math.abs(y)) * scale);
        if (stepX === this._stepX && stepY === this._stepY && reach === this._reach)
            return;
        this._stepX = stepX;
        this._stepY = stepY;
        this._reach = reach;
        this.set_uniform_float(this._exposure, 3, [stepX, stepY, reach]);
        this.queue_repaint();
    }
});

function createBlurBudget() {
    const context = global.stage.context.get_backend().get_cogl_context();
    const fence = new GLib.PollFD({fd: -1, events: GLib.IOCondition.IN});
    let nextCheck = 0;
    let ready = false;

    function closeFence() {
        if (fence.fd >= 0) {
            const fd = fence.fd;
            fence.fd = -1;
            try {
                GLib.close(fd);
            } catch (error) {
                ready = false;
                nextCheck = Infinity;
                console.warn(`Workspace Bar could not close its GPU fence: ${error.message}`);
            }
        }
    }

    function allowsBlur(now) {
        if (now < nextCheck)
            return ready;

        // A frame can be submitted on time while the GPU is still several
        // frames behind. Poll the previous submission without waiting. Once
        // it misses this budget, let Shell finish the switch at native cost.
        if (fence.fd >= 0) {
            ready = GLib.poll(fence, 1, 0) > 0 && (fence.revents & GLib.IOCondition.IN) !== 0;
            closeFence();
            if (!ready) {
                nextCheck = Infinity;
                return false;
            }
        }

        fence.fd = context.get_latest_sync_fd();
        if (fence.fd < 0) {
            // Renderers without sync FDs use the regular frame-clock blur.
            ready = true;
            nextCheck = Infinity;
        } else {
            nextCheck = now + GPU_SAMPLE_US;
        }
        return ready;
    }

    return {
        allowsBlur,
        closeFence,
        get exhausted() { return !ready && nextCheck === Infinity; },
    };
}

function trackMonitorMotion(monitor, bar, tracks, budget) {
    const vertical = global.workspace_manager.layout_rows === -1;
    const axis = vertical ? 'y' : 'x';
    const settings = St.Settings.get();
    const container = monitor._container;
    const {width, height} = Main.layoutManager.monitors[monitor.index];
    // Capture just the visible slide in one full-resolution texture. A live
    // window can invalidate its workspace on every video frame. Redirecting
    // each workspace separately also paints the parts already off screen.
    const viewport = new Clutter.Actor({width, height, clip_to_allocation: true});
    monitor.insert_child_below(viewport, container);
    monitor.remove_child(container);
    viewport.add_child(container);

    const timeline = new Clutter.Timeline({actor: monitor, duration: 1000, repeat_count: -1});
    let effect = null;
    let lastPosition = null;
    let lastMove = 0;
    let moveInterval = 1000 / 60;
    let trail = 0;

    // Use the elapsed time between position changes. Repeated frames on a
    // fast display have no new input to contribute to the velocity estimate.
    timeline.connectObject('new-frame', () => {
        const position = container[axis];
        const now = GLib.get_monotonic_time();
        const allowBlur = budget.allowsBlur(now);
        const elapsedMs = (now - lastMove) / 1000;
        if (position !== lastPosition) {
            // The first nudge after a pause has no recent input cadence.
            if (elapsedMs >= SWIPE_IDLE_MS)
                moveInterval = Math.max(moveInterval, SWIPE_HOLD_MS);
            else if (lastPosition !== null && elapsedMs > 0)
                moveInterval = elapsedMs;
            trail = lastPosition !== null && settings.enable_animations
                ? motionBlurDistance(position - lastPosition, moveInterval) : 0;
            lastPosition = position;
            lastMove = now;
        } else if (!trail || elapsedMs >= SWIPE_IDLE_MS || !settings.enable_animations) {
            trail = 0;
            timeline.stop();
        }

        if (budget.exhausted)
            timeline.stop();
        if (allowBlur && trail) {
            if (!effect) {
                effect = new WorkspaceMotionBlur();
                viewport.add_effect_with_name('workspace-bar-motion-blur', effect);
            }
            // A normal gap between input samples holds the exposure. Once
            // the hand pauses, taper it to zero across the remaining frames.
            const hold = Math.min(1, (SWIPE_IDLE_MS - (now - lastMove) / 1000) /
                (SWIPE_IDLE_MS - SWIPE_HOLD_MS));
            const visibleTrail = trail * hold;
            effect.setTrail(vertical ? 0 : visibleTrail, vertical ? visibleTrail : 0);
        } else if (effect) {
            viewport.remove_effect(effect);
            effect = null;
        }
    }, monitor);

    monitor.connectObject(
        'notify::progress', () => {
            if (!budget.exhausted && !timeline.is_playing())
                timeline.start();
        },
        'destroy', () => {
            timeline.stop();
            tracks.delete(monitor);
        }, bar);

    // GNOME destroys the whole monitor group at the end of a switch. If
    // disabled mid-gesture, put the container back below the sticky windows.
    tracks.set(monitor, () => {
        monitor.disconnectObject(bar);
        timeline.disconnectObject(monitor);
        timeline.stop();
        viewport.remove_child(container);
        monitor.insert_child_below(container, viewport);
        viewport.destroy();
    });
}

// Check once per switch, including games on another workspace sharing the
// same GPU. Steam and standalone Wine games may have no matching desktop file.
function prefersReveal() {
    const tracker = Shell.WindowTracker.get_default();
    return global.get_window_actors().some(({meta_window: window}) => {
        if (window.skip_taskbar || window.get_window_type() !== Meta.WindowType.NORMAL ||
            window.is_override_redirect())
            return false;
        if (window.is_fullscreen())
            return true;

        const info = tracker.get_window_app(window)?.get_app_info();
        if (info?.get_categories()?.split(';').includes('Game'))
            return true;
        if ([window.get_wm_class(), window.get_wm_class_instance()].some(name =>
            name && (/^steam_app_\d+$/i.test(name) || (!info && /\.exe$/i.test(name)))))
            return true;
        // A hand-launched X11 renderer may lack both an app ID and a window
        // class. Desktop surfaces and shell helpers must keep ordinary motion.
        if (!info && window.get_client_type() === Meta.WindowClientType.X11) {
            const monitor = Main.layoutManager.monitors[window.get_monitor()];
            const rect = window.get_frame_rect();
            return monitor && rect.width * rect.height >= monitor.width * monitor.height / 4;
        }
        return false;
    });
}

// Reveal two live workspaces through complementary rectangular clips. Only
// their common edge crosses the screen. Keep text on the moving surfaces
// close to its final position and give the edge a narrow, soft shadow.
function trackGameReveal(monitor, bar, tracks) {
    const groups = monitor._workspaceGroups;
    const [start, end] = monitor.getSnapPoints();
    const {width, height} = Main.layoutManager.monitors[monitor.index];
    const vertical = global.workspace_manager.layout_rows === -1;
    const axis = vertical ? 'y' : 'x';
    const translation = vertical ? 'translation_y' : 'translation_x';
    const direction = Math.sign(groups[1][axis] - groups[0][axis]);
    const length = vertical ? height : width;
    const travel = Math.min(64, length * 0.06);
    const edge = new St.Widget({
        style_class: vertical ? 'workspace-bar-reveal-vertical' : 'workspace-bar-reveal-horizontal',
        width: vertical ? width : 24,
        height: vertical ? 24 : height,
        reactive: false,
    });
    monitor.insert_child_above(edge, monitor._container);

    function update() {
        const fraction = Math.max(0, Math.min(1, (monitor.progress - start) / (end - start)));
        const split = Math.round(length * (direction > 0 ? 1 - fraction : fraction));
        for (let i = 0; i < 2; i++) {
            const group = groups[i];
            const leading = direction > 0 ? i === 0 : i === 1;
            const offset = Math.round((i - fraction) * direction * travel);
            const from = (leading ? 0 : split) - offset;
            const span = leading ? split : length - split;
            group[translation] = offset - (monitor._container[axis] + group[axis]);
            if (vertical)
                group.set_clip(0, from, width, span);
            else
                group.set_clip(from, 0, span, height);
        }
        edge[translation] = split;
        edge.opacity = Math.round(255 * Math.min(1, fraction * 8, (1 - fraction) * 8));
    }

    update();
    monitor.connectObject('notify::progress', update,
        'destroy', () => tracks.delete(monitor), bar);
    tracks.set(monitor, () => {
        monitor.disconnectObject(bar);
        for (const group of groups) {
            group[translation] = 0;
            group.remove_clip();
        }
        edge.destroy();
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
// before carrying over its progress or its visual treatment.
function matchesInterruption(monitors, saved) {
    return saved && monitors.every(monitor => {
        const groups = monitor._workspaceGroups;
        return groups?.length === 2 && saved.fractions.has(monitor.index) &&
            groups[0].workspace === saved.first && groups[1].workspace === saved.second &&
            Math.sign(groups[1].x - groups[0].x) === saved.dx &&
            Math.sign(groups[1].y - groups[0].y) === saved.dy;
    });
}

function retimeSlide(monitors, saved, reveal) {
    const resume = matchesInterruption(monitors, saved);
    const baseDuration = reveal ? GAME_REVEAL_DURATION : WORKSPACE_ANIMATION_DURATION;
    let duration = baseDuration * St.Settings.get().slow_down_factor;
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
    const shareClock = reveal && monitors.length > 1 &&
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
    let budget = null;
    let reveal = false;
    let game = false;
    let inAnimateSwitch = false;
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

        reveal = false;
        game = false;
        if (!monitors.length || !St.Settings.get().enable_animations)
            return result;

        game = matchesInterruption(monitors, interrupted)
            ? interrupted.game : prefersReveal();
        if (game) {
            // Direct touchpad gestures keep Shell's one-to-one slide. Avoid
            // capturing any monitor or starting a blur timeline in either case.
            const axis = global.workspace_manager.layout_rows === -1 ? 'y' : 'x';
            if (inAnimateSwitch && monitors.every(m => {
                const groups = m._workspaceGroups;
                return m._container.get_parent() === m && groups?.length === 2 &&
                    groups[0][axis] !== groups[1][axis] &&
                    groups.every(g => !g['has-clip'] && !g.translation_x && !g.translation_y);
            })) {
                reveal = true;
                for (const monitor of monitors)
                    trackGameReveal(monitor, bar, tracks);
            }
        } else {
            budget = createBlurBudget();
            monitors[0].connectObject('destroy', budget.closeFence, bar);
            for (const monitor of monitors)
                trackMonitorMotion(monitor, bar, tracks, budget);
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
                game,
            };
            paintId = global.stage.connect('after-paint', clearInterrupted);
        }
        return cancel.apply(this, args);
    });

    const undoAnimate = wrapMethod(controller, 'animateSwitch', animate => function (...args) {
        const saved = interrupted;
        const previous = inAnimateSwitch;
        inAnimateSwitch = true;
        try {
            const result = animate.apply(this, args);
            // A synchronous switch has already destroyed the monitor groups.
            if (this._switchData)
                retimeSlide(this._switchData.monitors, interrupted === saved ? saved : null, reveal);
            return result;
        } finally {
            inAnimateSwitch = previous;
            if (interrupted === saved)
                clearInterrupted();
        }
    });

    return () => {
        clearInterrupted();
        undoAnimate();
        undoCancel();
        undoPrepare();
        budget?.closeFence();
        for (const stop of tracks.values())
            stop();
        tracks.clear();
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
